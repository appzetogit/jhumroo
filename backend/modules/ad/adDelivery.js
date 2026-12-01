import Ad from '../../models/Ad.model.js';
import AdReach from '../../models/AdReach.model.js';
import { escapeRegex } from '../../utils/regex.js';

const DAY = 86400000;
const IST = 330 * 60000;

/** Calendar day in IST as 'YYYY-MM-DD' — the key for ad.daily. */
export const dayKey = (d = new Date()) => new Date(new Date(d).getTime() + IST).toISOString().slice(0, 10);

const keyDiff = (a, b) => Math.round((Date.parse(a) - Date.parse(b)) / DAY);

/**
 * Max unique reach this ad may gain today so the slab's reach is spread over its dates.
 * Shortfall from earlier days rolls into the remaining days. Infinity = no cap (legacy/admin ads).
 */
export const dailyCap = (ad, now = new Date()) => {
  if (!ad.reachTarget) return Infinity;
  const today = dayKey(now);
  const todayReach = ad.daily?.[today]?.reach || 0;
  const remaining = ad.reachTarget - ((ad.stats?.reachCount || 0) - todayReach);
  if (remaining <= 0) return 0;
  const daysLeft = ad.endDate ? keyDiff(dayKey(ad.endDate), today) + 1 : 1;
  return Math.ceil(remaining / Math.max(1, daysLeft));
};

/** Mongo filter: ads that may be shown to this viewer right now (targeting + dates + paid + reach left). */
export const servableAdsQuery = (user) => {
  const todayStart = new Date();
  todayStart.setHours(0, 0, 0, 0);
  const and = [
    { 'media.url': { $nin: [null, ''] } },
    { $or: [{ paymentStatus: 'paid' }, { onModel: 'Admin' }, { paymentStatus: { $exists: false } }] },
    { $or: [{ startDate: { $exists: false } }, { startDate: null }, { startDate: { $lte: new Date() } }] },
    { $or: [{ endDate: { $exists: false } }, { endDate: null }, { endDate: { $gte: todayStart } }] },
    { $or: [{ reachTarget: null }, { $expr: { $lt: [{ $ifNull: ['$stats.reachCount', 0] }, '$reachTarget'] } }] }
  ];
  if (user) {
    const same = (v) => new RegExp(`^${escapeRegex(String(v || '').trim())}$`, 'i');
    const state = same(user.state);
    and.push(
      { $or: [{ targetCountry: { $exists: false } }, { targetCountry: '' }, { targetCountry: same(user.country || 'India') }] },
      { $or: [{ targetState: { $exists: false } }, { targetState: { $size: 0 } }, { targetState: state }] }
    );
    // A user who never gave a district (signed up before it was asked) is matched at state level.
    if (user.district) {
      and.push({
        $or: [
          { targetDistricts: { $exists: false } },
          { targetDistricts: { $size: 0 } },
          { targetDistricts: same(user.district) },
          // Districts only narrow the states they were picked in; other targeted states stay whole.
          { targetDistrictStates: { $exists: true, $ne: [], $nin: [state] } }
        ]
      });
    }
  }
  return { isActive: true, status: 'approved', $and: and };
};

/** One ad for this feed page: under today's pace, preferring ads this viewer hasn't been reached by. */
export const pickAdForFeed = async (user) => {
  const ads = (await Ad.find(servableAdsQuery(user))
    .limit(30)
    .populate('user', 'username profilePicture isVerified')
    .lean()).filter((a) => a.user);
  const now = new Date();
  const today = dayKey(now);
  const paced = ads.filter((a) => (a.daily?.[today]?.reach || 0) < dailyCap(a, now));
  if (!paced.length) return null;
  let pool = paced;
  if (user) {
    const seen = new Set((await AdReach.find({ user: user._id, ad: { $in: paced.map((a) => a._id) } }, 'ad').lean())
      .map((r) => String(r.ad)));
    const fresh = paced.filter((a) => !seen.has(String(a._id)));
    if (fresh.length) pool = fresh;
  }
  // Feed goes to every viewer: drop payment + delivery internals.
  const { razorpayOrderId, razorpayPaymentId, razorpaySignature, paymentAmount, daily, slab, ...ad } =
    pool[Math.floor(Math.random() * pool.length)];
  return ad;
};
