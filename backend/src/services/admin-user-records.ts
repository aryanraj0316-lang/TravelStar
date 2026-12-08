import type { PrismaClient } from '@prisma/client';

const person = { id: true, email: true, phoneNumber: true, profile: { select: { firstName: true, lastName: true } } } as const;
const trip = { id: true, name: true, status: true, startDate: true, endDate: true } as const;
const tripDetails = {
  ...trip, description: true, cities: true, budget: true, availableSeats: true, totalSeats: true,
  payoutUpiId: true, creator: { select: person },
  meetingPoint: true, vehicleDetails: true, hotelDetails: true, foodIncluded: true, guideIncluded: true,
  hotelIncluded: true, cabIncluded: true, privacy: true, rules: true, requirements: true,
  ageLimitMin: true, ageLimitMax: true, genderPref: true, coverImage: true, category: true, languages: true,
  createdAt: true, updatedAt: true,
} as const;
const booking = {
  id: true, status: true, paymentStatus: true, type: true, amount: true,
  travelDate: true, endDate: true, note: true, createdAt: true, updatedAt: true,
  user: { select: person }, trip: { select: trip }, guideProfileId: true,
} as const;

function page<Field extends string>(field: Field, limit: number, after?: string) {
  return {
    orderBy: [{ [field]: 'desc' } as Record<Field, 'desc'>, { id: 'desc' as const }],
    take: limit, ...(after ? { cursor: { id: after }, skip: 1 } : {}),
  };
}

