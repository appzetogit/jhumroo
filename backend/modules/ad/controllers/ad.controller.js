import mongoose from 'mongoose';
import Ad from '../../../models/Ad.model.js';
import User from '../../../models/User.model.js';
import Admin from '../../../models/Admin.model.js';
import Like from '../../../models/Like.model.js';
import Comment from '../../../models/Comment.model.js';
import SystemSetting from '../../../models/SystemSetting.model.js';
import { asyncHandler } from '../../../middleware/errorHandler.js';
import { uploadToS3, getFileUrl, deleteFromS3 } from '../../../utils/s3.js';
import razorpayService from '../../../services/razorpay.service.js';
import AdReach from '../../../models/AdReach.model.js';
import { getIO, sendToUser } from '../../../config/socket.js';
import { dayKey, dailyCap, servableAdsQuery } from '../adDelivery.js';
import { ownsUploadKey } from '../../reel/controllers/reel.controller.js';
import fs from 'fs';

const DEFAULT_SLABS = [
  { price: 150, reach: 900 },
  { price: 300, reach: 2000 },
  { price: 500, reach: 3500 },
  { price: 1000, reach: 8000 }
];

// Admin-set slabs: pay `price` → ad reaches `reach` unique users over the chosen dates.
const getAdSlabs = async () => {
  const setting = await SystemSetting.findOne({ key: 'ads_slabs' }).lean();
  return setting?.value?.length ? setting.value : DEFAULT_SLABS;
};

/** Targeting list from multipart/JSON: a JSON array string, a single string, or an array → trimmed non-empty strings. */
export const toList = (v) => {
  if (v === undefined || v === null || v === '') return [];
  let list = v;
  if (typeof v === 'string') {
    try {
      list = v.trim().startsWith('[') ? JSON.parse(v) : [v];
    } catch {
      list = [];
    }
  }
  return (Array.isArray(list) ? list : [list]).map((s) => String(s).trim()).filter(Boolean);
};

/** Validates admin input; returns sorted slabs or an error string. */
export const parseSlabs = (input) => {
  if (!Array.isArray(input) || input.length < 1 || input.length > 10) return 'Provide 1 to 10 slabs';
  const slabs = input.map((s) => ({ price: Number(s?.price), reach: Number(s?.reach) }));
  if (slabs.some((s) => !Number.isInteger(s.price) || s.price <= 0 || !Number.isInteger(s.reach) || s.reach <= 0)) {
    return 'Price and reach must be whole numbers above 0';
  }
  if (new Set(slabs.map((s) => s.price)).size !== slabs.length) return 'Each slab needs a different price';
  return slabs.sort((a, b) => a.price - b.price);
};


/**
 * @desc    Create a new advertisement
 * @route   POST /api/ads
 * @access  Private
 */
/** Empty, a bare domain, or http(s) — never javascript:, intent:, data: etc. */
export const isSafeAdLink = (link) => {
  if (link === undefined || link === '') return true;
  if (typeof link !== 'string') return false;
  const l = link.trim();
  return !/^[a-z][a-z0-9+.-]*:/i.test(l) || /^https?:\/\//i.test(l);
};

