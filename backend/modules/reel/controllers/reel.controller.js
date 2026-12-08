import mongoose from 'mongoose';
import Reel from '../../../models/Reel.model.js';
import Ad from '../../../models/Ad.model.js';
import Like from '../../../models/Like.model.js';
import SavedReel from '../../../models/SavedReel.model.js';
import Comment from '../../../models/Comment.model.js';
import User from '../../../models/User.model.js';
import Follow from '../../../models/Follow.model.js';
import Report from '../../../models/Report.model.js';
import { createNotification } from '../../../utils/notificationService.js';
import { asyncHandler } from '../../../middleware/errorHandler.js';
import { uploadToS3, getPresignedUploadUrl, getFileUrl, getPresignedDownloadUrl, deleteFromS3, deleteFromS3ByUrl, createMultipart, completeMultipart, convertToCdnUrl } from '../../../utils/s3.js';
import { enqueueEncode } from '../../../utils/encodeQueue.js';
import RecommendationEngine from '../../../utils/recommendationEngine.js';
import WatchAnalytics from '../../../models/WatchAnalytics.model.js';
import ReelView from '../../../models/ReelView.model.js';
import { isUserAllowedToViewReels } from '../../../utils/geoHelper.js';
import { getIO } from '../../../config/socket.js';
import { pickAdForFeed } from '../../ad/adDelivery.js';
import { rankFeed } from '../feedRanking.js';
import UserPreference from '../../../models/UserPreference.model.js';
import fs from 'fs';
import axios from 'axios';
import ffmpeg from 'fluent-ffmpeg';
import { escapeRegex } from '../../../utils/regex.js';

// Premium creators get Ultra HD (1080p, higher bitrate) processing.
const hdFor = (u) => ({ hd: Boolean(u?.isPremium && u?.premiumExpiresAt && new Date(u.premiumExpiresAt) > new Date()) });
// Longest video a user may post, seconds: premium 2:10, free 60 s (the app enforces the same in Create).
const maxVideoSec = (u) => (hdFor(u).hd ? 130 : 60);
const probeDuration = (url) =>
  new Promise((resolve) => ffmpeg.ffprobe(url, (err, m) => resolve(err ? 0 : Number(m?.format?.duration) || 0)));

/**
 * Safely parses location fields from the client
 */
const parseLocation = (loc) => {
  if (!loc) return undefined;
  if (typeof loc === 'object') {
    return loc.name ? loc : { name: loc.title || loc.name };
  }
  if (typeof loc === 'string') {
    try {
      const parsed = JSON.parse(loc);
      if (parsed && typeof parsed === 'object') {
        return parsed.name ? parsed : { name: parsed.title || parsed.name || loc };
      }
    } catch (e) {
      // Plain text location string
      return { name: loc };
    }
  }
  return undefined;
};

/**
 * Helper to handle mention notifications for Reels
 */
const handleMentionNotifications = (reel, currentUserId) => {
  if (reel.mentions && reel.mentions.length > 0) {
    reel.mentions.forEach(mentionUserId => {
      if (mentionUserId.toString() !== currentUserId.toString()) {
        createNotification({
          recipient: mentionUserId,
          sender: currentUserId,
          type: 'mention',
          reel: reel._id,
          text: 'mentioned you in a post'
        }).catch(err => console.error('[handleMentionNotifications] failed:', err));
      }
    });
  }
};

/**
 * Helper to get all user IDs that should be hidden from req.user
 * (Users blocked by req.user OR users who blocked req.user)
 */
const getBlockedUserIds = async (user) => {
  if (!user || !user._id) return [];

  const [currentUser, blockedMeUsers, reportedUsers] = await Promise.all([
    User.findById(user._id).select('blockedUsers'),
    User.find({ blockedUsers: user._id }).select('_id'),
    Report.find({ reportedBy: user._id, reportType: 'User' }).select('reportedItem')
  ]);

  const blockedByMe = (currentUser?.blockedUsers || []).map(id => id.toString());
  const blockedMe = (blockedMeUsers || []).map(u => u._id.toString());
  const reportedByUser = (reportedUsers || []).map(r => r.reportedItem ? r.reportedItem.toString() : null).filter(Boolean);

  const allHiddenIds = [...new Set([...blockedByMe, ...blockedMe, ...reportedByUser])];
  return allHiddenIds.map(id => new mongoose.Types.ObjectId(id));
};

/**
 * @desc    Get presigned URL for direct S3 upload
 * @route   POST /api/reels/create-upload-url
 * @access  Private
 */
export const createUploadUrl = asyncHandler(async (req, res) => {
  const { contentType, fileName } = req.body;
  // Only video/photo uploads; anything else (text/html, image/svg+xml) would be served from our CDN as-is → XSS.
  if (typeof contentType !== 'string' || !/^(video\/[a-z0-9.+-]+|image\/(jpeg|png|webp|gif|heic|heif))$/i.test(contentType)) {
    return res.status(400).json({ success: false, message: 'Only video or image uploads are allowed' });
  }
  const safeName = String(fileName || 'video').replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 80);
  const videoId = new mongoose.Types.ObjectId();
  const key = `uploads/raw/${req.user._id}/${videoId}-${safeName}`;

  // New app builds send `size` → resumable multipart upload. Old builds (no size) keep the single PUT.
  if (req.body.size !== undefined) {
    const size = Number(req.body.size);
    if (!Number.isFinite(size) || size <= 0 || size > MAX_UPLOAD_BYTES) {
      return res.status(400).json({ success: false, message: 'Video is too large to upload' });
    }
    const multipart = await createMultipart(key, contentType, size);
    return res.status(200).json({ success: true, key, videoId, ...multipart });
  }

  const uploadUrl = await getPresignedUploadUrl(key, contentType);

  res.status(200).json({
    success: true,
    uploadUrl,
    key,
    videoId
  });
});

const MAX_UPLOAD_BYTES = 2 * 1024 * 1024 * 1024;

/** The key/videoId pair must be the one createUploadUrl issued to THIS user. */
export const ownsUploadKey = (req, key, videoId) =>
  typeof key === 'string' && mongoose.Types.ObjectId.isValid(videoId) &&
  key.startsWith(`uploads/raw/${req.user._id}/${videoId}-`) && !key.includes('..');

/**
 * @desc    Stitch the parts of a multipart upload into one S3 object
 * @route   POST /api/reels/complete-multipart
 * @access  Private
 */
export const completeMultipartUpload = asyncHandler(async (req, res) => {
  const { key, videoId, uploadId, parts } = req.body;
  if (!ownsUploadKey(req, key, videoId) || typeof uploadId !== 'string' || !Array.isArray(parts) || !parts.length ||
      !parts.every((p) => Number.isInteger(p?.PartNumber) && typeof p?.ETag === 'string')) {
    return res.status(400).json({ success: false, message: 'Invalid upload' });
  }
  await completeMultipart(key, uploadId, parts.map(({ PartNumber, ETag }) => ({ PartNumber, ETag })));
  res.status(200).json({ success: true });
});

/**
 * @desc    Mark upload as complete and trigger processing
 * @route   POST /api/reels/complete-upload
 * @access  Private
 */
