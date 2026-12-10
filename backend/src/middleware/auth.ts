import prisma from '../services/db';
import { Request, Response, NextFunction } from 'express';
import jwt from 'jsonwebtoken';
import { env } from '../config/env';
import { portalOwnerId, verifyPortalAdminToken } from '../services/admin-portal-session';

export interface AuthenticatedRequest extends Request {
  user?: {
    id: string;
    role: string;
    email?: string;
    portalAdmin?: true;
  };
}

// Paths under the mount point (/api/v1) that never require a token, for any
// HTTP method. Keep this to the auth bootstrap endpoints only — everything
// that reads or writes user data belongs in PUBLIC_GET below (if it's a
// public read) or nowhere (if it must be authenticated).
const PUBLIC_PATHS = new Set([
  '/auth/login',
  '/auth/admin-portal/login',
  '/auth/register',
  '/auth/forgot-password',
  '/auth/reset-password',
  '/auth/refresh',
  // Razorpay webhook: authenticates itself via HMAC-SHA256, not JWT.
  '/trip-payments/webhook',
]);

// GET-only routes that show content anyone can browse without an account
// (trip listings, guide listings, destinations, weather, hazard alerts, the
// public feed). The client calls several of these unconditionally on the
// home screen regardless of login state, so gating them behind auth would
// break the app's actual browse-before-login design — see
// docs/REMEDIATION.md §2.4, which only lists the auth endpoints explicitly,
// but the existing client (src/store/AppContext.tsx) already assumes these
// are reachable while logged out.
//
// Every mutating endpoint, and every endpoint that returns one user's private
// data (profile, wallet, notifications, chats, guide earnings, etc.), is
// deliberately absent from both lists and stays behind a required token.
const PUBLIC_GET_EXACT = new Set([
  '/media/read', // separately authenticated, narrowly scoped media ticket
  '/trips',
  '/trips/nearby',
  '/guides',
  '/destinations',
  '/weather',
  '/weather/live',
  '/weather/trending',
  '/alerts',
  '/feed',
  '/stories',
  '/safety/monsoon-advisory',
  // '/safety/sos' is deliberately not here: it lists active SOS alerts with
  // the person's name and exact location, and each caller may only see the
  // ones they were sent (routes/safety.ts).
  // Reads no user at all (map.ts's handler takes `_req`) and returns the
  // same active Alert rows /alerts already serves publicly, just geocoded —
  // gating it behind a token had no security purpose and broke the map tab
  // for a signed-out browser, contradicting the app's browse-before-login
  // design the way /trips and /destinations are built not to.
  '/map/hazards',
]);

const PUBLIC_GET_PATTERNS = [
  // /trips/:id — but not /trips/:id/members or deeper, and not /trips/mine,
  // which returns the caller's own private trip list and must stay behind
  // a required token (this pattern would otherwise treat "mine" as a trip
  // ID and let it through as an anonymous, public GET — docs/REMEDIATION.md
  // §8.11's integration test caught exactly this).
  /^\/trips\/(?!mine$)[^/]+$/,
  /^\/guides\/[^/]+\/packages$/, // /guides/:id/packages
  /^\/guides\/[^/]+\/reels$/, // /guides/:id/reels
  // /guides/:id/reviews — the ratings and written reviews shown on a guide
  // selection card, which is exactly what someone browsing guides before
  // signing in needs in order to choose one. Anchored to the end on
  // purpose: /guides/:id/reviews/eligibility answers "what may *I* review",
  // which is caller-specific and stays behind a required token.
  /^\/guides\/[^/]+\/reviews$/,
  /^\/guides\/[^/]+\/service-zones$/, // where a guide works — shown on the same card
  // /destinations/:id — but NOT /destinations/saved, which returns the
  // caller's own private bookmark list and must stay behind a required
  // token. Without the exclusion this pattern reads "saved" as a
  // destination id and serves one user's saved destinations to any
  // anonymous caller — the same trap /trips/mine is guarded against above.
  /^\/destinations\/(?!saved$)[^/]+$/,
  // /map/trips/:id/route — the plotted stops for one trip. This exposes
  // nothing that GET /trips/:id (already public, just above) does not
  // already return: the same city list, the same timeline, the same
  // meeting point. Someone deciding whether to join needs to see where the
  // trip actually goes on a map before committing, so gating the map view
  // behind a token while the identical data is public through the detail
  // route was an inconsistency, not a protection.
  /^\/map\/trips\/[^/]+\/route$/,
  // /trips/:id/organizer-agreement — the organizer's signed code of conduct
  // and public profile, which travellers read before deciding to book. The
  // route itself withholds the organizer's phone and the unmasked licence
  // from anyone who isn't a confirmed member or the organizer.
  /^\/trips\/[^/]+\/organizer-agreement$/,
];

