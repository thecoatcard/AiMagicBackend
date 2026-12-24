/**
 * Retired legacy context interface. The old email-hash namespace has no
 * immutable account ownership or consent provenance. Never reconnect, read,
 * migrate, delete, embed or store that namespace here, even when old flags exist.
 * Existing records retain their original expiry. Local owner-scoped context is
 * supplied explicitly by the client as data, never as a system prefix.
 */
export function isHivemindEnabled() { return false; }
export async function storeContext() { return false; }
export async function retrieveContext() { return []; }
export function buildContextPrefix() { return null; }
export async function shutdownHivemind() { /* No client is created. */ }
