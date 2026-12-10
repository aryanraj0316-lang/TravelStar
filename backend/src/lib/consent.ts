// The single source of truth for what "the policy" means when a consent
// record is written (docs/REMEDIATION.md §12.3). Bump this whenever the
// hosted Terms/Privacy copy materially changes so old consent rows stay
// truthfully dated to the version the user actually saw. privacy.tsx and
// the generated public policy share versioned legal copy.
export const CURRENT_POLICY_VERSION = '2026-12-10';

// Public device-permission categories. GUIDE_IDENTITY consent is recorded
// atomically by the private application routes after validating the actual
// documents and consent notice; it cannot be self-granted through this API.
export const CONSENT_CATEGORIES = ['LOCATION', 'CAMERA', 'PHOTOS', 'NOTIFICATIONS'] as const;

export type ConsentCategory = (typeof CONSENT_CATEGORIES)[number];