function isPublicRoute(req: Request): boolean {
  // Story views, likes and the interactions list were exempt from auth
  // here, while the routes themselves read the acting user out of the
  // request body — so a view or a like could be recorded as anybody, by
  // anybody, without even signing in, and the "seen by" list was readable
  // by everyone. All three now take identity from the token, which only
  // means anything if the token is actually required.
  if (PUBLIC_PATHS.has(req.path)) return true;
  if (req.method === 'POST' && req.path === '/auth/local-admin-session' &&
      env.NODE_ENV === 'development' && env.LOCAL_ADMIN_AUTO_SIGN_IN) return true;
  if (req.method !== 'GET') return false;
  if (PUBLIC_GET_EXACT.has(req.path)) return true;
  return PUBLIC_GET_PATTERNS.some((re) => re.test(req.path));
}

export const authenticateJWT = (
  req: AuthenticatedRequest,
  res: Response,
  next: NextFunction
) => {
  const isPublic = isPublicRoute(req);
  const authHeader = req.headers.authorization;
  const token = authHeader?.startsWith('Bearer ') ? authHeader.split(' ')[1] : undefined;

  if (!token) {
    if (isPublic) {
      next();
      return;
    }
    res.status(401).json({ ok: false, error: { code: 'UNAUTHORIZED', message: 'Unauthorized: Missing token' } });
    return;
  }

  const portalRoute = /^\/payouts\/admin(?:\/|$)/.test(req.path) ||
    (req.method === 'POST' && /^\/payouts\/manual\/[^/]+$/.test(req.path));
  if (portalRoute && verifyPortalAdminToken(token)) {
    req.user = { id: portalOwnerId, role: 'ADMIN', portalAdmin: true };
    return next();
  }

  jwt.verify(token, env.JWT_SECRET, (err, decoded: jwt.JwtPayload | string | undefined) => {
    if (err || typeof decoded !== 'object' || !decoded) {
      // On a public route, an invalid/expired token degrades to an anonymous
      // request rather than a hard failure — the caller is still allowed to
      // browse, just without the personalization a valid token would add.
      if (isPublic) {
        next();
        return;
      }
      // 401, not 403: an invalid/expired token is a failure to authenticate,
      // not a valid session lacking permission — and the client's silent
      // refresh-token flow (src/services/api.ts) only triggers on 401. A
      // naturally expired access token (15 min TTL) hitting this as 403
      // meant every user saw a raw "Forbidden" error on their next request
      // instead of a transparent refresh.
      res.status(401).json({ ok: false, error: { code: 'UNAUTHORIZED', message: 'Unauthorized: Invalid or expired token' } });
      return;
    }
    if (typeof (decoded.id || decoded.userId) !== 'string' || !(decoded.id || decoded.userId)) {
      if (isPublic) return next();
      res.status(401).json({ ok: false, error: { code: 'UNAUTHORIZED', message: 'Invalid account token.' } });
      return;
    }
    req.user = {
      id: decoded.id || decoded.userId,
      role: decoded.role,
      email: decoded.email,
    };
    prisma.user.findUnique({ where: { id: req.user.id }, select: { id: true, safetyStatus: { select: { suspended: true, sessionVersion: true } } } }).then(user => {
      if (user?.safetyStatus?.suspended) {
        delete req.user;
        if (isPublic) return next();
        return res.status(403).json({ ok: false, error: { code: 'ACCOUNT_SUSPENDED', message: 'Your account is suspended. Contact support to appeal.' } });
      }
      if (user && (decoded.sessionVersion ?? 0) !== (user.safetyStatus?.sessionVersion ?? 0)) {
        delete req.user;
        if (isPublic) return next();
        return res.status(401).json({ ok: false, error: { code: 'UNAUTHORIZED', message: 'This session was revoked. Sign in again.' } });
      }
      if (user) return next();
      delete req.user;
      if (isPublic) return next();
      res.status(401).json({ ok: false, error: { code: 'UNAUTHORIZED', message: 'Account no longer exists.' } });
    }).catch(next);
  });
};

export const requireRole = (allowedRoles: string[]) => {
  return (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
    if (!req.user) {
      return res.status(401).json({ ok: false, error: { code: 'UNAUTHORIZED', message: 'Unauthorized: User not authenticated' } });
    }

    if (!allowedRoles.includes(req.user.role)) {
      return res.status(403).json({ ok: false, error: { code: 'FORBIDDEN', message: `Forbidden: Restricted to roles [${allowedRoles.join(', ')}]` } });
    }

    next();
  };
};
