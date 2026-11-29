import { raw, Router } from 'express';
import { z } from 'zod';
import { requireUserId } from '../../lib/auth-context';
import { ApiError } from '../../lib/http';
import { isOwnedMediaKey, ObjectStorageNotConfiguredError, storeOwnedMedia } from '../../lib/object-storage';

const router = Router();
const MAX_BYTES = 20 * 1024 * 1024;
const schema = z.object({
  objectKey: z.string().max(256),
  contentType: z.enum(['image/jpeg', 'image/png', 'image/webp', 'video/mp4', 'video/quicktime']),
});
let activeUploads = 0;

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
