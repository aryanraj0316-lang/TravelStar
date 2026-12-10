import { createHmac } from 'node:crypto';
import jwt from 'jsonwebtoken';
import { env } from '../config/env';

export const portalOwnerId = 'portal-owner';
const audience = 'yatrenzo-admin-portal';

export function portalAdminConfigured() {
  return Boolean(env.ADMIN_PORTAL_USERNAME && env.ADMIN_PORTAL_PASSWORD_HASH);
}

function sessionKey() {
  return createHmac('sha256', env.JWT_SECRET)
    .update(audience)
    .update(env.ADMIN_PORTAL_USERNAME ?? '')
    .update(env.ADMIN_PORTAL_PASSWORD_HASH ?? '')
    .digest();
}

export function issuePortalAdminToken() {
  return jwt.sign({}, sessionKey(), { algorithm: 'HS256', audience, subject: portalOwnerId, expiresIn: '30m' });
}

// An opaque credential version, never the signing key or a portal bearer
// token. Media tickets become invalid when portal credentials rotate.
export function portalMediaVersion() {
  return createHmac('sha256', sessionKey()).update('media-session-version').digest('hex');
}

// Private signing material for short-lived destructive-action reviews.
// Unlike portalMediaVersion(), this key must never be placed in a token payload.
export function portalDeletionKey() {
  return createHmac('sha256', sessionKey()).update('admin-deletion-review').digest();
}

export function verifyPortalAdminToken(token: string) {
  if (!portalAdminConfigured()) return false;
  try {
    jwt.verify(token, sessionKey(), { algorithms: ['HS256'], audience, subject: portalOwnerId });
    return true;
  } catch {
    return false;
  }
}
