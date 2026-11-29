/* eslint-disable @typescript-eslint/no-explicit-any -- SDK command mocks intentionally cover multiple command shapes. */
import {
  S3Client,
  ListObjectsV2Command,
  DeleteObjectsCommand,
  GetBucketVersioningCommand,
  ListObjectVersionsCommand,
  PutObjectCommand,
} from '@aws-sdk/client-s3';
import {
  eraseUserObjects,
  eraseLegacyChatNamespace,
  legacyChatKey,
  eraseLegacyChatObject,
  listLegacyChatObjects,
  storeStoryMedia,
} from '../src/lib/object-storage';
import { env } from '../src/config/env';
import { eraseLocalMedia, localMediaFilename } from '../src/services/account-erasure';
import fs from 'fs/promises';
jest.mock('../src/config/env', () => ({
  env: {
    OBJECT_STORAGE_BUCKET: 'privacy-fixture',
    OBJECT_STORAGE_REGION: 'test',
    OBJECT_STORAGE_ACCESS_KEY_ID: 'fixture',
    OBJECT_STORAGE_SECRET_ACCESS_KEY: 'fixture',
    OBJECT_STORAGE_PUBLIC_URL_BASE: 'https://media.fixture',
  },
}));
jest.mock('../src/services/db', () => ({ __esModule: true, default: {} }));
jest.mock('../src/lib/presence-store', () => ({ removeUserLocation: jest.fn() }));
jest.mock('fs/promises', () => ({
  __esModule: true,
  default: { readdir: jest.fn(), rm: jest.fn().mockResolvedValue(undefined) },
}));
beforeEach(() => { delete env.OBJECT_STORAGE_ENDPOINT; });
afterEach(() => jest.restoreAllMocks());

test('R2 cleans current objects and inventories legacy media without unsupported versioning calls', async () => {
  env.OBJECT_STORAGE_ENDPOINT = 'https://0123456789abcdef0123456789abcdef.r2.cloudflarestorage.com';
  const sent: any[] = [];
  jest.spyOn(S3Client.prototype, 'send').mockImplementation((async (command: any) => {
    sent.push(command);
    if (command instanceof GetBucketVersioningCommand || command instanceof ListObjectVersionsCommand) {
      throw Object.assign(new Error('unsupported bucket API'), { name: 'AccessDenied' });
    }
    if (command instanceof ListObjectsV2Command) {
      return { Contents: [{ Key: command.input.Prefix === 'chat-media/' ? 'chat-media/owner-123/photo.jpg' : `${command.input.Prefix}photo.jpg` }] };
    }
    return {};
  }) as any);
  await expect(eraseUserObjects('owner-123')).resolves.toBeUndefined();
  const inventory: string[] = [];
  for await (const keys of listLegacyChatObjects()) inventory.push(...keys);
  expect(inventory).toEqual(['chat-media/owner-123/photo.jpg']);
  expect(sent.filter(c => c instanceof DeleteObjectsCommand)).toHaveLength(5);
  expect(sent.some(c => c instanceof GetBucketVersioningCommand || c instanceof ListObjectVersionsCommand)).toBe(false);
});

test('a hostname that only resembles R2 does not bypass versioning permission failures', async () => {
  env.OBJECT_STORAGE_ENDPOINT = 'https://0123456789abcdef0123456789abcdef.r2.cloudflarestorage.com.evil.invalid';
  jest.spyOn(S3Client.prototype, 'send').mockImplementation((async (command: any) => {
    if (command instanceof GetBucketVersioningCommand) throw Object.assign(new Error('denied'), { name: 'AccessDenied' });
    return {};
  }) as any);
  await expect(eraseUserObjects('owner-123')).rejects.toThrow('denied');
});

test('direct story uploads persist bytes and content type under the authenticated owner prefix', async () => {
  const send = jest.spyOn(S3Client.prototype, 'send').mockResolvedValue({} as never);
  const bytes = Buffer.from('test image bytes');
  const result = await storeStoryMedia('owner-123', bytes, 'image/png');
  const command = send.mock.calls[0]![0] as PutObjectCommand;
  expect(command).toBeInstanceOf(PutObjectCommand);
  expect(command.input.Body).toBe(bytes);
  expect(command.input.ContentType).toBe('image/png');
  expect(command.input.Key).toMatch(/^stories\/owner-123\/[0-9a-f-]+\.png$/);
  expect(result.publicUrl).toBe(`https://media.fixture/${command.input.Key}`);
});