export const completeUpload = asyncHandler(async (req, res) => {
  const { 
    videoId, 
    key, 
    caption, 
    audience, 
    allowComments, 
    allowDuet, 
    allowStitch, 
    allowDownload, 
    highQuality,
    saveToDevice,
    autoCaptions,
    captionLanguage,
    isAgeRestricted,
    location, 
    music,
    edits,
    thumbnailUrl,  // Optional: client-generated cover thumbnail
    isRemix,
    originalReel,
    tagged
  } = req.body;

  // Otherwise a user could point a reel at someone else's S3 object and later delete it via deleteReel.
  if (!ownsUploadKey(req, key, videoId)) {
    return res.status(400).json({ success: false, message: 'Invalid upload key' });
  }
  // Retry after a lost response (weak network): the reel already exists, so report success, don't 500.
  const existing = await Reel.findById(videoId);
  if (existing) return res.status(200).json({ success: true, message: 'Reel published successfully', reel: existing });

  // Photos are served as-is: ffmpeg would turn the JPEG into a 1-frame MP4.
  const isPhoto = /\.(jpe?g|png|webp|gif|heic|heif)$/i.test(key);

  if ((isRemix === 'true' || isRemix === true) && originalReel) {
    const sourceReel = await Reel.findById(originalReel).select('allowDuet');
    if (sourceReel && sourceReel.allowDuet === false) {
      return res.status(403).json({ success: false, message: 'The creator of this reel has disabled duet/remix' });
    }
  }

  // Get raw video URL
  const rawUrl = await getFileUrl(key);

  // Length limit (old app builds and tampered clients skip the app's own check). 2 s grace for encoder
  // rounding; an unreadable file passes here and the encode's -t cap still cuts it.
  if (!isPhoto) {
    const max = maxVideoSec(req.user);
    // The upload is left in place: a Retry from the app probes it again and is refused again.
    if ((await probeDuration(rawUrl)) > max + 2) {
      return res.status(400).json({ success: false, message: `Videos can be up to ${max > 60 ? '2:10' : '60 seconds'}` });
    }
  }

  // Create reel record — mark as 'completed' immediately so it shows
  // in the feed right away. Background processing will update the
  // video URL and thumbnail once FFmpeg finishes.
  const reel = new Reel({
    _id: videoId,
    ...(isPhoto && { isPhoto: true, postType: 'photo' }),
    user: req.user._id,
    video: {
      url: rawUrl,
      publicId: key,
      thumbnail: convertToCdnUrl(thumbnailUrl) || '', // client cover arrives as a bare (private) S3 URL
      duration: 0, // Will be updated after processing
    },
    rawVideoUrl: rawUrl,
    caption: caption || '',
    audience: audience || 'everyone',
    allowComments: allowComments !== 'false' && allowComments !== false,
    allowDuet: allowDuet !== 'false' && allowDuet !== false,
    allowStitch: allowStitch !== 'false' && allowStitch !== false,
    allowDownload: allowDownload !== 'false' && allowDownload !== false,
    highQuality: highQuality !== 'false' && highQuality !== false,
    saveToDevice: saveToDevice !== 'false' && saveToDevice !== false,
    autoCaptions: autoCaptions !== 'false' && autoCaptions !== false,
    captionLanguage: captionLanguage || 'English',
    isAgeRestricted: isAgeRestricted === 'true' || isAgeRestricted === true,
    location: parseLocation(location),
    isRemix: isRemix === 'true' || isRemix === true,
    originalReel: originalReel || undefined,
    music: music ? {
      name: music.title || music.name || 'Original Sound',
      artist: music.artist || 'Original Artist',
      url: music.url,
      thumbnail: music.thumbnail || '',
      audioId: music._id || music.id,
      startTime: music.clipStart || music.startTime || 0,
      duration: music.clipDuration || music.duration || 15
    } : undefined,
    edits: edits ? (typeof edits === 'string' ? JSON.parse(edits) : edits) : undefined,
    status: 'completed'  // Immediately visible in feed
  });
  // Tag people → mentions (same privacy rules + notification as @name in the caption; see extractMentions).
  if (Array.isArray(tagged)) {
    reel.$locals.tagged = tagged.filter((u) => typeof u === 'string').slice(0, 20).map((u) => u.toLowerCase());
  }
  await reel.save();

  // Update user reel count
  await User.findByIdAndUpdate(req.user._id, {
    $inc: { 'stats.reelsCount': 1 }
  });

  // Handle mentions
  handleMentionNotifications(reel, req.user._id);

  // Non-blocking background processing (merges audio, extracts duration)
  // This will update the video URL and thumbnail once done.
  // Reel is already 'completed' with the raw URL; on failure it simply stays that way.
  // Only overwrite thumbnail if client didn't provide one.
  if (!isPhoto) enqueueEncode({ reelId: reel._id, key, music: reel.music, ...hdFor(req.user), setThumbnail: !thumbnailUrl, fallbackOnFail: false });

  res.status(201).json({
    success: true,
    message: 'Reel published successfully',
    reel
  });
});

/**
 * @desc    Create a new reel (Legacy / Small files)
 * @route   POST /api/reels
 * @access  Private
 */
export const createReel = asyncHandler(async (req, res) => {
  if (!req.file) {
    return res.status(400).json({
      success: false,
      message: 'Please upload a video'
    });
  }

  const { 
    caption, 
    musicName, 
    allowComments, 
    allowDuet, 
    allowStitch, 
    allowDownload, 
    highQuality,
    saveToDevice,
    autoCaptions,
    captionLanguage,
    isAgeRestricted,
    location, 
    music,
    edits, 
    audience,
    isRemix,
    originalReel
  } = req.body;

  if ((isRemix === 'true' || isRemix === true) && originalReel) {
    const sourceReel = await Reel.findById(originalReel).select('allowDuet');
    if (sourceReel && sourceReel.allowDuet === false) {
      return res.status(403).json({ success: false, message: 'The creator of this reel has disabled duet/remix' });
    }
  }

  // Upload video to AWS S3
  const s3Result = await uploadToS3(req.file.path, 'reels', req.file.mimetype);

  // Delete temp file
  fs.unlinkSync(req.file.path);

  // Create reel
  const reel = await Reel.create({
    user: req.user._id,
    video: {
      url: await getFileUrl(s3Result.key),
      publicId: s3Result.key,
      thumbnail: '', // Thumbnail generation could be added later
      duration: 0, // Duration should be sent from frontend or extracted
      format: req.file.mimetype.split('/')[1]
    },
    caption: caption || '',
    music: music ? {
      name: music.title || music.name || 'Original Sound',
      artist: music.artist || 'Original Artist',
      url: music.url,
      thumbnail: music.thumbnail || '',
      audioId: music._id || music.id,
      startTime: music.clipStart || music.startTime || 0,
      duration: music.clipDuration || music.duration || 15
    } : {
      name: musicName || 'Original Sound',
      thumbnail: '',
      startTime: 0,
      duration: 15
    },
    allowComments: allowComments !== 'false' && allowComments !== false,
    allowDuet: allowDuet !== 'false' && allowDuet !== false,
    allowStitch: allowStitch !== 'false' && allowStitch !== false,
    allowDownload: allowDownload !== 'false' && allowDownload !== false,
    highQuality: highQuality !== 'false' && highQuality !== false,
    saveToDevice: saveToDevice !== 'false' && saveToDevice !== false,
    autoCaptions: autoCaptions !== 'false' && autoCaptions !== false,
    captionLanguage: captionLanguage || 'English',
    isAgeRestricted: isAgeRestricted === 'true' || isAgeRestricted === true,
    location: parseLocation(location),
    edits: edits ? (typeof edits === 'string' ? JSON.parse(edits) : edits) : undefined,
    audience: audience || 'everyone',
    isRemix: isRemix === 'true' || isRemix === true,
    originalReel: originalReel || undefined
  });

  // Update user reel count
  await User.findByIdAndUpdate(req.user._id, {
    $inc: { 'stats.reelsCount': 1 }
  });

  // Handle mentions
  handleMentionNotifications(reel, req.user._id);


  // Trigger background processing for uploaded files
  // On final failure the job marks the reel completed with its raw video URL.
  enqueueEncode({ reelId: reel._id, key: s3Result.key, music: reel.music, ...hdFor(req.user), setThumbnail: true, fallbackOnFail: true });

  await reel.populate([
    { path: 'user', select: 'username fullName profilePicture isVerified downloadPrivacy isPrivate' },
    { path: 'originalReel', populate: { path: 'user', select: 'username fullName profilePicture isVerified' } }
  ]);

  res.status(201).json({
    success: true,
    message: 'Reel created successfully',
    reel
  });
});

