import { Platform } from 'react-native';
import { File } from 'expo-file-system';
import { apiService } from '../services/api';
import { uploadFileToUrl } from './upload';

jest.mock('expo-file-system', () => ({ File: jest.fn(), UploadType: { BINARY_CONTENT: 0 } }));
jest.mock('../services/api', () => ({ apiService: { uploadOwnedMedia: jest.fn() } }));
const originalPlatform = Platform.OS;
const originalFetch = globalThis.fetch;
const owner = 'a'.repeat(8) + '-1111-2222-3333-' + 'b'.repeat(12);
const key = `avatars/${owner}/11111111-2222-3333-4444-555555555555.png`;

beforeEach(() => {
  Object.defineProperty(Platform, 'OS', { value: 'web' });
  jest.clearAllMocks();
});
afterEach(() => {
  Object.defineProperty(Platform, 'OS', { value: originalPlatform });
  globalThis.fetch = originalFetch;
});

it('uploads browser bytes through the authenticated API using the signed destination key', async () => {
  const bytes = { size: 300_000 } as Blob;
  globalThis.fetch = jest.fn().mockResolvedValue({ ok: true, blob: async () => bytes });
  await uploadFileToUrl('blob:picker', `https://storage.fixture/bucket/${key}?signature=private`, 'image/png');
  expect(fetch).toHaveBeenCalledTimes(1);
  expect(fetch).toHaveBeenCalledWith('blob:picker');
  expect(apiService.uploadOwnedMedia).toHaveBeenCalledWith(key, 'image/png', bytes);
  expect(File).not.toHaveBeenCalled();
});

it('refuses files over the backend buffer limit before sending them', async () => {
  globalThis.fetch = jest.fn().mockResolvedValue({ ok: true, blob: async () => ({ size: 20 * 1024 * 1024 + 1 }) });
  await expect(uploadFileToUrl('blob:picker', `https://storage.fixture/${key}`, 'image/png')).rejects.toThrow('under 20 MB');
  expect(apiService.uploadOwnedMedia).not.toHaveBeenCalled();
});

it('never proxies a private chat destination into the public bucket', async () => {
  globalThis.fetch = jest.fn().mockResolvedValue({ ok: true, blob: async () => ({ size: 12 }) });
  await expect(uploadFileToUrl('blob:picker', 'https://storage.fixture/chat-media/owner/image.png', 'image/png')).rejects.toThrow('Invalid upload');
  expect(apiService.uploadOwnedMedia).not.toHaveBeenCalled();
});

it('keeps native uploads direct and reports storage failures', async () => {
  Object.defineProperty(Platform, 'OS', { value: 'android' });
  const upload = jest.fn().mockResolvedValue({ status: 403 });
  jest.mocked(File).mockImplementation(() => ({ upload }) as unknown as File);
  await expect(uploadFileToUrl('file:///photo.png', 'https://storage.fixture/signed', 'image/png')).rejects.toThrow('403');
  expect(apiService.uploadOwnedMedia).not.toHaveBeenCalled();
});