export const createAd = asyncHandler(async (req, res) => {
  const mediaFile = req.files?.['media']?.[0];
  const musicFile = req.files?.['musicFile']?.[0];

  // The app sends no file: it opens Razorpay at once and attaches the S3 upload after payment (attachAdMedia).
  if (!mediaFile && req.admin) {
    return res.status(400).json({
      success: false,
      message: 'Please upload a video or photo for the advertisement'
    });
  }

  const { caption, link, targetCountry, targetState, targetDistricts, adType, whatsappNumber, welcomeMessage, musicName, isPlatformAd, startDate, endDate, slabPrice } = req.body;
  if (!isSafeAdLink(link)) return res.status(400).json({ success: false, message: 'Link must be a http(s) website address' });

  // Price comes from the admin slab, never from the client.
  let slab = null;
  if (!req.admin) {
    slab = (await getAdSlabs()).find((s) => s.price === Number(slabPrice));
    if (!slab) return res.status(400).json({ success: false, message: 'Please choose a valid ad plan.' });
  }

  // Validate WhatsApp number format if objective is Chat (WhatsApp)
  if (adType === 'chat') {
    if (!whatsappNumber) {
      return res.status(400).json({ success: false, message: 'Please enter the WhatsApp number' });
    }
    const whatsappRegex = /^\d{10}$/;
    if (!whatsappRegex.test(whatsappNumber.toString().trim())) {
      return res.status(400).json({ success: false, message: 'WhatsApp number must be exactly 10 digits and contain only numbers.' });
    }
  }

  const parsedDistricts = toList(targetDistricts);
  const parsedStates = toList(targetState);
  const parsedDistrictStates = toList(req.body.targetDistrictStates);

  // Validate date range for user ads
  let parsedStartDate = null;
  let parsedEndDate = null;
  let durationDays = 0;
  if (!req.admin) {
    if (!startDate || !endDate) {
      return res.status(400).json({ success: false, message: 'Please select a start date and end date for your advertisement.' });
    }
    parsedStartDate = new Date(startDate);
    parsedEndDate = new Date(endDate);
    const today = new Date();
    today.setHours(0, 0, 0, 0);
    parsedStartDate.setHours(0, 0, 0, 0);
    parsedEndDate.setHours(0, 0, 0, 0);
    if (parsedStartDate < today) {
      return res.status(400).json({ success: false, message: 'Start date cannot be in the past.' });
    }
    if (parsedEndDate <= parsedStartDate) {
      return res.status(400).json({ success: false, message: 'End date must be after start date.' });
    }
    durationDays = Math.round((parsedEndDate - parsedStartDate) / (1000 * 60 * 60 * 24));
    if (durationDays < 1) {
      return res.status(400).json({ success: false, message: 'Advertisement must run for at least 1 day.' });
    }
  }

  // Upload Media to S3 (old app builds / admin web still send it here)
  const s3Result = mediaFile ? await uploadToS3(mediaFile.path, 'ads', mediaFile.mimetype) : null;
  if (mediaFile) fs.unlinkSync(mediaFile.path);

  // Optional Music Upload
  let musicData = { name: musicName || '', url: '' };
  let musicResult = null;
  if (musicFile) {
    musicResult = await uploadToS3(musicFile.path, 'ads/music', musicFile.mimetype);
    fs.unlinkSync(musicFile.path);
    musicData.url = await getFileUrl(musicResult.key);
    if (!musicData.name) musicData.name = musicFile.originalname;
  }

  let onModel = 'User';
  let adUserId = req.user ? req.user._id : null;

  // Only assign Admin model if the requester is actually authenticated as an admin
  if (req.admin) {
    onModel = 'Admin';
    adUserId = req.admin._id;
  }

  const ad = await Ad.create({
    user: adUserId,
    onModel,
    media: s3Result ? {
      url: await getFileUrl(s3Result.key),
      publicId: s3Result.key,
      type: mediaFile.mimetype.startsWith('video') ? 'video' : 'image'
    } : undefined,
    caption: caption || '',
    link: link || '',
    adType: adType || 'shop',
    whatsappNumber: whatsappNumber || '',
    welcomeMessage: welcomeMessage || '',
    targetCountry: targetCountry || 'India',
    targetState: parsedStates,
    targetDistricts: parsedDistricts,
    targetDistrictStates: parsedDistricts.length ? parsedDistrictStates : undefined,
    music: musicResult ? {
      name: musicData.name,
      url: musicData.url,
      publicId: musicResult.key
    } : undefined,
    isActive: req.admin ? true : false,
    status: req.admin ? 'approved' : 'pending',
    paymentStatus: req.admin ? 'paid' : 'pending',
    startDate: parsedStartDate,
    endDate: parsedEndDate,
    durationDays,
    slab: slab || undefined,
    reachTarget: slab ? slab.reach : null
  });

  if (!req.admin) {
    try {
      const totalAmount = slab.price;

      const order = await razorpayService.createOrder({
        amount: totalAmount,
        receipt: `ad_${ad._id}`
      });

      ad.razorpayOrderId = order.id;
      ad.paymentAmount = totalAmount;
      await ad.save();


      return res.status(201).json({
        success: true,
        message: 'Advertisement created. Please complete the payment.',
        ad,
        order,
        razorpayKeyId: process.env.RAZORPAY_KEY_ID
      });
    } catch (paymentErr) {
      console.error('Error initiating payment for ad:', paymentErr);
      // Clean up the created ad if Razorpay order generation fails
      await ad.deleteOne();
      return res.status(500).json({
        success: false,
        message: paymentErr.message || 'Failed to initialize payment gateway'
      });
    }
  }

  res.status(201).json({
    success: true,
    message: 'Advertisement created successfully',
    ad
  });
});