/**
 * Helper to identify if a candidate item is a photo post/reel
 */
const isPhotoCandidate = (item) => {
  if (item.isPhoto || item.postType === 'photo') return true;
  if (item.video && item.video.type === 'image') return true;
  const url = item.video?.url || item.rawVideoUrl || '';
  if (url && (url.match(/\.(jpeg|jpg|png|webp)($|\?)/i) || url.includes('photo'))) return true;
  return false;
};

/**
 * @desc    Get feed reels (For You page)
 * @route   GET /api/reels/feed
 * @access  Public
 */

export const getFeedReels = asyncHandler(async (req, res) => {
  // Global geo-targeting check
  const isAllowed = await isUserAllowedToViewReels(req);
  if (!isAllowed) {
    return res.status(200).json({
      success: true,
      reels: [],
      pagination: { pages: 0, page: 1, hasMore: false }
    });
  }

  const limit = Math.min(parseInt(req.query.limit) || 10, 20);
  const cursor = req.query.cursor;

  // A session = one open of the feed: a fresh seed (order varies per open) + its start time. The cursor carries
  // both, so later pages rank the same reels against the same "seen" snapshot (no repeats or skips).
  let seed = Math.floor(Math.random() * 2 ** 31);
  let offset = 0;
  let sessionStart = Date.now();
  if (typeof cursor === 'string' && cursor) {
    const [s, o, t] = Buffer.from(cursor, 'base64').toString('ascii').split('_').map((n) => parseInt(n, 10));
    if (Number.isFinite(s)) seed = s;
    if (Number.isFinite(o) && o >= 0) offset = o;
    if (Number.isFinite(t) && t <= sessionStart) sessionStart = t; // old 2-part cursors: rank as of now
  }

  // Build query based on audience privacy
  let baseQuery = { isActive: true, status: 'completed' };
  let followingIds = [];
  if (!req.user) {
    baseQuery.audience = 'everyone';
  } else {
    const [following, followers] = await Promise.all([
      Follow.find({ follower: req.user._id, status: 'accepted' }).select('following').lean(),
      Follow.find({ following: req.user._id, status: 'accepted' }).select('follower').lean()
    ]);
    followingIds = following.map(f => f.following);
    const followerIds = followers.map(f => f.follower);

    baseQuery.$and = [
      {
        $or: [
          { audience: 'everyone' },
          { user: req.user._id },
          { user: { $in: followingIds }, audience: 'followers' },
          { user: { $in: followerIds }, audience: 'following' }
        ]
      }
    ];
  }

  if (req.user) {
    const [reportedReels, blockedUserIds] = await Promise.all([
      Report.find({
        reportedBy: req.user._id,
        reportType: 'Reel'
      }).select('reportedItem'),
      getBlockedUserIds(req.user)
    ]);
    const reportedReelIds = reportedReels.map(r => r.reportedItem);
    if (reportedReelIds.length > 0) {
      baseQuery._id = { $nin: reportedReelIds };
    }
    if (blockedUserIds.length > 0) {
      baseQuery.$and.push({ user: { $nin: blockedUserIds } });
    }
  }

  // Candidate pool: the 1000 most recent reels matching the privacy rules, as of the session start (reels posted
  // mid-session wait for the next open, so pages don't shift). Only the fields needed to rank/classify.
  baseQuery.createdAt = { $lte: new Date(sessionStart) };
  const candidates = await Reel.find(baseQuery)
    .select('_id user createdAt stats hashtags isPhoto postType video.type video.url rawVideoUrl')
    .sort({ createdAt: -1 })
    .limit(1000)
    .lean();

  if (candidates.length === 0) {
    return res.status(200).json({
      success: true,
      reels: [],
      nextCursor: null,
      hasMore: false
    });
  }

  // Separate candidates into Video Reels and Photo Posts (photo reels)
  const videoCandidates = [];
  const photoCandidates = [];

  for (const candidate of candidates) {
    if (isPhotoCandidate(candidate)) {
      photoCandidates.push({ ...candidate, isPhoto: true, postType: 'photo' });
    } else {
      videoCandidates.push({ ...candidate, isPhoto: false, postType: 'video' });
    }
  }

  // Personal signals: what this user already watched (before this session), follows, likes and dislikes.
  let seenSet = new Set();
  let pref = null;
  if (req.user) {
    const [views, p] = await Promise.all([
      ReelView.find({ user: req.user._id, reel: { $in: candidates.map((c) => c._id) }, viewedAt: { $lt: new Date(sessionStart) } })
        .select('reel')
        .lean(),
      UserPreference.findOne({ user: req.user._id }).select('interestVectors dislikedCreators dislikedTopics').lean()
    ]);
    seenSet = new Set(views.map((v) => v.reel.toString()));
    pref = p;
  }
  const rankCtx = {
    now: sessionStart,
    seed,
    followingSet: new Set(followingIds.map(String)),
    interests: pref?.interestVectors || null,
    dislikedCreators: new Set((pref?.dislikedCreators || []).map(String)),
    dislikedTopics: new Set(pref?.dislikedTopics || [])
  };
  const shuffledVideos = rankFeed(videoCandidates, rankCtx, seenSet);
  const shuffledPhotos = rankFeed(photoCandidates, rankCtx, seenSet);

  // Interleave videos and photos into a single unified sequence (2 videos : 1 photo pattern)
  const combinedCandidates = [];
  let vIdx = 0, pIdx = 0;

  while (vIdx < shuffledVideos.length || pIdx < shuffledPhotos.length) {
    if (vIdx < shuffledVideos.length) combinedCandidates.push(shuffledVideos[vIdx++]);
    if (vIdx < shuffledVideos.length) combinedCandidates.push(shuffledVideos[vIdx++]);
    if (pIdx < shuffledPhotos.length) combinedCandidates.push(shuffledPhotos[pIdx++]);

    // Drain remaining items if one list is exhausted
    if (vIdx >= shuffledVideos.length && pIdx < shuffledPhotos.length) {
      combinedCandidates.push(shuffledPhotos[pIdx++]);
    } else if (pIdx >= shuffledPhotos.length && vIdx < shuffledVideos.length) {
      combinedCandidates.push(shuffledVideos[vIdx++]);
    }
  }

  let pageReels = [];
  let hasMore = false;
  let nextCursor = null;

  const batch = combinedCandidates.slice(offset, offset + limit);
  const fullDocs = await Reel.find({ _id: { $in: batch.map(b => b._id) } }).select('-views').lean();
  const byId = new Map(fullDocs.map(d => [d._id.toString(), d]));
  pageReels = batch
    .map(b => { const d = byId.get(b._id.toString()); return d && { ...d, isPhoto: b.isPhoto, postType: b.postType }; })
    .filter(Boolean);
  
  const nextOffset = offset + batch.length;
  hasMore = combinedCandidates.length > nextOffset;
  if (hasMore) {
    nextCursor = Buffer.from(`${seed}_${nextOffset}_${sessionStart}`).toString('base64');
  }

  // Populate user data. `options: { lean: true }` keeps populated subdocuments
  // as plain objects (candidates were already .lean()'d) — without it, Mongoose
  // hydrates `user` into a real Document, which silently drops ad-hoc fields
  // like `isFollowing` we assign below when the response is JSON-serialized.
  const reels = await Reel.populate(pageReels, [
    { path: 'user', select: 'username fullName profilePicture isVerified downloadPrivacy isPrivate', options: { lean: true } },
    { path: 'music.audioId', options: { lean: true } },
    { path: 'originalReel', options: { lean: true }, populate: { path: 'user', select: 'username fullName profilePicture isVerified', options: { lean: true } } }
  ]);

  // Inject Ads and Like/Save status
  if (reels.length > 0) {
    // Targeted, paid, in-date, under its slab's daily reach pace.
    const ad = await pickAdForFeed(req.user);

    if (ad) {
      reels.splice(Math.floor(reels.length / 2), 0, {
        ...ad,
        _id: ad._id.toString(),
        isAd: true,
        video: { url: ad.media.url, type: ad.media.type, thumbnail: ad.media.thumbnail || ad.media.url },
        stats: {
          likesCount: ad.stats?.likesCount || 0,
          viewsCount: ad.stats?.viewsCount || 0,
          commentsCount: ad.stats?.commentsCount || 0,
          clicksCount: ad.stats?.clicksCount || 0
        }
      });
    }

    if (req.user) {
      const reelIds = reels.filter(r => !r.isAd).map(r => r._id);
      const adIds = reels.filter(r => r.isAd).map(r => r._id);
      
      const [likes, adLikes, saves] = await Promise.all([
        Like.find({ user: req.user._id, reel: { $in: reelIds } }),
        Like.find({ user: req.user._id, ad: { $in: adIds } }),
        SavedReel.find({ user: req.user._id, reel: { $in: reelIds } })
      ]);
      
      const likedSet = new Set([
        ...likes.map(l => l.reel.toString()), 
        ...adLikes.map(l => l.ad.toString())
      ]);
      const savedSet = new Set(saves.map(s => s.reel.toString()));
      const followingSet = new Set(followingIds.map(id => id.toString()));

      reels.forEach(r => {
        r.isLiked = likedSet.has(r._id.toString());
        r.isSaved = savedSet.has(r._id.toString());
        if (!r.stats) r.stats = {};
        r.stats.bookmarksCount = r.stats.bookmarksCount ?? r.stats.savesCount ?? 0;
        if (r.user && r.user._id) {
          r.user.isFollowing = followingSet.has(r.user._id.toString());
        }
      });
    }
  }

  res.status(200).json({
    success: true,
    reels,
    nextCursor,
    hasMore
  });
});

