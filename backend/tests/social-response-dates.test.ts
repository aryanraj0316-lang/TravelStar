import express from 'express';
import request from 'supertest';
import prisma from '../src/services/db';
import { contentSafety } from '../src/middleware/content-safety';
import { filterSocial } from '../src/services/content-safety';
import feedRouter from '../src/api/routes/feed';
import { Prisma } from '@prisma/client';

jest.mock('../src/services/db', () => ({ __esModule: true, default: {
  demoEntity: { findMany: jest.fn().mockResolvedValue([]), findUnique: jest.fn().mockResolvedValue(null) },
  storyLike: { groupBy: jest.fn().mockResolvedValue([]) },
  userBlock: { findMany: jest.fn().mockResolvedValue([]) },
  hiddenContent: { findMany: jest.fn().mockResolvedValue([]) },
  userSafetyStatus: { findMany: jest.fn().mockResolvedValue([]) },
  travelStory: { findMany: jest.fn() },
  guideReel: { findMany: jest.fn().mockResolvedValue([]) },
  trip: { findMany: jest.fn().mockResolvedValue([]) },
  guideProfile: { findMany: jest.fn().mockResolvedValue([]) },
} }));

test('rates stay decimal strings through the safety response filter without bypassing hidden records', async () => {
  const app = express();
  app.use(contentSafety);
  app.get('/guides/profile', (_req, res) => res.json({ ok: true, data: {
    hourlyRate: new Prisma.Decimal('150.50'), dailyRate: new Prisma.Decimal('0'),
    packages: [{ price: new Prisma.Decimal('1234.75') }],
  } }));
  const response = await request(app).get('/guides/profile');
  expect(response.body.data).toEqual({ hourlyRate: '150.5', dailyRate: '0', packages: [{ price: '1234.75' }] });
  const hidden = filterSocial({ items: [
    { id: 'hidden', hourlyRate: new Prisma.Decimal('10') },
    { id: 'visible', hourlyRate: new Prisma.Decimal('150.5') },
    { id: 'spoof', toStringTag: '[object Decimal]', userId: 'blocked' },
  ] }, { users: new Set(['blocked']), content: new Set(['hidden']) });
  expect(hidden).toEqual({ items: [{ id: 'visible', hourlyRate: '150.5' }] });
});

test('another phone receives a fresh story with a usable expiry timestamp through safety middleware', async () => {
  const createdAt = new Date();
  (prisma.travelStory.findMany as jest.Mock).mockResolvedValue([{
    id: 'published-story', userId: 'another-user', createdAt,
    title: 'Shared story', mediaType: 'IMAGE', mediaUrl: 'https://example.com/story.jpg',
    user: { profile: { firstName: 'Author', lastName: '', avatarUrl: null } },
  }]);
  const app = express();
  app.use(contentSafety);
  app.use('/feed', feedRouter);
  const response = await request(app).get('/feed');
  expect(response.status).toBe(200);
  expect(response.body.data[0].createdAt).toBe(createdAt.toISOString());
  // This is the receiving app's 24-hour visibility check.
  expect(response.body.data.filter((story: { createdAt: string }) =>
    Date.parse(story.createdAt) > Date.now() - 86_400_000)).toHaveLength(1);
});

test('nested dates survive while hidden and blocked content stays filtered', () => {
  const createdAt = new Date('2026-11-15T18:00:00.000Z');
  const result = filterSocial({ items: [
    { id: 'visible', createdAt, nested: { updatedAt: createdAt } },
    { id: 'hidden', createdAt },
    { id: 'blocked-story', userId: 'blocked', createdAt },
  ] }, { users: new Set(['blocked']), content: new Set(['hidden']) });
  expect(JSON.parse(JSON.stringify(result))).toEqual({ items: [{
    id: 'visible', createdAt: createdAt.toISOString(), nested: { updatedAt: createdAt.toISOString() },
  }] });
});
