// The owner sets the per-key request limit per minute.
export const KEY_REQUESTS_PER_MINUTE = 60;

// The owner sets the hourly account limits shared by all keys.
export const ACCOUNT_LIMITS = { requests: 600, tokens: 1_000_000, concurrent: 4 };

// The owner sets the maximum number of active keys per account.
export const MAX_ACTIVE_KEYS = 10;

// The owner sets the maximum usage reporting range in days.
export const USAGE_MAX_RANGE_DAYS = 31;
