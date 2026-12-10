import { privacyPage, deleteAccountPage } from './generated/public-pages';
import moderationRoutes from './api/routes/moderation';
import { contentSafety } from './middleware/content-safety';
import fs from 'fs';
import path from 'path';
import 'express-async-errors';
import compression from 'compression';
import cors from 'cors';
import dotenv from 'dotenv';
import express from 'express';
import rateLimit from 'express-rate-limit';
import helmet from 'helmet';

dotenv.config();

import { env } from './config/env';
import { logger } from './lib/logger';
import prisma from './services/db';
import { authenticateJWT } from './middleware/auth';
import { requestId } from './middleware/request-id';
import authRoutes from './api/routes/auth';
import guideRoutes from './api/routes/guides';
import safetyRoutes from './api/routes/safety';
import storyRoutes from './api/routes/stories';
import tripRoutes from './api/routes/trips';
import tripBookingRoutes from './api/routes/trip-bookings';
import notificationRoutes from './api/routes/notifications';
import destinationRoutes from './api/routes/destinations';
import weatherRoutes from './api/routes/weather';
import alertRoutes from './api/routes/alerts';
import mapRoutes from './api/routes/map';
import interactionRoutes from './api/routes/interactions';
import tripPaymentRoutes from './api/routes/trip-payments';
import payoutRoutes from './api/routes/payouts';
import chatRoutes from './api/routes/chats';
import feedRoutes from './api/routes/feed';
import consentRoutes from './api/routes/consent';
import bookingRoutes from './api/routes/bookings';
import mediaRoutes from './api/routes/media';
import { errorHandler } from './middleware/error';
import { canReadMedia, guardRestrictedMediaWrites, protectMediaResponses } from './services/media-access';

const app = express();
app.get('/privacy', (_req, res) => res.type('html').send(privacyPage));
app.get('/delete-account', (_req, res) => res.type('html').send(deleteAccountPage));

// Trust the proxy so req.ip is the real client address behind a load balancer —
// per-IP rate limiting is meaningless without this.
app.set('trust proxy', 1);

app.use(requestId);

app.use(
  helmet({
    contentSecurityPolicy: {
      directives: {
        defaultSrc: ["'self'"],
        scriptSrc: ["'self'"],
        styleSrc: ["'self'", "'unsafe-inline'"],
        imgSrc: ["'self'", 'data:', 'https:'],
        connectSrc: ["'self'"],
        objectSrc: ["'none'"],
        frameAncestors: ["'none'"],
      },
    },
    referrerPolicy: { policy: 'no-referrer' },
    noSniff: true,
    frameguard: { action: 'deny' },
  }),
);

app.use(
  cors({
    origin(origin, callback) {
      // Allow non-browser clients (curl, native apps) which send no Origin.
      if (!origin) return callback(null, true);
      if (env.CORS_ALLOWED_ORIGINS.includes(origin)) return callback(null, true);
      // Expo's web dev server picks whatever port is free, so a fixed list of
      // dev ports is too brittle to be useful — allow any localhost origin in
      // development only. Production still requires an exact match above.
      if (env.NODE_ENV === 'development' && /^https?:\/\/(localhost|127\.0\.0\.1):\d+$/.test(origin)) {
        return callback(null, true);
      }
      const corsError: Error & { statusCode?: number } = new Error('Not allowed by CORS');
      corsError.statusCode = 403;
      return callback(corsError);
    },
    credentials: true,
  }),
);

// JSON endpoints do not need 10mb. Media uploads get their own limit when
// those routes exist (Phase 8).
// Gzip/deflate JSON responses (docs/REMEDIATION.md Phase 10). Trip and chat
// payloads are highly compressible text and the app is used on Indian mobile
// networks, where bytes on the wire dominate response time. `threshold` skips
// the CPU cost on small bodies where a compressed frame can be larger than
// the original.
app.use(compression({ threshold: 1024 }));

const captureRawBody = (req: import('express').Request, _res: import('express').Response, buf: Buffer) => {
  req.rawBody = buf.toString();
};

// Base64 media upload is the fallback used while object storage is not
// configured, and a single real photo is several megabytes once encoded —
// far past the limit every other endpoint wants. Under the global 256kb
// parser these requests died with a 413 before reaching their route, which
// is why story uploads failed even on the fallback path. The large limit is
// scoped to those paths only; everything else keeps the tight one.
const LARGE_UPLOAD_PATHS = ['/api/v1/stories/upload-direct', '/api/v1/chats/attachments'];
const isLargeUploadPath = (req: { path: string }) => LARGE_UPLOAD_PATHS.some((p) => req.path.startsWith(p));

