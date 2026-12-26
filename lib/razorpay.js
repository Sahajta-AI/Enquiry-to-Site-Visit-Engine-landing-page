// Razorpay over its REST API (Fee flow 06): plain fetch, Basic auth, 8-second timeout, no npm package.
// Keys come from the environment only (Shubhang sends them through 1Password, never chat or email):
// RAZORPAY_KEY_ID, RAZORPAY_KEY_SECRET, RAZORPAY_WEBHOOK_SECRET, APPLICATION_FEE_PAISE (29900 = ₹299, GST included; Shubhang, 26 Dec).
// Test keys on previews and local copies, live keys on Production only. A live key on a preview is refused
// (never a live fallback), so a test can never take real money. A test key on Production is refused too (Shubhang,
// 6 Dec): a test payment there would book a real call and send Purchase to the live Pixel. Payments stop and each
// person who tries is told to Shubhang ("A payment could not start", with the reason).
const crypto = require('crypto');
const cfg = require('./config');

const API = 'https://api.razorpay.com/v1';
const clean = (v) => String(v || '').trim();

function keyId() { return clean(process.env.RAZORPAY_KEY_ID); }
function keySecret() { return clean(process.env.RAZORPAY_KEY_SECRET); }
function webhookSecret() { return clean(process.env.RAZORPAY_WEBHOOK_SECRET); }

function feePaise() {
  const n = parseInt(process.env.APPLICATION_FEE_PAISE || '29900', 10);
  return Number.isFinite(n) && n > 0 ? n : 29900;
}
// The amount of a pay record or a saved order. One saved without an amount is from before 26 Dec: ₹299 + GST = ₹352.82
const OLD_FEE_PAISE = 35282;
const amountOf = (rec) => Number(rec && rec.amount) || OLD_FEE_PAISE;
const isOldFee = (rec) => amountOf(rec) === OLD_FEE_PAISE;
// An amount before 18% GST: what comes off the first bill (₹299 -> ₹253.39, ₹352.82 -> ₹299)
const baseRupees = (paise) => Math.round(paise / 1.18) / 100;

const isLiveKey = (id) => /^rzp_live_/.test(id);

// Keys set, and the right kind for where this runs
function configured() {
  const id = keyId();
  if (!id || !keySecret()) return false;
  if (!cfg.isProduction() && isLiveKey(id)) return false;
  if (cfg.isProduction() && !isLiveKey(id)) return false;
  if (infraProblem()) return false;
  return true;
}

// Fee flow 17 (7 Dec, point 16): on Production the store must be Upstash (without it every payment record lives in one
// server's memory and is lost) and the delayed jobs need QStash (or SCHEDULER=cron). Missing: nobody can pay, and the
// first person who tries makes Shubhang get "Payments are not set up right" (never a silent fallback to memory).
function infraProblem() {
  if (!cfg.isProduction()) return '';
  if (!require('./store').remote()) return 'UPSTASH_REDIS_REST_URL or UPSTASH_REDIS_REST_TOKEN is not set on the live site, so payments would be kept only in one server\'s memory and lost';
  if (cfg.schedulerMode() !== 'cron' && !process.env.QSTASH_TOKEN) return 'QSTASH_TOKEN is not set on the live site, so the timed checks and emails after paying (recovery, invoice, reminders) could not run';
  if (cfg.schedulerMode() !== 'cron' && !(process.env.QSTASH_CURRENT_SIGNING_KEY || process.env.QSTASH_NEXT_SIGNING_KEY)) return 'QSTASH_CURRENT_SIGNING_KEY and QSTASH_NEXT_SIGNING_KEY are not set on the live site, so the timed jobs would be refused when they run';
  return '';
}

// Why payments can't run here (for the log and the alert), or '' when they can
function problem() {
  const id = keyId();
  if (!id || !keySecret()) return 'RAZORPAY_KEY_ID or RAZORPAY_KEY_SECRET is not set';
  if (!cfg.isProduction() && isLiveKey(id)) return 'a live Razorpay key is set on a preview or local copy (only test keys are allowed here)';
  if (cfg.isProduction() && !isLiveKey(id)) return 'a Razorpay test key (rzp_test_) is set on the live site, so nobody can pay there until the live key (rzp_live_) is set in Vercel';
  return infraProblem();
}

async function api(method, path, body) {
  const res = await fetch(API + path, {
    method,
    headers: Object.assign(
      { Authorization: 'Basic ' + Buffer.from(keyId() + ':' + keySecret()).toString('base64') },
      body ? { 'Content-Type': 'application/json' } : {}
    ),
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(8000)
  });
  const json = await res.json().catch(() => ({}));
  if (!res.ok) {
    const e = new Error('Razorpay ' + res.status + ': ' + ((json.error && json.error.description) || 'refused'));
    e.status = res.status;
    throw e;
  }
  return json;
}

// receipt: up to 40 characters (our lead_event_id is 36)
function createOrder({ receipt, notes }) {
  return api('POST', '/orders', { amount: feePaise(), currency: 'INR', receipt: String(receipt).slice(0, 40), notes: notes || {} });
}

function fetchPayment(paymentId) {
  return api('GET', '/payments/' + encodeURIComponent(paymentId));
}

// Every payment tried on an order (to find a captured one the browser never reported)
async function orderPayments(orderId) {
  const j = await api('GET', '/orders/' + encodeURIComponent(orderId) + '/payments');
  return Array.isArray(j.items) ? j.items : [];
}

function safeEqualHex(expected, given) {
  const a = Buffer.from(String(expected));
  const b = Buffer.from(String(given || '').trim());
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

// Checkout's razorpay_signature: HMAC-SHA256(order_id + "|" + payment_id) with the key secret, in hex
function verifyCheckoutSignature(orderId, paymentId, signature) {
  if (!keySecret() || !orderId || !paymentId || !signature) return false;
  const expected = crypto.createHmac('sha256', keySecret()).update(orderId + '|' + paymentId).digest('hex');
  return safeEqualHex(expected, signature);
}

// x-razorpay-signature: HMAC-SHA256 of the raw body with the webhook secret, in hex
function verifyWebhookSignature(rawBody, signature) {
  const secret = webhookSecret();
  if (!secret || !signature) return false;
  const expected = crypto.createHmac('sha256', secret).update(rawBody || '').digest('hex');
  return safeEqualHex(expected, signature);
}

// A payment that really is our fee (paise: its own order's amount), on our order, and captured (money taken)
function isGoodCapture(p, paise, orderId) {
  return !!p && p.status === 'captured' && Number(p.amount) === paise && p.currency === 'INR' && (!orderId || p.order_id === orderId);
}

module.exports = {
  keyId, feePaise, amountOf, isOldFee, baseRupees, configured, problem, isLiveKey, createOrder, fetchPayment, orderPayments,
  verifyCheckoutSignature, verifyWebhookSignature, isGoodCapture
};
