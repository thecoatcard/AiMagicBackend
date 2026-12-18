const HORIZON = 10 * 60_000;
const OVERLAP = 2 * 60_000;
const MAX = 200;
const groups = Object.freeze({
  adminNoKeys: 'capacity',
  adminKeyDisabled: 'capacity',
  adminKeyPoolLow: 'capacity',
  adminKeyHighRateLimit: 'provider',
  adminHighFailureRate: 'provider',
  adminQueueBacklog: 'queue',
  adminWorkerFailure: 'queue',
});

export function createIncidentCorrelationShadow({ now = Date.now } = {}) {
  let events = [];
  function prune(time) { events = events.filter(event => time - event.at <= HORIZON && event.at <= time); }

  return {
    observe(template) {
      if (!Object.hasOwn(groups, template)) return;
      const at = now();
      prune(at);
      events.push({ template, at });
      if (events.length > MAX) events.shift();
    },
    snapshot() {
      const observedAt = now();
      prune(observedAt);
      const allTemplates = new Set(events.map(row => row.template));
      if (allTemplates.size < 3) return null;
      let best = null;
      for (const first of events) {
        const templates = new Set(), affected = new Set();
        for (const event of events) if (event.at >= first.at && event.at - first.at <= OVERLAP) {
          templates.add(event.template);
          affected.add(groups[event.template]);
        }
        if (!best || templates.size > best.count || templates.size === best.count && affected.size > best.types) {
          best = { count: templates.size, types: affected.size };
        }
      }
      return { id: 25, observedAt, samples: allTemplates.size, stats: {
        overlappingAlertCount: best.count, affectedSignalTypes: best.types, commonStartWindow: best.count >= 3,
      } };
    },
  };
}

export const incidentCorrelationShadow = createIncidentCorrelationShadow();