/**
 * @desc    Get following reels
 * @route   GET /api/reels/following
 * @access  Private
 */
export const getFollowingReels = asyncHandler(async (req, res) => {
  // Global geo-targeting check
  const isAllowed = await isUserAllowedToViewReels(req);
  if (!isAllowed) {
    return res.status(200).json({
      success: true,
      reels: [],
      pagination: { pages: 0, page: 1, hasMore: false }
    });
  }

  const limit = Math.min(parseInt(req.query.limit) || 10, 20);
  const cursor = req.query.cursor; // last_id

  const following = await Follow.find({ follower: req.user._id, status: 'accepted' }).select('following');
  const followingIds = following.map(f => f.following);

  const followers = await Follow.find({ following: req.user._id, status: 'accepted' }).select('follower');
  const followerIds = followers.map(f => f.follower);

  let query = { 
    user: { $in: followingIds },
    isActive: true,
    status: 'completed',
    $or: [
      { audience: 'everyone' },
      { audience: 'followers' },
      { user: { $in: followerIds }, audience: 'following' }
    ]
  };

  const reportedReels = await Report.find({
    reportedBy: req.user._id,
    reportType: 'Reel'
  }).select('reportedItem');
  const reportedReelIds = reportedReels.map(r => r.reportedItem);

  if (req.user) {
    const [reportedReels, blockedUserIds] = await Promise.all([
      Report.find({
        reportedBy: req.user._id,
        reportType: 'Reel'
      }).select('reportedItem'),
      getBlockedUserIds(req.user)
    ]);
    const reportedReelIds = reportedReels.map(r => r.reportedItem);

    const ninIds = [...reportedReelIds];
    if (reportedReelIds.length > 0) {
      query._id = { $nin: reportedReelIds };
    }
    if (blockedUserIds.length > 0) {
      query.user = { $in: followingIds, $nin: blockedUserIds };
    }
    if (cursor) {
      query._id = { ...(query._id || {}), $lt: new mongoose.Types.ObjectId(cursor) };
    }
  } else if (cursor) {
    query._id = { $lt: new mongoose.Types.ObjectId(cursor) };
  }

  const reels = await Reel.find(query)
    .sort({ _id: -1 })
    .limit(limit)
    .populate('user', 'username fullName profilePicture isVerified downloadPrivacy isPrivate')
    .populate('music.audioId')
    .populate({ path: 'originalReel', populate: { path: 'user', select: 'username fullName profilePicture isVerified' } })
    .lean();

  const reelIds = reels.map(r => r._id);
  const [likes, saves] = await Promise.all([
    Like.find({ user: req.user._id, reel: { $in: reelIds } }),
    SavedReel.find({ user: req.user._id, reel: { $in: reelIds } })
  ]);
  
  const likedReelIds = new Set(likes.map(l => l.reel.toString()));
  const savedReelIds = new Set(saves.map(s => s.reel.toString()));

  for (const reel of reels) {
    reel.isLiked = likedReelIds.has(reel._id.toString());
    reel.isSaved = savedReelIds.has(reel._id.toString());
    if (!reel.stats) reel.stats = {};
    reel.stats.bookmarksCount = reel.stats.bookmarksCount ?? reel.stats.savesCount ?? 0;
    // Every reel here is from a followed user by definition of the query above
    if (reel.user) reel.user.isFollowing = true;
  }

  const hasMore = reels.length === limit;
  const nextCursor = hasMore ? reels[reels.length - 1]._id : null;

  res.status(200).json({
    success: true,
    reels,
    nextCursor,
    hasMore
  });
});

/**
 * @desc    Record watch time for a reel
 * @route   POST /api/reels/:id/watch-time
 * @access  Public
 */
export const recordWatchTime = asyncHandler(async (req, res) => {
  const { id: reelId } = req.params;
  const { duration } = req.body; // seconds watched

  const secs = Number(duration);
  if (!Number.isFinite(secs) || secs <= 0) {
    return res.status(400).json({ success: false, message: 'Valid duration is required' });
  }

  // Public endpoint: cap one report at 10 min so a client can't inflate/poison watch-time stats.
  await Reel.findByIdAndUpdate(reelId, {
    $inc: { 'stats.totalWatchTime': Math.min(secs, 600) }
  });

  res.status(200).json({ success: true });
});

/**
 * @desc    Share a reel
 * @route   POST /api/reels/:id/share
 * @access  Private
 */
export const shareReel = asyncHandler(async (req, res) => {
  const { id: reelId } = req.params;

  // Increment share count
  const updatedReel = await Reel.findByIdAndUpdate(
    reelId,
    { $inc: { 'stats.sharesCount': 1 } },
    { new: true }
  );

  // Update user interest profile if logged in
  if (req.user) {
    RecommendationEngine.updateUserInterests(req.user._id, reelId, 'share');
  }

  // Broadcast real-time share stats update
  try {
    const io = getIO();
    io.to('reel:' + String(reelId)).emit('reel_stats_updated', {
      reelId,
      stats: {
        sharesCount: updatedReel.stats.sharesCount,
        likesCount: updatedReel.stats.likesCount,
        commentsCount: updatedReel.stats.commentsCount
      }
    });
  } catch (err) {
    console.error('[shareReel] Failed to broadcast real-time stats update:', err);
  }

  res.status(200).json({ success: true });
});

/**
 * @desc    Get trending reels
 * @route   GET /api/reels/trending
 * @access  Public
 */
