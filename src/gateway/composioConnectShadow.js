import { createHmac, randomBytes } from 'node:crypto';

const WINDOW = 15 * 60_000;
const TRACK = 5 * 60_000;
const MAX_TRACKED = 2000;
const MAX_EVENTS = 100_000;
const MIN = 30;
const GOOD = new Set(['gmail', 'notion', 'github', 'googledrive', 'googlesheets', 'googledocs', 'googlecalendar', 'slack', 'outlook']);
const id = /^[A-Za-z0-9_-]{1,160}$/;

export function createComposioConnectShadow({ now = Date.now, secret = randomBytes(32) } = {}) {
  const pending = new Map();
  const rows = new Map();
  const key = (owner, toolkit, accountId) => createHmac('sha256', secret).update(JSON.stringify([owner, toolkit, accountId])).digest('base64url');
  const validScope = (owner, toolkit) => typeof owner === 'string' && id.test(owner) && GOOD.has(toolkit);
  function prune(time) {
    const current = Math.floor(time / WINDOW);
    for (const [fingerprint, entry] of pending) if (entry.until <= time) pending.delete(fingerprint);
    for (const w of rows.keys()) if (w < current - 4 || w > current) rows.delete(w);
  }
  return {
    requested({ owner, toolkit, receipt, verdict }) {
      if (!validScope(owner, toolkit) || !['issued', 'rejected'].includes(verdict)) return;
      const time = now(), slot = Math.floor(time / WINDOW);
      prune(time);
      if (!rows.has(slot)) rows.set(slot, { known: 0, started: 0, settled: 0, completed: 0 });
      const row = rows.get(slot);
      if (row.known >= MAX_EVENTS) return;
      if (verdict === 'rejected') { row.known++; return; }
      if (typeof receipt?.id !== 'string' || !id.test(receipt.id) || receipt.status !== 'INITIATED' ||
          typeof receipt.redirectUrl !== 'string' || !receipt.redirectUrl.startsWith('https://')) return;
      const fingerprint = key(owner, toolkit, receipt.id);
      if (pending.has(fingerprint)) return;
      row.known++;
      row.started++;
      if (pending.size < MAX_TRACKED) pending.set(fingerprint, { slot, until: time + TRACK });
    },
    status({ owner, toolkit, accountId, state }) {
      if (!validScope(owner, toolkit) || typeof accountId !== 'string' || !id.test(accountId) ||
          !['connected', 'disconnected'].includes(state)) return;
      const time = now();
      prune(time);
      const fingerprint = key(owner, toolkit, accountId);
      const entry = pending.get(fingerprint);
      if (!entry || entry.settled) return;
      entry.settled = true;
      const row = rows.get(entry.slot);
      if (!row) return;
      row.settled++;
      if (state === 'connected') row.completed++;
    },
    snapshot() {
      const observedAt = now();
      prune(observedAt);
      const currentWindow = Math.floor((observedAt - TRACK) / WINDOW) - 1;
      const current = rows.get(currentWindow), earlier = rows.get(currentWindow - 1);
      if ([current, earlier].some(row => !row || row.known < MIN || row.settled < MIN || row.settled < .8 * row.started)) return null;
      return { id: 24, observedAt, samples: Math.min(current.settled, earlier.settled), stats: {
        startRate: current.started / current.known, baselineStartRate: earlier.started / earlier.known,
        completionRate: current.completed / current.settled, baselineCompletionRate: earlier.completed / earlier.settled,
      } };
    },
  };
}

export const composioConnectShadow = createComposioConnectShadow();
