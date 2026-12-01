// NoSQL-injection guard: client JSON/query can carry objects, so `{"phoneNumber": {"$ne": null}}` or
// `?q[$gt]=` would reach a Mongo filter as an operator. Drop every `$…` key before any route sees it.
// Self-check: node middleware/sanitize.js
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';

export const stripMongoOps = (v) => {
  if (v && typeof v === 'object') {
    for (const k of Object.keys(v)) {
      if (k.startsWith('$')) delete v[k];
      else stripMongoOps(v[k]);
    }
  }
  return v;
};

export const sanitizeInput = (req, _res, next) => {
  stripMongoOps(req.body);
  stripMongoOps(req.query);
  next();
};

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  assert.deepEqual(stripMongoOps({ phoneNumber: { $ne: null }, otp: '123456' }), { phoneNumber: {}, otp: '123456' });
  assert.deepEqual(stripMongoOps({ a: [{ $where: 'x', ok: 1 }], b: { c: { $gt: '' } } }), { a: [{ ok: 1 }], b: { c: {} } });
  assert.equal(stripMongoOps('plain'), 'plain');
  assert.equal(stripMongoOps(null), null);
  console.log('sanitize ok');
}
