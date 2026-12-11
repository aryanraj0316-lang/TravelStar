import { randomUUID } from 'crypto';
import {
  PutObjectCommand,
  S3Client,
  ListObjectsV2Command,
  DeleteObjectsCommand,
  GetObjectCommand,
  DeleteObjectCommand,
  ListObjectVersionsCommand,
  GetBucketVersioningCommand,
} from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import { env } from '../config/env';

// User-media uploads (docs/REMEDIATION.md §8.2 — avatar upload). Per the
// 2026-08-27 decision on credential-dependent features: code the real path,
// read credentials from env, and throw a clear typed error at the point of
// use when they're not configured — never fake the upload or silently keep
// accepting files that go nowhere. This project has no real bucket
// provisioned yet, so `isObjectStorageConfigured()` will be false until an
// operator sets the five OBJECT_STORAGE_* vars; the route that calls this
// reports that honestly to the client instead of pretending to succeed.
//
// Talks to any S3-compatible provider (AWS S3, Cloudflare R2, MinIO,
// Backblaze B2) via the standard AWS SDK — OBJECT_STORAGE_ENDPOINT selects
// a non-AWS provider; omit it for real AWS S3.

const ALLOWED_CONTENT_TYPES: Record<string, string> = {
  'image/jpeg': 'jpg',
  'image/png': 'png',
  'image/webp': 'webp',
  // Guide reels (§8.17) are the one upload kind that's video, not a photo.
  'video/mp4': 'mp4',
  'video/quicktime': 'mov',
};

// TEMPORARY DIAGNOSTIC — remove before merging. Names exactly which
// required OBJECT_STORAGE_* vars are unset at runtime, since an operator
// looking at Render's dashboard can see the key *names* they typed but not
// whether the *values* actually saved and reached this process's env.
// OBJECT_STORAGE_ENDPOINT is deliberately excluded — it's optional (AWS S3
// itself doesn't need it; only non-AWS providers like R2/MinIO/B2 do).
export function getMissingObjectStorageVars(): string[] {
  const required: Record<string, string | undefined> = {
    OBJECT_STORAGE_BUCKET: env.OBJECT_STORAGE_BUCKET,
    OBJECT_STORAGE_REGION: env.OBJECT_STORAGE_REGION,
    OBJECT_STORAGE_ACCESS_KEY_ID: env.OBJECT_STORAGE_ACCESS_KEY_ID,
    OBJECT_STORAGE_SECRET_ACCESS_KEY: env.OBJECT_STORAGE_SECRET_ACCESS_KEY,
    OBJECT_STORAGE_PUBLIC_URL_BASE: env.OBJECT_STORAGE_PUBLIC_URL_BASE,
  };
  return Object.entries(required)
    .filter(([, value]) => !value)
    .map(([name]) => name);
}

export function isObjectStorageConfigured(): boolean {
  return getMissingObjectStorageVars().length === 0;
}

export class ObjectStorageNotConfiguredError extends Error {
  constructor() {
    super('Object storage is not configured on this server.');
    this.name = 'ObjectStorageNotConfiguredError';
  }
}

export class UnsupportedContentTypeError extends Error {
  constructor(contentType: string) {
    super(`Unsupported content type: ${contentType}`);
    this.name = 'UnsupportedContentTypeError';
  }
}

let client: S3Client | null = null;
function getClient(): S3Client {
  if (client) return client;
  client = new S3Client({
    region: env.OBJECT_STORAGE_REGION!,
    // Path-style addressing is what every non-AWS S3-compatible provider
    // (R2, MinIO, B2) expects; real AWS S3 accepts it too.
    forcePathStyle: !!env.OBJECT_STORAGE_ENDPOINT,
    credentials: {
      accessKeyId: env.OBJECT_STORAGE_ACCESS_KEY_ID!,
      secretAccessKey: env.OBJECT_STORAGE_SECRET_ACCESS_KEY!,
    },
    // `exactOptionalPropertyTypes` rejects `endpoint: undefined` — only
    // include the key at all when a non-AWS endpoint was actually given.
    ...(env.OBJECT_STORAGE_ENDPOINT ? { endpoint: env.OBJECT_STORAGE_ENDPOINT } : {}),
  });
  return client;
}

