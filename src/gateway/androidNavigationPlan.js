import { parseAndroidAction } from './androidAction.js';

export const ANDROID_NAVIGATION_PLAN_OPERATION = 'android_navigation_plan';
export const ANDROID_NAVIGATION_PLAN_MAX_INPUT_BYTES = 1024;
const MAX_ACTIONS = 4;
const DIRECTIONS = new Set(['up', 'down', 'left', 'right']);
// Conservative textual rejection is an additional boundary, not a screen safety
// classifier. The client must independently verify the actual local target.
const SENSITIVE = /(?:\b(?:send|submit|confirm|approve|accept|agree|delete|remove|erase|reset|pay|purchase|buy|checkout|transfer|withdraw|deposit|install|uninstall|allow|grant|enable|disable|toggle|password|passcode|otp|pin|secret|token|credential|login|log\s*in|sign\s*in|unlock|account|reply|type|write|paste|share|forward|call|dial)\b|\b\d{4,}\b|भेज|मिटा|भुगतान|पासवर्ड|अनुमति|भेजना|हटाना|लिख|कॉल)/iu;
const TEXT = /^[\p{L}\p{M}\p{N}\p{P}\p{Zs}]+$/u;
const LABEL = /^[\p{L}\p{M}\p{N}][\p{L}\p{M}\p{N}\p{Zs}&’'()_-]*$/u;
const normalize = value => value.normalize('NFKC').toLowerCase().replace(/\s+/gu, ' ').trim();
const escapeRegex = value => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

export const ANDROID_NAVIGATION_PLAN_INSTRUCTION = [
  'Classify only the explicitly requested safe local navigation in the current user utterance. This is a proposal, not execution or authorization. The device must review and verify every step.',
  'Return exactly one JSON object {"actions":[...]} containing at most four steps, in the requested order, or {"actions":[]} if unsupported, ambiguous or unsafe. No commentary or extra keys.',
  'Allowed step shapes: {"action":"open_app","app":"explicitly spoken app display name"}; {"action":"open_settings","screen":"main"}; {"action":"tap_control","label":"exact explicitly spoken visible navigation label"}; {"action":"scroll_screen","direction":"up"}; {"action":"back_screen"}.',
  'Settings screen must be main, wifi, bluetooth, display, sound, battery, apps, notifications or location, and opens only that page. Scroll direction must be up, down, left or right. Never invent app or control labels, translate them, infer a missing step or target, use coordinates, arbitrary package names, URIs or other device commands.',
  'Tap only non-sensitive navigation controls named literally by the user. No typing/drafts, actual sending, payments, purchases, external communications, account access, authentication, private content, destructive actions, approval, permissions, settings changes, application installation or any other consequential action. No screens, chat contents, passwords, codes or other secrets. Return an empty plan if any requested step is unsupported, even if others are safe.',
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
      case 'scroll_screen':
        if (Object.keys(step).length !== 2 || !DIRECTIONS.has(step.direction)) return null;
        break;
      case 'back_screen':
        if (Object.keys(step).length !== 1) return null;
        break;
      default: return null;
    }
    actions.push(step);
  }
  return {actions};
}
