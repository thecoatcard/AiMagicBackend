import { config } from '../config.js';

// Encrypted mode keeps opaque credential IDs in its own namespace so they never
// mix with legacy raw keys. Every reader of the pool must use these names.
const encrypted = config.legacyCredentialMode === 'encrypted';

export const KEY_POOL_ENCRYPTED = encrypted;
export const ACTIVE_LIST = encrypted ? 'gemini_creds' : 'gemini_keys';
export const COOLDOWN_ZSET = encrypted ? 'gemini_creds_cooldown' : 'gemini_keys_cooldown';
export const KEY_STATS_HASH = encrypted ? 'gemini_creds_stats' : 'gemini_key_stats';
export const KEY_REVERSE_MAP = encrypted ? 'gemini_creds_reverse' : 'gemini_key_reverse';