const standardJson = express.json({ limit: '256kb', verify: captureRawBody });
const largeUploadJson = express.json({ limit: '32mb', verify: captureRawBody });
const identityJson = express.json({ limit: '9mb' });
const identityPaths = new Set(['/api/v1/guides/profile', '/api/v1/guides/identity']);
let activeIdentityRequests = 0;

app.use((req, res, next) => {
  if (identityPaths.has(req.path) && ['POST', 'PUT'].includes(req.method)) {
    return authenticateJWT(req, res, () => {
      if (activeIdentityRequests >= 2) return res.status(429).json({ ok: false, error: { code: 'UPLOAD_BUSY', message: 'Document uploads are busy. Try again shortly.' } });
      activeIdentityRequests++;
      let released = false;
      const release = () => { if (!released) { released = true; activeIdentityRequests--; } };
      res.once('finish', release); res.once('close', release);
      return identityJson(req, res, next);
    });
  }
  return isLargeUploadPath(req) ? largeUploadJson(req, res, next) : standardJson(req, res, next);
});
app.use(express.urlencoded({ extended: true, limit: '256kb' }));

// This directory backs only the local-disk upload fallback used when
// object storage isn't configured (see stories.ts's /upload-direct, which
// already creates it lazily and safely on first use). Failing to create it
// here must never take the whole server down with it — some container
// runtimes (Render's Docker deploy included) don't allow writing to the
// app's own working directory, and previously this threw uncaught at
// startup before the server ever bound to a port, crashing every route,
// not just uploads.
const uploadDir = path.join(process.cwd(), 'uploads');
try {
  if (!fs.existsSync(uploadDir)) {
    fs.mkdirSync(uploadDir, { recursive: true });
  }
} catch (err) {
  logger.warn(
    '[App] Could not create local uploads/ directory — the object-storage-unconfigured upload fallback will be unavailable:',
    err,
  );
}
// Legacy raw URLs cannot carry a selected user's credentials. Serve them
// only when the referenced content is still visible anonymously.
app.get('/uploads/:filename', async (req, res) => {
  const filename = req.params.filename;
  if (!/^story-[a-zA-Z0-9.-]+$/.test(filename)) return res.sendStatus(404);
  const base = (env.MEDIA_PUBLIC_BASE_URL ?? `${req.protocol}://${req.get('host')}`).replace(/\/$/, '');
  if (!(await canReadMedia(`${base}/uploads/${filename}`, null))) return res.sendStatus(404);
  res.set('Cache-Control', 'private, no-store');
  return res.sendFile(filename, { root: uploadDir });
});

// ── Rate limits ─────────────────────────────────────────────────────────────

// Integration tests exercise register/login/SOS far more densely than any
// real client would in the same window (many independent test cases, all
// from the same in-process IP), so the strict per-route limits below would
// otherwise fail tests on request volume rather than on the behavior being
// tested. The global limiter stays active even in tests — 1000/15min is
// generous enough not to interfere.
const skipInTest = () => env.NODE_ENV === 'test';

const globalLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 1000,
  message: { ok: false, error: { code: 'RATE_LIMITED', message: 'Too many requests. Please slow down.' } },
});

// The per-IP limits on the auth routes are off: they were blocking ordinary
// testing (5 sign-ins per 15 minutes, 5 reset requests per hour, shared by
// everyone behind one IP), and the login limiter keyed on `req.body.email`,
// which sign-in stopped sending when it moved to mobile numbers — so every
// caller collapsed onto the same bucket and the whole IP was locked out
// after five attempts.
//
// The protection that actually guards an account is still in place, in the
// route logic rather than here:
//   - failed sign-ins lock THAT number for 15 minutes (services/login-attempts)
//   - a reset code dies after 5 wrong guesses (OTP_MAX_ATTEMPTS)
//   - a new reset code cannot be requested more than once a minute
//   - the global limiter below still caps 1000 requests per 15 min per IP
const loginLimiter = (_req: unknown, _res: unknown, next: () => void) => next();
const registerLimiter = loginLimiter;
const passwordResetLimiter = loginLimiter;

const writeLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 60,
  keyGenerator: (req) => req.user?.id ?? req.ip ?? 'unknown',
  skip: (req) => skipInTest() || req.method === 'GET' || req.method === 'HEAD' || req.method === 'OPTIONS',
  message: { ok: false, error: { code: 'RATE_LIMITED', message: 'Too many requests. Please slow down.' } },
});

