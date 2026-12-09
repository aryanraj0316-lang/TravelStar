import { Router } from 'express';
import { z } from 'zod';
import prisma from '../../services/db';
import { logger } from '../../lib/logger';
import { canAccessDemoComponent, hiddenDemoEntityIds, isDemoAdministrator } from '../../services/demo-visibility';

const router = Router();

const feedQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(50).default(20),
  cursor: z.coerce.date().optional(),
});

// GET /api/v1/feed — Unified public feed (TravelStory + GuideReel merged)
router.get('/', async (req, res) => {
  const parsed = feedQuerySchema.safeParse(req.query);
  if (!parsed.success) {
    return res.status(400).json({ ok: false, error: { code: 'VALIDATION_FAILED', message: 'Invalid feed query.' } });
  }

  try {
    const { limit, cursor: cursorDate } = parsed.data;
    const cursorFilter = cursorDate ? { createdAt: { lt: cursorDate } } : {};
    const userId = req.user?.id ?? null;
    const admin = isDemoAdministrator(req);
    if (!(await canAccessDemoComponent('home.travelFeed', userId, admin))) return res.status(200).json({ ok: true, data: [], meta: { cursor: null } });
    // The combined feed is also an alternate route into both content types.
    // Apply each source component's allowlist here so restricting the Stories
    // or Guide listings cannot be bypassed through /feed.
    const [canSeeStories, canSeeGuides, hiddenStories, hiddenUsers, hiddenGuides] = await Promise.all([
      canAccessDemoComponent('stories.publicFeed', userId, admin),
      canAccessDemoComponent('guide.publicListings', userId, admin),
      hiddenDemoEntityIds('STORY', userId, admin),
      hiddenDemoEntityIds('USER', userId, admin),
      hiddenDemoEntityIds('GUIDE', userId, admin),
    ]);

    // Fetch both content types in parallel
    const [stories, reels] = await Promise.all([
      canSeeStories ? prisma.travelStory.findMany({
        where: { AND: [cursorFilter, { createdAt: { gt: new Date(Date.now() - 86_400_000) } },
          { id: { notIn: hiddenStories } }, { OR: [{ userId: null }, { userId: { notIn: hiddenUsers } }] }] },
        include: { user: { include: { profile: true } } },
        orderBy: { createdAt: 'desc' },
        take: limit,
      }) : Promise.resolve([]),
      canSeeGuides ? prisma.guideReel.findMany({
        where: { AND: [cursorFilter, { guideProfileId: { notIn: hiddenGuides } },
          { guide: { userId: { notIn: hiddenUsers } } }] },
        orderBy: { createdAt: 'desc' },
        take: limit,
        include: {
          guide: {
            include: {
              user: {
                include: { profile: true },
              },
            },
          },
        },
      }) : Promise.resolve([]),
    ]);

    const storyIds = stories.map((story) => story.id);
    const storyLikeCounts = storyIds.length ? await prisma.storyLike.groupBy({
      by: ['storyId'], where: { storyId: { in: storyIds }, userId: { notIn: hiddenUsers } }, _count: { _all: true },
    }) : [];
    const likesByStory = new Map(storyLikeCounts.map((row) => [row.storyId, row._count._all]));

    // Normalize stories
    const normalizedStories = stories.map((s) => ({
      id: s.id,
      sourceType: 'STORY' as const,
      userId: s.userId ?? null,
      title: s.title,
      coverImg: s.coverImg,
      // A story can itself be a video; coverImg is only its poster frame.
      mediaUrl: s.mediaUrl,
      mediaType: s.mediaType,
      authorName: s.user?.profile ? `${s.user.profile.firstName} ${s.user.profile.lastName || ''}`.trim() : s.authorName,
      authorAvatar: s.user?.profile ? s.user.profile.avatarUrl : s.authorAvatar,
      location: s.location,
      likesCount: likesByStory.get(s.id) ?? 0,
      hasReel: s.hasReel,
      content: s.content,
      createdAt: s.createdAt,
    }));

    // Normalize reels
    const normalizedReels = reels.map((r) => {
      const profile = r.guide?.user?.profile;
      // Null, not "Verified Guide". A guide who has not filled in their
      // profile is not verified - verification is an admin decision
      // (POST /guides/:id/verify), and this is the feed a traveller browses.
      const authorName = profile
        ? `${profile.firstName} ${profile.lastName || ''}`.trim()
        : null;
      const authorAvatar = profile?.avatarUrl ?? null;

      return {
        id: r.id,
        sourceType: 'REEL' as const,
        userId: r.guide.userId,
        title: r.caption || null,
        coverImg: r.thumbnailUrl ?? null,
        authorName,
        authorAvatar,
        // Reels carry no location. This was the literal string 'Guide
        // Tour' on every reel in the feed, rendered where the story
        // location goes.
        location: null,
        likesCount: r.likesCount,
        hasReel: true,
        content: r.caption || '',
        viewsCount: r.viewsCount,
        videoUrl: r.videoUrl,
        createdAt: r.createdAt,
      };
    });

    // Merge and sort by createdAt descending
    const merged = [...normalizedStories, ...normalizedReels]
      .sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime())
      .slice(0, limit);

    const lastItem = merged[merged.length - 1];
    const nextCursor = merged.length === limit && lastItem
      ? lastItem.createdAt.toISOString()
      : null;

    return res.status(200).json({ ok: true, data: merged, meta: { cursor: nextCursor ?? undefined } });
  } catch (err) {
    logger.error('[Feed] Get unified feed error:', err);
    return res.status(500).json({ ok: false, error: { code: 'INTERNAL', message: 'Failed to retrieve feed' } });
  }
});

export default router;
