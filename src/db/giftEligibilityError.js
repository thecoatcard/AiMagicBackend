/** A confirmed gift eligibility decision, not a storage or transport error. */
export class GiftEligibilityError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'GiftEligibilityError';
    this.code = code;
  }
}
