import jwt from 'jsonwebtoken';
import type { Prisma } from '@prisma/client';
import type { RequestHandler } from 'express';
import prisma from './db';
import { env } from '../config/env';
import { canAccessDemoComponent, canAccessDemoEntity, type DemoEntityType, type DEMO_COMPONENTS } from './demo-visibility';
import { blockedBetween, safetySets } from './content-safety';
import { portalMediaVersion } from './admin-portal-session';

const audience = 'yatrenzo-media-read';
const namespaces = /^(avatars|trip-covers|guide-media|stories)\/[a-zA-Z0-9-]+\/[a-zA-Z0-9.-]+$/;
export function managedMediaSource(value: string): { key: string; local: boolean } | null {
  try {
    const url = new URL(value);
    if (!['http:', 'https:'].includes(url.protocol)) return null;
    if (url.search || url.hash) return null;
    const base = env.OBJECT_STORAGE_PUBLIC_URL_BASE?.replace(/\/$/, '');
    if (base && value.startsWith(base + '/')) {
      const key = value.slice(base.length + 1);
      return namespaces.test(key) ? { key, local: false } : null;
    }
    const filename = url.pathname.match(/^\/uploads\/(story-[a-zA-Z0-9.-]+)$/)?.[1];
    return filename ? { key: filename, local: true } : null;
  } catch { return null; }
}

type MediaClaims = { source: string; viewer: string | null; portal: boolean; portalVersion?: string };
export function issueMediaTicket(source: string, viewer: string | null, portal = false, portalSession?: string): string {
  const session = portalSession ? jwt.decode(portalSession) : null;
  const sessionExpiry = session && typeof session === 'object' && typeof session.exp === 'number' ? session.exp : 0;
  const expiresIn = portal ? Math.max(0, Math.min(900, sessionExpiry - Math.floor(Date.now() / 1000))) : 900;
  return jwt.sign({ source, viewer, portal, ...(portal ? { portalVersion: portalMediaVersion() } : {}) }, env.JWT_SECRET, { algorithm: 'HS256', audience, expiresIn });
}
export function readMediaTicket(ticket: string): MediaClaims | null {
  try {
    const value = jwt.verify(ticket, env.JWT_SECRET, { algorithms: ['HS256'], audience });
    if (typeof value !== 'object' || typeof value.source !== 'string' ||
        !(value.viewer === null || typeof value.viewer === 'string') || typeof value.portal !== 'boolean') return null;
    return value as MediaClaims;
  } catch { return null; }
}

// Keep durable database URLs unchanged. Only display responses receive scoped
// read tickets; upload destinations must remain stable for subsequent writes.
export const protectMediaResponses: RequestHandler = (req, res, next) => {
  const original = res.json.bind(res);
  res.json = (body: unknown) => {
    const base = (env.MEDIA_PUBLIC_BASE_URL ?? `${req.protocol}://${req.get('host')}`).replace(/\/$/, '');
    const encoded = JSON.stringify(body, (key, value: unknown) => {
      if (key === 'publicUrl' || key === 'uploadUrl' || typeof value !== 'string' || !managedMediaSource(value)) return value;
      const ticket = issueMediaTicket(value, req.user?.id ?? null, req.user?.portalAdmin === true, req.user?.portalAdmin ? req.headers.authorization?.slice(7) : undefined);
      return `${base}/api/v1/media/read?ticket=${encodeURIComponent(ticket)}`;
    });
    if (!res.get('Cache-Control')) res.set('Cache-Control', 'private, no-store');
    return original(JSON.parse(encoded));
  };
  next();
};

// An editor may submit a displayed URL back unchanged. Never persist an
// expiring access ticket in place of the durable source URL.
export function canonicalMediaUrl(value: string): string {
  try {
    const url = new URL(value);
    if (url.pathname !== '/api/v1/media/read') return value;
    const claims = readMediaTicket(url.searchParams.get('ticket') ?? '');
    if (!claims || !managedMediaSource(claims.source)) throw new Error('Media link expired. Reload and try again.');
    return claims.source;
  } catch (error) {
    if (value.includes('/api/v1/media/read')) throw error;
    return value;
  }
}