export const getTrendingReels = asyncHandler(async (req, res) => {
  // Global geo-targeting check
  const isAllowed = await isUserAllowedToViewReels(req);
  if (!isAllowed) {
    return res.status(200).json({
      success: true,
      reels: [],
      pagination: { pages: 0, page: 1, hasMore: false }
    });
  }

  const page = parseInt(req.query.page) || 1;
  const limit = Math.min(parseInt(req.query.limit) || 10, 50);
  const skip = (page - 1) * limit;

  // Optimize: Retrieve a candidate pool of the 300 most recent active public reels
  // This avoids a full collection scan for dynamic engagement calculations.
  let candidateQuery = { 
    isActive: true, 
    status: 'completed', 
    audience: 'everyone'
  };

  if (req.user) {
    const [reportedReels, blockedUserIds] = await Promise.all([
      Report.find({
        reportedBy: req.user._id,
        reportType: 'Reel'
      }).select('reportedItem'),
      getBlockedUserIds(req.user)
    ]);
    const reportedReelIds = reportedReels.map(r => r.reportedItem);
    if (reportedReelIds.length > 0) {
      candidateQuery._id = { $nin: reportedReelIds };
    }
    if (blockedUserIds.length > 0) {
      candidateQuery.user = { $nin: blockedUserIds };
    }
  }

  const candidateReels = await Reel.find(candidateQuery)
    .sort({ createdAt: -1 })
    .limit(300)
    .select('_id')
    .lean();

  const candidateIds = candidateReels.map(r => r._id);

  if (candidateIds.length === 0) {
    return res.status(200).json({
      success: true,
      reels: [],
      page,
      limit
    });
  }

  // Trending algorithm: (EngagementVelocity * 0.6) + (WatchRetention * 0.4) - TimeDecay
  const pipeline = [
    { $match: { _id: { $in: candidateIds } } },
    {
      $addFields: {
        ageInHours: {
          $divide: [{ $subtract: [new Date(), "$createdAt"] }, 3600000]
        },
        engagement: {
          $add: [
            { $multiply: [{ $ifNull: ["$stats.likesCount", 0] }, 2] },
            { $multiply: [{ $ifNull: ["$stats.commentsCount", 0] }, 3] },
            { $multiply: [{ $ifNull: ["$stats.sharesCount", 0] }, 5] }
          ]
        }
      }
    },
    {
      $addFields: {
        velocity: { $divide: ["$engagement", { $add: ["$ageInHours", 2] }] },
        retention: {
          $cond: [
            { $gt: ["$stats.viewsCount", 0] },
            // duration is 0 for photos and not-yet-processed reels ($ifNull doesn't catch 0) → was a 500 "divide by zero"
            { $multiply: [{ $divide: ["$stats.totalWatchTime", { $multiply: ["$stats.viewsCount", { $max: [{ $ifNull: ["$video.duration", 15] }, 1] }] }] }, 100] },
            0
          ]
        }
      }
    },
    {
      $addFields: {
        trendingScore: {
          $divide: [
            { $add: [{ $multiply: ["$velocity", 0.6] }, { $multiply: ["$retention", 0.4] }] },
            { $pow: [{ $add: ["$ageInHours", 2] }, 1.8] }
          ]
        }
      }
    },
    { $sort: { trendingScore: -1, createdAt: -1 } },
    { $skip: skip },
    { $limit: limit }
  ];

  const results = await Reel.aggregate(pipeline);
  const reels = await Reel.populate(results, [
    { path: 'user', select: 'username fullName profilePicture isVerified isPrivate' },
    { path: 'music.audioId' },
    { path: 'originalReel', populate: { path: 'user', select: 'username fullName profilePicture isVerified' } }
  ]);

  // Add liked/saved status
  if (req.user && reels.length > 0) {
    const reelIds = reels.map(r => r._id);
    const [likes, saves] = await Promise.all([
      Like.find({ user: req.user._id, reel: { $in: reelIds } }),
      SavedReel.find({ user: req.user._id, reel: { $in: reelIds } })
    ]);
    
    const likedSet = new Set(likes.map(l => l.reel.toString()));
    const savedSet = new Set(saves.map(s => s.reel.toString()));

    reels.forEach(r => {
      r.isLiked = likedSet.has(r._id.toString());
      r.isSaved = savedSet.has(r._id.toString());
    });
  }

  res.status(200).json({
    success: true,
    reels,
    page,
    limit
  });
});

/**
 * @desc    Submit detailed reel analytics (watch behavior)
 * @route   POST /api/reels/:id/analytics
 * @access  Public (Tracked for logged in users)
 */
export const submitReelAnalytics = asyncHandler(async (req, res) => {
  const { id: reelId } = req.params;
  const { 
    watchDuration, 
    completionPercentage, 
    replayCount, 
    isFullWatch, 
    swipeTiming,
    deviceInfo 
  } = req.body;

  // Record aggregate stats. Views are counted only by addView (once per user); this runs on every
  // pause / swipe / loop, so counting here made each re-watch add a view.
  const { matchedCount } = await Reel.updateOne({ _id: reelId }, {
    $inc: { 'stats.totalWatchTime': Math.min(Math.max(Number(watchDuration) || 0, 0), 600) }
  });
  if (!matchedCount) {
    return res.status(404).json({ success: false, message: 'Reel not found' });
  }

  // Fires on every swipe: answer now, write the detail rows in the background.
  res.status(200).json({ success: true });

  if (req.user) {
    WatchAnalytics.create({
      user: req.user._id,
      reel: reelId,
      watchDuration,
      completionPercentage,
      replayCount,
      isFullWatch,
      swipeTiming,
      deviceInfo
    })
      .then(() => RecommendationEngine.updateUserInterests(req.user._id, reelId, 'watch', {
        watchDuration,
        completionPercentage,
        replayCount,
        isFullWatch
      }))
      .catch(err => console.error('[submitReelAnalytics] background write failed:', err.message));
  }
});

/**
 * @desc    Get single reel
 * @route   GET /api/reels/:id
 * @access  Public
 */
export const getReel = asyncHandler(async (req, res) => {
  const reel = await Reel.findById(req.params.id)
    .populate('user', 'username fullName profilePicture isVerified downloadPrivacy isPrivate')
    .populate('music.audioId')
    .populate({ path: 'originalReel', populate: { path: 'user', select: 'username fullName profilePicture isVerified' } })
    .lean();

  if (!reel) {
    return res.status(404).json({
      success: false,
      message: 'Reel not found'
    });
  }

  if (req.user) {
    const [isReported, blockedUserIds] = await Promise.all([
      Report.exists({
        reportedBy: req.user._id,
        reportedItem: req.params.id,
        reportType: 'Reel'
      }),
      getBlockedUserIds(req.user)
    ]);

    const isUserBlocked = reel.user && blockedUserIds.some(id => id.toString() === reel.user._id.toString());
    if (isReported || isUserBlocked) {
      return res.status(404).json({
        success: false,
        message: 'Reel not found'
      });
    }
  }

  // Enforce audience privacy rules
  if (reel.audience && reel.audience !== 'everyone' && (!req.user || req.user._id.toString() !== reel.user._id.toString())) {
    let isFollowing = false;
    let isFollower = false;

    if (req.user) {
      const [follow, incoming] = await Promise.all([
        Follow.findOne({ follower: req.user._id, following: reel.user._id, status: 'accepted' }),
        Follow.findOne({ follower: reel.user._id, following: req.user._id, status: 'accepted' })
      ]);
      isFollowing = !!follow;
      isFollower = !!incoming;
    }

    if (reel.audience === 'followers' && !isFollowing) {
      return res.status(403).json({
        success: false,
        message: "This reel is only visible to the creator's followers"
      });
    }

    if (reel.audience === 'following' && !isFollower) {
      return res.status(403).json({
        success: false,
        message: "This reel is only visible to the creator's following"
      });
    }
  }

  // Add liked, saved, and isFollowing status if user is authenticated
  if (req.user) {
    const [like, save, follow] = await Promise.all([
      Like.findOne({ user: req.user._id, reel: req.params.id }),
      SavedReel.findOne({ user: req.user._id, reel: req.params.id }),
      Follow.findOne({ follower: req.user._id, following: reel.user._id, status: 'accepted' })
    ]);
    reel.isLiked = !!like;
    reel.isSaved = !!save;
    if (reel.user) {
      reel.user.isFollowing = !!follow;
    }
  }

  res.status(200).json({
    success: true,
    reel
  });
});