export function userRecordSources(db: PrismaClient, userId: string, limit: number, after?: string) {
  const recent = page('createdAt', limit, after);
  return {
    createdTrips: () => db.trip.findMany({ ...recent, where: { creatorId: userId },
      select: { ...tripDetails,
        _count: { select: { members: true, requests: true } } } }),
    tripMemberships: () => db.tripMember.findMany({ ...page('joinedAt', limit, after), where: { userId },
      select: { id: true, joinedAt: true, role: true, partySize: true, trip: { select: {
        ...tripDetails, _count: { select: { members: true, requests: true } },
      } },
        allocations: { select: { dayNumber: true, checkpointName: true, seatNumber: true, roomNumber: true } } } }),
    joinRequests: () => db.joinRequest.findMany({ ...recent, where: { OR: [{ userId }, { trip: { creatorId: userId } }] },
      select: { id: true, status: true, user: { select: person }, trip: { select: trip }, partySize: true,
        fromCity: true, toCity: true, adjustedPrice: true, joiningDate: true, termsAcceptedAt: true, createdAt: true, updatedAt: true,
        _count: { select: { paymentOrders: true } } } }),
    bookings: () => db.booking.findMany({ ...recent, where: { OR: [{ userId }, { guide: { userId } }, { trip: { creatorId: userId } }] }, select: booking }),
    payments: () => db.tripPaymentOrder.findMany({ ...recent, where: { OR: [{ userId }, { joinRequest: { trip: { creatorId: userId } } }, { payoutClaimedBy: userId }] },
      select: { id: true, userId: true, joinRequestId: true, joinRequest: { select: { trip: { select: trip } } },
        amount: true, status: true, gateway: true, paymentMode: true, platformFee: true, organizerAmount: true,
        razorpayOrderId: true, razorpayPaymentId: true, createdAt: true, updatedAt: true, capturedAt: true,
        refundedAmount: true, refundStatus: true, refundedAt: true, razorpayRefundId: true,
        payoutUpiId: true, payoutAmount: true, payoutReference: true, payoutSentAt: true, payoutReceivedAt: true, payoutStatus: true,
        settlementAmount: true, settlementReference: true, settledAt: true, settlementRecordedAt: true } }),
    wallet: () => db.walletTransaction.findMany({ ...recent, where: { wallet: { userId } },
      select: { id: true, type: true, amount: true, remark: true, createdAt: true } }),
    transactions: () => db.transaction.findMany({ ...recent, where: { userId },
      select: { id: true, type: true, amount: true, status: true, description: true, createdAt: true } }),
    reviews: () => db.review.findMany({ ...recent, where: { OR: [{ reviewerId: userId }, { guide: { userId } }] },
      select: { id: true, reviewerId: true, reviewerName: true, guideProfileId: true, trip: { select: trip },
        bookingId: true, rating: true, comment: true, createdAt: true, updatedAt: true } }),

    guideQuotes: () => db.guideQuote.findMany({ ...recent, where: { OR: [{ guide: { userId } }, { trip: { creatorId: userId } }] },
      select: { id: true, guideProfileId: true, trip: { select: trip }, amount: true, status: true, createdAt: true, updatedAt: true } }),
    tripExpenses: () => db.tripExpense.findMany({ ...recent, where: { OR: [{ paidById: userId }, { shares: { some: { userId } } }] },
      select: { id: true, trip: { select: trip }, description: true, category: true, splitMode: true,
        amount: true, paidById: true, shares: { where: { userId }, select: { amount: true } }, createdAt: true, updatedAt: true } }),
    tripLikes: () => db.tripLike.findMany({ ...recent, where: { userId },
      select: { id: true, trip: { select: trip }, createdAt: true } }),
    storyLikes: () => db.storyLike.findMany({ ...recent, where: { userId },
      select: { id: true, story: { select: { id: true, title: true } }, createdAt: true } }),
    storyViews: () => db.storyView.findMany({ ...page('lastViewedAt', limit, after), where: { userId },
      select: { id: true, story: { select: { id: true, title: true } }, createdAt: true, lastViewedAt: true } }),
    blogLikes: () => db.like.findMany({ ...recent, where: { userId },
      select: { id: true, blog: { select: { id: true, title: true } }, createdAt: true } }),
    sentMessages: () => db.message.findMany({ ...recent, where: { senderId: userId, isSystem: false },
      select: { id: true, chatRoomId: true, mediaType: true, createdAt: true } }),
    savedPlaces: () => db.savedDestination.findMany({ ...recent, where: { userId },
      select: { id: true, createdAt: true, destination: { select: { id: true, name: true } } } }),
    groups: () => db.groupMember.findMany({ ...page('joinedAt', limit, after), where: { userId },
      select: { id: true, joinedAt: true, role: true, group: { select: { id: true, name: true, creatorId: true } } } }),
    groupPosts: () => db.groupPost.findMany({ ...recent, where: { authorId: userId },
      select: { id: true, group: { select: { id: true, name: true } }, createdAt: true, updatedAt: true } }),
    groupComments: () => db.groupComment.findMany({ ...recent, where: { authorId: userId },
      select: { id: true, postId: true, createdAt: true, updatedAt: true } }),
    stories: () => db.travelStory.findMany({ ...recent, where: { userId },
      select: { id: true, title: true, location: true, mediaType: true, createdAt: true, _count: { select: { likes: true, views: true } } } }),
    blogs: () => db.blog.findMany({ ...recent, where: { authorId: userId },
      select: { id: true, title: true, createdAt: true, updatedAt: true, _count: { select: { likes: true, comments: true } } } }),
    comments: () => db.comment.findMany({ ...recent, where: { authorId: userId },
      select: { id: true, blog: { select: { id: true, title: true } }, createdAt: true } }),
    follows: () => db.follow.findMany({ ...recent, where: { OR: [{ followerId: userId }, { followingId: userId }] },
      select: { id: true, createdAt: true, follower: { select: person }, following: { select: person } } }),
    chats: () => db.chatRoomMember.findMany({ ...page('joinedAt', limit, after), where: { userId },
      select: { id: true, joinedAt: true, muted: true, chatRoom: { select: { id: true, isGroup: true, trip: { select: trip } } } } }),
    calls: () => db.callLog.findMany({ ...page('startedAt', limit, after), where: { OR: [{ initiatorId: userId }, { receiverId: userId }] },
      select: { id: true, initiatorId: true, receiverId: true, isVideo: true, startedAt: true, endedAt: true, durationSec: true } }),
    notifications: () => db.notification.findMany({ ...recent, where: { userId },
      select: { id: true, type: true, category: true, title: true, unread: true, tripId: true, createdAt: true } }),
    sessions: () => db.session.findMany({ ...recent, where: { userId },
      select: { id: true, createdAt: true, expiresAt: true, revokedAt: true, userAgent: true } }),
    consents: () => db.consentRecord.findMany({ ...recent, where: { userId },
      select: { id: true, category: true, granted: true, policyVersion: true, createdAt: true } }),
    reports: () => db.safetyReport.findMany({ ...recent, where: { OR: [{ reporterId: userId }, { subjectUserId: userId }] },
      select: { id: true, reporterId: true, subjectUserId: true, kind: true, targetId: true, reason: true, status: true,
        resolution: true, reviewedAt: true, createdAt: true } }),
    sos: () => db.sOSAlert.findMany({ ...page('alertTime', limit, after), where: { userId },
      select: { id: true, status: true, alertTime: true, resolvedAt: true } }),
    blocks: () => db.userBlock.findMany({ ...recent, where: { OR: [{ blockerId: userId }, { blockedId: userId }] },
      select: { id: true, blockerId: true, blockedId: true, createdAt: true } }),
  };
}