const PRESIGNED_URL_TTL_SECONDS = 5 * 60;

// R2 has no object versioning API. Its object-scoped tokens can report
// AccessDenied for GetBucketVersioning rather than NotImplemented. Detect
// the provider by its official endpoint; never ignore permission failures
// for S3 or arbitrary S3-compatible endpoints.
function isUnversionedR2(): boolean {
  try {
    const endpoint = new URL(env.OBJECT_STORAGE_ENDPOINT ?? '');
    return endpoint.protocol === 'https:' &&
      /^[a-f0-9]{32}(?:\.(?:eu|fedramp))?\.r2\.cloudflarestorage\.com$/i.test(endpoint.hostname);
  } catch {
    return false;
  }
}

async function bucketHasVersioning(): Promise<boolean> {
  if (isUnversionedR2()) return false;
  try {
    const result = await getClient().send(new GetBucketVersioningCommand({ Bucket: env.OBJECT_STORAGE_BUCKET! }));
    return !!result.Status;
  } catch (e) {
    const name = (e as { name?: string }).name;
    if (name === 'NotImplemented' || name === 'NotSupported') return false;
    throw e;
  }
}

function mediaDestination(keyPrefix: string, ownerId: string, contentType: string) {
  if (!isObjectStorageConfigured()) throw new ObjectStorageNotConfiguredError();
  const ext = ALLOWED_CONTENT_TYPES[contentType];
  if (!ext) throw new UnsupportedContentTypeError(contentType);
  const key = `${keyPrefix}/${ownerId}/${randomUUID()}.${ext}`;
  const publicUrl = `${env.OBJECT_STORAGE_PUBLIC_URL_BASE!.replace(/\/$/, '')}/${key}`;
  return { key, publicUrl };
}

/**
 * Returns a short-lived presigned PUT URL the client uploads directly to
 * on native clients, plus the public URL it will be readable at
 * afterwards. Throws ObjectStorageNotConfiguredError if the five
 * OBJECT_STORAGE_* vars aren't set, or UnsupportedContentTypeError for
 * anything that isn't a plain image.
 *
 * `keyPrefix` namespaces the upload by what it's for (`avatars`,
 * `trip-covers`, …) and `ownerId` scopes it to whoever's uploading — not
 * necessarily the eventual owner of the *entity* the photo is for, since a
 * trip cover is picked before the trip exists and so can't be keyed by a
 * trip id yet.
 */
async function createUploadUrl(
  keyPrefix: string,
  ownerId: string,
  contentType: string,
): Promise<{ uploadUrl: string; publicUrl: string }> {
  // A fresh random key per upload (not a fixed path) so an old cached copy
  // of a previous photo can't be resurrected by re-signing the same URL,
  // and so a race between two uploads from the same account can't corrupt
  // one file.
  const { key, publicUrl } = mediaDestination(keyPrefix, ownerId, contentType);

  const command = new PutObjectCommand({
    Bucket: env.OBJECT_STORAGE_BUCKET!,
    Key: key,
    ContentType: contentType,
  });
  const uploadUrl = await getSignedUrl(getClient(), command, { expiresIn: PRESIGNED_URL_TTL_SECONDS });
  return { uploadUrl, publicUrl };
}

export function createAvatarUploadUrl(userId: string, contentType: string) {
  return createUploadUrl('avatars', userId, contentType);
}

// docs/REMEDIATION.md §8.4 — create.tsx's custom-cover-image picker had the
// exact same bug as the avatar picker (§8.2): it set the picked asset's
// local file://(/blob:/data: on web) URI directly as `coverImage`, which is
// only ever reachable on the organizer's own device. Every other trip
// list/detail screen rendering that trip for anyone else would try to load
// that same local path and fail. Keyed by the *uploader's* id, not a trip
// id, because the trip doesn't exist yet when the cover is picked.
export function createTripCoverUploadUrl(uploaderId: string, contentType: string) {
  return createUploadUrl('trip-covers', uploaderId, contentType);
}