/**
 * @desc    Delete reel
 * @route   DELETE /api/reels/:id
 * @access  Private
 */
export const deleteReel = asyncHandler(async (req, res) => {
  const reel = await Reel.findById(req.params.id);

  if (!reel) {
    return res.status(404).json({
      success: false,
      message: 'Reel not found'
    });
  }

  // Check if user owns the reel
  if (reel.user.toString() !== req.user._id.toString()) {
    return res.status(403).json({
      success: false,
      message: 'Not authorized to delete this reel'
    });
  }

  // Delete video from S3
  if (reel.video.publicId) {
    await deleteFromS3(reel.video.publicId);
  }
  await deleteFromS3ByUrl(reel.video.thumbnail);

  // Get the number of likes to decrement from user stats
  const likesToDecrement = reel.stats?.likesCount || 0;

  // Delete all likes associated with this reel
  await Like.deleteMany({ reel: reel._id });

  // Delete reel
  await reel.deleteOne();

  // Update user stats: decrement reel count AND total likes received
  await User.findByIdAndUpdate(req.user._id, {
    $inc: { 
      'stats.reelsCount': -1,
      'stats.likesCount': -likesToDecrement
    }
  });

  // Ensure stats don't go below zero
  await User.updateOne(
    { _id: req.user._id, 'stats.likesCount': { $lt: 0 } },
    { $set: { 'stats.likesCount': 0 } }
  );

  res.status(200).json({
    success: true,
    message: 'Reel deleted successfully'
  });
});

/**
 * @desc    Like/Unlike reel
 * @route   POST /api/reels/:id/like
 * @access  Private
 */
export const toggleLike = asyncHandler(async (req, res) => {
  const { id: contentId } = req.params;
  const userId = req.user._id;

  if (!mongoose.Types.ObjectId.isValid(contentId)) {
    return res.status(400).json({ success: false, message: 'Invalid ID' });
  }

  const cId = new mongoose.Types.ObjectId(contentId);
  const uId = new mongoose.Types.ObjectId(userId);

  // 1. Find the content (Reel or Ad)
  let content = await Reel.findById(cId).select('user stats').lean();
  let isAd = false;

  if (!content) {
    content = await Ad.findById(cId).select('user stats').lean();
    isAd = true;
  }

  if (!content) {
    return res.status(404).json({ success: false, message: 'Content not found' });
  }

  // 2. Try to find and remove an existing like (Atomic operation)
  const query = isAd ? { user: uId, ad: cId } : { user: uId, reel: cId };
  const existingLike = await Like.findOneAndDelete(query);
  
  if (existingLike) {
    // ─── UNLIKE FLOW ───
    // Like doc delete above is atomic, so a -1 $inc stays consistent (no count scan).
    const Model = isAd ? Ad : Reel;
    const updatedContent = await Model.findByIdAndUpdate(
      cId,
      { $inc: { 'stats.likesCount': -1 } },
      { new: true, projection: 'stats' }
    ).lean();
    if (!isAd && content.user) {
      User.updateOne({ _id: content.user }, { $inc: { 'stats.likesCount': -1 } })
        .catch(err => console.error('[toggleLike] User stats update failed:', err));
    }

    // Broadcast real-time stats update if not an Ad
    if (!isAd && updatedContent) {
      try {
        const io = getIO();
        io.to('reel:' + String(contentId)).emit('reel_stats_updated', {
          reelId: contentId,
          stats: {
            likesCount: updatedContent.stats.likesCount,
            commentsCount: updatedContent.stats.commentsCount,
            sharesCount: updatedContent.stats.sharesCount
          }
        });
      } catch (err) {
        console.error('[toggleLike] Failed to broadcast real-time stats update:', err);
      }
    }

    return res.status(200).json({
      success: true,
      isLiked: false,
      likesCount: Math.max(0, updatedContent?.stats?.likesCount || 0)
    });
  } else {
    // ─── LIKE FLOW ───
    try {
      await Like.create(isAd ? { user: uId, ad: cId } : { user: uId, reel: cId });
    } catch (err) {
      if (err.code === 11000) {
        return res.status(200).json({
          success: true,
          isLiked: true,
          likesCount: content.stats?.likesCount || 0
        });
      }
      throw err;
    }

    // Like doc insert above is unique-indexed, so a +1 $inc stays consistent (no count scan).
    const Model = isAd ? Ad : Reel;
    const updatedContent = await Model.findByIdAndUpdate(
      cId,
      { $inc: { 'stats.likesCount': 1 } },
      { new: true, projection: 'stats' }
    ).lean();
    if (!isAd) {
      if (content.user) {
        User.updateOne({ _id: content.user }, { $inc: { 'stats.likesCount': 1 } })
          .catch(err => console.error('[toggleLike] User stats update failed:', err));

        // Create notification for owner (if not liking own reel)
        if (content.user.toString() !== uId.toString()) {
          createNotification({
            recipient: content.user,
            sender: uId,
            type: 'like',
            reel: cId,
            message: `${req.user.username} liked your reel`
          }).catch(err => console.error('[toggleLike] Notification failed:', err));
        }
      }
    }

    // Broadcast real-time stats update if not an Ad
    if (!isAd && updatedContent) {
      try {
        const io = getIO();
        io.to('reel:' + String(contentId)).emit('reel_stats_updated', {
          reelId: contentId,
          stats: {
            likesCount: updatedContent.stats.likesCount,
            commentsCount: updatedContent.stats.commentsCount,
            sharesCount: updatedContent.stats.sharesCount
          }
        });
      } catch (err) {
        console.error('[toggleLike] Failed to broadcast real-time stats update:', err);
      }
    }

    // Update user interest profile
    if (req.user && !isAd) {
      RecommendationEngine.updateUserInterests(uId, cId, 'like');
    }

    return res.status(200).json({
      success: true,
      isLiked: true,
      likesCount: updatedContent?.stats?.likesCount || 0
    });
  }
});

/**
 * @desc    Save/Unsave reel
 * @route   POST /api/reels/:id/save
 */
export const toggleSave = asyncHandler(async (req, res) => {
  const { id: contentId } = req.params;
  const userId = req.user._id;
  const { collection = 'All Videos' } = req.body;

  if (!mongoose.Types.ObjectId.isValid(contentId)) {
    return res.status(400).json({ success: false, message: 'Invalid ID' });
  }

  const cId = new mongoose.Types.ObjectId(contentId);

  // 1. Find the content (Reel or Ad)
  let content = await Reel.findById(cId);
  let isAd = false;
  if (!content) {
    content = await Ad.findById(cId);
    isAd = true;
  }

  if (!content) {
    return res.status(404).json({ success: false, message: 'Content not found' });
  }

  // 2. Check if already saved
  const query = isAd ? { user: userId, ad: cId } : { user: userId, reel: cId };
  const existingSave = await SavedReel.findOne(query);

  if (existingSave) {
    // ─── UNSAVE FLOW ───
    await SavedReel.findOneAndDelete({ _id: existingSave._id });
    const actualSavesCount = await SavedReel.countDocuments(isAd ? { ad: cId } : { reel: cId });

    if (isAd) {
      await Ad.findByIdAndUpdate(cId, { 'stats.bookmarksCount': actualSavesCount, 'stats.savesCount': actualSavesCount });
    } else {
      await Reel.findByIdAndUpdate(cId, { 'stats.bookmarksCount': actualSavesCount, 'stats.savesCount': actualSavesCount });
    }

    return res.status(200).json({
      success: true,
      message: 'Unsaved successfully',
      isSaved: false,
      bookmarksCount: actualSavesCount,
      savesCount: actualSavesCount
    });
  } else {
    // ─── SAVE FLOW ───
    await SavedReel.create({
      user: userId,
      reel: !isAd ? cId : undefined,
      ad: isAd ? cId : undefined,
      collection
    });

    const actualSavesCount = await SavedReel.countDocuments(isAd ? { ad: cId } : { reel: cId });

    if (isAd) {
      await Ad.findByIdAndUpdate(cId, { 'stats.bookmarksCount': actualSavesCount, 'stats.savesCount': actualSavesCount });
    } else {
      await Reel.findByIdAndUpdate(cId, { 'stats.bookmarksCount': actualSavesCount, 'stats.savesCount': actualSavesCount });
    }

    // Update interests for save action
    if (req.user && !isAd) {
      RecommendationEngine.updateUserInterests(userId, cId, 'save');
    }

    return res.status(200).json({
      success: true,
      message: 'Saved successfully',
      isSaved: true,
      bookmarksCount: actualSavesCount,
      savesCount: actualSavesCount
    });
  }
});

