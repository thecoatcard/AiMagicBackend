// The mobile client owns all execution and approval. This server only proposes a typed action.
export const ANDROID_PRODUCT_LIMITS = Object.freeze({ requests: 120, tokens: 600_000, concurrent: 2 });
export const ANDROID_ACTION_CLASSIFIER_INSTRUCTION = [
  'Classify only the current user utterance into exactly one JSON object. Never execute, invent authorization, or supply shell commands, arbitrary URIs, app package names or accessibility actions.',
  'Choose one: {"action":"open_app","app":"display name"}; {"action":"open_settings","screen":"main"}; {"action":"navigate","destination":"destination"}; {"action":"dial","query":"phone or contact name"}; {"action":"set_timer","seconds":1}; {"action":"web_search","query":"query"}; {"action":"share_text","text":"draft only"}; {"action":"unsupported"}.',
  'Settings screen must be main, wifi, bluetooth, display, sound, battery, apps, notifications or location. Timer seconds must be an integer from 1 to 86400. Do not infer a missing app, destination, contact, message, query or timer. Return unsupported for ambiguous or multi-action requests, settings changes, payments, account access, private app content, permission changes, commands, or actual sending. Dial only proposes opening a reviewed dialer; share only proposes a draft. Respect the user language. Output no commentary and no extra keys.',
].join(' ');

const SCREENS = new Set(['main','wifi','bluetooth','display','sound','battery','apps','notifications','location']);
function safeText(value, bytes, multiline = false) {
  return typeof value === 'string' && value.trim().length > 0 && Buffer.byteLength(value, 'utf8') <= bytes &&
    !(multiline ? /[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/u : /[\x00-\x1F\x7F]/u).test(value);
}
function exact(value, key) {
  return Object.keys(value).length === 2 && Object.hasOwn(value, key);
}
function targetText(value, size) {
  return safeText(value, size) && !/^\s*[a-z][a-z0-9+.-]*:/iu.test(value) && !/^[a-zA-Z][\w]*(?:\.[\w]+){2,}$/u.test(value.trim());
}
export function parseAndroidAction(value) {
  if (typeof value !== 'string' || Buffer.byteLength(value, 'utf8') > 8192) return null;
  let item;
  try { item = JSON.parse(value); } catch { return null; }
  if (!item || Object.getPrototypeOf(item) !== Object.prototype || !Object.hasOwn(item, 'action')) return null;
  switch (item.action) {
    case 'unsupported': return Object.keys(item).length === 1 ? {action:'unsupported'} : null;
    case 'open_app': return exact(item, 'app') && targetText(item.app, 160) && !/^[a-zA-Z_$][\w$]*(?:\.[a-zA-Z_$][\w$]*)+$/u.test(item.app.trim()) && !/[\/\\;|<>]/u.test(item.app) ? item : null;
    case 'open_settings':
      if (Object.keys(item).length === 1) return {action:'open_settings',screen:'main'};
      return exact(item,'screen') && SCREENS.has(item.screen) ? item : null;
    case 'navigate': return exact(item,'destination') && targetText(item.destination, 512) ? item : null;
    case 'dial': return exact(item,'query') && targetText(item.query, 160) && !/[*#;]/u.test(item.query) ? item : null;
    case 'set_timer': return exact(item,'seconds') && Number.isInteger(item.seconds) && item.seconds >= 1 && item.seconds <= 86400 ? item : null;
    case 'web_search': return exact(item,'query') && safeText(item.query, 512) ? item : null;
    case 'share_text': return exact(item,'text') && safeText(item.text, 2048, true) ? item : null;
    default: return null;
  }
}
