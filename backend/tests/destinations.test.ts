import request from 'supertest';
import app from '../src/app';
import prisma from '../src/services/db';
import { env } from '../src/config/env';
import { hashPassword } from '../src/services/password';
import { issuePortalAdminToken } from '../src/services/admin-portal-session';
import { invalidateTrendingDestinations } from '../src/api/routes/destinations';

/**
 * Integration tests for GET /api/v1/destinations/:id (docs/REMEDIATION.md
 * §8.19). destination-details.tsx previously rendered a hardcoded
 * DESTINATIONS_DATABASE constant keyed by a fabricated numeric id; this
 * route replaces it with the real reference data, keyed by the real
 * database UUID, and must stay publicly browsable with no token (same as
 * GET /destinations and GET /trips/:id already are).
 *
 * Owns its own fixture row rather than reading GET /destinations and
 * grabbing whatever is first — `npm run db:empty` (prisma/empty-db.ts) is a
 * real, documented operational path for this database, and `npm run
 * seed:reference` is a separate, optional step run after it. A test that
 * only passes when the reference seed happens to have been run is testing
 * the seed script, not this route.
 */
it('publishes only selected destinations and keeps the owner’s edits on the public detail page', async () => {
  const username = env.ADMIN_PORTAL_USERNAME;
  const hash = env.ADMIN_PORTAL_PASSWORD_HASH;
  const ids: string[] = [];
  try {
    env.ADMIN_PORTAL_USERNAME = 'destination-test-owner';
    env.ADMIN_PORTAL_PASSWORD_HASH = await hashPassword('destinations-test-only-password');
    const headers = { Authorization: `Bearer ${issuePortalAdminToken()}` };
    const admin = '/api/v1/payouts/admin/destinations';
    const publicList = '/api/v1/destinations';
    const draft = { name: 'Destination editor fixture', location: 'Test Valley', image: 'https://example.com/cover.jpg',
      rating: 4.2, trendingOrder: 2, tags: 'Mountains', description: 'Initial overview', trending: false,
      specialties: [{ icon: 'map', title: 'Lake walk', desc: 'A walk beside the lake.' }] };
    expect((await request(app).post(admin).send(draft)).status).toBe(401);
    const created = await request(app).post(admin).set(headers).send(draft);
    expect(created.status).toBe(201);
    const destination = created.body.data;
    ids.push(destination.id);
    const listedIds = async () => (await request(app).get(publicList)).body.data.map((item: { id: string }) => item.id);
    expect(await listedIds()).not.toContain(destination.id);
    const update = { ...draft, trending: true, location: 'Updated Valley', description: 'Updated overview', updatedAt: destination.updatedAt };
    expect((await request(app).put(`${admin}/${destination.id}`).set(headers).send(update)).status).toBe(200);
    expect(await listedIds()).toContain(destination.id);
    const read = await request(app).get(`${publicList}/${destination.id}`);
    expect(read.body.data).toMatchObject({ location: update.location, description: update.description, specialties: draft.specialties, rating: 4.2 });
    expect((await request(app).put(`${admin}/${destination.id}`).set(headers).send(update)).status).toBe(409);
    expect((await request(app).put(`${admin}/${destination.id}`).set(headers).send({ ...update, updatedAt: read.body.data.updatedAt, trending: false })).status).toBe(200);
    expect(await listedIds()).not.toContain(destination.id);
  } finally {
    env.ADMIN_PORTAL_USERNAME = username;
    env.ADMIN_PORTAL_PASSWORD_HASH = hash;
    await prisma.destination.deleteMany({ where: { id: { in: ids } } });
    await invalidateTrendingDestinations();
  }
});

describe('GET /api/v1/destinations/:id', () => {
  const runId = Date.now();
  let destinationId: string;

  beforeAll(async () => {
    const destination = await prisma.destination.create({
      data: {
        name: `Test Destination ${runId}`,
        tags: 'Test • Fixture',
        rating: 4.5,
        image: 'https://images.example.com/test.jpg',
        rank: 999,
        description: 'A fixture destination created by this test suite.',
        gallery: ['https://images.example.com/gallery1.jpg'],
        specialties: [{ icon: 'star', title: 'Test specialty', desc: 'A test specialty entry.' }],
      },
    });
    destinationId = destination.id;
  });

  afterAll(async () => {
    await prisma.destination.delete({ where: { id: destinationId } });
    await prisma.$disconnect();
  });

  it('is publicly reachable with no token and returns full detail content', async () => {
    const res = await request(app).get(`/api/v1/destinations/${destinationId}`);
    expect(res.status).toBe(200);
    expect(res.body.data.id).toBe(destinationId);
    expect(typeof res.body.data.description).toBe('string');
    expect(Array.isArray(res.body.data.gallery)).toBe(true);
    expect(Array.isArray(res.body.data.specialties)).toBe(true);
  });

  it('returns 404 for a destination that does not exist', async () => {
    const res = await request(app).get('/api/v1/destinations/00000000-0000-0000-0000-000000000000');
    expect(res.status).toBe(404);
    expect(res.body.ok).toBe(false);
  });
});
