// AsyncStorage-backed persister for offline reads (REMEDIATION.md §6.3).
// Deliberately uses AsyncStorage directly, not `safeStorage`/SecureStore:
// this is a bulk, non-sensitive query-result cache (trip lists, guide
// profiles, etc.), not credentials — SecureStore is reserved for tokens
// (§2.9) and is both slower and size-constrained on some platforms.
import AsyncStorage from '@react-native-async-storage/async-storage';
import { createAsyncStoragePersister } from '@tanstack/query-async-storage-persister';
import { queryClient } from '@/lib/query-client';
import { logger } from '@/lib/logger';

export const queryPersister = createAsyncStoragePersister({
  storage: AsyncStorage,
  key: 'travelstar-query-cache',
  throttleTime: 1000,
});

/** How long a persisted cache entry is trusted before being discarded
 * outright rather than shown stale (react-query still separately revalidates
 * anything within this window once back online). */
export const QUERY_CACHE_MAX_AGE_MS = 24 * 60 * 60 * 1000;

/** Clear user data on logout/account switch, including the persisted cache. */
export function clearAccountQueryCache(): void {
  // Reset active queries so observers immediately drop the previous result
  // and refetch under the current account and visibility rules.
  void queryClient.resetQueries().catch((error) => {
    logger.warn('[QueryCache] Failed to reset account data:', error);
  });
  void Promise.resolve(queryPersister.removeClient()).catch((error: unknown) => {
    logger.warn('[QueryCache] Failed to remove persisted account data:', error);
  });
}
