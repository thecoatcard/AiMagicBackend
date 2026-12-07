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