/**
 * @desc    Get current user's advertisements
 * @route   GET /api/ads/me
 * @access  Private
 */
export const getMyAds = asyncHandler(async (req, res) => {
  const ads = await Ad.find({ 
    user: req.user._id, 
    onModel: 'User',
    $or: [{ paymentStatus: 'paid' }, { paymentStatus: { $exists: false } }] 
  })
    .sort({ createdAt: -1 });

  // Self-healing: sync actual like/comment counts from sub-collections
  const Like = (await import('../../../models/Like.model.js')).default;
  const Comment = (await import('../../../models/Comment.model.js')).default;

  const syncedAds = await Promise.all(ads.map(async (ad) => {
    const [actualLikes, actualComments] = await Promise.all([
      Like.countDocuments({ ad: ad._id }),
      Comment.countDocuments({ ad: ad._id, isDeleted: false, parentComment: null })
    ]);
    const adObj = ad.toObject();
    adObj.stats = { ...adObj.stats, likesCount: actualLikes, commentsCount: actualComments };
    const likesCount = ad.stats?.likesCount ?? 0;
    const commentsCount = ad.stats?.commentsCount ?? 0;
    if (likesCount !== actualLikes || commentsCount !== actualComments) {
      Ad.findByIdAndUpdate(ad._id, {
        $set: { 'stats.likesCount': actualLikes, 'stats.commentsCount': actualComments }
      }).catch(() => {});
    }
    return adObj;
  }));

  res.status(200).json({
    success: true,
    ads: syncedAds
  });
});

/**
 * @desc    Toggle ad status (active/inactive)
 * @route   PATCH /api/ads/:id/toggle
 * @access  Private
 */
export const toggleAdStatus = asyncHandler(async (req, res) => {
  const ad = await Ad.findById(req.params.id);

  if (!ad) {
    return res.status(404).json({
      success: false,
      message: 'Advertisement not found'
    });
  }

  if (!req.admin && ad.user.toString() !== req.user._id.toString()) {
    return res.status(403).json({
      success: false,
      message: 'Not authorized'
    });
  }

  if (!req.admin && !ad.isActive && !(ad.status === 'approved' && ad.paymentStatus === 'paid')) {
    return res.status(403).json({ success: false, message: 'Ad must be paid and approved before it can be activated' });
  }

  ad.isActive = !ad.isActive;
  await ad.save();

  res.status(200).json({
    success: true,
    message: `Ad is now ${ad.isActive ? 'active' : 'inactive'}`,
    ad
  });
});

/**
 * @desc    Delete an advertisement
 * @route   DELETE /api/ads/:id
 * @access  Private
 */