// docs/REMEDIATION.md §8.17 — travel-guide.tsx's "Upload Stories & Reels"
// tab had a "Simulated media selection gallery" (its own comment's words)
// of 5 hardcoded stock Unsplash photos in place of a real picker, and the
// one real picker it did have (video, for reels) never uploaded the picked
// file — it set the local uri directly as videoUrl, same class of bug as
// §8.2/§8.4. Covers a guide's story cover photo, reel video, and reel
// thumbnail — all keyed by the uploading user, same as trip covers.
export function createGuideMediaUploadUrl(uploaderId: string, contentType: string) {
  return createUploadUrl('guide-media', uploaderId, contentType);
}

// docs/REMEDIATION.md §8.7 — chat.tsx's photo attachment set the picker's
// local file://(/blob:/data: on web) URI straight onto the outgoing
// message's mediaUrl, so a photo "sent" to a group was only ever visible on
// the sender's own device; every other member's client tried to load a path
// that does not exist for them. Same class of bug as §8.2/§8.4/§8.17, and
// the last remaining instance of it. Keyed by the uploading user rather than
// the room, so leaving a room cannot orphan the key's ownership.
// Chat attachments must never use the public-media bucket for new uploads.

export function createStoryMediaUploadUrl(uploaderId: string, contentType: string) {
  return createUploadUrl('stories', uploaderId, contentType);
}

/** Read through the authorization gateway, never redirect to a public URL. */
export async function readManagedMedia(key: string, range?: string) {
  if (!isObjectStorageConfigured()) throw new ObjectStorageNotConfiguredError();
  if (!/^(avatars|trip-covers|guide-media|stories)\/[a-zA-Z0-9-]+\/[a-zA-Z0-9.-]+$/.test(key)) throw new Error('Invalid media key');
  return getClient().send(new GetObjectCommand({
    Bucket: env.OBJECT_STORAGE_BUCKET!, Key: key,
    ...(range ? { Range: range } : {}),
  }));
}

// The direct-upload API uses durable storage when available too. Keeping
// production files on a container's ephemeral disk loses them on redeploy.
export async function storeStoryMedia(uploaderId: string, bytes: Buffer, contentType: string) {
  const { key, publicUrl } = mediaDestination('stories', uploaderId, contentType);
  await getClient().send(new PutObjectCommand({
    Bucket: env.OBJECT_STORAGE_BUCKET!, Key: key, ContentType: contentType, Body: bytes,
  }));
  return { publicUrl };
}

export function isOwnedMediaKey(ownerId: string, key: string, contentType: string): boolean {
  const match = key.match(/^(avatars|trip-covers|guide-media|stories)\/([a-zA-Z0-9-]+)\/[0-9a-f-]{36}\.([a-z]+)$/i);
  return !!match && match[2] === ownerId && match[3] === ALLOWED_CONTENT_TYPES[contentType];
}

// Browser uploads are authenticated by the API and restricted to the same
// owned keys generated by the presigned-URL endpoints. No external URL is
// fetched, and private chat media can never enter this public bucket.
export async function storeOwnedMedia(ownerId: string, key: string, bytes: Buffer, contentType: string) {
  if (!isOwnedMediaKey(ownerId, key, contentType)) throw new Error('Invalid media destination');
  if (!isObjectStorageConfigured()) throw new ObjectStorageNotConfiguredError();
  await getClient().send(new PutObjectCommand({
    Bucket: env.OBJECT_STORAGE_BUCKET!, Key: key, ContentType: contentType, Body: bytes,
  }));
  return { publicUrl: `${env.OBJECT_STORAGE_PUBLIC_URL_BASE!.replace(/\/$/, '')}/${key}` };
}

