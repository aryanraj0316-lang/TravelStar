import { Platform } from 'react-native';
import { File, UploadType } from 'expo-file-system';
import { apiService } from '../services/api';

// Native uploads go straight to the signed storage URL. Browsers use the
// authenticated API for the same owned object key, so bucket CORS policies
// cannot prevent a website upload. Both paths persist to object storage.
export async function uploadFileToUrl(localUri: string, uploadUrl: string, contentType: string): Promise<void> {
  if (Platform.OS === 'web') {
    const response = await fetch(localUri);
    if (!response.ok) throw new Error('Could not read the selected file.');
    const blob = await response.blob();
    if (blob.size > 20 * 1024 * 1024) throw new Error('Choose a file under 20 MB.');
    const objectKey = decodeURIComponent(new URL(uploadUrl).pathname)
      .match(/(?:^|\/)((?:avatars|trip-covers|guide-media|stories)\/[a-zA-Z0-9-]+\/[0-9a-f-]{36}\.[a-z]+)$/i)?.[1];
    if (!objectKey) throw new Error('Invalid upload destination.');
    await apiService.uploadOwnedMedia(objectKey, contentType, blob);
    return;
  }

  const file = new File(localUri);
  const result = await file.upload(uploadUrl, {
    httpMethod: 'PUT',
    uploadType: UploadType.BINARY_CONTENT,
    headers: { 'Content-Type': contentType },
  });
  if (result.status < 200 || result.status >= 300) {
    throw new Error(`Upload failed (${result.status}).`);
  }
}
