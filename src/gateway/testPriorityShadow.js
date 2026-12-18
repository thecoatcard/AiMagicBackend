const DOMAINS = Object.freeze({ unresolved_stream: 'unresolvedIncidents', long_dictation: 'dictationIncidents',
  connector_status: 'connectorStatusIncidents' });
const MAX = 500;
const MIN = 30;

export function testPrioritySnapshot(input, { now = Date.now } = {}) {
  if (!input || typeof input !== 'object' || Object.keys(input).some(key => !['observedAt', 'records'].includes(key)) ||
      !Number.isSafeInteger(input.observedAt) || input.observedAt > now() || !Array.isArray(input.records) || input.records.length > MAX) return null;
  const cases = new Map();
  for (const row of input.records) {
    if (!row || typeof row !== 'object' || Object.keys(row).some(key => !['fixture', 'kind', 'outcome'].includes(key)) ||
        !Number.isSafeInteger(row.fixture) || row.fixture < 1 || row.fixture > MAX ||
        !Object.hasOwn(DOMAINS, row.kind) || !['confirmed', 'unknown'].includes(row.outcome)) return null;
    const prior = cases.get(row.fixture);
    if (prior && (prior.kind !== row.kind || prior.outcome !== row.outcome)) return null;
    cases.set(row.fixture, { kind: row.kind, outcome: row.outcome });
  }
  let known = 0;
  const stats = { unresolvedIncidents: 0, dictationIncidents: 0, connectorStatusIncidents: 0 };
  for (const row of cases.values()) if (row.outcome === 'confirmed') {
    known++;
    stats[DOMAINS[row.kind]]++;
  }
  if (known < MIN || known < cases.size * .9) return { id: 29, observedAt: input.observedAt, samples: 0, stats: {} };
  return { id: 29, observedAt: input.observedAt, samples: known, stats };
}