/**
 * @desc    Increment view count
 * @route   POST /api/reels/:id/view
 * @access  Public
 */
export const addView = asyncHandler(async (req, res) => {
  const { id: reelId } = req.params;
  const userId = req.user?._id;

  // An expired/invalid token must not fall through to the guest branch (that counts every view):
  // 401 makes the client refresh its token and retry as the user.
  if (!userId && req.headers.authorization?.startsWith('Bearer')) {
    return res.status(401).json({ success: false, message: 'Not authorized, token failed' });
  }

  // ─── Unique View Logic ───
  // If user is logged in, record WatchAnalytics and unique view
  if (userId) {
    // Count once per user: the unique {reel,user} index makes the insert atomic, so parallel requests can't double count.
    let isNew = true;
    try {
      await ReelView.create({ reel: reelId, user: userId });
    } catch (err) {
      if (err.code !== 11000) throw err;
      isNew = false;
    }
    const reel = isNew
      ? await Reel.findByIdAndUpdate(reelId, { $inc: { 'stats.viewsCount': 1 } }, { new: true, projection: { 'stats.viewsCount': 1 } }).lean()
      : await Reel.findById(reelId).select('stats.viewsCount').lean();
    if (!reel) {
      if (isNew) ReelView.deleteOne({ reel: reelId, user: userId }).catch(() => {});
      return res.status(404).json({ success: false, message: 'Reel not found' });
    }
    const counted = isNew;

    // Asynchronously record watch analytics for watch history tracking
    WatchAnalytics.create({
      user: userId,
      reel: reelId,
      watchDuration: 2,
      completionPercentage: 20,
      isFullWatch: false
    }).catch(() => {});

    return res.status(200).json({
      success: true,
      isNewView: !!counted,
      viewsCount: reel.stats.viewsCount
    });
  } else {
    // Guest user: Simple increment (or you could track by IP/Fingerprint if needed)
    // For now, let's keep it simple for guests
    const updatedReel = await Reel.findByIdAndUpdate(
      reelId,
      { $inc: { 'stats.viewsCount': 1 } },
      { new: true, projection: { 'stats.viewsCount': 1 } }
    ).lean();
    if (!updatedReel) {
      return res.status(404).json({ success: false, message: 'Reel not found' });
    }

    return res.status(200).json({
      success: true,
      isNewView: true,
      viewsCount: updatedReel.stats.viewsCount
    });
  }
});

/**
 * @desc    Search reels by hashtag or keyword
 * @route   GET /api/reels/search
 * @access  Public
 */
export const searchReels = asyncHandler(async (req, res) => {
  // Global geo-targeting check
  const isAllowed = await isUserAllowedToViewReels(req);
  if (!isAllowed) {
    return res.status(200).json({
      success: true,
      reels: [],
      pagination: { total: 0, pages: 0, page: 1, limit: 0 }
    });
  }

  const { q, hashtag, audioId, reelId } = req.query;
  const page = parseInt(req.query.page) || 1;
  const limit = Math.min(parseInt(req.query.limit) || 20, 50);
  const skip = (page - 1) * limit;

  let query = {
    isActive: true,
    status: 'completed'
  };

  // Sound page: audioId = every reel made with that library sound; reelId = a creator's original sound,
  // which has no library entry, so only its own reel uses it.
  if (audioId || reelId) {
    const id = String(audioId || reelId);
    if (!mongoose.Types.ObjectId.isValid(id)) {
      return res.status(400).json({ success: false, message: 'Invalid sound id' });
    }
    if (audioId) query['music.audioId'] = new mongoose.Types.ObjectId(id);
    else query._id = new mongoose.Types.ObjectId(id);
  } else if (hashtag) {
    query.hashtags = hashtag.toLowerCase();
  } else if (q) {
    query.$or = [
      { caption: { $regex: escapeRegex(q), $options: 'i' } },
      { 'music.name': { $regex: escapeRegex(q), $options: 'i' } },
      { 'music.artist': { $regex: escapeRegex(q), $options: 'i' } }
    ];
  } else {
    return res.status(400).json({
      success: false,
      message: 'Search query or hashtag is required'
    });
  }

  if (req.user) {
    const [reportedReels, blockedUserIds] = await Promise.all([
      Report.find({
        reportedBy: req.user._id,
        reportType: 'Reel'
      }).select('reportedItem'),
      getBlockedUserIds(req.user)
    ]);
    const reportedReelIds = reportedReels.map(r => r.reportedItem);
    if (reportedReelIds.length > 0) {
      // keep a reelId filter set above: _id must match it AND not be reported
      query._id = query._id ? { $eq: query._id, $nin: reportedReelIds } : { $nin: reportedReelIds };
    }
    if (blockedUserIds.length > 0) {
      query.user = { $nin: blockedUserIds };
    }
  }

  const reels = await Reel.find(query)
    .sort({ 'stats.viewsCount': -1, createdAt: -1 })
    .skip(skip)
    .limit(limit)
    .populate('user', 'username fullName profilePicture isVerified downloadPrivacy')
    .populate('music.audioId')
    .populate({ path: 'originalReel', populate: { path: 'user', select: 'username fullName profilePicture isVerified' } });

  const total = await Reel.countDocuments(query);

  let reelsObj = reels.map(r => r.toObject ? r.toObject({ virtuals: true }) : { ...r });

  if (req.user && reelsObj.length > 0) {
    const reelIds = reelsObj.map(r => r._id);
    const creatorIds = reelsObj.filter(r => r.user && r.user._id).map(r => r.user._id);
    const [likes, saves, following] = await Promise.all([
      Like.find({ user: req.user._id, reel: { $in: reelIds } }),
      SavedReel.find({ user: req.user._id, reel: { $in: reelIds } }),
      Follow.find({ follower: req.user._id, following: { $in: creatorIds }, status: 'accepted' })
    ]);
    const likedSet = new Set(likes.map(l => l.reel.toString()));
    const savedSet = new Set(saves.map(s => s.reel.toString()));
    const followingSet = new Set(following.map(f => f.following.toString()));
    reelsObj.forEach(r => {
      r.isLiked = likedSet.has(r._id.toString());
      r.isSaved = savedSet.has(r._id.toString());
      if (r.user && r.user._id) {
        r.user.isFollowing = followingSet.has(r.user._id.toString());
      }
    });
  }

  res.status(200).json({
    success: true,
    reels: reelsObj,
    pagination: {
      page,
      limit,
      total,
      pages: Math.ceil(total / limit)
    }
  });
});

/**
 * @desc    Report a reel
 * @route   POST /api/reels/:id/report
 * @access  Private
 */