export const getAdAnalytics = asyncHandler(async (req, res) => {
  if (!mongoose.Types.ObjectId.isValid(req.params.id)) {
    return res.status(404).json({ success: false, message: 'Ad not found' });
  }
  const id = new mongoose.Types.ObjectId(req.params.id);
  // Ad + self-healing like/comment counts in one round trip (counts only leave here if the ad is the caller's).
  const [ad, actualLikes, actualComments] = await Promise.all([
    req.admin
      ? Ad.findById(id).populate('user', 'username fullName profilePicture')
      : Ad.findOne({ _id: id, user: req.user._id }),
    Like.countDocuments({ ad: id }),
    Comment.countDocuments({ ad: id, isDeleted: false, parentComment: null })
  ]);

  if (!ad || (req.admin && !ad.user)) {
    return res.status(404).json({ success: false, message: 'Ad not found' });
  }

  const likesCount = ad.stats?.likesCount ?? 0;
  const commentsCount = ad.stats?.commentsCount ?? 0;

  // Update if out of sync (not awaited: the response already carries the right numbers)
  if (likesCount !== actualLikes || commentsCount !== actualComments) {
    Ad.updateOne({ _id: id }, {
      $set: {
        'stats.likesCount': actualLikes,
        'stats.commentsCount': actualComments
      }
    }).catch(() => {});
    if (!ad.stats) ad.stats = {};
    ad.stats.likesCount = actualLikes;
    ad.stats.commentsCount = actualComments;
  }

  // Day-by-day series from start (or creation) to min(end, today), zero-filled.
  const daily = [];
  const stored = ad.daily || {};
  const today = dayKey();
  const last = ad.endDate && dayKey(ad.endDate) < today ? dayKey(ad.endDate) : today;
  for (let d = dayKey(ad.startDate || ad.createdAt); d <= last && daily.length < 366; d = dayKey(Date.parse(d) + 86400000)) {
    daily.push({ date: d, views: stored[d]?.views || 0, reach: stored[d]?.reach || 0, clicks: stored[d]?.clicks || 0 });
  }
  const cap = dailyCap(ad);

  res.json({ success: true, ad, daily, dailyCap: Number.isFinite(cap) ? cap : null });
});

export const deleteAd = asyncHandler(async (req, res) => {
  const ad = await Ad.findById(req.params.id);

  if (!ad) {
    return res.status(404).json({
      success: false,
      message: 'Advertisement not found'
    });
  }

  if (!req.admin && ad.user.toString() !== req.user._id.toString()) {
    return res.status(403).json({
      success: false,
      message: 'Not authorized'
    });
  }

  await ad.deleteOne();

  res.status(200).json({
    success: true,
    message: 'Advertisement deleted successfully'
  });
});

/**
 * @desc    Get all advertisements (Admin)
 * @route   GET /api/ads/admin/all
 * @access  Private/Admin
 */
export const getAllAds = asyncHandler(async (req, res) => {
  if (!req.admin) return res.status(403).json({ success: false, message: 'Not authorized as admin' });

  const ads = await Ad.find({ onModel: 'Admin' })

    .populate('user', 'username profilePicture fullName email')
    .sort({ createdAt: -1 });

  const activeAdminAds = ads.filter(ad => ad.user);

  res.status(200).json({
    success: true,
    ads: activeAdminAds
  });
});

/**
 * @desc    Get all user advertisements (Admin)
 * @route   GET /api/ads/admin/user-ads
 * @access  Private/Admin
 */
export const getUserAds = asyncHandler(async (req, res) => {
  if (!req.admin) return res.status(403).json({ success: false, message: 'Not authorized as admin' });

  const ads = await Ad.find({ onModel: 'User', $or: [{ paymentStatus: 'paid' }, { paymentStatus: { $exists: false } }] })
    .populate('user', 'username profilePicture fullName email')
    .sort({ createdAt: -1 });

  const activeUserAds = ads.filter(ad => ad.user);

  // Self-healing: sync actual like/comment counts from sub-collections
  const Like = (await import('../../../models/Like.model.js')).default;
  const Comment = (await import('../../../models/Comment.model.js')).default;

  const syncedAds = await Promise.all(activeUserAds.map(async (ad) => {
    const [actualLikes, actualComments] = await Promise.all([
      Like.countDocuments({ ad: ad._id }),
      Comment.countDocuments({ ad: ad._id, isDeleted: false, parentComment: null })
    ]);
    const adObj = ad.toObject();
    adObj.stats = {
      ...adObj.stats,
      likesCount: actualLikes,
      commentsCount: actualComments
    };
    const likesCount = ad.stats?.likesCount ?? 0;
    const commentsCount = ad.stats?.commentsCount ?? 0;
    // Update DB if stale
    if (likesCount !== actualLikes || commentsCount !== actualComments) {
      Ad.findByIdAndUpdate(ad._id, {
        $set: { 'stats.likesCount': actualLikes, 'stats.commentsCount': actualComments }
      }).catch(() => {});
    }
    return adObj;
  }));

  res.status(200).json({
    success: true,
    ads: syncedAds
  });
});


