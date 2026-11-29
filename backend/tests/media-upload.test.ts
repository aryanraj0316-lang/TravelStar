import request from 'supertest';
import { randomUUID } from 'node:crypto';
import app from '../src/app';
import prisma from '../src/services/db';
import { ObjectStorageNotConfiguredError, storeOwnedMedia } from '../src/lib/object-storage';
import { uniqueTestPhone } from './test-phone';

jest.mock('../src/lib/object-storage', () => ({
  ...jest.requireActual('../src/lib/object-storage'),
  storeOwnedMedia: jest.fn(),
}));

let userId: string;
let token: string;
const png = Buffer.from('test image');
const stored = jest.mocked(storeOwnedMedia);
const key = () => `avatars/${userId}/${randomUUID()}.png`;

beforeAll(async () => {
  const result = await request(app).post('/api/v1/auth/register').send({
    termsAccepted: true, name: 'Browser Upload Fixture',
    email: `browser-upload-${randomUUID()}@example.invalid`,
    phoneNumber: uniqueTestPhone(), password: 'Browser-fixture-password-1',
  });
  expect(result.status).toBe(201);
  userId = result.body.data.user.id;
  token = result.body.data.token;
});

beforeEach(() => {
  stored.mockReset();
  stored.mockImplementation(async (_owner, objectKey) => ({ publicUrl: `https://media.fixture/${objectKey}` }));
});

afterAll(async () => {
  if (userId) await prisma.user.deleteMany({ where: { id: userId } });
  await prisma.$disconnect();
});

test('browser uploads require authentication', async () => {
  const response = await request(app).put('/api/v1/media/upload').query({ objectKey: key() }).type('image/png').send(png);
  expect(response.status).toBe(401);
  expect(stored).not.toHaveBeenCalled();
});

test('browser uploads preserve the owned object key and real bytes, including photos over 256 KB', async () => {
  const objectKey = key();
  const bytes = Buffer.alloc(300_000, 1);
  const response = await request(app).put('/api/v1/media/upload').query({ objectKey }).auth(token, { type: 'bearer' })
    .type('image/png').send(bytes);
  expect(response.status).toBe(200);
  expect(response.body.data.publicUrl).toBe(`https://media.fixture/${objectKey}`);
  expect(stored).toHaveBeenCalledWith(userId, objectKey, bytes, 'image/png');
});

test.each([
  () => `avatars/${randomUUID()}/${randomUUID()}.png`,
  () => `chat-media/${userId}/${randomUUID()}.png`,
  () => `avatars/${userId}/../someone-else.png`,
  () => `avatars/${userId}/${randomUUID()}.jpg`,
  () => 'https://other.invalid/upload.png',
])('refuses foreign owners, private chat, traversal, mismatched file types and external URLs', async (invalidKey) => {
  const response = await request(app).put('/api/v1/media/upload').query({ objectKey: invalidKey() }).auth(token, { type: 'bearer' })
    .type('image/png').send(png);
  expect(response.status).toBe(403);
  expect(stored).not.toHaveBeenCalled();
});

test('refuses empty files before storing anything', async () => {
  const response = await request(app).put('/api/v1/media/upload').query({ objectKey: key() }).auth(token, { type: 'bearer' })
    .type('image/png').send(Buffer.alloc(0));
  expect(response.status).toBe(400);
  expect(stored).not.toHaveBeenCalled();
});

test('reports unavailable object storage without pretending an upload succeeded', async () => {
  stored.mockRejectedValueOnce(new ObjectStorageNotConfiguredError());
  const response = await request(app).put('/api/v1/media/upload').query({ objectKey: key() }).auth(token, { type: 'bearer' })
    .type('image/png').send(png);
  expect(response.status).toBe(503);
});
