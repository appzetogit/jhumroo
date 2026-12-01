// Run: node modules/reel/feedRanking.check.js — asserts the For You ordering rules.
import assert from 'node:assert/strict';
import { rankFeed } from './feedRanking.js';

const now = Date.parse('2026-12-01T12:00:00Z');
const hoursAgo = (h) => new Date(now - h * 3600e3);
const reel = (id, h, stats = {}, extra = {}) => ({ _id: id, user: `u_${id}`, createdAt: hoursAgo(h), stats, hashtags: [], ...extra });
const ids = (list) => list.map((r) => r._id);
const ctx = (extra = {}) => ({ now, seed: 1, ...extra });

// Newest first when engagement is equal.
assert.deepEqual(ids(rankFeed([reel('old', 72), reel('new', 1), reel('mid', 12)], ctx())), ['new', 'mid', 'old']);

// Already watched goes last, even if brand new.
assert.deepEqual(ids(rankFeed([reel('seen', 1), reel('older', 48)], ctx(), new Set(['seen']))), ['older', 'seen']);

// A reel most viewers liked beats a slightly newer one nobody engaged with.
assert.equal(rankFeed([reel('flat', 5, { viewsCount: 200 }), reel('hit', 8, { viewsCount: 200, likesCount: 150 })], ctx())[0]._id, 'hit');

// Followed creator beats a stranger of the same age.
assert.equal(rankFeed([reel('stranger', 6), reel('friend', 6)], ctx({ followingSet: new Set(['u_friend']) }))[0]._id, 'friend');

// "Not interested" creator sinks below a much older reel.
assert.equal(rankFeed([reel('nope', 1), reel('ok', 48)], ctx({ dislikedCreators: new Set(['u_nope']) }))[0]._id, 'ok');

// Same seed → same order (stable pages); jitter never lets a week-old reel beat a fresh one.
const pool = Array.from({ length: 50 }, (_, i) => reel(`r${i}`, i * 3));
assert.deepEqual(ids(rankFeed(pool, ctx({ seed: 7 }))), ids(rankFeed([...pool].reverse(), ctx({ seed: 7 }))));
for (const seed of [1, 2, 3, 99]) assert.equal(rankFeed([reel('week', 168), reel('fresh', 2)], ctx({ seed }))[0]._id, 'fresh');

console.log('feedRanking ok');
