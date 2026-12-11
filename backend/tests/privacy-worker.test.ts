import prisma from '../src/services/db';
import { startPrivacyMaintenance, stopPrivacyMaintenance } from '../src/services/privacy-maintenance';

jest.mock('../src/services/db', () => ({ __esModule: true, default: {
  $executeRaw: jest.fn().mockResolvedValue(0),
  guideIdentityVerification: { updateMany: jest.fn().mockResolvedValue({ count: 0 }) },
  mediaErasureJob: { findMany: jest.fn().mockResolvedValue([]) },
  legacyChatMediaErasure: { findMany: jest.fn().mockResolvedValue([]) },
  deletedGuideMedia: { findMany: jest.fn().mockResolvedValue([]) },
  travelStory: { deleteMany: jest.fn().mockResolvedValue({ count: 0 }) },
  safetyReport: { deleteMany: jest.fn().mockResolvedValue({ count: 0 }) },
  moderationAction: { deleteMany: jest.fn().mockResolvedValue({ count: 0 }) },
  privacyMaintenanceState: { findUnique: jest.fn().mockResolvedValue({ completedAt: new Date() }) },
} }));

afterEach(() => { stopPrivacyMaintenance(); jest.useRealTimers(); jest.clearAllMocks(); });

test('keeps minute erasure retries while batching retention cleanup and remembering completed migrations', async () => {
  jest.useFakeTimers();
  startPrivacyMaintenance();
  await jest.advanceTimersByTimeAsync(0);
  expect(prisma.travelStory.deleteMany).toHaveBeenCalledTimes(1);
  await jest.advanceTimersByTimeAsync(59 * 60_000);
  expect(prisma.mediaErasureJob.findMany).toHaveBeenCalledTimes(60);
  expect(prisma.legacyChatMediaErasure.findMany).toHaveBeenCalledTimes(60);
  expect(prisma.deletedGuideMedia.findMany).toHaveBeenCalledTimes(60);
  expect(prisma.travelStory.deleteMany).toHaveBeenCalledTimes(1);
  expect(prisma.privacyMaintenanceState.findUnique).toHaveBeenCalledTimes(1);
  await jest.advanceTimersByTimeAsync(60_000);
  expect(prisma.travelStory.deleteMany).toHaveBeenCalledTimes(2);
  expect(prisma.guideIdentityVerification.updateMany).toHaveBeenCalledTimes(2);
  expect(prisma.safetyReport.deleteMany).toHaveBeenCalledTimes(2);
  expect(prisma.moderationAction.deleteMany).toHaveBeenCalledTimes(2);
});
