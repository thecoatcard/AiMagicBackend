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