const USER_MEDIA_PREFIXES = ['avatars', 'trip-covers', 'guide-media', 'chat-media', 'stories'];
export async function eraseUserObjects(userId: string): Promise<void> {
  if (!isObjectStorageConfigured()) throw new ObjectStorageNotConfiguredError();
  if (!/^[a-zA-Z0-9-]+$/.test(userId)) throw new Error('Invalid media owner');
  for (const namespace of USER_MEDIA_PREFIXES) {
    await eraseMediaPrefix(`${namespace}/${userId}/`);
  }
}

export async function eraseLegacyChatNamespace(): Promise<void> {
  if (!isObjectStorageConfigured()) throw new ObjectStorageNotConfiguredError();
  await eraseMediaPrefix('chat-media/');
}

async function eraseMediaPrefix(prefix: string) {
  let cursor: string | undefined;
  do {
    const page = await getClient().send(
      new ListObjectsV2Command({
        Bucket: env.OBJECT_STORAGE_BUCKET!,
        Prefix: prefix,
        ...(cursor ? { ContinuationToken: cursor } : {}),
      }),
    );
    const objects = (page.Contents ?? []).flatMap((o) => (o.Key ? [{ Key: o.Key }] : []));
    if (objects.length) {
      const result = await getClient().send(
        new DeleteObjectsCommand({ Bucket: env.OBJECT_STORAGE_BUCKET!, Delete: { Objects: objects } }),
      );
      if (result.Errors?.length) throw new Error('Object erasure incomplete');
    }
    cursor = page.IsTruncated ? page.NextContinuationToken : undefined;
    if (page.IsTruncated && !cursor) throw new Error('Object listing incomplete');
  } while (cursor);
  // A delete marker alone leaves historical bytes reachable by version ID.
  await eraseObjectVersions(prefix);
}

async function eraseObjectVersions(prefix: string, exact = false) {
  if (!await bucketHasVersioning()) return;
  let keyMarker: string | undefined;
  let versionMarker: string | undefined;
  do {
    const page = await getClient().send(
      new ListObjectVersionsCommand({
        Bucket: env.OBJECT_STORAGE_BUCKET!,
        Prefix: prefix,
        ...(keyMarker ? { KeyMarker: keyMarker } : {}),
        ...(versionMarker ? { VersionIdMarker: versionMarker } : {}),
      }),
    );
    const objects = [...(page.Versions ?? []), ...(page.DeleteMarkers ?? [])].flatMap((v) =>
      v.Key && v.VersionId && (!exact || v.Key === prefix) ? [{ Key: v.Key, VersionId: v.VersionId }] : [],
    );
    for (let i = 0; i < objects.length; i += 1000) {
      const result = await getClient().send(
        new DeleteObjectsCommand({
          Bucket: env.OBJECT_STORAGE_BUCKET!,
          Delete: { Objects: objects.slice(i, i + 1000) },
        }),
      );
      if (result.Errors?.length) throw new Error('Version erasure incomplete');
    }
    keyMarker = page.IsTruncated ? page.NextKeyMarker : undefined;
    versionMarker = page.IsTruncated ? page.NextVersionIdMarker : undefined;
    if (page.IsTruncated && !keyMarker) throw new Error('Version listing incomplete');
  } while (keyMarker);
}

