import 'dotenv/config';
import { startPrivacyMaintenance, stopPrivacyMaintenance } from './services/privacy-maintenance';
import http from 'http';
import app from './app';
import prisma from './services/db';
import { logger } from './lib/logger';
import { env } from './config/env';
import { createSocketServer } from './socket-server';
import { initObservability, captureException, flushObservability } from './lib/observability';
import { closeCache } from './lib/cache';
import { closePresenceStore } from './lib/presence-store';
import { closeLoginAttemptStore } from './services/login-attempts';
import { startRetentionScheduler, stopRetentionScheduler } from './lib/data-retention';
import { startHazardFeedScheduler, stopHazardFeedScheduler } from './lib/hazard-feed';
import { startDestinationTrendsScheduler, stopDestinationTrendsScheduler } from './lib/destination-trends';
import { seedReferenceDataIfEmpty } from './lib/seed-reference-data';
import { applyPendingMigrations } from './lib/auto-migrate';
import { assertDemoMediaPrivate } from './services/media-access';
import { DEMO_ENTITY_TYPES, type DemoEntityType } from './services/demo-visibility';

initObservability();

const server = http.createServer(app);
const io = createSocketServer(server);

app.set('socketio', io);

// The database schema must match this build before any request is served
// (src/lib/auto-migrate.ts) — listening only after pending migrations are
// applied. A failed migration must leave the old deployment serving traffic.
void applyPendingMigrations().then(async migrated => {
  if (!migrated) {
    logger.error('[startup] Refusing traffic because database migrations failed');
    process.exit(1);
  }
  // Refuse to expose an existing restricted asset through a public origin.
  const restrictions = await prisma.demoEntity.findMany({ select: { entityType: true, entityId: true } });
  for (const restriction of restrictions) {
    if (!(DEMO_ENTITY_TYPES as readonly string[]).includes(restriction.entityType)) throw new Error('Unknown Demo Mode restriction');
    await assertDemoMediaPrivate(restriction.entityType as DemoEntityType, restriction.entityId);
  }
  startPrivacyMaintenance();
  server.listen(env.PORT, () => {
    logger.info(`Yatrenzo server is running on port ${env.PORT}`);
  });
}).catch(err => {
  logger.error('[startup] Database migration check failed', err);
  process.exit(1);
});

startRetentionScheduler();
startHazardFeedScheduler();
startDestinationTrendsScheduler();

// Self-heal a freshly provisioned or wiped database: only inserts when
// Destination is genuinely empty, so this is a no-op on every normal boot.
// Non-fatal — a seeding failure should never crash a server that would
// otherwise run fine (docs/REMEDIATION.md §4.9).
seedReferenceDataIfEmpty(prisma).catch((e) => logger.warn('[seed-reference-data] Startup seeding failed:', e));

// ── Graceful shutdown (docs/REMEDIATION.md Phase 11) ────────────────
// SIGTERM (orchestrator stop) / SIGINT (Ctrl-C): stop accepting new
// connections, close sockets, disconnect Prisma, flush error reporting,
// then exit. A hard timeout guards against a hung drain.
let shuttingDown = false;

async function shutdown(signal: string): Promise<void> {
  if (shuttingDown) return;
  shuttingDown = true;
  logger.info(`[shutdown] received ${signal}, draining…`);
  stopRetentionScheduler();
  stopPrivacyMaintenance();
  stopHazardFeedScheduler();
  stopDestinationTrendsScheduler();

  const hardExit = setTimeout(() => {
    logger.error('[shutdown] drain timed out, forcing exit');
    process.exit(1);
  }, 15_000);
  hardExit.unref();

  try {
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
    });
    await new Promise<void>((resolve) => {
      void io.close(() => resolve());
    });
    await prisma.$disconnect();
    await closeCache();
    await closePresenceStore();
    closeLoginAttemptStore();
    await flushObservability();
    logger.info('[shutdown] clean exit');
    clearTimeout(hardExit);
    process.exit(0);
  } catch (e) {
    logger.error('[shutdown] error during drain', e);
    process.exit(1);
  }
}

process.on('SIGTERM', () => void shutdown('SIGTERM'));
process.on('SIGINT', () => void shutdown('SIGINT'));

process.on('unhandledRejection', (reason) => {
  logger.error('[process] unhandledRejection', reason);
  captureException(reason);
});

process.on('uncaughtException', (err) => {
  logger.error('[process] uncaughtException', err);
  captureException(err);
  // An uncaught exception leaves the process in an undefined state — let
  // the supervisor restart it rather than limping on.
  void shutdown('uncaughtException');
});
