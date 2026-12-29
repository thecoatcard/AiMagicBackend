// Fixed Android-only diagnostics, never client-provided explanatory text.
export const ANDROID_RESULT_REASON_EXPLANATIONS = Object.freeze({
  accessibility_disabled: 'Android accessibility is not enabled or available.',
  permission_denied: 'The required local permission was not granted.',
  plan_review_required: 'The user must review and approve the local plan.',
  visual_consent_required: 'The user must separately approve sharing one redacted screenshot.',
  target_not_visible: 'The requested target is not visible on the current screen.',
  ambiguous_target: 'The current screen has multiple possible targets; ask the user to clarify.',
  unsupported_action: 'This requested action is not supported by the installed client.',
  app_not_available: 'The requested supported app is not currently available.',
  screen_changed: 'The visible screen changed before the planned action could be confirmed.',
  step_unverified: 'A requested step could not be verified; do not assume completion.',
  existing_draft: 'An existing unsent draft was preserved; do not overwrite or infer sending.',
  stale_request: 'The original current request is no longer current.',
  cancelled: 'The local request was cancelled.',
  busy: 'The local workflow is already busy.',
  unavailable: 'The required local capability is currently unavailable.',
  capacity_limited: 'The local workflow reached a capacity limit.',
  invalid_request: 'The local client could not validate the current request.',
});
export function isAndroidResultReason(reason) {
  return typeof reason === 'string' && Object.hasOwn(ANDROID_RESULT_REASON_EXPLANATIONS, reason);
}