// Only fetch keys from OUR configured bucket, never arbitrary message URLs.
export function legacyChatKey(url: string): string | null {
  const base = env.OBJECT_STORAGE_PUBLIC_URL_BASE?.replace(/\/$/, '');
  if (!base || !url.startsWith(`${base}/chat-media/`)) return null;
  const key = url.slice(base.length + 1);
  return /^chat-media\/[a-zA-Z0-9-]+\/[a-zA-Z0-9.-]+$/.test(key) ? key : null;
}
export function legacyChatPublicUrl(key: string): string {
  if (!env.OBJECT_STORAGE_PUBLIC_URL_BASE) throw new ObjectStorageNotConfiguredError();
  return `${env.OBJECT_STORAGE_PUBLIC_URL_BASE.replace(/\/$/, '')}/${key}`;
}
export async function readLegacyChatObject(key: string) {
  if (!isObjectStorageConfigured()) throw new ObjectStorageNotConfiguredError();
  const obj = await getClient().send(new GetObjectCommand({ Bucket: env.OBJECT_STORAGE_BUCKET!, Key: key }));
  if (!obj.Body || !obj.ContentLength || obj.ContentLength > 5 * 1024 * 1024)
    throw new Error('Invalid legacy chat image');
  const bytes = Buffer.from(await obj.Body.transformToByteArray());
  return { bytes, contentType: obj.ContentType ?? 'image/jpeg' };
}
export async function eraseLegacyChatObject(key: string) {
  if (!isObjectStorageConfigured()) throw new ObjectStorageNotConfiguredError();
  await getClient().send(new DeleteObjectCommand({ Bucket: env.OBJECT_STORAGE_BUCKET!, Key: key }));
  await eraseObjectVersions(key, true);
  const response = await fetch(legacyChatPublicUrl(key), {
    method: 'GET',
    headers: { Range: 'bytes=0-0' },
    redirect: 'error',
    signal: AbortSignal.timeout(10_000),
  });
  await response.body?.cancel();
  if (response.status !== 403 && response.status !== 404) {
    throw new Error('Legacy chat URL is still reachable or cannot yet be verified.');
  }
}

export async function eraseGuideMediaObject(key: string) {
  if (!/^guide-media\/[a-zA-Z0-9-]+\/[a-zA-Z0-9.-]+$/.test(key)) throw new Error('Invalid guide media key');
  if (!isObjectStorageConfigured()) throw new ObjectStorageNotConfiguredError();
  await getClient().send(new DeleteObjectCommand({ Bucket: env.OBJECT_STORAGE_BUCKET!, Key: key }));
  await eraseObjectVersions(key, true);
}

/** Inventory before deletion, so a restart cannot lose cached public URLs. */
export async function* listLegacyChatObjects(): AsyncGenerator<string[]> {
  if (!isObjectStorageConfigured()) throw new ObjectStorageNotConfiguredError();
  const checked = (keys: (string | undefined)[]) =>
    [...new Set(keys.filter((key): key is string => !!key))].map((key) => {
      if (!/^chat-media\/[a-zA-Z0-9-]+\/[a-zA-Z0-9-]+\.[a-zA-Z0-9]+$/.test(key))
        throw new Error('Unexpected legacy chat object key requires review.');
      return key;
    });
  let cursor: string | undefined;
  do {
    const page = await getClient().send(
      new ListObjectsV2Command({
        Bucket: env.OBJECT_STORAGE_BUCKET!,
        Prefix: 'chat-media/',
        ...(cursor ? { ContinuationToken: cursor } : {}),
      }),
    );
    yield checked((page.Contents ?? []).map((o) => o.Key));
    cursor = page.IsTruncated ? page.NextContinuationToken : undefined;
    if (page.IsTruncated && !cursor) throw new Error('Legacy chat inventory incomplete.');
  } while (cursor);
  if (!await bucketHasVersioning()) return;
  let keyMarker: string | undefined;
  let versionMarker: string | undefined;
  do {
    const page = await getClient().send(
      new ListObjectVersionsCommand({
        Bucket: env.OBJECT_STORAGE_BUCKET!,
        Prefix: 'chat-media/',
        ...(keyMarker ? { KeyMarker: keyMarker } : {}),
        ...(versionMarker ? { VersionIdMarker: versionMarker } : {}),
      }),
    );
    yield checked([...(page.Versions ?? []), ...(page.DeleteMarkers ?? [])].map((o) => o.Key));
    keyMarker = page.IsTruncated ? page.NextKeyMarker : undefined;
    versionMarker = page.IsTruncated ? page.NextVersionIdMarker : undefined;
    if (page.IsTruncated && !keyMarker) throw new Error('Legacy chat version inventory incomplete.');
  } while (keyMarker);
}