/**
 * @desc    Get ads for feed based on user state
 * @route   GET /api/ads/feed
 * @access  Private
 */
export const getAdsForFeed = asyncHandler(async (req, res) => {
  const ads = await Ad.find(servableAdsQuery(req.user)).populate('user', 'username profilePicture').limit(5);

  const activeAds = ads.filter(ad => ad.user);

  res.status(200).json({
    success: true,
    ads: activeAds
  });
});

/**
 * @desc    Track ad view
 * @route   POST /api/ads/:id/view
 * @access  Public
 */
const STATS_FIELDS = 'user onModel stats daily reachTarget isActive completedAt endDate';

/** Push fresh numbers to the ad owner's open Ads Manager / dashboard. */
// ponytail: one emit per view/click; throttle per ad if a single ad passes ~50 events/s.
const emitAdStats = (ad) => {
  if (!ad || ad.onModel !== 'User') return;
  const today = dayKey();
  sendToUser(ad.user, 'ad_stats_updated', {
    adId: String(ad._id),
    stats: ad.stats,
    isActive: ad.isActive,
    completedAt: ad.completedAt || null,
    day: today,
    today: ad.daily?.[today] || {},
    dailyCap: Number.isFinite(dailyCap(ad)) ? dailyCap(ad) : null
  });
};

export const trackView = asyncHandler(async (req, res) => {
  if (!mongoose.isValidObjectId(req.params.id)) return res.status(400).json({ success: false });
  // Paused/finished ad still open on someone's screen: don't spend the advertiser's paid reach.
  if (!(await Ad.exists({ _id: req.params.id, isActive: true, status: 'approved' }))) return res.status(200).json({ success: true });
  const today = dayKey();
  let newReach = false;
  if (req.user) {
    // Upsert counts a person once even before the unique index exists; the index closes the concurrent race.
    try {
      const r = await AdReach.updateOne(
        { ad: req.params.id, user: req.user._id },
        { $setOnInsert: { createdAt: new Date() } },
        { upsert: true }
      );
      newReach = r.upsertedCount === 1;
    } catch (e) {
      if (e.code !== 11000) throw e; // 11000 = same person raced in twice → view only
    }
  }
  const inc = { 'stats.viewsCount': 1, [`daily.${today}.views`]: 1 };
  if (newReach) Object.assign(inc, { 'stats.reachCount': 1, [`daily.${today}.reach`]: 1 });
  let ad = await Ad.findByIdAndUpdate(req.params.id, { $inc: inc }, { new: true, projection: STATS_FIELDS }).lean();
  // Slab reach delivered → stop serving.
  if (ad?.reachTarget && ad.isActive && ad.stats.reachCount >= ad.reachTarget) {
    ad = await Ad.findByIdAndUpdate(ad._id, { $set: { isActive: false, completedAt: new Date() } }, { new: true, projection: STATS_FIELDS }).lean();
  }
  emitAdStats(ad);
  res.status(200).json({ success: true });
});

/**
 * @desc    Track ad click
 * @route   POST /api/ads/:id/click
 * @access  Public
 */
