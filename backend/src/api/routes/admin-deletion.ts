import { Router } from 'express';
import rateLimit from 'express-rate-limit';
import { z } from 'zod';
import prisma from '../../services/db';
import { env } from '../../config/env';
import { verifyPassword } from '../../services/password';
import { requireUserId } from '../../lib/auth-context';
import { ApiError } from '../../lib/http';
import {
  DELETABLE_TYPES,
  deletionPreview,
  deletionTicket,
  readDeletionTicket,
  deleteReviewedEntity,
} from '../../services/admin-deletion';
import { invalidateTrendingDestinations } from './destinations';
import { removeUserLocation } from '../../lib/presence-store';
import { runMediaErasureJobs } from '../../services/privacy-maintenance';
import { applyLifecycle, lifecyclePreview } from '../../services/admin-lifecycle';

const router = Router();
router.use((req, res, next) => {
  res.set('Cache-Control', 'no-store');
  if (!req.user?.portalAdmin)
    return res.status(403).json({
      ok: false,
      error: { code: 'FORBIDDEN', message: 'Sign in through the separate owner admin portal to delete records.' },
    });
  next();
});
router.use(rateLimit({ windowMs: 15 * 60_000, max: 30, standardHeaders: true, legacyHeaders: false }));
const params = z.object({ entityType: z.enum(DELETABLE_TYPES), entityId: z.string().uuid() });
router.post('/:entityType/:entityId/preview', async (req, res) => {
  const input = params.parse(req.params);
  const preview = await prisma.$transaction((tx) => deletionPreview(tx, input.entityType, input.entityId), {
    isolationLevel: 'Serializable',
  });
  const data = {
    entityType: preview.entityType,
    entityId: preview.entityId,
    title: preview.title,
    blockers: preview.blockers,
    impact: preview.impact,
    canDelete: preview.canDelete,
    confirmation: preview.confirmation,
  };
  return res.json({
    ok: true,
    data: { ...data, ticket: preview.canDelete ? deletionTicket(preview, req.headers.authorization ?? '') : null },
  });
});
const confirmation = z
  .object({
    ticket: z.string().min(1).max(4096),
    confirmation: z.string().max(100),
    password: z.string().min(1).max(200),
  })
  .strict();
const lifecycleParams = z.object({ entityType: z.enum(['USER', 'TRIP', 'GUIDE']), entityId: z.string().uuid() });
router.post('/lifecycle/:entityType/:entityId/preview', async (req, res) => {
  const input = lifecycleParams.parse(req.params);
  const preview = await prisma.$transaction((tx) => lifecyclePreview(tx, input.entityType, input.entityId), {
    isolationLevel: 'Serializable',
  });
  return res.json({
    ok: true,
    data: {
      ...preview,
      fingerprint: undefined,
      ticket: preview.canDelete ? deletionTicket(preview, req.headers.authorization ?? '') : null,
    },
  });
});
router.post(
  '/lifecycle/:entityType/:entityId/confirm',
  rateLimit({ windowMs: 15 * 60_000, max: 8, standardHeaders: true, legacyHeaders: false }),
  async (req, res) => {
    const input = lifecycleParams.parse(req.params);
    const body = confirmation.parse(req.body);
    const ticket = readDeletionTicket(body.ticket, req.headers.authorization ?? '', input.entityType, input.entityId);
    if (!ticket.fingerprint.startsWith('lifecycle:')) throw new ApiError(409, 'CONFLICT', 'Review this action again.');
    if (!env.ADMIN_PORTAL_PASSWORD_HASH || !(await verifyPassword(env.ADMIN_PORTAL_PASSWORD_HASH, body.password)))
      throw new ApiError(401, 'INVALID_CREDENTIALS', 'Incorrect admin password.');
    const result = await prisma.$transaction(
      async (tx) => {
        const current = await lifecyclePreview(tx, input.entityType, input.entityId);
        if (body.confirmation !== current.confirmation)
          throw new ApiError(400, 'VALIDATION_FAILED', 'Type the exact confirmation phrase.');
        return applyLifecycle(tx, input.entityType, input.entityId, ticket.fingerprint, requireUserId(req));
      },
      { isolationLevel: 'ReadCommitted', timeout: 30_000 },
    );
    if (input.entityType === 'USER') {
      void req.app.get('socketio')?.in(input.entityId).disconnectSockets(true);
      void removeUserLocation(input.entityId).catch(() => undefined);
    }
    return res.json({ ok: true, data: { deleted: true, ...result } });
  },
);
router.post(
  '/:entityType/:entityId/confirm',
  rateLimit({ windowMs: 15 * 60_000, max: 8, standardHeaders: true, legacyHeaders: false }),
  async (req, res) => {
    const input = params.parse(req.params);
    const body = confirmation.parse(req.body);
    if (body.confirmation !== `DELETE ${input.entityId}`)
      throw new ApiError(400, 'VALIDATION_FAILED', 'Type the exact deletion confirmation shown in the review.');
    const ticket = readDeletionTicket(body.ticket, req.headers.authorization ?? '', input.entityType, input.entityId);
    if (!env.ADMIN_PORTAL_PASSWORD_HASH || !(await verifyPassword(env.ADMIN_PORTAL_PASSWORD_HASH, body.password)))
      throw new ApiError(401, 'INVALID_CREDENTIALS', 'Incorrect admin password.');
    try {
      await prisma.$transaction(
        (tx) =>
          deleteReviewedEntity(
            tx,
            input.entityType,
            input.entityId,
            ticket.fingerprint,
            ticket.jti,
            requireUserId(req),
          ),
        { isolationLevel: 'ReadCommitted', timeout: 30_000 },
      );
    } catch (error) {
      const code = (error as { code?: string }).code;
      if (code === 'P2034' || code === 'P2003')
        throw new ApiError(
          409,
          'CONFLICT',
          'Related records changed or still depend on this record. Review it again; nothing was deleted.',
        );
      throw error;
    }
    if (input.entityType === 'DESTINATION') await invalidateTrendingDestinations();
    if (input.entityType === 'GUIDE') {
      const io = req.app.get('socketio');
      io?.emit('demoVisibilityChanged');
      io?.emit('guideListingsChanged');
    }
    if (input.entityType === 'USER') {
      void req.app.get('socketio')?.in(input.entityId).disconnectSockets(true);
      void removeUserLocation(input.entityId).catch(() => undefined);
      void runMediaErasureJobs().catch(() => undefined);
    }
    return res.json({ ok: true, data: { deleted: true } });
  },
);
export default router;
