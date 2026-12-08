import { createHmac, randomBytes } from 'node:crypto';
import { config } from '../config.js';

const PREFIX = 'aim_live_';
const BASE62 = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz';
const KEY_PATTERN = /^aim_live_[0-9A-Za-z]{40,46}$/;

export function generateApiKey() {
  let value = BigInt('0x' + randomBytes(32).toString('hex'));
  let encoded = '';
  while (value > 0n) {
    encoded = BASE62[Number(value % 62n)] + encoded;
    value /= 62n;
  }
  return PREFIX + encoded.padStart(43, '0');
}

export function hashApiKey(key, pepper = config.developerKeyPepper) {
  return createHmac('sha256', pepper).update(key).digest('hex');
}

export function looksLikeApiKey(value) {
  return typeof value === 'string' && KEY_PATTERN.test(value);
}
