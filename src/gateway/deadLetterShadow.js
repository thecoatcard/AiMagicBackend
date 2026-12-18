const WINDOW = 60 * 60_000;
const MIN = 30;
const MAX = 100_000;

export function confirmedDeadLetterCategory(job, validationError) {
  if (!job) return 'unreadable';
  // MongoDB document validation failure. A mixed bulk failure is not all validation.
  if (Array.isArray(validationError?.writeErrors) && validationError.writeErrors.length) {
    return validationError.writeErrors.every(entry => entry?.code === 121) ? 'storage_validation' : 'other';
  }
  return validationError?.code === 121 ? 'storage_validation' : 'other';
}

export function createDeadLetterShadow({ now = Date.now } = {}) {
  const events = new Map();
  return {
    observe(result) {
      if (!['unreadable', 'storage_validation', 'other', 'unconfirmed'].includes(result)) return;
      const slot = Math.floor(now() / WINDOW);
      for (const w of events.keys()) if (w < slot - 1 || w > slot) events.delete(w);
      if (!events.has(slot)) events.set(slot, { unreadable: 0, storage_validation: 0, other: 0, unconfirmed: 0 });
      const values = events.get(slot);
      values[result] = Math.min(MAX, values[result] + 1);
    },
    snapshot() {
      const observedAt = now(), slot = Math.floor(observedAt / WINDOW);
      const result = { unreadable: 0, storage_validation: 0, other: 0, unconfirmed: 0 };
      // Include the current and previous hourly bins, never durable replay or payloads.
      for (const w of [slot - 1, slot]) for (const key of Object.keys(result)) result[key] += events.get(w)?.[key] ?? 0;
      const confirmed = result.unreadable + result.storage_validation + result.other;
      if (confirmed < MIN || result.unconfirmed / (confirmed + result.unconfirmed) >= .1) return null;
      return { id: 17, observedAt, samples: confirmed, stats: {
        failedEntries: confirmed, dominantValidationShare: Math.max(result.unreadable, result.storage_validation) / confirmed,
      } };
    },
  };
}

export const deadLetterShadow = createDeadLetterShadow();
