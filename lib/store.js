// The small store (Upstash Redis over its REST API). With no Upstash settings it keeps everything in memory,
// which is enough for local runs and the tests, and loses it on restart.
const cfg = require('./config');

const mem = new Map();   // key -> { v, exp }
const memZ = new Map();  // key -> Map(member -> score)

function remote() {
  return !!(process.env.UPSTASH_REDIS_REST_URL && process.env.UPSTASH_REDIS_REST_TOKEN);
}

async function cmd(args) {
  const res = await fetch(process.env.UPSTASH_REDIS_REST_URL, {
    method: 'POST',
    headers: { Authorization: `Bearer ${process.env.UPSTASH_REDIS_REST_TOKEN}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(args),
    signal: AbortSignal.timeout(5000) // Fee flow 13 (6 Dec, point 3): a slow store never hangs a request
  });
  const json = await res.json().catch(() => ({}));
  if (!res.ok || json.error) throw new Error('Store error: ' + (json.error || res.status));
  return json.result;
}

const k = (key) => cfg.keyPrefix() + key;
const live = (e) => e && !(e.exp && e.exp < Date.now());

// The stored text as it is, or null
async function raw(key) {
  if (!remote()) {
    const e = mem.get(k(key));
    return live(e) ? e.v : null;
  }
  return cmd(['GET', k(key)]);
}

async function get(key) {
  const v = await raw(key);
  return v == null ? null : JSON.parse(v);
}

// ttl in seconds; nx = "set only if new" (returns false when the key already exists); keepTtl keeps the old expiry
async function set(key, obj, opts) {
  const { ttl, nx, keepTtl } = opts || {};
  const v = JSON.stringify(obj);
  if (!remote()) {
    const kk = k(key);
    const e = mem.get(kk);
    if (nx && live(e)) return false;
    const exp = keepTtl && live(e) ? e.exp : (ttl ? Date.now() + ttl * 1000 : 0);
    mem.set(kk, { v, exp });
    return true;
  }
  const args = ['SET', k(key), v];
  if (ttl && !keepTtl) args.push('EX', String(Math.ceil(ttl)));
  if (keepTtl) args.push('KEEPTTL');
  if (nx) args.push('NX');
  return (await cmd(args)) === 'OK';
}

// Writes only if nothing else wrote in between (a Lua script runs as a whole). The expiry stays.
const SET_IF_SAME = "if redis.call('GET', KEYS[1]) ~= ARGV[1] then return 0 end redis.call('SET', KEYS[1], ARGV[2], 'KEEPTTL') return 1";
async function setIfSame(key, was, v) {
  if (!remote()) {
    const e = mem.get(k(key));
    if (!live(e) || e.v !== was) return false;
    mem.set(k(key), { v, exp: e.exp });
    return true;
  }
  return (await cmd(['EVAL', SET_IF_SAME, '1', k(key), was, v])) === 1;
}

// patch: an object, or a function of the record as it is now (called again when another write came in between; null =
// nothing to write). Two updates at the same moment never lose each other's fields: the second one starts again from
// the first one's record.
async function update(key, patch) {
  for (let tries = 0; ; tries++) {
    const was = await raw(key);
    const cur = was == null ? null : JSON.parse(was);
    if (!cur) return null;
    const p = typeof patch === 'function' ? patch(cur) : patch;
    if (!p) return cur;
    const next = Object.assign({}, cur, p);
    // 'error': the script itself failed. Then, and after 5 clashes, the plain write: a payment must still be written
    const done = tries < 5 ? await setIfSame(key, was, JSON.stringify(next)).catch(() => 'error') : 'error';
    if (done === 'error') await set(key, next, { keepTtl: true });
    if (done) return next;
  }
}

async function del(key) {
  if (!remote()) { mem.delete(k(key)); return; }
  await cmd(['DEL', k(key)]);
}

async function incr(key, ttl) {
  if (!remote()) {
    const kk = k(key);
    const e = mem.get(kk);
    const n = (live(e) ? parseInt(e.v, 10) : 0) + 1;
    mem.set(kk, { v: String(n), exp: live(e) && e.exp ? e.exp : (ttl ? Date.now() + ttl * 1000 : 0) });
    return n;
  }
  if (!ttl) return cmd(['INCR', k(key)]);
  // The count and its expiry in one step (a Lua script runs as a whole), so a count can never be left without an
  // expiry; one left without an expiry by older code gets one here too
  return cmd(['EVAL', INCR_WITH_TTL, '1', k(key), String(Math.ceil(ttl))]);
}

const INCR_WITH_TTL = "local n = redis.call('INCR', KEYS[1]) if redis.call('TTL', KEYS[1]) < 0 then redis.call('EXPIRE', KEYS[1], tonumber(ARGV[1])) end return n";

// Sorted set (the due-jobs list, used only when the scheduler is Vercel Cron)
async function zadd(key, score, member) {
  if (!remote()) {
    if (!memZ.has(k(key))) memZ.set(k(key), new Map());
    memZ.get(k(key)).set(member, score);
    return;
  }
  await cmd(['ZADD', k(key), String(score), member]);
}

async function zdueBefore(key, maxScore) {
  if (!remote()) {
    const z = memZ.get(k(key));
    return z ? [...z.entries()].filter(([, s]) => s <= maxScore).map(([m]) => m) : [];
  }
  return cmd(['ZRANGEBYSCORE', k(key), '-inf', String(maxScore)]);
}

async function zrem(key, member) {
  if (!remote()) { const z = memZ.get(k(key)); if (z) z.delete(member); return; }
  await cmd(['ZREM', k(key), member]);
}

function _resetMemory() { mem.clear(); memZ.clear(); }

module.exports = { remote, get, set, update, del, incr, zadd, zdueBefore, zrem, _resetMemory };
