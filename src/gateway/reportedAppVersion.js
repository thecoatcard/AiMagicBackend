// Telemetry only: a package-shaped version supplied by a Coatcard installation,
// never an attestation, feature gate, authorization factor or idempotency key.
const PACKAGE_VERSION = /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;

export function reportedCoatcardAppVersion(product, value) {
  return product === 'coatcard' && typeof value === 'string' &&
    value.length <= 64 && value === value.trim() && PACKAGE_VERSION.test(value) ? value : null;
}