test('legacy revocation stays pending until the original public URL is actually unavailable', async () => {
  jest.spyOn(S3Client.prototype, 'send').mockResolvedValue({} as never);
  const fetchMock = jest
    .spyOn(globalThis, 'fetch')
    .mockResolvedValueOnce(new Response(null, { status: 200 }))
    .mockResolvedValueOnce(new Response(null, { status: 404 }));
  await expect(eraseLegacyChatObject('chat-media/owner/photo.jpg')).rejects.toThrow('still reachable');
  await expect(eraseLegacyChatObject('chat-media/owner/photo.jpg')).resolves.toBeUndefined();
  expect(fetchMock).toHaveBeenCalledWith(
    'https://media.fixture/chat-media/owner/photo.jpg',
    expect.objectContaining({ redirect: 'error' }),
  );
});

test('account erasure lists every owned namespace, paginates and deletes current and historical versions', async () => {
  const sent: any[] = [];
  jest.spyOn(S3Client.prototype, 'send').mockImplementation((async (command: any) => {
    sent.push(command);
    if (command instanceof ListObjectsV2Command)
      return command.input.ContinuationToken
        ? { Contents: [{ Key: `${command.input.Prefix}replaced.jpg` }] }
        : {
            Contents: [{ Key: `${command.input.Prefix}unattached.jpg` }],
            IsTruncated: true,
            NextContinuationToken: 'page2',
          };
    if (command instanceof GetBucketVersioningCommand) return { Status: 'Enabled' };
    if (command instanceof ListObjectVersionsCommand)
      return {
        Versions: [{ Key: `${command.input.Prefix}unattached.jpg`, VersionId: 'old-version' }],
        DeleteMarkers: [{ Key: `${command.input.Prefix}unattached.jpg`, VersionId: 'marker' }],
      };
    return {};
  }) as any);
  await eraseUserObjects('owner-123');
  expect(new Set(sent.filter((c) => c instanceof ListObjectsV2Command).map((c) => c.input.Prefix))).toEqual(
    new Set([
      'avatars/owner-123/',
      'trip-covers/owner-123/',
      'guide-media/owner-123/',
      'chat-media/owner-123/',
      'stories/owner-123/',
    ]),
  );
  expect(
    sent
      .filter((c) => c instanceof DeleteObjectsCommand)
      .some((c) => c.input.Delete.Objects.some((o: any) => o.VersionId === 'old-version')),
  ).toBe(true);
  expect(
    sent
      .filter((c) => c instanceof DeleteObjectsCommand)
      .every((c) => c.input.Delete.Objects.every((o: any) => o.Key.includes('/owner-123/'))),
  ).toBe(true);
});

test('partial provider deletion and version permissions fail closed for durable retry', async () => {
  jest.spyOn(S3Client.prototype, 'send').mockImplementation((async (c: any) => {
    if (c instanceof ListObjectsV2Command) return { Contents: [{ Key: 'avatars/owner/a.jpg' }] };
    if (c instanceof DeleteObjectsCommand) return { Errors: [{ Code: 'AccessDenied' }] };
    return {};
  }) as any);
  await expect(eraseUserObjects('owner')).rejects.toThrow('incomplete');
  jest.restoreAllMocks();
  jest.spyOn(S3Client.prototype, 'send').mockImplementation((async (c: any) => {
    if (c instanceof GetBucketVersioningCommand) throw Object.assign(new Error('denied'), { name: 'AccessDenied' });
    return {};
  }) as any);
  await expect(eraseUserObjects('owner')).rejects.toThrow('denied');
});

test('legacy cleanup is restricted to chat-media, and never resolves arbitrary URLs or traversal', async () => {
  const prefixes: string[] = [];
  jest.spyOn(S3Client.prototype, 'send').mockImplementation((async (c: any) => {
    if (c instanceof ListObjectsV2Command) prefixes.push(c.input.Prefix);
    return {};
  }) as any);
  await eraseLegacyChatNamespace();
  expect(prefixes).toEqual(['chat-media/']);
  expect(legacyChatKey('https://media.fixture/chat-media/owner/photo.jpg')).toBe('chat-media/owner/photo.jpg');
  expect(legacyChatKey('https://evil.invalid/chat-media/owner/photo.jpg')).toBeNull();
  expect(legacyChatKey('https://media.fixture/chat-media/owner/../../secret')).toBeNull();
  expect(localMediaFilename('https://media.fixture/uploads/../../secret')).toBeNull();
});

test('disk cleanup removes unattached owned files and legacy references without touching other owners', async () => {
  jest.mocked(fs.readdir).mockResolvedValue(['story-owner1-a.jpg', 'story-owner2-a.jpg', 'story-legacy.jpg'] as any);
  jest.mocked(fs.rm).mockClear();
  await eraseLocalMedia('owner1', ['story-legacy.jpg']);
  const removed = jest.mocked(fs.rm).mock.calls.map((c) => String(c[0]).replace(/\\/g, '/').split('/').pop());
  expect(removed.sort()).toEqual(['story-legacy.jpg', 'story-owner1-a.jpg']);
  await expect(eraseLocalMedia('owner1', ['../secret'])).rejects.toThrow('Unsafe');
});
