import mongoose from 'mongoose';
import { convertToCdnUrl } from '../utils/s3.js';

const adSchema = new mongoose.Schema(
  {
    user: {
      type: mongoose.Schema.Types.ObjectId,
      required: true,
      refPath: 'onModel',
      index: true
    },
    onModel: {
      type: String,
      required: true,
      enum: ['User', 'Admin'],
      default: 'User'
    },
    // Empty on a user ad until the app uploads it after payment (POST /ads/:id/media); never served without it.
    media: {
      url: String,
      publicId: String,
      type: {
        type: String,
        enum: ['video', 'image']
      },
      thumbnail: String
    },
    caption: {
      type: String,
      maxlength: [2200, 'Caption cannot exceed 2200 characters'],
      default: ''
    },
    link: {
      type: String,
      trim: true
    },
    adType: {
      type: String,
      enum: ['chat', 'shop'],
      default: 'shop'
    },
    whatsappNumber: {
      type: String,
      trim: true
    },
    welcomeMessage: {
      type: String,
      trim: true
    },
    targetCountry: {
      type: String,
      default: 'India'
    },
    targetState: {
      type: [String],
      default: []
    },
    targetDistricts: {
      type: [String],
      default: []
    },
    // States the picked districts belong to; districts narrow only these, other targetState entries stay whole.
    targetDistrictStates: {
      type: [String],
      default: undefined
    },
    music: {
      name: String,
      url: String,
      publicId: String
    },
    isActive: {
      type: Boolean,
      default: true
    },
    status: {
      type: String,
      enum: ['pending', 'approved', 'rejected'],
      default: 'pending',
      index: true
    },
    paymentStatus: {
      type: String,
      enum: ['pending', 'paid', 'failed'],
      default: 'pending',
      index: true
    },
    razorpayOrderId: {
      type: String,
      trim: true
    },
    razorpayPaymentId: {
      type: String,
      trim: true
    },
    razorpaySignature: {
      type: String,
      trim: true
    },
    paymentAmount: {
      type: Number,
      default: 0
    },
    startDate: {
      type: Date
    },
    endDate: {
      type: Date
    },
    durationDays: {
      type: Number,
      default: 0
    },
    // Slab bought (snapshot at purchase). reachTarget null = no cap (legacy/admin ads).
    slab: {
      price: Number,
      reach: Number
    },
    reachTarget: {
      type: Number,
      default: null
    },
    completedAt: Date,
    // { 'YYYY-MM-DD' (IST): { views, reach, clicks } }
    daily: {
      type: mongoose.Schema.Types.Mixed,
      default: {}
    },
    stats: {
      reachCount: {
        type: Number,
        default: 0
      },
      bookmarksCount: {
        type: Number,
        default: 0
      },
      viewsCount: {
        type: Number,
        default: 0
      },
      clicksCount: {
        type: Number,
        default: 0
      },
      likesCount: {
        type: Number,
        default: 0
      },
      commentsCount: {
        type: Number,
        default: 0
      },
      savesCount: {
        type: Number,
        default: 0
      }
    }
  },
  {
    timestamps: true,
    toJSON: {
      virtuals: true,
      transform: function(doc, ret) {
        if (ret.media) {
          if (ret.media.url) {
            ret.media.url = convertToCdnUrl(ret.media.url);
          }
          if (ret.media.thumbnail) {
            ret.media.thumbnail = convertToCdnUrl(ret.media.thumbnail);
          }
        }
        if (ret.music && ret.music.url) {
          ret.music.url = convertToCdnUrl(ret.music.url);
        }
        return ret;
      }
    },
    toObject: {
      virtuals: true,
      transform: function(doc, ret) {
        if (ret.media) {
          if (ret.media.url) {
            ret.media.url = convertToCdnUrl(ret.media.url);
          }
          if (ret.media.thumbnail) {
            ret.media.thumbnail = convertToCdnUrl(ret.media.thumbnail);
          }
        }
        if (ret.music && ret.music.url) {
          ret.music.url = convertToCdnUrl(ret.music.url);
        }
        return ret;
      }
    }
  }
);

// Indexes
adSchema.index({ targetCountry: 1 });
adSchema.index({ targetState: 1 });
adSchema.index({ targetDistricts: 1 });
adSchema.index({ isActive: 1 });

const Ad = mongoose.model('Ad', adSchema);

export default Ad;
