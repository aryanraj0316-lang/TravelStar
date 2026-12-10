import type { GuideIdentityInput } from '../src/services/guide-identity';
// Synthetic 1px images only. Never use real identity documents in tests.
export function guideIdentityFixture(): GuideIdentityInput {
  return {
    documentType: 'AADHAAR',
    documentNumber: '999900001234',
    aadhaarMasked: true,
    document: {
      contentType: 'image/png',
      base64: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+j22kAAAAASUVORK5CYII=',
    },
    portrait: {
      contentType: 'image/png',
      base64: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
    },
    consent: true,
    consentVersion: 'guide-identity-full-number-2026-12-10',
  };
}