type Component = (typeof DEMO_COMPONENTS)[number];
type Link = { type: DemoEntityType; id: string; owner?: string | null; component?: Component; private?: boolean };
export async function mediaLinks(source: string, db: Prisma.TransactionClient = prisma): Promise<Link[]> {
  const asset = managedMediaSource(source);
  const match = asset?.local ? { endsWith: `/uploads/${asset.key}` } : source;
  const [profiles, trips, stories, guides, reels, destinations] = await Promise.all([
    db.profile.findMany({ where: { OR: [{ avatarUrl: match }, { coverPhotoUrl: match }] }, select: { userId: true } }),
    db.trip.findMany({ where: { coverImage: match }, select: { id: true, creatorId: true, privacy: true } }),
    db.travelStory.findMany({ where: { OR: [{ mediaUrl: match }, { coverImg: match }] }, select: { id: true, userId: true } }),
    db.guideProfile.findMany({ where: { licensePhotoUrl: match }, select: { id: true, userId: true } }),
    db.guideReel.findMany({ where: { OR: [{ videoUrl: match }, { thumbnailUrl: match }] }, select: { guideProfileId: true, guide: { select: { userId: true, reviewOnly: true } } } }),
    db.destination.findMany({ where: { image: match }, select: { id: true } }),
  ]);
  return [
    ...profiles.map(p => ({ type: 'USER' as const, id: p.userId, owner: p.userId })),
    ...trips.map(t => ({ type: 'TRIP' as const, id: t.id, owner: t.creatorId, component: 'trip.publicListings' as const, private: t.privacy !== 'PUBLIC' })),
    ...stories.map(s => ({ type: 'STORY' as const, id: s.id, owner: s.userId, component: 'stories.publicFeed' as const })),
    ...guides.map(g => ({ type: 'GUIDE' as const, id: g.id, owner: g.userId, private: true })),
    ...reels.map(r => ({ type: 'GUIDE' as const, id: r.guideProfileId, owner: r.guide.userId, component: 'guide.publicListings' as const, private: r.guide.reviewOnly })),
    ...destinations.map(d => ({ type: 'DESTINATION' as const, id: d.id, component: 'home.trendingDestinations' as const })),
  ];
}

export async function canReadMedia(source: string, viewer: string | null, portal = false): Promise<boolean> {
  const asset = managedMediaSource(source);
  if (!asset) return false;
  const account = viewer && !portal ? await prisma.user.findUnique({ where: { id: viewer }, select: { role: true } }) : null;
  if (viewer && !portal && !account) return false;
  const administrator = portal || account?.role === 'ADMIN';
  const links = await mediaLinks(source);
  if (!links.length && asset.key.startsWith('guide-media/') &&
      await prisma.deletedGuideMedia.findUnique({ where: { source }, select: { source: true } })) return false;
  if (administrator) return true;
  // Unattached uploads are readable only to the uploading owner, never by
  // guessing a key. After association, every linked entity must be visible.
  if (!links.length) {
    return !!viewer && (asset.local ? asset.key.startsWith(`story-${viewer}-`) : asset.key.split('/')[1] === viewer);
  }
  const safety = await safetySets(viewer ?? undefined);
  for (const link of links) {
    if (!(await canAccessDemoEntity(link.type, link.id, viewer))) return false;
    if (link.component && !(await canAccessDemoComponent(link.component, viewer))) return false;
    if (link.owner) {
      if (!(await canAccessDemoEntity('USER', link.owner, viewer))) return false;
      if (safety.users.has(link.owner) || (viewer && await blockedBetween(viewer, link.owner))) return false;
    }
    if (safety.content.has(link.id)) return false;
    if (link.private && link.owner !== viewer) {
      if (link.type !== 'TRIP' || !viewer || !(await prisma.tripMember.findUnique({ where: { tripId_userId: { tripId: link.id, userId: viewer } }, select: { id: true } }))) return false;
    }
  }
  return true;
}

/** A restriction must never report success while its original file URL is
 * publicly readable. External hosts cannot be made private by this app.
 * Bucket/CDN permissions are verified, rather than trusting an env flag. */