export const trackClick = asyncHandler(async (req, res) => {
  if (!mongoose.isValidObjectId(req.params.id)) return res.status(400).json({ success: false });
  const ad = await Ad.findByIdAndUpdate(
    req.params.id,
    { $inc: { 'stats.clicksCount': 1, [`daily.${dayKey()}.clicks`]: 1 } },
    { new: true, projection: STATS_FIELDS }
  ).lean();
  emitAdStats(ad);
  res.status(200).json({ success: true });
});
/**
 * @desc    Update an advertisement
 * @route   PUT /api/ads/:id
 * @access  Private/Admin
 */
export const updateAd = asyncHandler(async (req, res) => {
  const ad = await Ad.findById(req.params.id);

  if (!ad) {
    return res.status(404).json({
      success: false,
      message: 'Advertisement not found'
    });
  }

  if (!req.admin && ad.user.toString() !== req.user._id.toString()) {
    return res.status(403).json({
      success: false,
      message: 'Not authorized to edit this advertisement'
    });
  }

  const { caption, link, targetCountry, targetState, targetDistricts, adType, whatsappNumber, welcomeMessage, musicName, isActive } = req.body;
  if (!isSafeAdLink(link)) return res.status(400).json({ success: false, message: 'Link must be a http(s) website address' });
  const mediaFile = req.files?.['media']?.[0];
  const musicFile = req.files?.['musicFile']?.[0];

  // Validate WhatsApp number if objective is Chat (WhatsApp)
  const resolvedAdType = adType !== undefined ? adType : ad.adType;
  if (resolvedAdType === 'chat') {
    const resolvedWhatsapp = whatsappNumber !== undefined ? whatsappNumber : ad.whatsappNumber;
    if (!resolvedWhatsapp) {
      return res.status(400).json({ success: false, message: 'Please enter the WhatsApp number' });
    }
    const whatsappRegex = /^\d{10}$/;
    if (!whatsappRegex.test(resolvedWhatsapp.toString().trim())) {
      return res.status(400).json({ success: false, message: 'WhatsApp number must be exactly 10 digits and contain only numbers.' });
    }
  }

  // Update basic fields
  if (caption !== undefined) ad.caption = caption;
  if (link !== undefined) ad.link = link;

  if (adType !== undefined) ad.adType = adType;
  if (whatsappNumber !== undefined) ad.whatsappNumber = whatsappNumber;
  if (welcomeMessage !== undefined) ad.welcomeMessage = welcomeMessage;
  if (isActive !== undefined) {
    const wantActive = isActive === 'true' || isActive === true;
    // Users can pause anytime, but only (re)activate a paid + approved ad.
    if (req.admin || !wantActive || (ad.status === 'approved' && ad.paymentStatus === 'paid')) {
      ad.isActive = wantActive;
    }
  }

  if (targetCountry !== undefined) ad.targetCountry = targetCountry;
  if (targetState !== undefined) ad.targetState = toList(targetState);
  if (targetDistricts !== undefined) ad.targetDistricts = toList(targetDistricts);
  if (req.body.targetDistrictStates !== undefined) ad.targetDistrictStates = toList(req.body.targetDistrictStates);

  // Optional Media Replacement
  if (mediaFile) {
    // Delete old media from S3
    if (ad.media?.publicId) {
      await deleteFromS3(ad.media.publicId);
    }

    const s3Result = await uploadToS3(mediaFile.path, 'ads', mediaFile.mimetype);
    fs.unlinkSync(mediaFile.path);
    ad.media = {
      url: await getFileUrl(s3Result.key),
      publicId: s3Result.key,
      type: mediaFile.mimetype.startsWith('video') ? 'video' : 'image'
    };
  }

  // Optional Music Replacement
  if (musicFile) {
    // Delete old music from S3
    if (ad.music?.publicId) {
      await deleteFromS3(ad.music.publicId);
    }

    const musicResult = await uploadToS3(musicFile.path, 'ads/music', musicFile.mimetype);
    fs.unlinkSync(musicFile.path);
    ad.music = {
      name: musicName || musicFile.originalname,
      url: await getFileUrl(musicResult.key),
      publicId: musicResult.key
    };
  } else if (musicName && ad.music) {
    ad.music.name = musicName;
  }

  // A user editing what viewers see (media/link/caption/etc.) sends the ad back for review,
  // so an approved ad can't be swapped for unreviewed content.
  const contentChanged = ['caption', 'link', 'adType', 'whatsappNumber', 'welcomeMessage', 'media', 'music']
    .some((f) => ad.isModified(f));
  if (!req.admin && contentChanged && ad.status === 'approved') {
    ad.status = 'pending';
    ad.isActive = false;
  }

  await ad.save();

  res.status(200).json({
    success: true,
    message: 'Advertisement updated successfully',
    ad
  });
});

