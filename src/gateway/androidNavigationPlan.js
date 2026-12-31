import { parseAndroidAction } from './androidAction.js';

export const ANDROID_NAVIGATION_PLAN_OPERATION = 'android_navigation_plan';
export const ANDROID_NAVIGATION_PLAN_MAX_INPUT_BYTES = 1024;
const MAX_ACTIONS = 4;
const DIRECTIONS = new Set(['up', 'down', 'left', 'right']);
const PLAYBACK_STATES = new Set(['pause', 'resume']);
const ORDINAL_INDEX = /^(?:[1-9]|10)$/u;
// Conservative textual rejection is an additional boundary, not a screen safety
// classifier. The client must independently verify the actual local target.
const SENSITIVE = /(?:\b(?:send|submit|confirm|approve|accept|agree|delete|remove|erase|reset|pay|purchase|buy|checkout|transfer|withdraw|deposit|install|uninstall|allow|grant|enable|disable|toggle|password|passcode|otp|pin|secret|token|credential|login|log\s*in|sign\s*in|unlock|account|reply|type|write|paste|share|forward|call|dial)\b|\b\d{4,}\b|भेज|मिटा|भुगतान|पासवर्ड|अनुमति|भेजना|हटाना|लिख|कॉल)/iu;
const TEXT = /^[\p{L}\p{M}\p{N}\p{P}\p{Zs}]+$/u;
const LABEL = /^[\p{L}\p{M}\p{N}][\p{L}\p{M}\p{N}\p{Zs}&’'()_-]*$/u;
const QUERY = /^[\p{L}\p{M}\p{N}][\p{L}\p{M}\p{N}\p{Zs}.&’'()_+\-?!]*$/u;
const normalize = value => value.normalize('NFKC').toLowerCase().replace(/\s+/gu, ' ').trim();
const escapeRegex = value => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

export const ANDROID_NAVIGATION_PLAN_INSTRUCTION = [
  'Understand the user intent from the current utterance in English, Hindi, or Hinglish and translate it into a safe local Android action plan. This is a proposal, not execution or authorization; the device verifies every target on the live screen.',
  'Return exactly one JSON object {"actions":[...]} containing at most four steps in the requested order, or {"actions":[]} if unsupported, ambiguous, or unsafe. No commentary, markdown, or extra keys.',
  'Allowed step shapes: {"action":"open_app","app":"<spoken app display name>"}; {"action":"open_settings","screen":"main|wifi|bluetooth|display|sound|battery|apps|notifications|location"}; {"action":"tap_control","label":"<spoken visible control, link, or article/publisher name>"}; {"action":"tap_ordinal","index":"1".."10"}; {"action":"scroll_screen","direction":"up|down|left|right"}; {"action":"back_screen"}; {"action":"home_screen"}; {"action":"search_screen","query":"<spoken search query>"}; {"action":"media_playback","state":"pause|resume"}; {"action":"media_minimize"}; {"action":"read_screen"}.',
  'Intent mapping rules: understand natural phrasing rather than requiring rigid keywords. For bare "scroll", "scroll more", "show me more", or "keep scrolling" without a direction, use {"action":"scroll_screen","direction":"down"}. For ordinal requests like "click on the first article", "open the second one", or "पहला आर्टिकल खोलो", use {"action":"tap_ordinal","index":"1"} etc. For named web/article taps like "click on the Indian Express article" or "read the Hindu news", strip filler words ("article", "link", "button", "icon", "tab", "story") and keep the spoken target name (e.g. "Indian Express", "Hindu"). For "open <App> and search for <query>", emit open_app then search_screen.',
  'Safety rules: never invent targets unrelated to the utterance, never use coordinates, arbitrary package names, or URIs. Never plan typing/drafts, sending messages, payments, purchases, calls, account/login actions, destructive actions, permissions, approvals, settings changes, app installation, or anything involving passwords, OTPs, or secrets. Return {"actions":[]} if any requested step is unsafe or unsupported.',
].join(' ');

export function androidNavigationPlanEnabled(config) {
  return config?.flowAndroidEnabled === true && config?.flowAndroidNavigationPlanEnabled === true && config?.gatewayHttpEnabled === true;
}

export function validAndroidNavigationInput(input) {
  if (!input || Object.getPrototypeOf(input) !== Object.prototype || Reflect.ownKeys(input).length !== 1 ||
      !Object.hasOwn(input, 'text') || typeof input.text !== 'string') return false;
  const text = input.text.trim();
  return text.length > 0 && Buffer.byteLength(text,'utf8') <= ANDROID_NAVIGATION_PLAN_MAX_INPUT_BYTES &&
    TEXT.test(text) && !SENSITIVE.test(normalize(text));
}

function sourceBoundLabel(value, utterance, maxBytes) {
  if (typeof value !== 'string' || value !== value.trim() || Buffer.byteLength(value,'utf8') > maxBytes ||
      !LABEL.test(value) || SENSITIVE.test(normalize(value))) return false;
  const normalized = normalize(value);
  // Literal token boundaries, not a substring of a longer app/label name.
  return new RegExp(`(?:^|[^\\p{L}\\p{M}\\p{N}])${escapeRegex(normalized)}(?:$|[^\\p{L}\\p{M}\\p{N}])`, 'u').test(normalize(utterance));
}

export function parseAndroidNavigationPlan(value, utterance) {
  if (!validAndroidNavigationInput({text:utterance}) || typeof value !== 'string' || Buffer.byteLength(value,'utf8') > 8192) return null;
  let plan;
  try { plan=JSON.parse(value); } catch { return null; }
  if (!plan || Object.getPrototypeOf(plan) !== Object.prototype || Object.keys(plan).length !== 1 ||
      !Array.isArray(plan.actions) || plan.actions.length > MAX_ACTIONS) return null;
  const actions=[];
  for (const step of plan.actions) {
    if (!step || Object.getPrototypeOf(step) !== Object.prototype || !Object.hasOwn(step,'action')) return null;
    switch(step.action) {
      case 'open_app': {
        if (!parseAndroidAction(JSON.stringify(step)) || !sourceBoundLabel(step.app,utterance,160)) return null;
        break;
      }
      case 'open_settings':
        if (Object.keys(step).length !== 2 || !parseAndroidAction(JSON.stringify(step))) return null;
        break;
      case 'tap_control':
        if (Object.keys(step).length !== 2 || !Object.hasOwn(step,'label') || !sourceBoundLabel(step.label,utterance,80)) return null;
        break;
      case 'tap_ordinal':
        if (Object.keys(step).length !== 2 || !Object.hasOwn(step,'index') || typeof step.index !== 'string' || !ORDINAL_INDEX.test(step.index)) return null;
        break;
      case 'scroll_screen':
        if (Object.keys(step).length !== 2 || !DIRECTIONS.has(step.direction)) return null;
        break;
      case 'back_screen':
        if (Object.keys(step).length !== 1) return null;
        break;
      case 'home_screen':
        if (Object.keys(step).length !== 1) return null;
        break;
      case 'search_screen':
        if (Object.keys(step).length !== 2 || !Object.hasOwn(step,'query') || typeof step.query !== 'string' ||
            step.query !== step.query.trim() || Buffer.byteLength(step.query,'utf8') > 300 ||
            !QUERY.test(step.query) || SENSITIVE.test(normalize(step.query)) ||
            !new RegExp(`(?:^|[^\\p{L}\\p{M}\\p{N}])${escapeRegex(normalize(step.query))}(?:$|[^\\p{L}\\p{M}\\p{N}])`, 'u').test(normalize(utterance))) return null;
        break;
      case 'media_playback':
        if (Object.keys(step).length !== 2 || !Object.hasOwn(step,'state') || !PLAYBACK_STATES.has(step.state)) return null;
        break;
      case 'media_minimize':
        if (Object.keys(step).length !== 1) return null;
        break;
      case 'read_screen':
        if (Object.keys(step).length !== 1) return null;
        break;
      default: return null;
    }
    actions.push(step);
  }
  return {actions};
}
