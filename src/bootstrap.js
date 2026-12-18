/** Worker start and ready publication are synchronous after the last drain check. */
export async function finishBootstrap({ bootstrap, isDraining, warmQuota, startWorkers }) {
  await bootstrap();
  if (isDraining()) return false;
  await warmQuota();
  if (isDraining()) return false;
  startWorkers();
  return true;
}

/** A rejected cleanup must not stop subsequent cleanup steps. */
export async function runShutdownSteps(steps, onError) {
  let clean = true;
  for (const [name, stop] of steps) {
    try { await stop(); }
    catch (err) { clean = false; onError(name, err); }
  }
  return clean;
}

export async function initializePersistence({
  getDb,
  ensureIndexes,
  ensureOwner,
  ownerEmail,
}) {
  await getDb();
  await Promise.all(ensureIndexes.map(ensureIndex => ensureIndex()));
  await ensureOwner(ownerEmail);
}

/**
 * Verifies (and if needed rebuilds) gateway quota state before traffic arrives, so the first
 * fast request does not pay for it. Best effort: a Redis or MongoDB problem is logged and
 * startup goes on, since every admit checks again on its own.
 */
export async function warmGatewayQuota({ isEnabled, ensureReady, log }) {
  if (!isEnabled()) return;
  try {
    await ensureReady();
  } catch (err) {
    log.warn({ err }, '[Bootstrap] Gateway quota warm-up failed; the first request will retry it');
  }
}
