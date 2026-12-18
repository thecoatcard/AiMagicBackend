const W = 15 * 60_000;
const MIN = 30;

export function supportTrendWindows(now = Date.now()) {
  const end = Math.floor(now / W) * W;
  return { baselineStart: end - 2 * W, currentStart: end - W, end };
}

export function supportTrendSnapshot(input, enrollment, { now = Date.now } = {}) {
  if (!input || typeof input !== 'object' || input.category !== 'voice_setup' ||
      Object.keys(input).some(key => !['category', 'current', 'baseline'].includes(key))) return null;
  const hits = [input.current, input.baseline];
  if (hits.some(row => !row || typeof row !== 'object' ||
      Object.keys(row).some(key => !['windowStart', 'count'].includes(key)) ||
      !Number.isSafeInteger(row.windowStart) || row.windowStart < 0 || !Number.isSafeInteger(row.count) ||
      row.count < 0 || row.count > 100000)) return null;
  const observedAt = now();
  const windows = supportTrendWindows(observedAt);
  if (input.current.windowStart !== windows.currentStart || input.baseline.windowStart !== windows.baselineStart) return null;
  const noEvidence = { id: 36, observedAt, samples: 0, stats: {} };
  if (!enrollment || enrollment.currentStart !== windows.currentStart || enrollment.baselineStart !== windows.baselineStart) return noEvidence;
  const [current, baseline] = [enrollment.current, enrollment.baseline];
  if ([current, baseline].some(row => !row || !Number.isSafeInteger(row.total) || row.total < MIN ||
      !Number.isSafeInteger(row.failed) || row.failed < 0 || row.failed > row.total)) return noEvidence;
  return { id: 36, observedAt, samples: Math.min(current.total, baseline.total), stats: {
    voiceSetupTickets: input.current.count, baselineVoiceSetupTickets: input.baseline.count,
    enrollmentFailureRate: current.failed / current.total, baselineEnrollmentFailureRate: baseline.failed / baseline.total,
  } };
}