app.use('/api/', globalLimiter);

app.use('/api/v1/auth/login', loginLimiter);
app.use('/api/v1/auth/register', registerLimiter);
app.use('/api/v1/auth/forgot-password', passwordResetLimiter);
app.use('/api/v1/auth/reset-password', passwordResetLimiter);

// Authenticate everything under /api/v1 by default. The public allowlist lives
// in the middleware itself, so no route can silently opt out of auth.
// API responses can contain per-user Demo Mode visibility decisions. Do not
// let browsers, service workers, or shared proxies reuse them across users
// or after an access grant has been revoked.
app.use('/api/v1', (_req, res, next) => {
  res.setHeader('Cache-Control', 'private, no-store');
  next();
});
app.use('/api/v1', authenticateJWT);
app.use('/api/v1', protectMediaResponses);
app.use('/api/v1', contentSafety);
app.use('/api/v1', guardRestrictedMediaWrites);
app.use('/api/v1/moderation', moderationRoutes);

app.use('/api/v1', writeLimiter);

// ── Routes ──────────────────────────────────────────────────────────────────

app.use('/api/v1/auth', authRoutes);
// Booking allocation / Trip Pass / cancellation endpoints share the /trips prefix.
app.use('/api/v1/trips', tripBookingRoutes);
app.use('/api/v1/trips', tripRoutes);
app.use('/api/v1/guides', guideRoutes);
app.use('/api/v1/safety', safetyRoutes);
app.use('/api/v1/stories', storyRoutes);
app.use('/api/v1/notifications', notificationRoutes);
app.use('/api/v1/destinations', destinationRoutes);
app.use('/api/v1/weather', weatherRoutes);
app.use('/api/v1/alerts', alertRoutes);
app.use('/api/v1/map', mapRoutes);
app.use('/api/v1/interactions', interactionRoutes);
app.use('/api/v1/trip-payments', tripPaymentRoutes);
app.use('/api/v1/payouts', payoutRoutes);
app.use('/api/v1/chats', chatRoutes);
app.use('/api/v1/feed', feedRoutes);
app.use('/api/v1/consent', consentRoutes);
app.use('/api/v1/bookings', bookingRoutes);
app.use('/api/v1/media', mediaRoutes);

// Liveness — no dependencies. If the process is up, this returns 200.
app.get('/health', (req, res) => {
  // `commit` makes "is my push actually deployed?" answerable from outside:
  // Render sets RENDER_GIT_COMMIT on every deploy.
  res.status(200).json({
    ok: true,
    data: {
      status: 'ok',
      service: 'Yatrenzo Backend',
      commit: (process.env.RENDER_GIT_COMMIT ?? 'unknown').slice(0, 8),
      timestamp: new Date().toISOString(),
    },
  });
});

// Readiness — checks the dependencies the app needs to serve traffic
// (docs/REMEDIATION.md Phase 11). Returns 503 while the DB is unreachable
// so a load balancer stops routing to this instance.
// Share a short-lived dependency probe across health checks. One real DB
// query checks connectivity and migration state; failed probes retry sooner.
let readinessProbe: Promise<{ ready: boolean; privacy: { completedAt: Date | null; phase: string } | null }> | undefined;
let readinessCheckedAt = 0;
let readinessTtl = 0;
app.get('/ready', async (req, res) => {
  if (!readinessProbe || Date.now() - readinessCheckedAt >= readinessTtl) {
    readinessCheckedAt = Date.now();
    readinessTtl = 30_000;
    readinessProbe = prisma.privacyMaintenanceState
      .findUnique({ where: { id: 'private-chat-v1' }, select: { completedAt: true, phase: true } })
      .then(privacy => ({ ready: true, privacy }))
      .catch(() => { readinessTtl = 5_000; return { ready: false, privacy: null }; });
  }
  const { ready, privacy } = await readinessProbe;
  const checks = { database: ready ? 'ok' : 'fail' };
  res
    .status(ready ? 200 : 503)
    .json({
      ok: ready,
      data: {
        ready,
        checks,
        privacy: { legacyChatMediaRevoked: !!privacy?.completedAt, phase: privacy?.phase ?? 'PENDING' },
      },
    });
});

app.use('/api/v1', (req, res) => {
  res.status(404).json({ ok: false, error: { code: 'NOT_FOUND', message: 'Endpoint not found.' } });
});

app.use(errorHandler);

export default app;