export async function assertDemoMediaPrivate(entityType: DemoEntityType, entityId: string): Promise<void> {
  if (entityType === 'TRIP_BOOKING' || entityType === 'GUIDE_BOOKING') return;
  const [profiles, trips, stories, guides, reels, destinations] = await Promise.all([
    prisma.profile.findMany({ select: { userId: true, avatarUrl: true, coverPhotoUrl: true } }),
    prisma.trip.findMany({ select: { id: true, creatorId: true, coverImage: true } }),
    prisma.travelStory.findMany({ select: { id: true, userId: true, coverImg: true, mediaUrl: true } }),
    prisma.guideProfile.findMany({ select: { id: true, userId: true, licensePhotoUrl: true } }),
    prisma.guideReel.findMany({ select: { guideProfileId: true, videoUrl: true, thumbnailUrl: true, guide: { select: { userId: true } } } }),
    prisma.destination.findMany({ select: { id: true, image: true } }),
  ]);
  const candidates: { link: Link; urls: (string | null)[] }[] = [
    ...profiles.map(p => ({ link: { type: 'USER' as const, id: p.userId, owner: p.userId }, urls: [p.avatarUrl, p.coverPhotoUrl] })),
    ...trips.map(t => ({ link: { type: 'TRIP' as const, id: t.id, owner: t.creatorId, component: 'trip.publicListings' as const }, urls: [t.coverImage] })),
    ...stories.map(s => ({ link: { type: 'STORY' as const, id: s.id, owner: s.userId, component: 'stories.publicFeed' as const }, urls: [s.coverImg, s.mediaUrl] })),
    ...guides.map(g => ({ link: { type: 'GUIDE' as const, id: g.id, owner: g.userId, component: 'guide.publicListings' as const }, urls: [g.licensePhotoUrl] })),
    ...reels.map(r => ({ link: { type: 'GUIDE' as const, id: r.guideProfileId, owner: r.guide.userId, component: 'guide.publicListings' as const }, urls: [r.videoUrl, r.thumbnailUrl] })),
    ...destinations.map(d => ({ link: { type: 'DESTINATION' as const, id: d.id, component: 'home.trendingDestinations' as const }, urls: [d.image] })),
  ];
  const urls = new Set(candidates.filter(({ link }) =>
    (link.type === entityType && link.id === entityId) ||
    (entityType === 'USER' && link.owner === entityId) ||
    (entityType === 'APP_COMPONENT' && (link.component === entityId || (entityId === 'home.travelFeed' && ['STORY', 'GUIDE'].includes(link.type)))),
  ).flatMap(row => row.urls).filter((url): url is string => !!url));
  for (const url of urls) {
    await assertPrivateMediaSource(url);
  }
}

export async function assertPrivateMediaSource(url: string): Promise<void> {
  const source = managedMediaSource(url);
  if (!source) throw new Error('This record uses externally hosted media. Upload it to private Yatrenzo storage before enabling Demo Mode.');
  if (source.local) return;
  const response = await fetch(url, { headers: { Range: 'bytes=0-0' }, redirect: 'manual', signal: AbortSignal.timeout(5000) });
  await response.body?.cancel();
  if (response.status !== 403 && response.status !== 404) throw new Error('Media is still publicly reachable. Disable public bucket/CDN access and purge cached copies before enabling Demo Mode.');
}

/** Keep subsequent edits from attaching a new public URL to an already
 * restricted entity. Normal access and field validation still run in routes. */
export const guardRestrictedMediaWrites: RequestHandler = async (req, res, next) => {
  if (!['POST', 'PUT', 'PATCH'].includes(req.method) || !req.body || typeof req.body !== 'object') return next();
  const urls: string[] = [];
  const visit = (value: unknown, key = '') => {
    if (typeof value === 'string' && /image|avatar|cover|video|thumbnail|photo|mediaUrl/i.test(key) && /^https?:\/\//.test(value)) urls.push(canonicalMediaUrl(value));
    else if (value && typeof value === 'object') for (const [name, entry] of Object.entries(value)) visit(entry, name);
  };
  try { visit(req.body); } catch { return res.status(400).json({ ok: false, error: { code: 'INVALID_MEDIA', message: 'Media link expired. Reload and try again.' } }); }
  if (!urls.length) return next();
  const ids = req.path.match(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi) ?? [];
  const [trips, stories, guides] = await Promise.all([
    prisma.trip.findMany({ where: { id: { in: ids } }, select: { creatorId: true } }),
    prisma.travelStory.findMany({ where: { id: { in: ids } }, select: { userId: true } }),
    prisma.guideProfile.findMany({ where: { OR: [{ id: { in: ids } }, ...(req.user?.id ? [{ userId: req.user.id }] : [])] }, select: { id: true, userId: true } }),
  ]);
  const relatedIds = [...ids, ...trips.map(t => t.creatorId), ...stories.flatMap(s => s.userId ? [s.userId] : []), ...guides.flatMap(g => [g.id, g.userId]), ...(req.user?.id ? [req.user.id] : [])];
  const components = [
    ...(/stories/.test(req.path) ? ['stories.publicFeed', 'home.travelFeed'] : []),
    ...(/guides/.test(req.path) ? ['guide.publicListings', 'home.travelFeed'] : []),
    ...(/trips/.test(req.path) ? ['trip.publicListings'] : []),
    ...(/destinations/.test(req.path) ? ['home.trendingDestinations'] : []),
  ];
  const restricted = await prisma.demoEntity.findFirst({ where: { OR: [
    { entityId: { in: relatedIds } }, { entityType: 'APP_COMPONENT', entityId: { in: components } },
  ] }, select: { id: true } });
  if (!restricted) return next();
  try { for (const url of new Set(urls)) await assertPrivateMediaSource(url); }
  catch (error) { return res.status(409).json({ ok: false, error: { code: 'MEDIA_NOT_PRIVATE', message: error instanceof Error ? error.message : 'Media privacy could not be verified.' } }); }
  return next();
};
