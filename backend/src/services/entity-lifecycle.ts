import prisma from './db';
import type { DemoEntityType } from './demo-visibility';
export async function archivedEntityIds(type: DemoEntityType): Promise<string[]> {
  if (type === 'TRIP')
    return (await prisma.trip.findMany({ where: { archivedAt: { not: null } }, select: { id: true } })).map(
      (r) => r.id,
    );
  if (type === 'GUIDE')
    return (await prisma.guideProfile.findMany({ where: { archivedAt: { not: null } }, select: { id: true } })).map(
      (r) => r.id,
    );
  return [];
}
export async function canReadArchivedEntity(type: DemoEntityType, id: string, userId?: string | null) {
  if (type === 'TRIP') {
    const trip = await prisma.trip.findUnique({ where: { id }, select: { archivedAt: true, creatorId: true } });
    if (!trip?.archivedAt) return true;
    if (!userId) return false;
    return (
      trip.creatorId === userId ||
      !!(await prisma.joinRequest.findFirst({ where: { tripId: id, userId }, select: { id: true } })) ||
      !!(await prisma.tripMember.findFirst({ where: { tripId: id, userId }, select: { id: true } }))
    );
  }
  if (type === 'GUIDE') {
    const guide = await prisma.guideProfile.findUnique({ where: { id }, select: { archivedAt: true, userId: true } });
    if (!guide?.archivedAt) return true;
    if (!userId) return false;
    return (
      guide.userId === userId ||
      !!(await prisma.booking.findFirst({ where: { guideProfileId: id, userId }, select: { id: true } }))
    );
  }
  return true;
}
