import mongoose from 'mongoose';

// One row per (ad, viewer) — the unique-reach ledger. Insert succeeds only on first view.
const adReachSchema = new mongoose.Schema(
  {
    ad: { type: mongoose.Schema.Types.ObjectId, ref: 'Ad', required: true },
    user: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true }
  },
  { timestamps: { createdAt: true, updatedAt: false } }
);

adReachSchema.index({ ad: 1, user: 1 }, { unique: true });

export default mongoose.model('AdReach', adReachSchema);
