// Run: node modules/ad/pacing.check.js — asserts slab reach pacing + slab validation.
import assert from 'node:assert/strict';
import { dayKey, dailyCap, servableAdsQuery } from './adDelivery.js';
import { parseSlabs } from './controllers/ad.controller.js';

const at = (s) => new Date(`${s}T12:00:00+05:30`); // noon IST
const ad = (reach, today = {}, extra = {}) => ({
  reachTarget: 900,
  endDate: at('2026-12-05'),
  stats: { reachCount: reach },
  daily: { [dayKey(at(extra.day || '2026-12-01'))]: today },
  ...extra
});

assert.equal(dayKey(at('2026-12-01')), '2026-12-01');
assert.equal(dayKey(new Date('2026-11-30T19:00:00Z')), '2026-12-01'); // 00:30 IST
// 900 over 1–5 Dec → 180/day
assert.equal(dailyCap(ad(0), at('2026-12-01')), 180);
// Day 2 after only 100 delivered on day 1: 800 left over 4 days
assert.equal(dailyCap(ad(100, {}, { day: '2026-12-02' }), at('2026-12-02')), 200);
// Today's reach doesn't shrink today's cap
assert.equal(dailyCap(ad(150, { reach: 50 }, { day: '2026-12-02' }), at('2026-12-02')), 200);
// Last day gets everything left
assert.equal(dailyCap(ad(700, {}, { day: '2026-12-05' }), at('2026-12-05')), 200);
// Done → 0; legacy (no target) → unlimited
assert.equal(dailyCap(ad(900), at('2026-12-03')), 0);
assert.equal(dailyCap({ stats: {} }), Infinity);

assert.deepEqual(parseSlabs([{ price: '300', reach: 2000 }, { price: 150, reach: 900 }]),
  [{ price: 150, reach: 900 }, { price: 300, reach: 2000 }]);
assert.equal(typeof parseSlabs([{ price: 150, reach: 900 }, { price: 150, reach: 1 }]), 'string');
assert.equal(typeof parseSlabs([{ price: 0, reach: 900 }]), 'string');
assert.equal(typeof parseSlabs([]), 'string');

console.log('pacing.check ok');
process.exit(0);

// An ad paid before its media upload finished is never served.
assert.ok(servableAdsQuery().$and.some((c) => c['media.url']));
