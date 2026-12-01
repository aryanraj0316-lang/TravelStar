// Client copy of backend/src/types/api-error-codes.ts. Kept in sync by hand —
// there is no monorepo/shared-package tooling in this project (Phase 6.4 flags
// this as the follow-up: either a shared workspace of zod schemas, or an
// OpenAPI-generated client, so this stops being two files that can drift).
export type ApiErrorCode =
  | 'ACCOUNT_SUSPENDED'
  | 'CONTENT_RULES_REQUIRED'
  | 'CONTACT_BLOCKED'
  | 'VALIDATION_FAILED'
  | 'UNAUTHORIZED'
  | 'FORBIDDEN'
  | 'NOT_FOUND'
  | 'CONFLICT'
  | 'DESTINATION_NOT_FOUND'
  | 'BUSINESS_RULE_VIOLATION'
  | 'RATE_LIMITED'
  | 'INTERNAL'
  | 'ACCOUNT_LOCKED'
  | 'APPROVAL_REQUIRED'
  | 'PHONE_NOT_REGISTERED'
  | 'EMAIL_ALREADY_REGISTERED'
  | 'PHONE_ALREADY_REGISTERED'
  | 'INVALID_PHONE'
  | 'GUIDE_PROFILE_EXISTS'
  | 'GUIDE_PROFILE_NOT_FOUND'
  | 'INVALID_CREDENTIALS'
  | 'PACKAGE_NOT_FOUND'
  | 'REFRESH_TOKEN_INVALID'
  | 'REFRESH_TOKEN_REUSED'
  | 'RESET_TOKEN_INVALID'
  | 'OTP_INVALID'
  // The database was too contended to start a transaction; nothing was
  // written, so the caller may safely retry (docs/REMEDIATION.md §5.4).
  | 'SERVICE_BUSY'
  | 'SESSION_REVOKED'
  | 'TRIP_FULL'
  | 'TRIP_NOT_FOUND'
  | 'USER_NOT_FOUND'
  | 'WEAK_PASSWORD'
  | 'STORAGE_UNAVAILABLE'
  // Client-only codes for failures that never reach the server.
  | 'NETWORK_ERROR'
  | 'TIMEOUT'
  | 'UNKNOWN';

export interface ApiSuccessEnvelope<T> {
  ok: true;
  data: T;
  meta?: { cursor?: string; total?: number };
}

export interface ApiErrorEnvelope {
  ok: false;
  error: { code: ApiErrorCode; message: string; details?: unknown; requestId?: string };
}

export type ApiEnvelope<T> = ApiSuccessEnvelope<T> | ApiErrorEnvelope;