/**
 * @desc    Review advertisement (Approve/Reject) (Admin)
 * @route   PATCH /api/ads/:id/review
 * @access  Private/Admin
 */
export const reviewAd = asyncHandler(async (req, res) => {
  if (!req.admin) {
    return res.status(403).json({
      success: false,
      message: 'Not authorized as admin'
    });
  }

  const { status } = req.body;
  if (!status || !['approved', 'rejected', 'pending'].includes(status)) {
    return res.status(400).json({
      success: false,
      message: 'Please provide a valid status: approved, rejected, or pending'
    });
  }

  const ad = await Ad.findById(req.params.id);
  if (!ad) {
    return res.status(404).json({
      success: false,
      message: 'Advertisement not found'
    });
  }

  ad.status = status;
  if (status === 'approved') {
    ad.isActive = true;
  } else if (status === 'rejected') {
    ad.isActive = false;
  }
  await ad.save();

  res.status(200).json({
    success: true,
    message: `Advertisement status updated to ${status}`,
    ad
  });
});

/**
 * @desc    Verify Razorpay payment signature
 * @route   POST /api/ads/verify-payment
 * @access  Private
 */
export const verifyAdPayment = asyncHandler(async (req, res) => {
  const { adId, razorpay_order_id, razorpay_payment_id, razorpay_signature } = req.body;

  if (!adId || !razorpay_order_id || !razorpay_payment_id || !razorpay_signature) {
    return res.status(400).json({
      success: false,
      message: 'Missing required payment verification parameters'
    });
  }

  const ad = await Ad.findById(adId);
  if (!ad || !ad.user || ad.user.toString() !== req.user._id.toString()) {
    return res.status(404).json({
      success: false,
      message: 'Advertisement not found'
    });
  }

  if (ad.paymentStatus === 'paid') {
    return res.status(400).json({ success: false, message: 'This advertisement is already paid.' });
  }

  // The signed order must be THIS ad's order — otherwise a cheap ad's payment could pay for a pricier one.
  if (!ad.razorpayOrderId || razorpay_order_id !== ad.razorpayOrderId) {
    return res.status(400).json({ success: false, message: 'Payment does not belong to this advertisement.' });
  }

  // Verify Razorpay signature
  const isSignatureValid = razorpayService.verifySignature(
    razorpay_order_id,
    razorpay_payment_id,
    razorpay_signature
  );

  if (!isSignatureValid) {
    ad.paymentStatus = 'failed';
    await ad.save();
    return res.status(400).json({
      success: false,
      message: 'Invalid payment signature. Verification failed.'
    });
  }

  // Update payment status
  ad.paymentStatus = 'paid';
  ad.razorpayPaymentId = razorpay_payment_id;
  ad.razorpaySignature = razorpay_signature;
  // Paid = live. Admin can still reject/pause later; the feed respects start/end dates.
  ad.status = 'approved';
  ad.isActive = !!ad.media?.url; // goes live once attachAdMedia lands the upload
  await ad.save();

  res.status(200).json({
    success: true,
    message: 'Payment verified successfully. Your ad is live.',
    ad
  });
});

