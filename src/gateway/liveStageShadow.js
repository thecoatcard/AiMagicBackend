const WINDOW = 15 * 60_000;
const MIN = 30;
const MAX = 100_000;

export function createLiveStageShadow({ now = Date.now } = {}) {
  const bins = new Map();
  return {
    observe(stage) {
      if (!['enrollment_ok', 'enrollment_failed', 'setup_ok', 'setup_failed'].includes(stage)) return;
      const w = Math.floor(now() / WINDOW);
      for (const slot of bins.keys()) if (slot < w - 2 || slot > w) bins.delete(slot);
      if (!bins.has(w)) bins.set(w, { enrollment_ok: 0, enrollment_failed: 0, setup_ok: 0, setup_failed: 0 });
      const row = bins.get(w);
      const side = stage.startsWith('setup_') ? 'setup' : 'enrollment';
      if (row[side + '_ok'] + row[side + '_failed'] < MAX) row[stage]++;
    },
    enrollmentWindows() {
      const w = Math.floor(now() / WINDOW) - 1;
      const summarize = row => row ? { total: row.enrollment_ok + row.enrollment_failed, failed: row.enrollment_failed } : null;
      return { currentStart: w * WINDOW, baselineStart: (w - 1) * WINDOW,
        current: summarize(bins.get(w)), baseline: summarize(bins.get(w - 1)) };
    },
    snapshot() {
      const observedAt = now(), w = Math.floor(observedAt / WINDOW);
      const current = bins.get(w), prior = bins.get(w - 1);
      const enroll = current ? current.enrollment_ok + current.enrollment_failed : 0;
      const setup = current ? current.setup_ok + current.setup_failed : 0;
      const priorSetup = prior ? prior.setup_ok + prior.setup_failed : 0;
      const samples = Math.min(enroll, setup, priorSetup);
      if (samples < MIN) return null;
      return { id: 20, observedAt, samples, stats: {
        enrollmentSuccessRate: current.enrollment_ok / enroll,
        upstreamOpenFailureRate: current.setup_failed / setup,
        baselineUpstreamOpenFailureRate: prior.setup_failed / priorSetup,
      } };
    },
  };
}

export const liveStageShadow = createLiveStageShadow();
