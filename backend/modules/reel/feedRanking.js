// For You ranking (Instagram/TikTok style): fresh first, boosted by engagement, people you follow and topics
// you like; reels you already watched go to the end. Pure function, so one session's pages keep one order.
import { getCategoriesFromHashtags } from '../../utils/interestMapping.js';

const HOUR = 3600e3;
// Higher = newer reels win harder. 1.3: a 2h-old reel beats a day-old one unless the day-old one has far more engagement.
const GRAVITY = 1.3;

/** Stable 0..1 per (seed, reel): a new seed each app open varies the order, the same seed keeps pages consistent. */
export const jitter = (seed, id) => {
  let h = seed >>> 0;
  for (const ch of String(id)) h = Math.imul(h ^ ch.charCodeAt(0), 2654435761) >>> 0;
  return h / 4294967296;
};

/**
 * ctx: { now (ms), seed, followingSet, interests ({category: 0..1000, base 50}), dislikedCreators (Set),
 *        dislikedTopics (Set, lowercase) }
 */
export const scoreReel = (r, ctx) => {
  const ageH = Math.max(0, (ctx.now - new Date(r.createdAt).getTime()) / HOUR);
  const s = r.stats || {};
  const views = s.viewsCount || 0;
  const engagement =
    (s.likesCount || 0) + 2 * (s.commentsCount || 0) + 3 * (s.sharesCount || 0) + 3 * Math.max(s.savesCount || 0, s.bookmarksCount || 0);
  // Rate, not raw count: a new reel with few views but liked by most viewers ranks like a hit.
  const quality = 1 + Math.min(4, (10 * (engagement + 1)) / (views + 20));

  const creator = String(r.user?._id || r.user || '');
  let mult = ctx.followingSet?.has(creator) ? 2 : 1;

  const tags = (r.hashtags || []).map((t) => String(t).toLowerCase().replace('#', ''));
  const cats = getCategoriesFromHashtags(tags);
  if (ctx.interests) {
    const avg = cats.reduce((a, c) => a + (ctx.interests[c] ?? 50), 0) / cats.length;
    mult *= Math.min(3, Math.max(0.5, 1 + (avg - 50) / 200));
  }
  if (ctx.dislikedTopics?.size && [...cats, ...tags].some((t) => ctx.dislikedTopics.has(t))) mult *= 0.2;

  return ((quality * mult) / Math.pow(ageH + 2, GRAVITY)) * (0.75 + 0.5 * jitter(ctx.seed, r._id));
};

/** Unseen reels by score, then already-watched and "not interested" creators by score (so the feed never runs dry). */
export const rankFeed = (reels, ctx, seenSet = new Set()) => {
  const later = (r) => seenSet.has(String(r._id)) || !!ctx.dislikedCreators?.has(String(r.user?._id || r.user || ''));
  const scored = reels.map((r) => ({ r, s: scoreReel(r, ctx), late: later(r) }));
  scored.sort((a, b) => a.late - b.late || b.s - a.s);
  return scored.map((x) => x.r);
};