export const reportReel = asyncHandler(async (req, res) => {
  const { reason, description } = req.body;
  const reelId = req.params.id;

  const reel = await Reel.findById(reelId);
  if (!reel) {
    return res.status(404).json({ success: false, message: 'Reel not found' });
  }

  // Prevent duplicate reports from same user on same reel
  const existingReport = await Report.findOne({
    reportedBy: req.user._id,
    reportedItem: reelId,
    reportType: 'Reel'
  });

  if (existingReport) {
    return res.status(400).json({
      success: false,
      message: 'You have already reported this reel'
    });
  }

  const report = await Report.create({
    reportedBy: req.user._id,
    reportType: 'Reel',
    reportedItem: reelId,
    reason,
    description
  });


  res.status(201).json({
    success: true,
    message: 'Thank you for reporting. We will review it shortly.'
  });
});

/**
 * @desc    Edit reel metadata (Caption, hashtags, permissions)
 * @route   PUT /api/reels/:id
 * @access  Private (Owner only)
 */
export const editReel = asyncHandler(async (req, res) => {
  const { caption, allowComments, allowDuet, allowStitch, allowDownload, audience } = req.body;
  const reel = await Reel.findById(req.params.id);

  if (!reel) {
    return res.status(404).json({ success: false, message: 'Reel not found' });
  }

  if (reel.user.toString() !== req.user._id.toString()) {
    return res.status(403).json({ success: false, message: 'Not authorized' });
  }

  let thumbnailUrl = reel.video?.thumbnail;
  if (req.file) {
    // Upload new thumbnail to AWS S3
    const s3Result = await uploadToS3(req.file.path, 'thumbnails', req.file.mimetype);
    thumbnailUrl = await getFileUrl(s3Result.key);
    await deleteFromS3ByUrl(reel.video?.thumbnail); // old cover is now orphaned
    // Delete temp file
    fs.unlinkSync(req.file.path);
  }

  // Update fields
  if (caption !== undefined) reel.caption = caption;
  if (thumbnailUrl !== undefined) reel.video.thumbnail = thumbnailUrl;
  if (allowComments !== undefined) reel.allowComments = (allowComments === 'true' || allowComments === true);
  if (allowDuet !== undefined) reel.allowDuet = (allowDuet === 'true' || allowDuet === true);
  if (allowStitch !== undefined) reel.allowStitch = (allowStitch === 'true' || allowStitch === true);
  if (allowDownload !== undefined) reel.allowDownload = (allowDownload === 'true' || allowDownload === true);
  if (audience !== undefined) reel.audience = audience;

  await reel.save();
  await reel.populate('user', 'username fullName profilePicture isVerified downloadPrivacy isPrivate');

  // Handle mentions (only if caption was modified)
  if (caption !== undefined) {
    handleMentionNotifications(reel, req.user._id);
  }

  res.status(200).json({
    success: true,
    message: 'Reel updated successfully',
    reel
  });
});

/**
 * @desc    Get user's saved collections
 * @route   GET /api/reels/saved/collections
 * @access  Private
 */
export const getSavedCollections = asyncHandler(async (req, res) => {
  const collections = await SavedReel.distinct('collection', { user: req.user._id });
  
  res.status(200).json({
    success: true,
    collections: collections.length > 0 ? collections : ['All Videos']
  });
});

/**
 * @desc    Download reel directly (Stream file from storage to bypass CORS and force download)
 * @route   GET /api/reels/:id/download
 * @access  Public
 */
export const downloadReel = asyncHandler(async (req, res) => {
  const reel = await Reel.findById(req.params.id);
  if (!reel) {
    return res.status(404).json({ success: false, message: 'Reel not found' });
  }

  // Find the uploader user to check their download privacy setting
  const uploader = await User.findById(reel.user);

  // Same audience rule as getReel: followers/following-only reels can't be pulled by outsiders.
  const isOwner = req.user && req.user._id.toString() === reel.user.toString();
  if (reel.audience && reel.audience !== 'everyone' && !isOwner) {
    const rel = !req.user ? null : reel.audience === 'followers'
      ? await Follow.exists({ follower: req.user._id, following: reel.user, status: 'accepted' })
      : await Follow.exists({ follower: reel.user, following: req.user._id, status: 'accepted' });
    if (!rel) return res.status(403).json({ success: false, message: 'This reel is not available to you' });
  }

  if ((uploader?.downloadPrivacy === 'Off') || (reel.allowDownload === false)) {
    console.log(`[DOWNLOAD LOG - BLOCKED] Download blocked for Reel ID: ${reel._id}. Privacy: Off or allowDownload: false.`);
    return res.status(403).json({ success: false, message: 'Downloading this reel is disabled' });
  }

  const videoUrl = reel.video?.url || reel.rawVideoUrl;
  if (!videoUrl) {
    console.log(`[DOWNLOAD LOG - ERROR] Video URL not found for Reel ID: ${reel._id}`);
    return res.status(404).json({ success: false, message: 'Video URL not found' });
  }

  const filename = `jhumroo-reel-${reel._id}.mp4`;
  let s3DownloadUrl = null;

  console.log(`[DOWNLOAD LOG - INITIATED] Reel ID: ${reel._id} | Uploader: ${reel.user} | Requester: ${req.user ? req.user._id : 'Guest/Public'} | On S3: ${!!reel.video?.publicId}`);

  // Generate S3 presigned URL if publicId exists (meaning it's on S3)
  if (reel.video?.publicId) {
    try {
      s3DownloadUrl = await getPresignedDownloadUrl(reel.video.publicId, filename);
      console.log(`[DOWNLOAD LOG - S3 SUCCESS] Secure presigned download URL generated for Reel ID: ${reel._id}`);
    } catch (err) {
      console.error('[downloadReel] Error generating S3 presigned URL:', err);
    }
  }

  // If frontend requests JSON response containing the direct download url
  if (req.query.json === 'true') {
    console.log(`[DOWNLOAD LOG - JSON RESPONSE] Sending download URL for Reel ID: ${reel._id}`);
    return res.status(200).json({
      success: true,
      downloadUrl: s3DownloadUrl || videoUrl
    });
  }

  // Otherwise, fallback / traditional direct access:
  // If S3, redirect directly to S3 forced download URL
  if (s3DownloadUrl) {
    console.log(`[DOWNLOAD LOG - REDIRECT] Redirecting requester to S3 URL for Reel ID: ${reel._id}`);
    return res.redirect(s3DownloadUrl);
  }

  // If not on S3, stream it directly as proxy to bypass CORS
  try {
    console.log(`[DOWNLOAD LOG - STREAMING] Proxy streaming local/external file for Reel ID: ${reel._id}`);
    const response = await axios({
      method: 'get',
      url: videoUrl,
      responseType: 'stream'
    });

    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
    res.setHeader('Content-Type', response.headers['content-type'] || 'video/mp4');

    response.data.pipe(res);
  } catch (error) {
    console.error('[downloadReel] Error streaming file:', error);
    // Fallback: redirect to direct URL if streaming fails
    res.redirect(videoUrl);
  }
});

/**
 * @desc    Get list of users who liked a reel
 * @route   GET /api/reels/:id/likers
 * @access  Public
 */
export const getReelLikers = asyncHandler(async (req, res) => {
  const page = Math.max(parseInt(req.query.page) || 1, 1);
  const limit = Math.min(Math.max(parseInt(req.query.limit) || 20, 1), 50);
  const skip = (page - 1) * limit;

  const likes = await Like.find({ reel: req.params.id })
    .sort({ createdAt: -1 })
    .skip(skip)
    .limit(limit)
    .populate('user', 'username fullName profilePicture isVerified');

  const total = await Like.countDocuments({ reel: req.params.id });

  const likers = likes.map(like => like.user).filter(Boolean);

  res.status(200).json({
    success: true,
    total,
    page: parseInt(page),
    pages: Math.ceil(total / parseInt(limit)),
    users: likers
  });
});