/**
 * @desc    Attach the media the app uploaded straight to S3 (reels' create-upload-url) to a paid ad
 * @route   POST /api/ads/:id/media   { key, videoId, mediaType: 'video'|'image', musicName? } + optional musicFile
 * @access  Private
 */
export const attachAdMedia = asyncHandler(async (req, res) => {
  const musicFile = req.files?.['musicFile']?.[0];
  const drop = () => musicFile && fs.unlink(musicFile.path, () => {});
  const { key, videoId, mediaType, musicName } = req.body;
  const ad = await Ad.findById(req.params.id);
  if (!ad || ad.onModel !== 'User' || String(ad.user) !== String(req.user._id)) {
    drop();
    return res.status(404).json({ success: false, message: 'Advertisement not found' });
  }
  // Only the first upload of a paid ad: replacing approved media goes through updateAd (back to review).
  if (ad.paymentStatus !== 'paid' || ad.media?.url) {
    drop();
    return res.status(400).json({ success: false, message: ad.media?.url ? 'This ad already has media.' : 'Please complete the payment first.' });
  }
  if (!ownsUploadKey(req, key, videoId) || !['video', 'image'].includes(mediaType)) {
    drop();
    return res.status(400).json({ success: false, message: 'Invalid upload' });
  }

  ad.media = { url: await getFileUrl(key), publicId: key, type: mediaType };
  if (musicFile) {
    const m = await uploadToS3(musicFile.path, 'ads/music', musicFile.mimetype);
    drop();
    ad.music = { name: musicName || musicFile.originalname, url: await getFileUrl(m.key), publicId: m.key };
  }
  ad.isActive = ad.status === 'approved';
  await ad.save();
  res.status(200).json({ success: true, message: 'Your ad is uploaded and live.', ad });
});

/**
 * @desc    Get current ads pricing
 * @route   GET /api/ads/pricing
 * @access  Public
 */
export const getAdsPricingRoute = asyncHandler(async (req, res) => {
  res.status(200).json({ success: true, slabs: await getAdSlabs() });
});

/**
 * @desc    Get ads pricing (Admin)
 * @route   GET /api/ads/admin/pricing
 * @access  Private/Admin
 */
export const getAdsPricingAdminRoute = asyncHandler(async (req, res) => {
  if (!req.admin) {
    return res.status(403).json({
      success: false,
      message: 'Not authorized as admin'
    });
  }

  res.status(200).json({ success: true, slabs: await getAdSlabs() });
});

/**
 * @desc    Update ads pricing (Admin)
 * @route   PUT /api/ads/admin/pricing
 * @access  Private/Admin
 */
export const updateAdsPricingAdminRoute = asyncHandler(async (req, res) => {
  if (!req.admin) {
    return res.status(403).json({
      success: false,
      message: 'Not authorized as admin'
    });
  }

  const slabs = parseSlabs(req.body.slabs);
  if (typeof slabs === 'string') return res.status(400).json({ success: false, message: slabs });

  await SystemSetting.findOneAndUpdate({ key: 'ads_slabs' }, { key: 'ads_slabs', value: slabs }, { upsert: true });

  // Push new slabs to every open Create Ad screen.
  try {
    getIO().emit('ads_pricing_updated', { slabs });
  } catch (err) {
    console.error('[Ads] pricing broadcast failed:', err.message);
  }

  res.status(200).json({ success: true, message: 'Ad plans updated successfully', slabs });
});

/**
 * @desc    Get all user advertisements with paid status (Admin)
 * @route   GET /api/ads/admin/payment-records
 * @access  Private/Admin
 */
export const getAdsPaymentRecordsAdminRoute = asyncHandler(async (req, res) => {
  if (!req.admin) {
    return res.status(403).json({
      success: false,
      message: 'Not authorized as admin'
    });
  }

  const ads = await Ad.find({ onModel: 'User', paymentStatus: 'paid' })
    .populate('user', 'username profilePicture fullName email')
    .sort({ updatedAt: -1 });

  res.status(200).json({
    success: true,
    ads
  });
});
