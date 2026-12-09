import { raw, Router } from 'express';
import { z } from 'zod';
import { requireUserId } from '../../lib/auth-context';
import { ApiError } from '../../lib/http';
import { isOwnedMediaKey, ObjectStorageNotConfiguredError, storeOwnedMedia } from '../../lib/object-storage';
import { readManagedMedia } from '../../lib/object-storage';
import { canReadMedia, managedMediaSource, readMediaTicket } from '../../services/media-access';
import path from 'path';
import { pipeline } from 'stream/promises';
import { Readable } from 'stream';
import { portalAdminConfigured, portalMediaVersion } from '../../services/admin-portal-session';

const router = Router();
const MAX_BYTES = 20 * 1024 * 1024;
const schema = z.object({
  objectKey: z.string().max(256),
  contentType: z.enum(['image/jpeg', 'image/png', 'image/webp', 'video/mp4', 'video/quicktime']),
});
let activeUploads = 0;

router.get('/read', async (req, res) => {
  res.set({ 'Cache-Control': 'private, no-store', 'Referrer-Policy': 'no-referrer', 'X-Content-Type-Options': 'nosniff' });
  const ticket = typeof req.query.ticket === 'string' && req.query.ticket.length < 6000 ? readMediaTicket(req.query.ticket) : null;
  if (ticket?.portal && (!portalAdminConfigured() || ticket.portalVersion !== portalMediaVersion())) return res.sendStatus(404);
  if (!ticket || !(await canReadMedia(ticket.source, ticket.viewer, ticket.portal))) return res.sendStatus(404);
  const asset = managedMediaSource(ticket.source)!;
  if (asset.local) return res.sendFile(asset.key, { root: path.join(process.cwd(), 'uploads') });
  const range = req.get('range');
  if (range && !/^bytes=\d+-\d*$/.test(range)) return res.sendStatus(416);
  try {
    const object = await readManagedMedia(asset.key, range);
    if (!object.Body || !(object.Body instanceof Readable)) return res.sendStatus(404);
    res.type(object.ContentType ?? 'application/octet-stream');
    if (object.ContentLength !== undefined) res.set('Content-Length', String(object.ContentLength));
    res.set('Accept-Ranges', 'bytes');
    if (object.ContentRange) { res.status(206); res.set('Content-Range', object.ContentRange); }
    await pipeline(object.Body, res);
    return;
  } catch (error) {
    if (res.headersSent) { res.destroy(); return; }
    const code = (error as { $metadata?: { httpStatusCode?: number } }).$metadata?.httpStatusCode;
    return res.sendStatus(code === 416 ? 416 : 404);
  }
});

router.put('/upload', (req, res, next) => {
  const input = schema.parse({ objectKey: req.query.objectKey, contentType: req.get('content-type')?.split(';')[0] });
  const ownerId = requireUserId(req);
  if (!isOwnedMediaKey(ownerId, input.objectKey, input.contentType)) {
    throw new ApiError(403, 'FORBIDDEN', 'This upload destination is unavailable.');
  }
  // Limit in-flight file buffers on the small backend instance. Authenticate
  // and validate the destination before reading up to 20 MB into memory.
  if (activeUploads >= 2) throw new ApiError(429, 'RATE_LIMITED', 'Uploads are busy. Please try again shortly.');
  activeUploads++;
  let released = false;
  const release = () => { if (!released) { released = true; activeUploads--; } };
  res.once('finish', release);
  res.once('close', release);
  res.locals.upload = input;
  next();
}, raw({ type: () => true, limit: MAX_BYTES }), async (req, res) => {
  const input = res.locals.upload as z.infer<typeof schema>;
  const bytes: unknown = req.body;
  if (!Buffer.isBuffer(bytes) || !bytes.length) {
    throw new ApiError(400, 'VALIDATION_FAILED', 'Choose a file under 20 MB.');
  }
  try {
    const result = await storeOwnedMedia(requireUserId(req), input.objectKey, bytes, input.contentType);
    res.status(200).json({ ok: true, data: result });
  } catch (error) {
    if (error instanceof ObjectStorageNotConfiguredError) {
      throw new ApiError(503, 'STORAGE_UNAVAILABLE', 'Media storage is not configured.');
    }
    throw error;
  }
});

export default router;
