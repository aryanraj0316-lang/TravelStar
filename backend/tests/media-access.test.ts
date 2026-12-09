jest.mock('../src/services/db', () => ({ __esModule: true, default: {
  profile: { findMany: jest.fn() }, trip: { findMany: jest.fn() }, travelStory: { findMany: jest.fn() },
  guideProfile: { findMany: jest.fn() }, guideReel: { findMany: jest.fn() }, destination: { findMany: jest.fn() },
} }));
import prisma from '../src/services/db';
import { env } from '../src/config/env';
import { assertDemoMediaPrivate, canonicalMediaUrl, issueMediaTicket, managedMediaSource, readMediaTicket } from '../src/services/media-access';
import { issuePortalAdminToken } from '../src/services/admin-portal-session';
import jwt from 'jsonwebtoken';
const stories = prisma.travelStory.findMany as jest.Mock;
const originalBase = env.OBJECT_STORAGE_PUBLIC_URL_BASE;
const originalFetch = global.fetch;
beforeEach(() => {
  for (const delegate of Object.values(prisma)) {
    if (delegate && typeof delegate === 'object' && 'findMany' in delegate) (delegate.findMany as jest.Mock).mockResolvedValue([]);
  }
  env.OBJECT_STORAGE_PUBLIC_URL_BASE = 'https://private-media.example.com';
});
afterEach(() => { env.OBJECT_STORAGE_PUBLIC_URL_BASE = originalBase; global.fetch = originalFetch; });
const url = 'https://private-media.example.com/stories/user-1/image.png';
it('rejects wrong origins, malformed keys, traversal and non-http protocols', () => {
  expect(managedMediaSource(url)?.key).toBe('stories/user-1/image.png');
  for (const value of ['https://private-media.example.com.evil/stories/user-1/image.png', 'https://private-media.example.com/stories/../.env', 'file:///uploads/story-test.png', 'http://localhost/uploads/%2e%2e%2f.env']) expect(managedMediaSource(value)).toBeNull();
});
it('round-trips display tickets to durable media URLs, rejecting tampering', () => {
  const ticket = issueMediaTicket(url, 'viewer-1');
  expect(readMediaTicket(ticket)?.viewer).toBe('viewer-1');
  expect(readMediaTicket(ticket + 'bad')).toBeNull();
  expect(canonicalMediaUrl(`https://api.example.com/api/v1/media/read?ticket=${ticket}`)).toBe(url);
  expect(() => canonicalMediaUrl('https://api.example.com/api/v1/media/read?ticket=bad')).toThrow();
});
it('never embeds portal bearer credentials in a display ticket', () => {
  const token = issuePortalAdminToken();
  const ticket = issueMediaTicket(url, 'portal-owner', true, token);
  const decoded = jwt.decode(ticket) as jwt.JwtPayload;
  expect(JSON.stringify(decoded)).not.toContain(token);
  expect(decoded.portalVersion).toMatch(/^[0-9a-f]{64}$/);
  expect(decoded.exp).toBeLessThanOrEqual((jwt.decode(token) as jwt.JwtPayload).exp!);
});
it('refuses restriction of an externally hosted file without making an SSRF request', async () => {
  stories.mockResolvedValue([{ id: 'story-1', userId: 'owner', coverImg: null, mediaUrl: 'http://169.254.169.254/private' }]);
  global.fetch = jest.fn();
  await expect(assertDemoMediaPrivate('STORY', 'story-1')).rejects.toThrow(/externally/);
  expect(global.fetch).not.toHaveBeenCalled();
});
it.each([200, 206, 301, 302, 500])('rejects an original media URL with status %s', async status => {
  stories.mockResolvedValue([{ id: 'story-1', userId: 'owner', coverImg: null, mediaUrl: url }]);
  global.fetch = jest.fn().mockResolvedValue({ status, body: { cancel: jest.fn() } });
  await expect(assertDemoMediaPrivate('STORY', 'story-1')).rejects.toThrow(/publicly reachable/);
  expect(global.fetch).toHaveBeenCalledWith(url, expect.objectContaining({ redirect: 'manual' }));
});
it.each([403, 404])('allows private source status %s', async status => {
  stories.mockResolvedValue([{ id: 'story-1', userId: 'owner', coverImg: null, mediaUrl: url }]);
  global.fetch = jest.fn().mockResolvedValue({ status, body: { cancel: jest.fn() } });
  await expect(assertDemoMediaPrivate('STORY', 'story-1')).resolves.toBeUndefined();
});
it('fails closed when the media origin cannot be checked', async () => {
  stories.mockResolvedValue([{ id: 'story-1', userId: 'owner', coverImg: null, mediaUrl: url }]);
  global.fetch = jest.fn().mockRejectedValue(new Error('timeout'));
  await expect(assertDemoMediaPrivate('STORY', 'story-1')).rejects.toThrow('timeout');
});
