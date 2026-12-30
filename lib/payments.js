// The ₹299 application fee (Fee flow 06 and 07). The browser never decides that someone paid: only the server does,
// after checking Razorpay's signature AND asking Razorpay for the payment (captured, its order's amount, INR, our order).
//
// Records (all with an explicit 90-day expiry):
//   pay:{lead_event_id}   the visit's payment: status created | failed | paid | refunded, the step-1 details, the booking
//                         it paid for ({ uid, ... } once booked). A record with `ref` (a pointer to another visit's paid
//                         record) is no longer made: payments don't carry over by email or number (3 Dec).
//   order:{order_id}      -> lead_event_id (the webhook and the redirect callback find the visit by it)
//   paidonce:{payment_id} set once: whoever sets it (verify, webhook, status check) is the one that sends Purchase,
//                         writes the Odoo note and queues the "paid but didn't book" email
//   paidemail:{email}, paidphone:{number} -> the paid visit, while its payment is unused (server-side only: stops the
//                         unpaid follow-up and flags a second payment; never lets another visit book)
//   payorderlock:{id}     one order per visit, even from two tabs (20 s)
//   paycode:{code}        the "Pick your time" link (/?p=code): 128-bit random, 30 days, only for a paid record
//   pays:{code}           the redirect callback's short-lived status code (/?pay_s=code), 15 minutes
const crypto = require('crypto');
const cfg = require('./config');
const store = require('./store');
const rzp = require('./razorpay');
const meta = require('./meta');
const alerts = require('./alerts');
const logsafe = require('./logsafe');
const after = require('./after');
const scheduler = require('./scheduler');
const t = require('./time');
const gst = require('./gststates');

const DAY = 86400;
const TTL = 90 * DAY;
const TERMS_VERSION = '2026-12-29'; // the Terms and Refund Policy the tick box agreed to (Fee flow 03)
const uuidRegex = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const codeRegex = /^[A-Za-z0-9_-]{16,64}$/;
const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const norm = (e) => String(e || '').trim().toLowerCase();
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
const rupees = (rec) => rzp.amountOf(rec) / 100; // what this person paid (or their open order's amount)

// A payment counts only at its own order's amount, so a ₹352.82 order opened before 26 Dec still counts when it is paid
async function orderPaise(orderId, rec) { return rzp.amountOf((orderId && await store.get('order:' + orderId)) || rec); }
async function goodCapture(p, rec, orderId) { return !!p && rzp.isGoodCapture(p, await orderPaise(p.order_id, rec), orderId); }

// Lazy: these load lib/leads and lib/cal, which load a lot (and leads loads odooleads)
const { isTestEmail, startOver } = require('./testbookings');
const leads = () => require('./leads');
const cal = () => require('./cal');
const odooleads = () => require('./odooleads');

function normPhone(raw) { return cal().normPhone(raw); }
const { firstName } = require('./emails');

// Step 1's details (Fee flow 05): full name 2 to 80, a work email up to 200, a WhatsApp number (10 digits starting
// 6 to 9, or + and 8 to 15 digits). Row 10 may tighten these; the browser uses the same limits.
function validateStep1(body) {
  const s = (v) => String(v == null ? '' : v).trim();
  const d = { name: s(body.name), email: s(body.email), phone: s(body.whatsapp_number) };
  const ok = d.name.length >= 2 && d.name.length <= 80
    && emailRegex.test(d.email) && d.email.length <= 200
    && (/^[6-9]\d{9}$/.test(d.phone) || /^\+\d{8,15}$/.test(d.phone));
  return { ok, d };
}

// ---------- reading records ----------
async function getPay(id) { return uuidRegex.test(String(id || '')) ? store.get('pay:' + id) : null; }

// The record that holds the payment: a pointer is followed once. { id, rec } or null.
// Old carry-over records (a `ref` to another visit's payment, made before 3 Dec) are never followed: they can't book
// or see that payment (Fee flow 06 card, 4 Dec)
async function root(id) {
  const rec = await getPay(id);
  if (!rec || rec.ref) return null;
  return { id, rec };
}

const isUnusedPaid = (rec) => !!rec && rec.status === 'paid' && !rec.booking;

// A payment's booking: 'active' (on, the call not over), 'cancelled' (cancelled by them), 'past' (45 minutes after its
// start) or '' (no booking). Fee flow 05 (Shubhang, 6 Dec, point 3): only an active call counts as "booked".
const CALL_OVER_MS = 45 * 60 * 1000;
function bookingState(rec) {
  const b = rec && rec.booking;
  if (!b) return '';
  // Fee flow 05 (Shubhang, 6 Dec): cancelled, but who cancelled it isn't known yet: never "used" (they must never pay
  // again if we cancelled it) and never "booked"
  if (b.cancelledAt && b.cancelPending) return 'cancel-pending';
  if (b.cancelledAt) return 'cancelled';
  const start = Date.parse(b.start || '');
  if (Number.isFinite(start) && start + CALL_OVER_MS < Date.now()) return 'past';
  return 'active';
}

async function entitlementFor(email, phone) {
  if (isTestEmail(email)) phone = ''; // a tester: by email only
  const keys = ['paidemail:' + norm(email)].concat(normPhone(phone) ? ['paidphone:' + normPhone(phone)] : []);
  for (const k of keys) {
    const e = await store.get(k);
    if (!e || !e.id) continue;
    const r = await root(e.id);
    if (r && isUnusedPaid(r.rec)) return r;
  }
  return null;
}

// A tester started a newer test (testbookings.startOver): nothing more is sent about this payment
async function olderTest(id, rec) {
  return isTestEmail(rec.email) && ((await store.get('paidemail:' + norm(rec.email))) || {}).id !== id;
}

async function setEntitlement(id, rec) {
  await store.set('paidemail:' + norm(rec.email), { id }, { ttl: TTL });
  if (normPhone(rec.phone) && !isTestEmail(rec.email)) await store.set('paidphone:' + normPhone(rec.phone), { id }, { ttl: TTL });
}

// "This person": the email, and the WhatsApp number as E.164 digits
function personKeys(email, phone) {
  return ['email:' + norm(email)].concat(normPhone(phone) ? ['phone:' + normPhone(phone)] : []);
}

async function clearEntitlement(id, rec) {
  for (const k of ['paidemail:' + norm(rec.email)].concat(normPhone(rec.phone) ? ['paidphone:' + normPhone(rec.phone)] : [])) {
    const e = await store.get(k).catch(() => null);
    if (e && e.id === id) await store.del(k).catch(() => {});
  }
}

// ---------- Meta, from the stored record (Fee flow 08) ----------
function person(rec) { return { name: rec.name, email: rec.email, phone: rec.phone }; }
function fromRecord(rec) {
  return {
    person: person(rec), sourceUrl: rec.pageUrl || '', fbp: rec.fbp || '', fbc: meta.buildFbc(rec.fbc || '', rec.attrib || {}),
    ipOverride: rec.ip || undefined, uaOverride: rec.ua || undefined, test: !!rec.test
  };
}

function sendMeta(eventName, eventId, rec, extra) {
  return meta.send(Object.assign({ eventName, eventId }, fromRecord(rec), extra || {}))
    .catch(err => console.error(`⚠️ [Meta ${eventName}]:`, logsafe.safe(err.message)));
}

// ---------- 1. POST /api/pay/order ----------
// Returns { status, body }. Everything slow or outside (Meta) runs after the reply.
// Fee flow 06 (5 Dec, point 6): anything that throws before the order (the store failing on the first read, most
// likely) is told to Shubhang like any payment that can't start; the browser still gets its 503
async function createOrder(body, req) {
  try {
    return await startOrder(body, req);
  } catch (err) {
    const id = String((body && body.lead_event_id) || '');
    const v = validateStep1(body || {});
    if (uuidRegex.test(id)) {
      const d = v.ok ? v.d : { name: '', email: '', phone: '' };
      after.after(() => cantStart(id, d, `Something failed before the payment could start (store: ${err.message}).`));
    }
    throw err;
  }
}

async function startOrder(body, req) {
  const id = String(body.lead_event_id || '');
  if (!uuidRegex.test(id)) return { status: 400, body: { ok: false, code: 'invalid' } };
  // No bot check before payment (Shubhang, 4 Dec: a fast real person, e.g. with autofill, must never be refused). A bot
  // can't pay; the IP limit below still stops a flood of orders.
  if (body.consent !== true) return { status: 400, body: { ok: false, code: 'consent' } };
  // Fee flow 12: from an unpaid follow-up's link (/?u=) the page sends only the code: the details are the ones saved
  // 'saved': back in the same browser (unpaidLead): the details this visit's step 1 saved
  if (body.follow_code === 'saved') {
    const l = await store.get('lead:' + id);
    if (!l) return { status: 400, body: { ok: false, code: 'invalid' } };
    body = Object.assign({}, body, { name: l.lead.name, email: l.lead.email, whatsapp_number: l.lead.whatsapp_number });
  } else if (body.follow_code) {
    const f = await require('./unpaid').lookup(body.follow_code);
    if (!f || f.id !== id) return { status: 400, body: { ok: false, code: 'invalid' } };
    body = Object.assign({}, body, { name: f.rec.lead.name, email: f.rec.lead.email, whatsapp_number: f.rec.lead.phone });
  }
  const v = validateStep1(body);
  if (!v.ok) return { status: 400, body: { ok: false, code: 'invalid' } };

  // Already this visit's payment (Back, a second tab, "Try again"): the same order, never a second one
  const mine = await root(id);

  // The IP limit (100 in 10 minutes: many phones on one mobile network share an address).
  // Fee flow 06 point 6: "Try again" on this visit's own open order doesn't count, and
  // a request without an IP is never put in one shared bucket (it isn't limited by IP at all)
  const ip = meta.clientIp(req);
  const reusing = !!(mine && mine.rec.orderId && mine.rec.status !== 'refunded' && mine.rec.status !== 'paid');
  if (ip && !reusing) {
    const tries = await store.incr('payorder-ip:' + ip, 10 * 60).catch(() => 1);
    if (tries > 100) {
      // Fee flow 06 (5 Dec, point 6): Shubhang is told, at most once in 10 minutes (a flood would be one email)
      after.after(() => alerts.rateLimited('payorder-ip', 600, 'Payments refused: too many tries from one place',
        `${v.d.name || 'Someone'} was refused a payment because more than 100 payments were started from one internet address (${ip}) in 10 minutes. It may be a bot, or an office or college sharing one connection. If it looks real, please WhatsApp them.\n\nName: ${v.d.name}\nEmail: ${v.d.email}\nWhatsApp: ${v.d.phone}\n\n(At most one of these every 10 minutes.)`,
        { backup: false }).catch(() => {}));
      return { status: 429, body: { ok: false, code: 'too-many' } };
    }
  }
  if (mine && mine.rec.status === 'paid') {
    // Point 3 (6 Dec): "already booked" only while that call is on. A cancelled or finished call used this visit's
    // payment: the page starts a new visit (a new id) and pays for a new call
    const bs = bookingState(mine.rec);
    if (bs === 'active') return { status: 409, body: { ok: false, code: 'already-booked' } };
    if (bs === 'cancel-pending') return { status: 409, body: { ok: false, code: 'cancel-pending', error: CANCEL_PENDING_TEXT } };
    if (bs) return { status: 409, body: { ok: false, code: 'used' } };
    return paidReply(id);
  }

  // The same person (same email OR same WhatsApp number) already has an unused payment from another visit or device:
  // never a second order or charge (Shubhang, 4 Dec). This visit can't book with it (no carry-over); instead the
  // "Pick your time" link (/?p=) goes at once to the email the payment was made with, so only its owner gets it.
  const thisIsTest = cfg.isTest(v.d.email);
  await startOver(id, v.d.email);
  // Fee flow 05 (6 Dec): the same person's paid call was cancelled and who cancelled it is still being checked: no
  // second payment from another visit or device either
  if (await pendingCancelFor(v.d.email, v.d.phone)) return { status: 409, body: { ok: false, code: 'cancel-pending', error: CANCEL_PENDING_TEXT } };
  let other = await entitlementFor(v.d.email, v.d.phone);
  if (other && other.rec.test && !thisIsTest) other = null; // point 13: a test payment never blocks a real try
  if (other && other.id !== id) {
    // The email goes before the reply, so the screen says what really happened (point d)
    const sent = await emailPickLink(other.id, other.rec).catch(() => 'failed');
    console.log(`💳 [Pay]: already paid in another visit: no order, "Pick your time" link ${sent}`);
    // Point 2: typed another email than the one they paid with (e.g. a typo when paying): the link went to the payer's
    // address, so Shubhang is told with both emails and the link
    if (norm(v.d.email) !== norm(other.rec.email)) after.after(() => alertOtherEmail(other.id, other.rec, v.d));
    const error = sent === 'sent' ? 'You’ve already paid. We’ve just emailed you a link to pick your time.'
      : sent === 'recent' ? 'You’ve already paid. Check your email for the link to pick your time.'
        : 'You’ve already paid. We’ll send you the link to pick your time shortly.';
    return { status: 409, body: { ok: false, code: 'already-paid', error } };
  }

  // Point 8 is dropped (Shubhang, 4 Dec night: never miss a payer): a payment still going on elsewhere never blocks a
  // new order. If both go through, markPaid's "They may have paid twice" alert is enough (he refunds one).
  // An upcoming call already: "already booked", no payment (at most 4 s; Cal.com down never blocks a payment)
  if (cal().configured() && !isTestEmail(v.d.email)) {
    const dup = await cal().upcomingForPerson(v.d.email, v.d.phone, { maxWaitMs: 4000 }).catch(() => null);
    if (dup) return { status: 409, body: { ok: false, code: 'already-booked', error: dup.by === 'email' ? 'You already have a call booked. The details are in your email.' : 'You already have a call booked with us.' } };
  }

  if (!rzp.configured()) {
    console.error('⚠️ [Pay]:', rzp.problem());
    after.after(() => cantStart(id, v.d, `Payments are not set up right: ${rzp.problem()}.`));
    return { status: 503, body: { ok: false, code: 'unavailable' } };
  }

  const test = cfg.isTest(v.d.email);
  const details = {
    name: v.d.name, email: v.d.email, phone: v.d.phone,
    timezone: t.isValidTimeZone(body.timezone) ? body.timezone : 'Asia/Kolkata',
    consentAt: new Date().toISOString(), termsVersion: TERMS_VERSION,
    ip: meta.clientIp(req) || '', ua: String(req.headers['user-agent'] || '').slice(0, 400),
    fbp: String(body.fbp || leads().cookieFrom(req, '_fbp')).slice(0, 120),
    fbc: String(body.fbc || leads().cookieFrom(req, '_fbc')).slice(0, 200),
    attrib: leads().cleanAttrib(body.sv_attrib), pageUrl: String(body.page_url || '').slice(0, 500), test
  };

  // One order per visit, even from two tabs at the same moment (Shubhang, 3 Dec): without this both made an order, the
  // second overwrote the record, and a payment on the first was never counted. The first request makes the order;
  // another waits for it (up to 10 s) and gets the same order. A store that can't lock doesn't block a payment.
  const lockKey = 'payorderlock:' + id;
  const locked = await store.set(lockKey, 1, { nx: true, ttl: 20 }).catch(() => true);
  if (!locked) {
    for (let i = 0; i < 50; i++) {
      await sleep(200);
      const r = await root(id);
      if (r && r.rec.status === 'paid') return paidReply(id);
      // An order opened at another price is never handed out: the other request is replacing it
      if (r && r.rec.orderId && !r.rec.ref && rzp.amountOf(r.rec) === rzp.feePaise()) {
        // Point 12: asked again with Razorpay before handing out the order
        if (await syncOrder(id, r.rec, { force: true }) === 'paid') return paidReply(id);
        if (await refreshDetails(id, details)) return paidReply(id);
        return { status: 200, body: checkoutReply(r.rec.orderId, details) };
      }
      if (!(await store.get(lockKey).catch(() => null))) break; // the other request gave up without an order
    }
    // Fee flow 06 (point f): never "busy" with no way to pay. The other request gave up, or is stuck: this one makes
    // (or reuses) the order itself. Worst case two orders: a second payment is refunded, a lost payer is not.
    await store.set(lockKey, 1, { ttl: 20 }).catch(() => {});
  }
  try {
    return await makeOrder(id, v, details);
  } finally {
    await store.del(lockKey).catch(() => {});
  }
}

// feeValue: what they paid, for the browser's Purchase
async function paidReply(id) { return { status: 200, body: { ok: true, paid: true, feeValue: rupees(await getPay(id)) } }; }

async function makeOrder(id, v, details) {
  const test = details.test;
  // An open order for this visit: reuse it with the latest details (Razorpay takes more tries on one order).
  // A payment that went through but was never reported is found here first. Read again inside the lock.
  const mine = await root(id);
  if (mine && mine.rec.status === 'paid') return paidReply(id);
  // Point b: refunded -> a new order (Razorpay refuses the old one); the visit's old payment no longer counts as "its"
  if (mine && mine.rec.status === 'refunded') await store.del('paidvisit:' + id).catch(() => {});
  const open = !!(mine && mine.rec.orderId && !mine.rec.ref && mine.rec.status !== 'refunded');
  const otherPrice = open && rzp.amountOf(mine.rec) !== rzp.feePaise();
  if (open) {
    // Always asked again before checkout opens (first time and "Try again"): a payment that went through is never
    // offered a second checkout ("Order already paid" inside Razorpay's window)
    const synced = await syncOrder(id, mine.rec, { force: true });
    if (synced === 'paid') return paidReply(id);
    if (!otherPrice) {
      if (await refreshDetails(id, details)) return paidReply(id);
      return { status: 200, body: checkoutReply(mine.rec.orderId, details) };
    }
    // Opened at another price (₹352.82, before 26 Dec) and not paid: a new order below. Not known whether it was paid:
    // no new order, or they could pay twice
    if (!synced) {
      after.after(() => cantStart(id, v.d, `They had an order open at ₹${rupees(mine.rec)}, and Razorpay did not answer when asked if it was paid.`));
      return { status: 502, body: { ok: false, code: 'unavailable' } };
    }
  }

  let order;
  try {
    order = await rzp.createOrder({ receipt: id, notes: { lead_event_id: id, email: v.d.email } });
  } catch (err) {
    console.error('❌ [Pay order]:', logsafe.safe(err.message));
    after.after(() => cantStart(id, v.d, `Razorpay did not create an order. Razorpay said: ${err.message}`));
    return { status: 502, body: { ok: false, code: 'unavailable' } };
  }
  try {
    await store.set('pay:' + id, Object.assign({ leadEventId: id, status: 'created', orderId: order.id, amount: rzp.feePaise(), fails: 0, createdAt: Date.now() }, details), { ttl: TTL });
    await store.set('order:' + order.id, { id, amount: rzp.feePaise() }, { ttl: TTL });
    // The old order was paid in this same moment: "paid" is put back over the new record
    if (otherPrice && await refreshDetails(id, details)) return paidReply(id);
  } catch (err) {
    console.error('❌ [Pay order store]:', logsafe.safe(err.message));
    after.after(() => cantStart(id, v.d, `The order could not be saved (store: ${err.message}).`));
    return { status: 503, body: { ok: false, code: 'store' } };
  }
  console.log(`💳 [Pay]: order ${logsafe.maskCode(order.id)} created` + (test ? ' (test)' : ''));
  // Fee flow 07 (Shubhang, 6 Dec): Razorpay is asked about every order 15 minutes later, whatever else happens (the tab
  // closed, the webhook never came, NUDGES_ENABLED off, a "possible bot" visit with no unpaid emails)
  after.after(() => scheduler.schedule('pay-ordercheck', { key: id, orderId: order.id }, Date.now() + ORDER_CHECK_MS)
    .catch(err => notQueued(id, details, `the 15-minute Razorpay check of order ${order.id}`, err)));
  after.after(() => sendMeta('InitiateCheckout', id + '-checkout', details, { value: rzp.feePaise() / 100, currency: 'INR', orderId: order.id }));
  return { status: 200, body: checkoutReply(order.id, details) };
}

// "Try again" puts the latest details on the open order. store.update reads and writes the whole record, so a payment
// marked paid in that same moment (webhook, callback) could be written back as "created" until the next status check
// (Shubhang, 6 Dec). Checked right after the write: markPaid claims paidvisit:{id} before it writes "paid", so if a
// payment claimed this visit and the record no longer says paid, it is put back at once (markPaid again with the same
// payment: never a second Purchase or email). true = paid (the page goes on to step 2).
async function refreshDetails(id, details) {
  await store.update('pay:' + id, details);
  const owner = await store.get('paidvisit:' + id).catch(() => null);
  if (!owner || !owner.paymentId) return false;
  const now = await getPay(id);
  if (now && now.status === 'paid') return true;
  if (now && now.status === 'refunded') return false;
  try {
    const p = await rzp.fetchPayment(owner.paymentId);
    if (await goodCapture(p, now)) {
      const out = await markPaid(id, p, 'status');
      if (out.ok && out.status === 'paid') return true;
    }
  } catch (err) {
    console.warn('⚠️ [Pay refresh]:', logsafe.safe(err.message));
  }
  // Razorpay didn't answer: the claim alone proves a checked capture (markPaid only runs on one), so "paid" is put back
  const back = await store.update('pay:' + id, { status: 'paid', paymentId: owner.paymentId, amount: owner.amount || rzp.amountOf(now), paidAt: (now && now.paidAt) || Date.now() }).catch(() => null);
  if (back && !back.booking) await setEntitlement(id, back).catch(() => {});
  return !!back;
}

// Fee flow 06 point 1: every payment that can't start is told to Shubhang, per person (name, email, number), never
// hidden behind a cap. Once per visit and reason, so a retry loop doesn't repeat the same email.
function cantStart(id, d, why) {
  return alerts.send('A payment could not start',
    `${d.name || 'Someone'} tried to pay but the payment could not start, so please WhatsApp them.\n\n${why}\n\nName: ${d.name || ''}\nEmail: ${d.email || ''}\nWhatsApp: ${d.phone || ''}`,
    'cantstart:' + id + ':' + crypto.createHash('sha256').update(String(why).slice(0, 60)).digest('hex').slice(0, 8), { backup: true }).catch(() => {});
}

// What the browser needs to open Razorpay. Shubhang, 2 Dec: Razorpay's checkout makes the email required, so the
// step-1 email is filled in and locked with the number (they never type it twice). Razorpay's own receipt may go to it;
// our GST invoice from Odoo still goes too. If Razorpay support makes the email optional, this goes back to no email.
function checkoutReply(orderId, d) {
  const digits = String(d.phone).replace(/\D/g, '');
  return {
    ok: true, paid: false, test: !!d.test, feeValue: rzp.feePaise() / 100,
    checkout: {
      key: rzp.keyId(), orderId, amount: rzp.feePaise(), currency: 'INR',
      name: d.name, email: d.email, contact: d.phone.startsWith('+') ? d.phone : '+91' + digits,
      callbackUrl: cfg.siteUrl() + '/api/pay/callback'
    }
  };
}

// ---------- the one place a payment becomes "paid" ----------
// payment: Razorpay's payment, already checked by the caller (isGoodCapture). via: verify | webhook | status | callback.
// Writes the record first (so a webhook can answer 5xx and be retried if the store fails), then claims paidonce:
// the claimer is the winner and sends Purchase, the Odoo note and the recovery email.
async function markPaid(id, payment, via) {
  const rec = await getPay(id);
  if (!rec || rec.ref) return { ok: false, reason: 'no-record' };
  // A payment on an older order of this same visit (made before the per-visit lock): the money is theirs, it counts
  if (!(await ownsOrder(id, rec, payment.order_id))) return { ok: false, reason: 'order-mismatch' };
  if (rec.status === 'refunded') return { ok: true, winner: false, status: 'refunded' };
  if (rec.status === 'paid' && rec.paymentId && rec.paymentId !== payment.id) {
    // A second captured payment on the same order: charged twice. Refund it (Refund Policy, Fee flow 03).
    after.after(() => alerts.send('Charged twice: please refund one payment',
      `A second ₹${Number(payment.amount) / 100} payment was captured for the same person. Please refund payment ${payment.id} in Razorpay.\n\nName: ${rec.name}\nEmail: ${rec.email}\nWhatsApp: ${rec.phone}\nFirst payment: ${rec.paymentId}`,
      'twice:' + payment.id, { backup: true }));
    return { ok: true, winner: false, status: 'paid' };
  }
  // Two payments on one visit at the same moment (both read "created"): the first to claim the visit is its payment;
  // the other is a double charge (Fee flow 06 card, 4 Dec)
  if (!(await store.set('paidvisit:' + id, { paymentId: payment.id, amount: Number(payment.amount) }, { nx: true, ttl: TTL }))) {
    const owner = await store.get('paidvisit:' + id);
    if (owner && owner.paymentId && owner.paymentId !== payment.id) {
      after.after(() => alerts.send('Charged twice: please refund one payment',
        `A second ₹${Number(payment.amount) / 100} payment was captured for the same person. Please refund payment ${payment.id} in Razorpay.\n\nName: ${rec.name}\nEmail: ${rec.email}\nWhatsApp: ${rec.phone}\nFirst payment: ${owner.paymentId}`,
        'twice:' + payment.id, { backup: true }));
      return { ok: true, winner: false, status: 'paid' };
    }
  }
  const paidAt = rec.status === 'paid' && rec.paidAt ? rec.paidAt : Date.now();
  const next = await store.update('pay:' + id, { status: 'paid', paymentId: payment.id, orderId: payment.order_id, amount: Number(payment.amount), paidAt, method: String(payment.method || '') });
  if (!next) throw new Error('the pay record could not be written');
  // Another unused payment by this person (an earlier visit; payments no longer carry over by email or number)
  const other = next.booking ? null : await entitlementFor(next.email, next.phone).catch(() => null);
  if (!next.booking) await setEntitlement(id, next);
  // Fee flow 11 (6 Dec, point 2): on the daily check's list until its GST invoice is done (production, live key only)
  await require('./odooinvoice').listPending(id, next);
  const winner = await store.set('paidonce:' + payment.id, { id, via, at: Date.now() }, { nx: true, ttl: TTL });
  if (!winner) after.after(() => ensureAfterPaid(id, next, payment.id)); // Fee flow 17: a winner that died before its work
  if (winner) {
    console.log(`💳 [Pay]: paid (${via})` + (next.test ? ' (test)' : ''));
    after.after(() => afterPaid(id, next, via));
    if (other && other.id !== id) {
      after.after(() => alerts.send('They may have paid twice',
        `${next.name} paid ₹${rupees(next)} again in a new visit, but an earlier payment of theirs hasn't booked a call yet. Each payment books one call. If they only want one call, please refund one of them in Razorpay.\n\nEmail: ${next.email}\nWhatsApp: ${next.phone}\nNew payment: ${payment.id}\nEarlier payment: ${other.rec.paymentId}`,
        'paidagain:' + payment.id, { backup: false }));
    }
  }
  return { ok: true, winner, status: 'paid' };
}

// The order is this visit's: its current one, or an older one that still points to it (order:{id} -> this visit)
async function ownsOrder(id, rec, orderId) {
  if (!orderId) return false;
  if (rec.orderId === orderId) return true;
  const link = await store.get('order:' + orderId);
  return !!(link && link.id === id);
}

// Fee flow 08 point 1: the server Purchase is never lost. A send that fails (Meta timed out, a 5xx, no answer) is queued
// again with the same event ID (Meta merges duplicates), up to 3 more tries, 5 minutes apart.
function purchaseArgs(id, rec) {
  return { customName: 'Application fee', value: rupees(rec), currency: 'INR', orderId: rec.orderId, eventTime: Math.floor(rec.paidAt / 1000) };
}
async function sendPurchase(id, rec, n) {
  const r = await meta.send(Object.assign({ eventName: 'Purchase', eventId: id + '-pay' }, fromRecord(rec), purchaseArgs(id, rec)))
    .catch(err => ({ ok: false, error: err.message }));
  // Fee flow 08 (5 Dec, point 2): a 429 (Meta's rate limit) is tried again like a timeout or a 5xx; other 4xx are final
  const retry = r && !r.ok && !r.skipped && !(r.status >= 400 && r.status < 500 && r.status !== 429);
  if (retry && n < 3) {
    const queued = await scheduler.schedule('meta-purchase', { key: id, n: n + 1 }, Date.now() + 5 * 60 * 1000)
      .then(() => true, err => { console.error('⚠️ [Purchase retry not queued]:', logsafe.safe(err.message)); return false; });
    if (queued) return 'retry-queued';
  }
  if (r && r.ok) return 'sent';
  if (r && r.skipped) return 'failed';
  // The last try failed: Shubhang is told once per payment
  await alerts.send('A Purchase could not be sent to Meta',
    `The server Purchase for ${rec.name}'s ₹${rupees(rec)} payment could not be sent to Meta${n ? ` after ${n + 1} tries` : ''}. Meta's last answer: ${(r && r.error) || 'none'}${r && r.status ? ` (${r.status})` : ''}. The browser Purchase may still have gone; nothing else is needed for the booking.\n\nEvent ID: ${id}-pay\nEmail: ${rec.email}`,
    'metapurchase:' + id, { backup: false }).catch(() => {});
  return 'failed';
}
async function retryPurchase(id, n) {
  const rec = await getPay(id);
  if (!rec || (rec.status !== 'paid' && rec.status !== 'refunded') || !rec.paidAt) return 'skipped';
  return sendPurchase(id, rec, n);
}

// Fee flow 11 (4 Dec night): the "fee paid" note in Odoo is never lost. No lead for this person (their /api/lead never
// reached Odoo): the lead is made from the pay record, then the note. Odoo down: tried again every 10 minutes, 3 times,
// then Shubhang is told.
async function odooPaid(id, rec, n) {
  const person = { email: rec.email, phone: rec.phone, test: rec.test };
  const p = { amount: rupees(rec), base: rzp.baseRupees(rzp.amountOf(rec)), paymentId: rec.paymentId, paidAt: rec.paidAt };
  let r = await odooleads().onPaid(person, p).catch(() => 'failed');
  if (r === 'no-lead') {
    await odooleads().onLead({ leadEventId: id, name: rec.name, company: '', email: rec.email, phone: rec.phone, attrib: rec.attrib || {}, consentAt: rec.consentAt || '', test: rec.test }).catch(() => 'failed');
    r = await odooleads().onPaid(person, p).catch(() => 'failed');
  }
  if (r === 'failed' || r === 'no-lead') {
    if (n < 3) {
      await scheduler.schedule('odoo-paid', { key: id, n: n + 1 }, Date.now() + 10 * 60 * 1000)
        .catch(err => console.error('⚠️ [Odoo paid retry not queued]:', logsafe.safe(err.message)));
      return 'retry-queued';
    }
    await alerts.send('A payment could not be noted in Odoo',
      `${rec.name} paid ₹${rupees(rec)}, but the "fee paid" note could not be added in Odoo after 4 tries. Please add it by hand.\n\nName: ${rec.name}\nEmail: ${rec.email}\nWhatsApp: ${rec.phone}\nRazorpay: ${rec.paymentId}`,
      'odoopaid:' + id, { backup: false }).catch(() => {});
  }
  return r;
}
async function retryOdooPaid(id, n) {
  const rec = await getPay(id);
  if (!rec || !rec.paymentId || !rec.paidAt) return 'skipped';
  return odooPaid(id, rec, n);
}

async function afterPaid(id, rec, via) {
  // Fee flow 08 point 5: a possible bot's Lead (a very fast form) wasn't sent at step 1; once they pay it goes, same ID
  // Fee flow 08 (5 Dec, point 3): Purchase first; the Lead runs beside it, so a slow Meta never holds Purchase back
  await Promise.allSettled([
    sendPurchase(id, rec, 0),
    store.get('lead:' + id).catch(() => null).then(lr => (lr && lr.possibleBot) ? sendMeta('Lead', id, rec, { customName: 'Step 1: details' }) : null),
    odooPaid(id, rec, 0),
    scheduler.schedule('pay-recovery', { key: id, n: 1 }, rec.paidAt + 5 * 60 * 1000)
      .catch(err => notQueued(id, rec, 'the "Pick your time" emails (5 minutes and 24 hours after paying, if no time is picked)', err)),
    startFollowUps(id, rec).catch(err => console.error('⚠️ [Follow-ups not started]:', logsafe.safe(err.message))), // runRecovery tries again
    // Fee flow 11: the GST invoice an hour after paying if step 3 hasn't made it by then (production only)
    require('./odooinvoice').enabled(rec)
      ? scheduler.schedule('pay-invoice', { key: id }, rec.paidAt + 60 * 60 * 1000).catch(err => notQueued(id, rec, 'the GST invoice (an hour after paying)', err))
      : require('./odooinvoice').checkTestPaidLive(rec) // a TEST_EMAILS address paying for real on production: no invoice, so an alert
  ]);
  // Fee flow 17 (Shubhang, 6 Dec): the work after paying is marked done. A store timeout right after paidonce (the claim
  // saved, the reply lost) must not skip Purchase, the Odoo note and the "Pick your time" email forever
  if (rec.paymentId) await store.set('afterpaid:' + rec.paymentId, { at: Date.now() }, { ttl: TTL }).catch(() => {});
}

// The paid claim exists but its work was never marked done (the run that claimed it died): run it once more. Every part
// is safe to repeat (Purchase has its event ID, the Odoo note and the emails their own once-keys, the jobs their claims).
async function ensureAfterPaid(id, rec, paymentId) {
  if (!paymentId || await store.get('afterpaid:' + paymentId).catch(() => null)) return 'done';
  const claim = await store.get('paidonce:' + paymentId).catch(() => null);
  if (!claim || (claim.at && Date.now() - claim.at < 2 * 60 * 1000)) return 'running'; // the winner may still be at it
  if (!(await store.set('afterpaidrerun:' + paymentId, 1, { nx: true, ttl: 300 }).catch(() => false))) return 'running';
  const now = (await getPay(id).catch(() => null)) || rec;
  if (now.status !== 'paid') return 'not-paid';
  console.warn('⚠️ [Pay]: the work after paying was never finished; running it now');
  await afterPaid(id, now, (claim && claim.via) || 'rerun');
  return 'rerun';
}

// Fee flow 07 (Shubhang, 6 Dec, point 3): a job that could not be queued is never only logged: Shubhang is told what
// won't happen on its own, for whom. Once per visit and job.
function notQueued(id, rec, what, err) {
  console.error('⚠️ [Pay job not queued]:', logsafe.safe(err && err.message));
  return alerts.send('A follow-up could not be queued',
    `${rec.name || 'Someone'} paid, but ${what} could not be queued, so it won't happen on its own. Please do it by hand.\n\nName: ${rec.name || ''}\nEmail: ${rec.email || ''}\nWhatsApp: ${rec.phone || ''}\n\nThe queue said: ${String((err && err.message) || 'no answer').slice(0, 200)}`,
    'notqueued:' + id + ':' + crypto.createHash('sha256').update(what).digest('hex').slice(0, 8), { backup: true }).catch(() => {});
}

// ---------- failures (PaymentFailed, Fee flow 08: {lead_event_id}-fail-{n}) ----------
// One n per Razorpay payment, whoever sees it first (the browser's report or the webhook). A dismissed checkout has
// no payment: it gets its own n. Never downgrades a paid record. Returns { n, winner }.
async function recordFailure(id, paymentId) {
  const rec = await getPay(id);
  if (!rec || rec.ref) return { n: 0, winner: false };
  let n = 0;
  let winner = true;
  if (paymentId) {
    winner = await store.set('payfail:' + paymentId, { n: 0 }, { nx: true, ttl: TTL });
    if (!winner) {
      for (let i = 0; i < 5 && !n; i++) { n = ((await store.get('payfail:' + paymentId)) || {}).n || 0; if (!n) await sleep(200); }
      return { n, winner: false };
    }
  }
  n = await store.incr('payfails:' + id, TTL);
  if (paymentId) await store.set('payfail:' + paymentId, { n }, { ttl: TTL });
  // Fee flow 06 point 4: never "failed" over "paid". The paid claim (paidvisit) is the truth: read fresh before writing,
  // and if a capture won meanwhile, put "paid" back at once
  const fresh = await getPay(id);
  if (fresh && (fresh.status === 'created' || fresh.status === 'failed') && !(await store.get('paidvisit:' + id))) {
    await store.update('pay:' + id, { status: 'failed', fails: n });
    if (await store.get('paidvisit:' + id)) await store.update('pay:' + id, { status: 'paid' });
  }
  if (n <= 20) after.after(() => sendMeta('PaymentFailed', `${id}-fail-${n}`, rec));
  return { n, winner };
}

// ---------- catching up with Razorpay (a payment the browser never reported: UPI return, a closed tab) ----------
// At most one look every 3 seconds per visit (force: always, before a checkout opens). Returns 'paid', 'pending' (a
// payment still going on: created or authorised, e.g. a UPI app), 'failed' (only failed tries), 'none' (no payment on
// the order at all) or '' (not known: not asked, or Razorpay didn't answer).
async function syncOrder(id, rec, opts) {
  if (!rec || !rec.orderId || rec.status === 'paid' || !rzp.configured()) return '';
  const via = (opts && opts.via) || 'status';
  if (!(opts && opts.force) && !(await store.set('paysync:' + id, 1, { nx: true, ttl: 3 }).catch(() => false))) return '';
  let items;
  try { items = await rzp.orderPayments(rec.orderId); } catch (err) {
    console.warn('⚠️ [Pay sync]:', logsafe.safe(err.message));
    return '';
  }
  const paise = await orderPaise(rec.orderId, rec);
  const good = items.find(p => rzp.isGoodCapture(p, paise, rec.orderId));
  if (good) { await markPaid(id, good, via); return 'paid'; }
  items.filter(p => p.status === 'authorized').forEach(p => { watchAuthorized(id, p.id).catch(() => {}); });
  if (items.some(p => p.status === 'authorized' || p.status === 'created')) return 'pending';
  return items.length ? 'failed' : 'none';
}

// Fee flow 07 (6 Dec): the 15-minute check of an order. Paid and nobody had counted it (no webhook, the tab closed) ->
// counted here (markPaid: Purchase, the "Pick your time" emails, Odoo, once) and Shubhang is told. Still going on (a
// UPI app) -> asked once more 15 minutes later. Razorpay didn't answer -> thrown, so the queue tries again.
const ORDER_CHECK_MS = 15 * 60 * 1000;
async function checkOrder(id, orderId, n) {
  const rec = await getPay(id);
  if (!rec || rec.ref) return 'skipped:no-record';
  if (rec.status === 'paid' && rec.paymentId) { await ensureAfterPaid(id, rec, rec.paymentId).catch(() => {}); return 'ok:paid'; }
  if (rec.status === 'paid' || rec.status === 'refunded') return 'ok:' + rec.status;
  if (!rzp.configured()) return 'skipped:off';
  const r = { id, rec: Object.assign({}, rec, { orderId: orderId || rec.orderId }) };
  const out = await syncOrder(r.id, r.rec, { force: true, via: 'ordercheck' });
  if (out === '') throw new Error('Razorpay did not answer'); // the queue tries again
  if (out === 'paid') {
    const now = (await getPay(id)) || rec;
    const claim = now.paymentId ? await store.get('paidonce:' + now.paymentId).catch(() => null) : null;
    if (claim && claim.via === 'ordercheck') {
      await alerts.send('A payment was found by the 15-minute check',
        `${now.name || 'Someone'} paid ₹${rupees(now)}, but neither the page nor Razorpay's webhook told us (the tab was closed and the webhook never came), so our 15-minute check counted it. Purchase and the "Pick your time" email have gone. Please check the Razorpay webhook in the dashboard (Settings → Webhooks).\n\nName: ${now.name || ''}\nEmail: ${now.email || ''}\nWhatsApp: ${now.phone || ''}\nPayment: ${now.paymentId || ''}`,
        'ordercheck:' + (now.paymentId || orderId), { backup: true }).catch(() => {});
      return 'paid:counted';
    }
    return 'paid:already';
  }
  if (out === 'pending' && !(n > 1)) {
    await scheduler.schedule('pay-ordercheck', { key: id, orderId: r.rec.orderId, n: 2 }, Date.now() + ORDER_CHECK_MS);
    return 'later:pending';
  }
  return 'ok:' + out;
}

// ---------- 3. POST /api/pay/verify ----------
async function verify(body) {
  const id = String(body.lead_event_id || '');
  const orderId = String(body.order_id || '');
  const paymentId = String(body.payment_id || '');
  const rec = await getPay(id);
  if (!rec || rec.ref || !(await ownsOrder(id, rec, orderId))) return { status: 400, body: { ok: false, code: 'invalid' } };
  if (!rzp.verifyCheckoutSignature(orderId, paymentId, body.signature)) {
    console.warn('⚠️ [Pay verify]: bad signature');
    return { status: 400, body: { ok: false, code: 'invalid' } };
  }
  let p;
  try { p = await rzp.fetchPayment(paymentId); } catch (err) {
    console.warn('⚠️ [Pay verify]:', logsafe.safe(err.message));
    return { status: 200, body: { ok: true, status: 'pending' } }; // the page keeps asking /api/pay/status
  }
  if (await goodCapture(p, rec, orderId)) {
    const m = await markPaid(id, p, 'verify');
    if (!m.ok) return { status: 200, body: { ok: true, status: 'pending' } }; // the webhook alerts Shubhang
    return { status: 200, body: { ok: true, status: 'paid' } };
  }
  if (p.status === 'failed') {
    const f = await recordFailure(id, p.id);
    return { status: 200, body: { ok: true, status: 'failed', n: f.n } };
  }
  if (p.status === 'authorized') await watchAuthorized(id, p.id).catch(() => {});
  return { status: 200, body: { ok: true, status: 'pending' } };
}

// Fee flow 06 point 2: only "captured" counts. A payment still "authorized" 10 minutes after we first saw it (auto-capture
// off in the dashboard, or Razorpay stuck): the money is held and not counted, so Shubhang is told. Once per payment.
async function watchAuthorized(id, paymentId) {
  if (!paymentId || !(await store.set('authwatch:' + paymentId, 1, { nx: true, ttl: TTL }).catch(() => false))) return;
  await scheduler.schedule('pay-authcheck', { key: id, paymentId }, Date.now() + 10 * 60 * 1000)
    .catch(async err => notQueued(id, (await getPay(id).catch(() => null)) || {}, `the 10-minute check of payment ${paymentId} (still "authorised", not captured yet)`, err));
}

async function checkAuthorized(id, paymentId) {
  const p = await rzp.fetchPayment(paymentId).catch(() => null);
  if (!p) throw new Error('Razorpay did not answer'); // the queue tries again
  // Fee flow 07 (Shubhang, 6 Dec, point 1): captured by now but the webhook never came: it is counted here (markPaid:
  // same checks, Purchase and emails once). A store failure throws, so the queue tries again.
  const cur = await getPay(id);
  if (await goodCapture(p, cur)) {
    if (cur && cur.status !== 'paid' && cur.status !== 'refunded') {
      const r = await markPaid(id, p, 'status');
      return r.ok ? 'paid:' + (r.winner ? 'counted' : 'already') : 'ok:captured-' + r.reason;
    }
  }
  if (p.status !== 'authorized') return 'ok:' + p.status;
  const rec = (await getPay(id)) || {};
  await alerts.send('A payment is held but not captured',
    `A ₹${(Number(p.amount) / 100).toFixed(2)} payment has been "authorised" for over 10 minutes but not captured, so it doesn't count and ${rec.name || 'this person'} can't book. Please capture it in Razorpay (or check that auto-capture is on), or refund it.\n\nName: ${rec.name || ''}\nEmail: ${rec.email || p.email || ''}\nWhatsApp: ${rec.phone || p.contact || ''}\nPayment: ${paymentId}`,
    'authheld:' + paymentId, { backup: true });
  return 'alerted';
}

// ---------- the browser's own failure report (checkout said failed, or it was closed) ----------
async function reportFailure(body) {
  const id = String(body.lead_event_id || '');
  const rec = await getPay(id);
  if (!rec || rec.ref) return { status: 400, body: { ok: false } };
  const paymentId = /^pay_[A-Za-z0-9]{6,40}$/.test(String(body.payment_id || '')) ? body.payment_id : '';
  if (paymentId) {
    // Checked with Razorpay: only a real failed payment on this order counts
    const p = await rzp.fetchPayment(paymentId).catch(() => null);
    if (!p || !(await ownsOrder(id, rec, p.order_id))) return { status: 400, body: { ok: false } };
    if (await goodCapture(p, rec)) { await markPaid(id, p, 'status'); return { status: 200, body: { ok: true, status: 'paid' } }; }
    if (p.status !== 'failed') return { status: 200, body: { ok: true, status: 'pending' } };
  }
  // "Order already paid" inside Razorpay's window: Razorpay's error on an order that is paid. Asked before answering
  if (await syncOrder(id, rec, { force: true }) === 'paid') return { status: 200, body: { ok: true, status: 'paid' } };
  const f = await recordFailure(id, paymentId);
  return { status: 200, body: { ok: true, status: 'failed', n: f.n } };
}

// ---------- 4. GET /api/pay/status ----------
// By lead_event_id, or by the redirect's short code (pay_s), which also gives the page its lead_event_id back.
async function status(query) {
  let id = String(query.lead_event_id || '');
  let viaCode = false;
  if (!id && codeRegex.test(String(query.pay_s || ''))) {
    const s = await store.get('pays:' + query.pay_s);
    if (s && s.id) { id = s.id; viaCode = true; }
  }
  const r = await root(id);
  if (!r) return { ok: true, status: 'none' };
  let st = r.rec.status;
  let attempt = '';
  if (st === 'created' || st === 'failed') {
    const synced = await syncOrder(r.id, r.rec); // at most once in 3 s per visit: '' (not known) between looks
    if (synced === 'paid') st = 'paid';
    else if (synced === 'pending') st = 'pending';
    attempt = synced === 'paid' ? '' : synced; // Fee flow 05 point 4: 'none' | 'failed' | 'pending' when Razorpay was asked
  }
  // Point 3 (6 Dec): booked = a call that is on; used = its call was cancelled or is over (the page starts a new visit).
  // Point 7: a booked call whose step 3 isn't saved gives its details code, so the page opens /thank-you?d= (this visit's
  // own id asked: never by email)
  const bs = st === 'paid' ? bookingState(r.rec) : '';
  const out = { ok: true, status: st, booked: bs === 'active', test: !!r.rec.test };
  if (bs && bs !== 'active' && bs !== 'cancel-pending') out.used = true;
  if (bs === 'cancel-pending') out.cancelCheck = true; // Fee flow 05 (6 Dec): the page waits, never opens Pay
  if (bs === 'active' && !r.rec.company && r.rec.detailsCode) out.detailsCode = r.rec.detailsCode;
  if (attempt) out.attempt = attempt;
  if (st === 'paid') out.feeValue = rupees((await getPay(id)) || r.rec); // the browser's Purchase: what they paid
  if (viaCode) out.lead_event_id = id;
  return out;
}

// Back in the same browser before paying (an in-app browser forgets step 1 when it is closed): the first name, for the
// page's greeting, to someone who knows the visit's random id, while its details are kept (24 hours) and it is unpaid.
// Paying with that id (follow_code 'saved') sends the saved name, email and number to the page, for Razorpay's window
async function unpaidLead(id) {
  if (!uuidRegex.test(String(id || ''))) return null;
  const l = await store.get('lead:' + id);
  const pay = await getPay(id);
  if (!l || l.booked || (pay && pay.status !== 'created' && pay.status !== 'failed')) return null;
  return { id, firstName: firstName(l.lead.name) };
}

// ---------- 2. The redirect callback (Facebook/Instagram's in-app browser: no pop-up, the page leaves and comes back) ----------
// A cross-site POST from Razorpay (no Origin check). The visit is found by its order; the same checks as verify.
// Back to the site with a short code only: never the payment, order or lead_event_id in the address.
async function callback(form) {
  const f = form || {};
  let orderId = String(f.razorpay_order_id || '');
  let paymentId = String(f.razorpay_payment_id || '');
  let failed = false;
  if (!paymentId && f.error) {
    failed = true;
    let md = f.error.metadata || {};
    if (typeof md === 'string') { try { md = JSON.parse(md); } catch (e) { md = {}; } }
    orderId = String(md.order_id || '');
    paymentId = String(md.payment_id || '');
  }
  const link = orderId ? await store.get('order:' + orderId) : null;
  if (!link || !link.id) return cfg.siteUrl() + '/';
  const id = link.id;
  if (failed) {
    await reportFailure({ lead_event_id: id, payment_id: paymentId }).catch(() => {});
  } else {
    await verify({ lead_event_id: id, order_id: orderId, payment_id: paymentId, signature: f.razorpay_signature }).catch(err =>
      console.error('❌ [Pay callback]:', logsafe.safe(err.message)));
  }
  const code = crypto.randomBytes(16).toString('base64url');
  await store.set('pays:' + code, { id }, { ttl: 15 * 60 });
  return cfg.siteUrl() + '/?pay_s=' + code;
}

// ---------- Razorpay's webhook (Fee flow 07) ----------
// Returns { status, result }. The pay record is written before the reply; a store failure answers 500 so Razorpay
// tries again. Meta, Odoo and email run after the reply.
async function webhook(rawBody, headers, body) {
  if (!rzp.verifyWebhookSignature(rawBody, headers['x-razorpay-signature'])) return { status: 401, result: 'signature' };
  const eventId = String(headers['x-razorpay-event-id'] || '');
  // Fee flow 07 (Shubhang, 6 Dec, point 2): the "done" mark is set only after the work succeeded, so a function that
  // crashed or was killed mid-way is done again on Razorpay's retry. While one copy is running (a 60-second lock that
  // ends by itself if it dies), another copy answers 503 and Razorpay sends it again later.
  if (eventId && await store.get('rzpevent:' + eventId)) return { status: 200, result: 'duplicate' };
  if (eventId && !(await store.set('rzpeventlock:' + eventId, 1, { nx: true, ttl: 60 }))) return { status: 503, result: 'busy' };
  try {
    const result = await handleEvent(body || {});
    if (eventId) await store.set('rzpevent:' + eventId, 1, { ttl: 7 * DAY }).catch(() => {});
    return { status: 200, result };
  } catch (err) {
    console.error('❌ [Razorpay webhook]:', logsafe.safe(err.message));
    return { status: 500, result: 'store' };
  } finally {
    if (eventId) await store.del('rzpeventlock:' + eventId).catch(() => {});
  }
}

async function handleEvent(b) {
  const ev = String(b.event || '');
  const payment = (b.payload && b.payload.payment && b.payload.payment.entity) || null;
  const orderLink = async (orderId) => (orderId ? store.get('order:' + orderId) : null);

  if (ev === 'payment.authorized') {
    if (!payment) return 'ignored:incomplete';
    const link = await orderLink(payment.order_id);
    if (!link) return 'ignored:not-ours';
    await watchAuthorized(link.id, payment.id);
    return 'watching';
  }
  if (ev === 'order.paid') { console.log('💳 [Razorpay webhook]: order.paid (logged; payment.captured does the work)'); return 'logged'; }
  if (ev === 'payment.captured') {
    if (!payment) return 'ignored:incomplete';
    const link = await orderLink(payment.order_id);
    if (!link) return 'ignored:not-ours'; // the webhook is account-wide
    if (!rzp.isGoodCapture(payment, rzp.amountOf(link), payment.order_id)) {
      after.after(() => alerts.send('A payment did not match the fee',
        `Razorpay captured a payment on our order that is not ₹${rupees(link)} INR (${payment.amount} ${payment.currency}). It was not counted. Payment ${payment.id}.`,
        'badamount:' + payment.id, { backup: false }));
      return 'ignored:amount';
    }
    const r = await markPaid(link.id, payment, 'webhook');
    if (!r.ok) {
      // Not a store failure (that throws, and Razorpay tries again): retrying can never fix it, so Shubhang is told
      // once instead of a webhook failing forever with the money taken and no booking
      const rec = await getPay(link.id).catch(() => null) || {};
      after.after(() => alerts.send('Money taken but not counted',
        `Razorpay captured ₹${payment.amount / 100} (payment ${payment.id}), but it could not be matched to a visit's payment (${r.reason}), so this person can't book with it. Please refund it in Razorpay or WhatsApp them.\n\nName: ${rec.name || ''}\nEmail: ${rec.email || payment.email || ''}\nWhatsApp: ${rec.phone || payment.contact || ''}`,
        'notcounted:' + payment.id, { backup: true }));
      return 'ignored:' + r.reason;
    }
    return r.winner ? 'paid' : 'already';
  }
  if (ev === 'payment.failed') {
    if (!payment) return 'ignored:incomplete';
    const link = await orderLink(payment.order_id);
    if (!link) return 'ignored:not-ours';
    await recordFailure(link.id, payment.id);
    return 'failed';
  }
  if (ev === 'refund.processed') {
    const refund = (b.payload && b.payload.refund && b.payload.refund.entity) || {};
    if (!payment && !refund.payment_id) return 'ignored:incomplete';
    // Fee flow 06 (5 Dec, point 3): Razorpay couldn't be asked which payment this was: an error (5xx), so Razorpay
    // sends it again, never "not ours"
    let pay = payment;
    if (!pay) {
      try {
        pay = await rzp.fetchPayment(refund.payment_id);
      } catch (err) {
        // Fee flow 07 (6 Dec, point 4): a 4xx (except 429) won't change on a retry: final, and Shubhang is told.
        // A 5xx, a 429 or no answer still answers 500, so Razorpay sends it again.
        if (err.status >= 400 && err.status < 500 && err.status !== 429) {
          after.after(() => alerts.send('A refund could not be matched',
            `Razorpay sent a refund (${refund.id || 'no id'}, ₹${Number(refund.amount || 0) / 100}) for payment ${refund.payment_id}, but Razorpay refused to give that payment's details (${err.message}). Nothing was changed on our side. Please check in Razorpay whose payment it was, and mark it by hand if it was one of ours.`,
            'refund4xx:' + (refund.id || refund.payment_id), { backup: true }));
          return 'ignored:payment-fetch-' + err.status;
        }
        throw err;
      }
    }
    if (!pay) throw new Error('refund ' + (refund.id || '') + ': its payment could not be fetched');
    const link = await orderLink(pay.order_id);
    if (!link) return 'ignored:not-ours';
    return onRefund(link.id, refund, pay);
  }
  return 'ignored:' + ev;
}

// A refund: marked refunded (its payment can't book any more), a note in Odoo, and if they have a call on, it is
// cancelled in Cal.com (Cal.com emails them, the WhatsApp inbox stops) and Shubhang is emailed (Shubhang, 17 Dec).
// Kept, with an alert, when they have another paid payment left or Cal.com refuses.
// Only a full refund of the visit's own payment does this (Shubhang, 3 Dec). Refunding a double charge (which the
// "Charged twice" alert asks for) or a partial refund changes nothing: an Odoo note and an alert only.
async function onRefund(id, refund, pay) {
  const rec = await getPay(id);
  if (!rec) return 'ignored:no-record';
  const refundedPayment = String(refund.payment_id || (pay && pay.id) || '');
  const ownPayment = !!rec.paymentId && refundedPayment === rec.paymentId;
  const full = Number(refund.amount || 0) >= rzp.amountOf(rec)
    || (!!pay && pay.id === refundedPayment && pay.refund_status === 'full'); // partial refunds that add up to all of it
  if (!ownPayment || !full) {
    const rs = Number(refund.amount || 0) / 100;
    const what = ownPayment
      ? `a part of their payment (₹${rs} of ₹${rupees(rec)}); the payment still counts`
      : `another payment (${refundedPayment || 'unknown'}), not the one their call is paid with (${rec.paymentId || 'none'}); that payment still counts`;
    after.after(async () => {
      await odooleads().notePerson({ email: rec.email, phone: rec.phone, test: rec.test },
        `Refunded ₹${rs} (Razorpay ${refund.id || ''}): ${what}`).catch(() => {});
      await alerts.send('A refund that changed nothing',
        `Razorpay refunded ₹${rs}: ${what}. Nothing was changed on our side: their booking right, booking and GST invoice stay as they are.${ownPayment ? ' If the call should not go ahead, cancel it by hand.' : ' If this was the double charge, nothing more is needed: their call stays paid.'}\n\nName: ${rec.name}\nEmail: ${rec.email}\nWhatsApp: ${rec.phone}\nRefund: ${refund.id || ''}`,
        'refundnoted:' + (refund.id || refundedPayment), { backup: false });
    });
    return ownPayment ? 'noted:partial' : 'noted:other-payment';
  }
  // The total refunded (part refunds that add up to the fee): Razorpay's amount_refunded on the payment, else this refund
  const refundPaise = Math.max(Number((pay && pay.id === refundedPayment && pay.amount_refunded) || 0), Number(refund.amount || 0)) || Number((pay && pay.amount) || 0);
  await store.update('pay:' + id, { status: 'refunded', refundedAt: Date.now(), refundId: String(refund.id || ''), refundPaise });
  await clearEntitlement(id, rec);
  const amount = refundPaise / 100;
  after.after(async () => {
    const cn = await require('./odooinvoice').creditNote(id, Object.assign({}, refund, { amount: refundPaise })).catch(() => 'failed');
    await odooleads().notePerson({ email: rec.email, phone: rec.phone, test: rec.test },
      `Refunded ₹${amount} (Razorpay ${refund.id || refundedPayment})${cn === 'credited' ? ' · credit note made' : ''}`);
    if (bookingState(rec) !== 'active') return; // no call, or it is already cancelled or over
    const uid = rec.booking.uid;
    const who = `Name: ${rec.name}\nEmail: ${rec.email}\nWhatsApp: ${rec.phone}\nBooking: ${uid}`;
    const other = await entitlementFor(rec.email, rec.phone).catch(() => null);
    let why = '';
    if (other && other.id !== id) why = 'they have another paid payment, so the call was kept';
    else if (!cal().configured()) why = 'CAL_API_KEY is not set, so the call could not be cancelled';
    else if (!(await store.set('refundcancel:' + id, 1, { nx: true, ttl: TTL }))) return; // an earlier delivery did it
    else {
      try {
        await cal().cancelBooking(uid, 'The application fee was refunded');
      } catch (err) {
        await store.del('refundcancel:' + id).catch(() => {});
        why = 'Cal.com refused to cancel it (' + err.message + ')';
      }
      if (!why) {
        await alerts.send('Call cancelled after a full refund',
          `The ₹${amount} fee was refunded in full, so their call was cancelled in Cal.com. Cal.com emailed them, and the WhatsApp messages stop.\n\n${who}`,
          'refundcancelled:' + id, { backup: false });
        return;
      }
    }
    // Off already (Shubhang moved the call in the same second): nothing to decide
    const now = await cal().bookingForMove(uid).catch(() => null);
    if (now && calOff(now) && !now.movedTo) return;
    await alerts.send('Refunded, and they have a call booked',
      `The ₹${amount} fee was refunded, but this person still has a call booked: ${why}. Please decide whether to keep or cancel the call.\n\n${who}`,
      'refundbooked:' + id, { backup: false });
  });
  return 'refunded';
}

// ---------- 5. booking with a payment (/api/submit-lead) ----------
// Finds the unused payment for this booking: by the visit's lead_event_id, or by the "Pick your time" link's code.
// Returns { id, rec } or { error: 'not-paid' | 'used' } (used: with the booking it already made).
async function paidFor({ leadEventId, payCode }) {
  let r = null;
  if (payCode) {
    if (!codeRegex.test(String(payCode))) return { error: 'not-paid' };
    const c = await store.get('paycode:' + payCode);
    r = c && c.id ? await root(c.id) : null;
  } else {
    r = await root(leadEventId);
  }
  if (!r || r.rec.status !== 'paid') return { error: 'not-paid' };
  if (r.rec.booking) return { error: 'used', id: r.id, rec: r.rec };
  return r;
}

// Two tabs booking with one payment at the same moment: only one goes ahead
async function claimBooking(id) { return store.set('paybooking:' + id, 1, { nx: true, ttl: 60 }); }
async function releaseBooking(id) { await store.del('paybooking:' + id).catch(() => {}); }

// The payment is used: the booking it made is kept on it (a retry for the same time gets that booking back)
async function useForBooking(id, booking) {
  const before = await getPay(id).catch(() => null);
  // The same booking linked twice (our server and Cal.com's webhook at the same moment): the details emails are queued once
  const again = !!(before && before.booking && booking && booking.uid && before.booking.uid === booking.uid);
  let rec = await store.update('pay:' + id, { booking: Object.assign({ at: Date.now() }, booking) });
  // Which payment a booking uses, by its Cal.com uid. A call Shubhang books by hand has no paid mark (metadata) on
  // Cal.com, so its cancel and move are found through this (Fee flow 06, 5 Dec, point 1)
  if (booking && booking.uid) await store.set('bookingpay:' + booking.uid, { id }, { ttl: TTL }).catch(() => {});
  if (rec) await clearEntitlement(id, rec);
  if (rec) await store.set('payused:' + norm(rec.email), { id }, { ttl: TTL }).catch(() => {});
  if (rec && normPhone(rec.phone) && !isTestEmail(rec.email)) await store.set('payusedphone:' + normPhone(rec.phone), { id }, { ttl: TTL }).catch(() => {});
  await releaseBooking(id);
  // Fee flow 05 point 5: step 3 must be filled before the call. A "Complete your details" link (/?d=code) for this
  // booking: on the thank-you page, and in the emails (held until Shubhang's copy is in)
  if (rec && !rec.company) {
    const code = rec.detailsCode || crypto.randomBytes(16).toString('base64url');
    await store.set('detailscode:' + code, { id }, { ttl: 30 * DAY }).catch(() => {});
    rec = (await store.update('pay:' + id, { detailsCode: code }).catch(() => null)) || rec;
    if (!again) after.after(() => scheduleDetailsEmails(id, booking.start, booking.uid));
  }
  // Everything answered on WhatsApp while they had no call: step 3 is done, the page doesn't ask it
  if (rec && rec.released && !rec.company && await finishIfReady(id).catch(() => false)) rec = (await getPay(id).catch(() => null)) || rec;
  // Picked again after Shubhang moved the call: the WhatsApp inbox gets the answers they gave before, for the new booking
  // (a little later: it learns of the booking from Cal.com's webhook)
  if (rec && rec.released && !again && process.env.SITE_SHARED_SECRET) {
    after.after(() => scheduler.schedule('inbox-answers', { key: id, n: 1 }, Date.now() + 2 * 60 * 1000)
      .catch(err => console.error('⚠️ [WhatsApp inbox answers not queued]:', logsafe.safe(err.message))));
  }
  return rec;
}

// Shubhang's timing (4 Dec): email 1 30 minutes after the booking if step 3 is still empty; the reminder 24 hours before
// the call (if the call is sooner, 3 hours before), only if still empty. Never before email 1.
// Fee flow 12 (Shubhang, 6 Dec): per booking (its uid): a re-booked call gets its own emails, and a moved call gets
// its reminder again for the new time (opts.reminderOnly: email 1 already went for this payment). Point 4: never at night
// in their time zone (held to 8 am; a reminder that would then land in the last hour before the call is dropped).
async function scheduleDetailsEmails(id, start, uid, opts) {
  const rec = (await getPay(id).catch(() => null)) || {};
  const tz = t.isValidTimeZone(rec.timezone) ? rec.timezone : 'Asia/Kolkata';
  const day = (ms) => t.holdToMorning(new Date(ms), tz).getTime();
  const first = day(Date.now() + 30 * 60 * 1000);
  const fail = (err) => console.error('⚠️ [Details email not queued]:', logsafe.safe(err.message));
  if (!(opts && opts.reminderOnly)) await scheduler.schedule('details-email', { key: id, n: 1, uid: uid || '' }, first).catch(fail);
  const at = Date.parse(start || '');
  if (!Number.isFinite(at)) return;
  let reminder = at - 24 * 3600 * 1000;
  if (reminder <= first) reminder = at - 3 * 3600 * 1000;
  reminder = day(reminder);
  if (reminder > first && reminder < at - 60 * 60 * 1000) await scheduler.schedule('details-email', { key: id, n: 2, uid: uid || '' }, reminder).catch(fail);
}

// /?d={code}: { firstName, done } for a booking's step 3, or null
async function lookupDetailsCode(code) {
  if (!codeRegex.test(String(code || ''))) return null;
  const c = await store.get('detailscode:' + code);
  const r = c && c.id ? await root(c.id) : null;
  if (!r || !hasStep3(r.rec)) return null;
  // Their call was moved: the page sends them on to pick the new time (server.js adds the link)
  if (!r.rec.booking) return { id: r.id, rec: r.rec, firstName: firstName(r.rec.name), done: !!r.rec.company, active: false, state: 'released', slot: null };
  const start = Date.parse(r.rec.booking.start || '');
  // Point 4 (6 Dec): why a link no longer opens the form: 'cancelled' | 'past' | 'refunded' (else 'active')
  const state = r.rec.status === 'refunded' ? 'refunded' : r.rec.status !== 'paid' ? 'cancelled' : bookingState(r.rec);
  const active = state === 'active';
  // The booking as the thank-you page shows it (Fee flow 05, 5 Dec: the emailed link opens the thank-you page)
  const tz = t.isValidTimeZone(r.rec.timezone) ? r.rec.timezone : 'Asia/Kolkata';
  let slot = null;
  if (Number.isFinite(start)) {
    const z = t.zoneParts(new Date(start), tz);
    const h12 = z.hour % 12 === 0 ? 12 : z.hour % 12;
    slot = {
      slotDate: `${z.year}-${String(z.month).padStart(2, '0')}-${String(z.day).padStart(2, '0')}`,
      slotTime: `${String(h12).padStart(2, '0')}:${String(z.minute).padStart(2, '0')} ${z.hour >= 12 ? 'PM' : 'AM'}`,
      timezone: tz, rescheduleUrl: r.rec.booking.rescheduleUrl || '', bookingCode: r.rec.booking.bookingCode || ''
    };
  }
  return { id: r.id, rec: r.rec, firstName: firstName(r.rec.name), done: !!r.rec.company, active, state, slot };
}

// Fee flow 05 (5 Dec): step 3 couldn't be saved twice: the person goes on to the thank-you page, and Shubhang gets their
// details and the answers they typed. Once an hour per visit.
async function step3Failed(body, req) {
  // Point 9 (6 Dec): an IP limit (10 an hour), and only for a paid booking whose step 3 isn't saved
  const ip = req ? meta.clientIp(req) : '';
  if (ip && (await store.incr('step3fail-ip:' + ip, 3600).catch(() => 1)) > 10) return 'too-many';
  let r = null;
  if (body.details_code) { const d = await lookupDetailsCode(body.details_code); r = d ? { id: d.id, rec: d.rec } : null; }
  else if (body.pay_code && codeRegex.test(String(body.pay_code))) { const c = await store.get('paycode:' + body.pay_code); r = c && c.id ? await root(c.id) : null; }
  else r = await root(body.lead_event_id);
  if (!r) return 'no-record';
  if (r.rec.status !== 'paid' || !hasStep3(r.rec) || (r.rec.booking || {}).cancelledAt) return 'not-booked';
  if (r.rec.company) return 'done';
  if (!(await store.set('step3fail:' + r.id, 1, { nx: true, ttl: 3600 }).catch(() => false))) return 'recent';
  const a = body.answers && typeof body.answers === 'object' ? body.answers : {};
  const s = (v) => String(v == null ? '' : v).replace(/\s+/g, ' ').trim().slice(0, 300);
  // The new form's questions, or the old form's (role, biggest problem) from someone who still had that page open
  const typed = [['Company', 'company'], ['Role', 'role'], ['What they do', 'business'], ['City', 'city'], ['State', 'state'], ['GSTIN', 'gstin'], ['Leads a month', 'leads'],
    ['Leads come from', 'lead_sources'], ['CRM', 'crm'], ['First call or message to a new lead', 'first_call'], ['Biggest problem', 'problem']]
    .filter(([, k]) => k in a).map(([label, k]) => `${label}: ${s(a[k])}`).join('\n');
  await alerts.send('Step 3 could not be saved',
    `${r.rec.name}'s company details could not be saved (twice), so they went on to the thank-you page. Please add them in Odoo.\n\nName: ${r.rec.name}\nEmail: ${r.rec.email}\nWhatsApp: ${r.rec.phone}\n\n${typed}`,
    'step3fail:' + r.id, { backup: true });
  return 'alerted';
}

// The queued job. Shubhang writes the copy (4 Dec): until emails.detailsEmail has it, nothing is sent.
async function runDetailsEmail(id, n, uid) {
  const r = await root(id);
  if (!r || !r.rec.booking) return 'skipped:not-booked';
  // Point 2 (6 Dec): a job for a booking that was moved or replaced since: the new booking has its own
  if (uid && r.rec.booking.uid && r.rec.booking.uid !== uid) return 'skipped:other-booking';
  if (r.rec.company) return 'skipped:done';
  if (r.rec.status !== 'paid') return 'skipped:not-paid';
  if (r.rec.booking.cancelledAt) return 'skipped:cancelled';
  const start = Date.parse(r.rec.booking.start || '');
  if (Number.isFinite(start) && start < Date.now()) return 'skipped:call-passed';
  if (await finishIfReady(r.id)) return 'skipped:done'; // everything is answered, only "Finish booking" was never pressed
  const emails = require('./emails');
  const link = `${cfg.siteUrl()}/thank-you?d=${r.rec.detailsCode}`; // opens the thank-you page with the form open
  const when = Number.isFinite(start) ? t.describe(new Date(start), r.rec.timezone || 'Asia/Kolkata') : null;
  const tpl = emails.detailsEmail(n, { first: firstName(r.rec.name), link, when: when ? `${when.dayLong} at ${when.time} ${when.zone}` : '' });
  if (!tpl) return 'skipped:no-copy';
  const mailKey = `detailsmail:${id}:${uid || r.rec.booking.uid || ''}:${n}`; // per booking (point 2)
  if (!(await store.set(mailKey, 1, { nx: true, ttl: TTL }))) return 'duplicate';
  const gmail = require('./gmail');
  if (!gmail.isConfigured()) return 'not-sent';
  try {
    await gmail.send({ to: r.rec.email, subject: tpl.subject, text: tpl.text, html: emails.toHtml(tpl.htmlText || tpl.text, tpl.boldLines) });
    return 'sent';
  } catch (err) {
    console.error('❌ [Details email]:', logsafe.safe(err.message));
    await store.del(mailKey).catch(() => {});
    throw err;
  }
}

// 6. The payment is usable once more: a paid call cancelled by us (the host), or a missed call. Once per payment.
async function reEntitle(visitId, reason) {
  const r = await root(visitId);
  if (!r) return false;
  const id = r.id;
  const rec = r.rec;
  if (rec.status !== 'paid' || !rec.booking || rec.reentitled) return false;
  await store.update('pay:' + id, { booking: null, moves: 0, reentitled: { at: Date.now(), reason, booking: rec.booking } });
  // A new booking gets its own moves again (Fee flow 13, 4 Dec night)
  for (let k = 1; k <= RESCHEDULE_LIMIT; k++) await store.del(`movereserve:${id}:${k}`).catch(() => {});
  await setEntitlement(id, rec);
  const code = await payCodeFor(id);
  after.after(async () => {
    await odooleads().notePerson({ email: rec.email, phone: rec.phone, test: rec.test },
      `The ₹${rupees(rec)} payment can book once more (${reason})`);
    await alerts.send('Their payment can book again',
      `${rec.name}'s call was ${reason}. Their ₹${rupees(rec)} payment can book one more call (once).\n\nSend them this link to pick a new time: ${cfg.siteUrl()}/?p=${code}\n\nEmail: ${rec.email}\nWhatsApp: ${rec.phone}`,
      'reentitle:' + id, { backup: false });
  });
  return true;
}

// A booking without our paid mark (one Shubhang made by hand): the payment it used, by its uid, treated like any paid
// booking (Fee flow 06, 5 Dec, point 1). Only while it is still that payment's booking.
async function withHandBooking(md, uid) {
  if (md.paid === 'yes' && md.lead_event_id) return md;
  const b = uid ? await store.get('bookingpay:' + uid).catch(() => null) : null;
  const r = b && b.id ? await root(b.id).catch(() => null) : null;
  if (!r || !r.rec.booking || r.rec.booking.uid !== uid) return md;
  return Object.assign({}, md, { paid: 'yes', lead_event_id: r.id });
}

// A booking with our paid mark and a paid record (Shubhang, 6 Dec, point 2). Our server links its own booking right
// after Cal.com accepts it. When Cal.com was too slow to answer but made the booking anyway, our server never knew: the
// person picks another time, gets "already booked", and the payment was never marked used. So here: the payment is
// linked to this booking if it has none yet. Waits while our server is still booking with this payment (its lock), so
// the normal path links it first with the full details.
async function linkPaidBooking(id, p, attendee) {
  let claimed = false;
  for (let i = 0; i < 25 && !claimed; i++) {
    claimed = await claimBooking(id).catch(() => true);
    if (!claimed) await sleep(1000);
  }
  const r = await root(id).catch(() => null);
  if (!r || r.rec.status !== 'paid') { if (claimed) await releaseBooking(id); return 'paid'; }
  const b = r.rec.booking;
  if (b) {
    if (claimed) await releaseBooking(id);
    if (b.uid === p.uid) return 'paid';
    // One payment, a second live booking: never silent
    await alerts.send('One payment has two bookings',
      `A new Cal.com booking carries ${r.rec.name}'s paid mark, but that ₹${rupees(r.rec)} payment already has another call. Please check both and cancel one.\n\nPayer: ${r.rec.name}\nEmail: ${r.rec.email}\nWhatsApp: ${r.rec.phone}\n\nNew booking: ${p.uid} (${p.startTime || ''}, booked as ${attendee.name || ''} · ${attendee.email || ''})\nBooking it already has: ${b.uid || '(none)'}${b.cancelledAt ? ' (cancelled by them)' : ''}`,
      'twobook:' + p.uid, { backup: false }).catch(() => {});
    return 'paid:second-booking';
  }
  // useForBooking releases the lock
  await useForBooking(id, { uid: p.uid, start: p.startTime || null, rescheduleUrl: `https://cal.com/reschedule/${encodeURIComponent(p.uid)}`, viaWebhook: true });
  try { await leads().markBooked(id, r.rec.email); } catch (e) { /* only stops nudges */ }
  console.log(`💳 [Pay]: booking ${logsafe.maskCode(p.uid)} linked from Cal.com's webhook (our server never heard back)`);
  await alerts.send('A paid booking was made after all',
    `Cal.com did not answer our site in time, but it made the booking. The payment is now marked used for it, and their booking email goes as usual. If you were going to WhatsApp them about a failed booking, no need.\n\nName: ${r.rec.name}\nEmail: ${r.rec.email}\nWhatsApp: ${r.rec.phone}\nTime: ${p.startTime || ''}\nBooking: ${p.uid}`,
    'latebook:' + p.uid, { backup: false }).catch(() => {});
  return 'paid:linked';
}

// ---------- Cal.com's webhook (Fee flow 06 points 6 and 7) ----------
// Runs after the reply, never throws. A new booking without metadata.paid = 'yes' was made around the payment (Cal.com's
// own page): alert and an Odoo note. A paid call cancelled by us (the host): the payment can book once more.
async function onCalWebhook(body) {
  try {
    const trigger = body && body.triggerEvent;
    const p = (body && body.payload) || {};
    if (p.eventTypeId && Number(p.eventTypeId) !== cfg.eventTypeId()) return 'ignored:other-event';
    const attendee = (p.attendees || [])[0] || {};
    let md = p.metadata || {};
    // A call we moved for the lead: its webhook may come before our own code is done, twice, or hours later
    const rel = p.uid ? await store.get('released:' + p.uid) : null;
    if (rel && rel.at) return 'ignored:released';
    if (rel && trigger === 'BOOKING_CANCELLED' && !p.rescheduled && await finishRelease(rel.id, rel.uids) === 'released') return 'released';
    if (trigger === 'BOOKING_CREATED') {
      if (!p.uid) return 'ignored:no-uid';
      // The webhook may leave metadata out: Cal.com's own record decides (an unknown answer is treated as unpaid)
      if (md.paid !== 'yes') {
        const full = cal().configured() ? await cal().getBookingFull(p.uid).catch(() => null) : null;
        if (full && full.metadata && full.metadata.paid === 'yes') md = full.metadata;
      }
      // Shubhang, 6 Dec (point 3): the paid mark alone is never trusted (metadata can be typed in). It counts only with a
      // paid record for its lead_event_id; point 2: that payment is linked here when nothing linked it yet
      let markNoRecord = false;
      if (md.paid === 'yes') {
        const pr = md.lead_event_id ? await root(String(md.lead_event_id)).catch(() => null) : null;
        if (pr && pr.rec.status === 'paid') return linkPaidBooking(pr.id, p, attendee);
        markNoRecord = true;
      }
      const test = cfg.isTest(attendee.email);
      // Fee flow 07 (6 Dec, small): the same hand booking sent again (Cal.com replays a webhook): its payment is already
      // linked to it (bookingpay:{uid}), so nothing again, never "booked without paying"
      const linked = await store.get('bookingpay:' + p.uid).catch(() => null);
      const lr = linked && linked.id ? await root(linked.id).catch(() => null) : null;
      if (lr && lr.rec.booking && lr.rec.booking.uid === p.uid) return 'paid:by-hand-again';
      // Fee flow 06 point 3: Shubhang booked a payer by hand (they replied with a time). Their unused payment (same email
      // or number) is used for this booking: no "booked without paying" alert, no more "Pick your time" emails.
      const notes = (p.responses && p.responses.notes && (p.responses.notes.value || p.responses.notes)) || p.additionalNotes || p.description || '';
      const phone = (p.responses && p.responses.attendeePhoneNumber && (p.responses.attendeePhoneNumber.value || p.responses.attendeePhoneNumber)) || attendee.phoneNumber || cal().phoneFromNotes(notes) || '';
      const owner = await entitlementFor(attendee.email, phone).catch(() => null);
      if (owner && !owner.rec.booking) {
        await useForBooking(owner.id, { uid: p.uid, start: p.startTime || null, byHand: true });
        await odooleads().notePerson({ email: owner.rec.email, phone: owner.rec.phone, test: owner.rec.test }, `Booked by hand in Cal.com: the ₹${rupees(owner.rec)} payment is used for this call`).catch(() => {});
        // Point 2 (5 Dec): never silent. Anyone booking on Cal.com's own page with a payer's email or number uses that
        // payment, so Shubhang is told each time
        await alerts.send('A payment was used for a booking made in Cal.com',
          `A call booked in Cal.com (not through our site) used ${owner.rec.name}'s ₹${rupees(owner.rec)} payment, matched by ${norm(attendee.email) === norm(owner.rec.email) ? 'email' : 'WhatsApp number'}. If you booked it by hand, nothing to do. If not, please check who booked it.\n\nPayer: ${owner.rec.name}\nEmail: ${owner.rec.email}\nWhatsApp: ${owner.rec.phone}\n\nBooked as: ${attendee.name || ''} · ${attendee.email || ''}${phone ? ' · ' + phone : ''}\nTime: ${p.startTime || ''}\nBooking: ${p.uid}`,
          'handbook:' + p.uid, { backup: false }).catch(() => {});
        return 'paid:by-hand';
      }
      await alerts.send('A call was booked without paying',
        `A Lead Conversion Clarity Call was booked without the ₹${rzp.feePaise() / 100} fee (${markNoRecord ? 'it carries a "paid" mark, but no payment of ours matches it' : 'most likely through Cal.com\'s own booking page, which should be hidden'}). Please check it, and cancel it or ask them to pay.\n\nName: ${attendee.name || ''}\nEmail: ${attendee.email || ''}\nTime: ${p.startTime || ''}\nBooking: ${p.uid}`,
        'unpaid:' + p.uid, { backup: false });
      if (attendee.email) await odooleads().notePerson({ email: attendee.email, phone: '', test }, 'Unpaid booking: this call was booked without the application fee');
      return 'unpaid';
    }
    if (trigger === 'BOOKING_CANCELLED') {
      if (!md.lead_event_id && p.uid && cal().configured()) {
        const full = await cal().getBookingFull(p.uid).catch(() => null);
        md = (full && full.metadata) || md;
      }
      md = await withHandBooking(md, p.uid);
      if (md.paid !== 'yes' || !md.lead_event_id) return 'ignored:unpaid';
      // Fee flow 17 (7 Dec, point 7): the cancel half of a move (Cal.com sends BOOKING_CANCELLED with rescheduled = true
      // for the old booking). The move itself is handled by BOOKING_RESCHEDULED; never the who-cancelled check here
      // (a blank canceller would re-open the payment for a moved call: a free extra call).
      if (p.rescheduled === true || p.rescheduled === 'true') return 'ignored:rescheduled';
      // Any cancel (theirs or ours): the booking is marked cancelled, so the browser stops treating them as booked
      // (Fee flow 05 review point 7)
      const cr = await root(md.lead_event_id).catch(() => null);
      // Fee flow 05 (6 Dec): marked "who cancelled it is being checked" until Cal.com's record decides (cancelPending)
      if (cr && cr.rec.booking && cr.rec.booking.uid === p.uid) await store.update('pay:' + cr.id, { booking: Object.assign({}, cr.rec.booking, { cancelledAt: Date.now(), cancelPending: true }) }).catch(() => {});
      if (await require('./testbookings').wasAutoCancelled(p.uid)) return 'ignored:test-cancel';
      // Fee flow 13 (Shubhang, 6 Dec, point 2): the webhook's cancelledBy is never trusted alone (anyone can type the host's
      // email into a Cal.com link). Cal.com's own record decides; when Cal.com can't be asked, it is checked again later.
      return cancelledByHost(md.lead_event_id, p.uid, attendee.email, norm(p.cancelledBy || ''));
    }
    if (trigger === 'BOOKING_RESCHEDULED') {
      if (!md.lead_event_id && p.uid && cal().configured()) {
        const full = await cal().getBookingFull(p.uid).catch(() => null);
        md = (full && full.metadata) || md;
      }
      md = await withHandBooking(md, p.rescheduleUid || p.fromReschedule || p.uid);
      if (md.paid !== 'yes' || !md.lead_event_id) return 'ignored:unpaid';
      return await countMove(md.lead_event_id, p);
    }
    return 'ignored';
  } catch (err) {
    console.error('❌ [Pay Cal.com webhook]:', logsafe.safe(err.message));
    return 'failed';
  }
}

// ---------- Fee flow 13: the reschedule limit, on our server (never a Cal.com setting) ----------
// A paid booking can be moved RESCHEDULE_LIMIT times. Every move is counted once, from Cal.com's "Rescheduled" webhook
// (so a move through Cal.com's own link counts too); our /api/reschedule refuses a move once the limit is reached.
// The payment carries over: the moved booking keeps the payment (Cal.com copies the metadata) and the payment record
// follows the new booking.
const RESCHEDULE_LIMIT = 2;

// Fee flow 13 (Shubhang, 4 Dec night): only the LEAD's moves count. A move through our /api/reschedule is always the
// lead's; a move in Cal.com counts unless Cal.com says the host made it (rescheduledBy = the host's email). Each counted
// move takes the next numbered slot (movereserve:{visit}:{1..limit}) at once, so two quick moves can't both slip past
// the limit. A host cancel or a no-show (reEntitle: a new booking) starts the count again.

// For /api/reschedule, before moving: { ok, moves, limit }. A booking without our payment (the free call) is never limited.
async function moveAllowed(md) {
  if (!md || md.paid !== 'yes' || !md.lead_event_id) return { ok: true, moves: 0, limit: RESCHEDULE_LIMIT };
  const r = await root(md.lead_event_id);
  const moves = (r && r.rec.moves) || 0;
  return { ok: moves < RESCHEDULE_LIMIT, moves, limit: RESCHEDULE_LIMIT };
}

// Takes the next free move slot: its number (1..limit), or 0 when all are taken
async function takeMoveSlot(visitId) {
  for (let k = 1; k <= RESCHEDULE_LIMIT; k++) {
    if (await store.set(`movereserve:${visitId}:${k}`, 1, { nx: true, ttl: TTL })) return k;
  }
  return 0;
}

// /api/reschedule: the lead's move is reserved before Cal.com is asked. { ok, slot, visitId } or { ok: false, limit }.
// The old booking's uid is marked as ours, so the "Rescheduled" webhook knows this move was the lead's and was counted.
async function reserveMove(md, oldUid) {
  if (!md || md.paid !== 'yes' || !md.lead_event_id) return { ok: true, slot: 0 };
  const r = await root(md.lead_event_id);
  if (!r) return { ok: true, slot: 0 };
  const slot = await takeMoveSlot(r.id);
  if (!slot) return { ok: false, limit: RESCHEDULE_LIMIT };
  await store.update('pay:' + r.id, { moves: Math.max(slot, r.rec.moves || 0) });
  if (oldUid) await store.set('ourmove:' + oldUid, { visitId: r.id, slot }, { ttl: 7 * DAY });
  return { ok: true, slot, visitId: r.id, oldUid: oldUid || '' };
}

// Cal.com refused the move: the slot is given back, and the "our move" mark goes too (Fee flow 13, 6 Dec, point 3),
// so a move they then make through Cal.com's own link is counted
async function releaseMove(res) {
  if (!res || !res.slot || !res.visitId) return;
  await store.del(`movereserve:${res.visitId}:${res.slot}`).catch(() => {});
  if (res.oldUid) await store.del('ourmove:' + res.oldUid).catch(() => {});
  const r = await root(res.visitId);
  if (r) await store.update('pay:' + r.id, { moves: Math.max(0, res.slot - 1) });
}

// The uids a call had before its moves, so an old one still finds it (releaseTarget)
const uidsBefore = (b, newUid) => [...new Set([...((b && b.prev) || []), b && b.uid])].filter(u => u && u !== newUid);

// Cal.com didn't answer the move in time (point 3): it may have moved it. The slot is kept (a move that went through is
// never free) and Cal.com is asked again in 5 minutes: the old booking still on -> it didn't move, the slot goes back.
// Fee flow 17 (6 Dec): our own /api/reschedule saves the new booking (uid, time, link) on the pay record at once, so a
// missed Cal.com webhook never leaves a moved call showing as "past"; the webhook then finds it already moved
async function recordOurMove(res, newUid, startIso) {
  if (!res || !res.visitId || !newUid) return;
  const r = await root(res.visitId);
  if (!r || r.rec.status !== 'paid' || !r.rec.booking) return;
  const booking = Object.assign({}, r.rec.booking, { uid: newUid, prev: uidsBefore(r.rec.booking, newUid), start: startIso || r.rec.booking.start, movedAt: Date.now(), cancelledAt: null, rescheduleUrl: `https://cal.com/reschedule/${encodeURIComponent(newUid)}` });
  await store.update('pay:' + r.id, { booking });
  await store.set('bookingpay:' + newUid, { id: r.id }, { ttl: TTL }).catch(() => {});
  if (!r.rec.company) after.after(() => scheduleDetailsEmails(r.id, booking.start, newUid, { reminderOnly: true }));
}

async function unsureMove(res) {
  if (!res || !res.slot || !res.visitId || !res.oldUid) return;
  await scheduler.schedule('move-check', { key: res.visitId, slot: res.slot, oldUid: res.oldUid }, Date.now() + 5 * 60 * 1000)
    .catch(async err => notQueued(res.visitId, (await getPay(res.visitId).catch(() => null)) || {}, `the check of a move Cal.com didn't answer in time (booking ${res.oldUid})`, err));
}
async function checkMove(visitId, slot, oldUid) {
  let cur;
  try { cur = await cal().bookingForMove(oldUid); } catch (err) {
    // Fee flow 17 (6 Dec): asked again every 10 minutes, up to an hour; never stops silently
    const n = await store.incr('movechecks:' + oldUid, DAY).catch(() => 99);
    if (n < 6) {
      await scheduler.schedule('move-check', { key: visitId, slot, oldUid }, Date.now() + 10 * 60 * 1000);
      return 'later:cal-no-answer';
    }
    const rec = (await getPay(visitId).catch(() => null)) || {};
    await alerts.send('A move couldn’t be confirmed',
      `${rec.name || 'A lead'} tried to move their paid call (booking ${oldUid}) through our site, Cal.com didn't answer in time, and for an hour since Cal.com couldn't be asked whether it moved. The move was counted toward their limit. Please check the booking in Cal.com; if it didn't move, they still have their old time.\n\nEmail: ${rec.email || ''}\nWhatsApp: ${rec.phone || ''}`,
      'movecheck:' + oldUid, { backup: false }).catch(() => {});
    return 'gave-up:alerted';
  }
  if (cur && cur.status === 'accepted') {
    await releaseMove({ visitId, slot, oldUid });
    return 'released:not-moved';
  }
  return 'kept:moved';
}

// A paid call was cancelled (point 2): Cal.com's own record says who. The host -> the payment can book again. Cal.com
// can't be asked -> asked again in 10 minutes (the queue keeps trying), never decided from the webhook's field alone.
// Fee flow 05 (Shubhang, 6 Dec): the rule. The person books again free unless Cal.com's own record says THEY cancelled it.
// The host (or another host) -> free re-book. Cal.com names nobody -> free re-book, and Shubhang is told (it can't be
// told). Cal.com can't be asked -> asked again every 10 minutes; after an hour, the same as "can't be told". Meanwhile
// the booking is "cancel-pending": never "used", so Pay never opens and nobody pays twice.
const CANCEL_PENDING_TEXT = 'Your call was cancelled, and we’re checking it now. If we cancelled it, you won’t pay again: please come back in a few minutes to pick a new time.';
const CANCEL_CHECK_TRIES = 6;
async function cancelledByHost(visitId, uid, attendeeEmail, claimed) {
  const info = cal().configured() ? await cal().cancelInfo(uid, 5000).catch(() => null) : null;
  if (!info) {
    await scheduler.schedule('cancel-check', { key: visitId, uid, attendee: attendeeEmail || '', claimed: claimed || '' }, Date.now() + 10 * 60 * 1000)
      .catch(async err => {
        await notQueued(visitId, (await getPay(visitId).catch(() => null)) || {}, `the check of who cancelled booking ${uid} (Cal.com didn't answer)`, err);
        await decideCancel(visitId, uid, null, attendeeEmail, 'Cal.com didn’t answer and the check couldn’t be queued').catch(() => {});
      });
    return 'later:cal-no-answer';
  }
  return decideCancel(visitId, uid, info, attendeeEmail);
}
async function checkCancel(visitId, uid, attendeeEmail) {
  const info = cal().configured() ? await cal().cancelInfo(uid, 8000).catch(() => null) : null;
  if (info) return decideCancel(visitId, uid, info, attendeeEmail);
  const n = await store.incr('cancelchecks:' + uid, DAY).catch(() => CANCEL_CHECK_TRIES);
  if (n < CANCEL_CHECK_TRIES) {
    // Fee flow 17 (6 Dec): never stops silently: if the next check can't be queued, it is decided now (free re-book + alert)
    const queued = await scheduler.schedule('cancel-check', { key: visitId, uid, attendee: attendeeEmail || '' }, Date.now() + 10 * 60 * 1000).then(() => true).catch(() => false);
    if (queued) return 'later:cal-no-answer';
    return decideCancel(visitId, uid, null, attendeeEmail, 'Cal.com didn’t answer and the next check couldn’t be queued');
  }
  return decideCancel(visitId, uid, null, attendeeEmail, 'Cal.com didn’t answer for an hour');
}
async function decideCancel(visitId, uid, info, attendeeEmail, why) {
  const r = await root(visitId);
  if (!r || !r.rec.booking || r.rec.booking.uid !== uid) return 'ignored:other-booking';
  const by = norm(info && info.by), host = norm(info && info.host);
  if (by && (by === norm(attendeeEmail) || by === norm(r.rec.email))) {
    // Their own cancel: the payment is used (as before), no longer pending
    await store.update('pay:' + r.id, { booking: Object.assign({}, r.rec.booking, { cancelPending: false }) });
    return 'ignored:by-lead';
  }
  const unknown = !by;
  const reason = unknown ? 'cancelled; Cal.com doesn’t say by whom' : (by === host ? 'cancelled by Sahajta' : `cancelled by ${by}`);
  const done = await reEntitle(r.id, reason);
  if (!done) await store.update('pay:' + r.id, { booking: Object.assign({}, r.rec.booking, { cancelPending: false }) }).catch(() => {});
  if (unknown) {
    await alerts.send('Who cancelled a paid call can’t be told',
      `${r.rec.name}'s paid call (booking ${uid}) was cancelled, but ${why || 'Cal.com doesn’t say who cancelled it'}. So they can book once more without paying again${done ? '' : ' (their payment had already re-booked once, so nothing changed: please decide by hand)'}. If they cancelled it themselves, you may want to check with them.\n\nName: ${r.rec.name}\nEmail: ${r.rec.email}\nWhatsApp: ${r.rec.phone}`,
      'cancelunknown:' + uid, { backup: false }).catch(() => {});
  }
  return done ? 'reentitled' : 'ignored:already';
}
// The same person (email or number) has a paid call whose cancel is still being checked
async function pendingCancelFor(email, phone) {
  if (isTestEmail(email)) phone = '';
  for (const k of ['payused:' + norm(email)].concat(normPhone(phone) ? ['payusedphone:' + normPhone(phone)] : [])) {
    const u = await store.get(k).catch(() => null);
    const r = u && u.id ? await root(u.id).catch(() => null) : null;
    if (r && r.rec.status === 'paid' && bookingState(r.rec) === 'cancel-pending') return r;
  }
  return null;
}

async function countMove(visitId, p) {
  const r = await root(visitId);
  if (!r || r.rec.status !== 'paid') return 'ignored:not-paid';
  if (!p.uid || !(await store.set('moved:' + p.uid, 1, { nx: true, ttl: TTL }))) return 'ignored:counted';
  // Fee flow 13 (6 Dec, new): the new booking's own reschedule link (the old one no longer works)
  const booking = Object.assign({}, r.rec.booking, { uid: p.uid, prev: uidsBefore(r.rec.booking, p.uid), start: p.startTime || null, movedAt: Date.now(), cancelledAt: null, rescheduleUrl: `https://cal.com/reschedule/${encodeURIComponent(p.uid)}` });
  // Fee flow 12 (6 Dec, point 2): step 3 still open -> the details reminder again, for the new time and booking
  // Fee flow 17 (6 Dec): moved before details email 1 went -> email 1 is queued again too (the old booking's job is skipped)
  if (!r.rec.company) {
    const oldUid1 = (r.rec.booking && r.rec.booking.uid) || '';
    const firstSent = oldUid1 ? await store.get(`detailsmail:${r.id}:${oldUid1}:1`).catch(() => null) : null;
    after.after(() => scheduleDetailsEmails(r.id, booking.start, p.uid, { reminderOnly: !!firstSent }));
  }
  const oldUid = p.rescheduleUid || p.fromReschedule || '';
  await store.set('bookingpay:' + p.uid, { id: r.id }, { ttl: TTL }).catch(() => {});
  // Our own /api/reschedule: already counted when it was asked (the slot was taken then)
  if (oldUid && await store.get('ourmove:' + oldUid)) {
    await store.update('pay:' + r.id, { booking });
    return 'moved';
  }
  // Moved in Cal.com (not through our site). Fee flow 13 (Shubhang, 6 Dec, points 1 + 2): Cal.com's own record of the
  // booking decides who moved it, never the webhook's rescheduledBy alone. Counted only when the mover is known to be
  // the visitor; the host (Shubhang) -> not counted; can't be told (Cal.com doesn't say, or can't be asked) -> not counted
  const info = cal().configured() ? await cal().moveInfo(p.uid, 5000).catch(() => null) : null;
  const by = norm(info && info.by);
  const host = norm(info && info.host);
  const visitor = by && (by === norm(r.rec.email) || by === norm(info && info.attendee));
  if (by && host && by === host) {
    await store.update('pay:' + r.id, { booking });
    return 'moved:by-host';
  }
  if (!visitor) {
    const unknownMoves = (r.rec.unknownMoves || 0) + 1;
    await store.update('pay:' + r.id, { booking, unknownMoves });
    after.after(() => odooleads().notePerson({ email: r.rec.email, phone: r.rec.phone, test: r.rec.test },
      'The call was moved in Cal.com, but Cal.com doesn’t say who moved it, so it was not counted toward the 2-move limit').catch(() => {}));
    // Fee flow 17 (6 Dec): never silent: after 2 such moves Shubhang is told (once per payment)
    if (unknownMoves >= 2) {
      after.after(() => alerts.send('A call was moved again by someone Cal.com doesn’t name',
        `${r.rec.name}'s paid call has been moved ${unknownMoves} times in Cal.com, and Cal.com doesn't say who moved it, so these moves were not counted toward the ${RESCHEDULE_LIMIT}-move limit. Please check whether the lead is moving it again and again.\n\nEmail: ${r.rec.email}\nWhatsApp: ${r.rec.phone}\nNew time: ${p.startTime || ''}\nBooking: ${p.uid}`,
        'unknownmoves:' + r.id, { backup: false }).catch(() => {}));
    }
    return 'moved:unknown';
  }
  // The lead, through Cal.com's own link: the next slot, or over the limit (it can't be blocked there)
  const slot = await takeMoveSlot(r.id);
  const moves = slot || RESCHEDULE_LIMIT + 1;
  await store.update('pay:' + r.id, { moves, booking });
  if (!slot) {
    // Only possible through Cal.com's own reschedule link: it can't be blocked there, so Shubhang decides
    after.after(async () => {
      await odooleads().notePerson({ email: r.rec.email, phone: r.rec.phone, test: r.rec.test },
        `Moved the call more than ${RESCHEDULE_LIMIT} times, through Cal.com's own link`);
      await alerts.send('A call was moved more times than allowed',
        `${r.rec.name} moved their call more than ${RESCHEDULE_LIMIT} times (the limit is ${RESCHEDULE_LIMIT}) through Cal.com's own reschedule link, which our site can't block. Please decide whether to keep the new time.\n\nEmail: ${r.rec.email}\nWhatsApp: ${r.rec.phone}\nNew time: ${p.startTime || ''}\nBooking: ${p.uid}`,
        'overmoved:' + p.uid, { backup: false });
    });
    return 'over-limit';
  }
  return 'moved';
}

// 6. A missed call (Fee flow 06): Shubhang marks the lead Lost with the reason "No-show" in Odoo. The daily job finds
// those (changed in the last 3 days) and their paid booking can book once more (reEntitle: once per payment).
async function checkNoShows() {
  const odoo = require('./odoo');
  if (!cfg.odooV2()) return 'off'; // like the rest of the daily Odoo job: nothing while ODOO_V2 is off
  if (!odoo.configured()) return 'not-configured';
  const reason = await odoo.cached('lostreason:No-show', () => odoo.firstId('crm.lost.reason', [['name', '=', 'No-show']]));
  if (!reason) return 'no-reason';
  const since = new Date(Date.now() - 3 * 86400000).toISOString().slice(0, 19).replace('T', ' ');
  const leads = await odoo.searchRead('crm.lead', [['lost_reason_id', '=', reason], ['write_date', '>=', since], ['active', '=', false]],
    ['id', 'email_from', 'phone'], { context: { active_test: false }, limit: 100 });
  let n = 0;
  for (const l of leads || []) {
    // Fee flow 06 point 5: matched by the email, or by the WhatsApp number
    let e = l.email_from ? await store.get('payused:' + norm(l.email_from)).catch(() => null) : null;
    if (!(e && e.id) && normPhone(l.phone)) e = await store.get('payusedphone:' + normPhone(l.phone)).catch(() => null);
    if (e && e.id && await reEntitle(e.id, 'missed (marked No-show in Odoo)')) n++;
  }
  return 'reentitled:' + n;
}

// ---------- 7. "Paid but didn't book" (Fee flow 07) ----------
async function payCodeFor(id) {
  const rec = await getPay(id);
  if (rec && rec.recoveryCode && await store.get('paycode:' + rec.recoveryCode)) return rec.recoveryCode;
  const code = crypto.randomBytes(16).toString('base64url'); // 128 bits, holds no name, email or number
  await store.set('paycode:' + code, { id }, { ttl: 30 * DAY });
  await store.update('pay:' + id, { recoveryCode: code });
  return code;
}

// Fee flow 05 point 3: someone with an unused payment started step 1 again (another tab, device or browser). The
// "Pick your time" link goes to the email the payment was made with (never the typed one), at most once in 10 minutes.
async function emailPickLink(id, rec) {
  // Point 10: at most one an hour per person (their email, or their number), not per payment. The hour starts only once
  // an email has really gone (point d), so a failed send is tried again next time.
  const keys = personKeys(rec.email, rec.phone).map(k => 'paylink:' + k);
  for (const k of keys) if (await store.get(k).catch(() => null)) return 'recent';
  if (await store.get('picklinksent:' + id).catch(() => null)) return 'recent'; // the 5-minute email went in the last hour
  const gmail = require('./gmail');
  const emails = require('./emails');
  const code = await payCodeFor(id);
  const tpl = emails.payRecoveryEmail({ first: firstName(rec.name), oldFee: rzp.isOldFee(rec), link: `${cfg.siteUrl()}/?p=${code}` });
  try {
    if (!gmail.isConfigured()) throw new Error('Gmail is not configured');
    await gmail.send({ to: rec.email, subject: tpl.subject, text: tpl.text, html: emails.toHtml(tpl.htmlText || tpl.text, tpl.boldLines) });
    for (const k of keys) await store.set(k, 1, { ttl: 3600 }).catch(() => {});
    await store.set('picklinksent:' + id, 1, { ttl: 3600 }).catch(() => {});
    after.after(() => odooleads().notePerson({ email: rec.email, phone: rec.phone, test: rec.test }, 'Started step 1 again after paying: "Pick your time" link emailed (no second payment)').catch(() => {}));
    return 'sent';
  } catch (err) {
    console.error('❌ [Pick-your-time link email]:', logsafe.safe(err.message));
    await alerts.send('A paid person could not get their link',
      `${rec.name} has already paid and started step 1 again, but the "Pick your time" email could not be sent. Please send them this link: ${cfg.siteUrl()}/?p=${code}\n\nEmail: ${rec.email}\nWhatsApp: ${rec.phone}`,
      'paylinkfail:' + id, { backup: true }).catch(() => {});
    return 'failed';
  }
}

// Point 2: they typed another email than the one they paid with. Shubhang gets both, the number and the link.
async function alertOtherEmail(id, rec, typed) {
  const code = await payCodeFor(id);
  await alerts.send('Already paid, but with another email',
    `${rec.name} has already paid, but typed a different email now, so the "Pick your time" link went to the email they paid with. It may be a typo: please check and send them the link.\n\nName: ${rec.name}\nPaid with: ${rec.email}\nTyped now: ${typed.email}\nWhatsApp: ${rec.phone}\nPick your time: ${cfg.siteUrl()}/?p=${code}`,
    'otheremail:' + id + ':' + norm(typed.email), { backup: false }).catch(() => {});
}

// /?p={code}: only the first name, and only for a paid record that hasn't booked
async function lookupPayCode(code) {
  const r = await paidFor({ payCode: code });
  if (r.error === 'used' && r.rec) {
    const bs = bookingState(r.rec);
    // Point g: after a booking from this link, it still opens step 3 until the company details are saved once (only
    // while that call is on)
    if (bs === 'active' && !r.rec.company) return { firstName: firstName(r.rec.name), step: 3, detailsCode: r.rec.detailsCode || '' };
    // Point 4 (6 Dec): the page says in one line why the link no longer works
    return { error: bs === 'active' ? 'booked' : (bs || 'booked') };
  }
  if (r.error) {
    if (payCode(code)) {
      const c = await store.get('paycode:' + code).catch(() => null);
      const pr = c && c.id ? await root(c.id).catch(() => null) : null;
      if (pr && pr.rec.status === 'refunded') return { error: 'refunded' };
    }
    return { error: 'invalid' };
  }
  return { firstName: firstName(r.rec.name) };
}
const payCode = (code) => codeRegex.test(String(code || ''));

// The follow-ups Shubhang set in Claude (lib/followups.js), in place of the two emails below; null: those emails
async function startFollowUps(id, rec, min) {
  const fu = require('./followups');
  const tr = await fu.trackPlan('unbooked', rec);
  if (tr) {
    await fu.start('unbooked', id, tr, {
      lead: { name: rec.name, email: rec.email, phone: rec.phone }, startedAt: rec.paidAt, tz: t.isValidTimeZone(rec.timezone) ? rec.timezone : '',
      min, lastEmail: min ? rec.paidAt + 5 * 60 * 1000 : 0
    });
    return tr;
  }
  // Set back to the built-in emails after they started on the plan: they stay on it, never both
  return await store.get('unbookedseq:' + id) ? { on: true } : null;
}

// WhatsApp with a ready message: pick your time
async function pickTimeWa(id) {
  return timeWa(await getPay(id), `${cfg.siteUrl()}/?p=${await payCodeFor(id)}`);
}
function timeWa(rec, link) {
  const text = `Hi ${firstName(rec.name) || 'there'}, it's Shubhang from Sahajta AI. Your ${rzp.isOldFee(rec) ? '' : '₹299 (incl. GST) '}payment came through. Pick your time for the call here: ${link}`;
  return require('./emails').whatsappLink(String(rec.phone).replace(/\D/g, '').length === 10 ? '91' + rec.phone : rec.phone, text);
}

// 24 hours after paying: the reminders Shubhang added for this (lib/reminders.js). Never in the way of an email
async function stillNoTime(id, rec) {
  try {
    if (!(await require('./followups').answered(rec.phone, rec.paidAt))) await odooleads().stillWaiting({ email: rec.email, phone: rec.phone, test: rec.test }, 'paid_no_time', await pickTimeWa(id));
  } catch (err) { console.warn('⚠️ [Odoo, 24 hours no time]:', logsafe.safe(err.message)); }
}

// The queued job: n = 1 (5 minutes after paying, Shubhang 4 Dec: they've just paid and are waiting), n = 2 (24 hours after that)
async function runRecovery(id, n, attempt) {
  const rec = await getPay(id);
  if (!rec || rec.status !== 'paid') return 'skipped:not-paid';
  if (rec.booking) return 'skipped:booked';
  if (rec.released) return 'skipped:released'; // Shubhang moved their call: they have the link on WhatsApp
  if (await olderTest(id, rec)) return 'skipped:another-sequence';
  const plan = await startFollowUps(id, rec, n === 1 ? 0 : 6); // set after the 5-minute email: it goes on after that one
  // STOP or an answer on WhatsApp since they paid: no email either
  const told = plan ? null : await require('./followups').told(rec.phone, rec.paidAt);
  if (!(await store.set(`payrec:${id}:${n}`, 1, { nx: true, ttl: TTL }))) return 'duplicate';
  if (n === 2 && (plan || told)) {
    await odooleads().notePerson({ email: rec.email, phone: rec.phone, test: rec.test }, 'Still no time picked after 24 hours');
    await stillNoTime(id, rec);
    return plan ? 'plan' : 'skipped:' + told;
  }
  // Fee flow 07 (4 Dec night) point 1: the "already paid" email and this 5-minute one are the same email. If either went
  // in the last hour, the other is skipped (Shubhang still gets his alert with the WhatsApp-ready link).
  const sameRecently = n === 1 && !!(await store.get('picklinksent:' + id).catch(() => null));
  const gmail = require('./gmail');
  const emails = require('./emails');
  const code = await payCodeFor(id);
  const link = `${cfg.siteUrl()}/?p=${code}`;
  const mail = { first: firstName(rec.name), link, oldFee: rzp.isOldFee(rec) };
  const tpl = n === 1 ? emails.payRecoveryEmail(mail) : emails.payReminderEmail(mail);
  let sent = false;
  if (plan || told) {
    // no email from here
  } else if (sameRecently) {
    sent = true; // the same email went in the last hour ("already paid")
  } else if (gmail.isConfigured()) {
    try {
      // Email 2 is its own email with its own subject (Shubhang's 1 Dec copy), not a reply under email 1
      const mail = await gmail.send({ to: rec.email, subject: tpl.subject, text: tpl.text, html: emails.toHtml(tpl.htmlText || tpl.text, tpl.boldLines) });
      sent = true;
      if (mail && mail.threadId) { // a reply to it is found by its thread (lib/followups.js)
        await store.set('unbookedsent:' + id, Object.assign({}, await store.get('unbookedsent:' + id), { ['p:mail' + n]: { gmailId: mail.id, threadId: mail.threadId } }), { ttl: 40 * DAY })
          .then(() => require('./followups').watchThread('unbooked', id, mail.threadId)).catch(() => {});
      }
      if (n === 1) await store.set('picklinksent:' + id, 1, { ttl: 3600 }).catch(() => {});
    } catch (err) { console.error('❌ [Pay recovery email]:', logsafe.safe(err.message)); }
  } else {
    console.warn('⚠️ [Pay recovery email not sent]: Gmail is not configured');
  }
  const wa = timeWa(rec, link);
  await odooleads().notePerson({ email: rec.email, phone: rec.phone, test: rec.test },
    n === 1 ? `Paid but no time picked after 5 minutes: ${plan ? 'the follow-ups set in Claude take over' : `"Pick your time" email ${sent ? 'sent' : 'NOT sent'}`}` : `Still no time picked: reminder email ${sent ? 'sent' : 'NOT sent'}`);
  // Point 2: the 24-hour reminder didn't go: Shubhang is told, and it is tried once more (30 minutes later)
  if (n === 2 && !sent) {
    await alerts.send('The “Pick your time” reminder could not be sent',
      `${rec.name} paid but still hasn't picked a time, and the 24-hour reminder email could not be sent${attempt ? ' (the second try failed too)' : '; it will be tried once more in 30 minutes'}.\n\nWhatsApp them (the message is ready, with their link): ${wa}\n\nEmail: ${rec.email}\nWhatsApp: ${rec.phone}`,
      'remindfail:' + id + ':' + (attempt ? 2 : 1), { backup: false }).catch(() => {});
    if (!attempt) {
      await store.del(`payrec:${id}:2`).catch(() => {});
      await scheduler.schedule('pay-recovery', { key: id, n: 2, attempt: 1 }, Date.now() + 30 * 60 * 1000)
        .catch(err => console.error('⚠️ [Pay reminder retry not queued]:', logsafe.safe(err.message)));
    }
  }
  if (n === 1) {
    await alerts.send('Paid but didn’t pick a time',
      `${rec.name} paid ₹${rupees(rec)} 5 minutes ago but hasn't picked a time. ${plan ? (plan.on ? 'They get the follow-ups you set in Claude' : 'The follow-ups for this are switched off in Claude')
        : told ? 'They wrote on WhatsApp, so no email went to them'
          : `The "Pick your time" email ${sameRecently ? 'went to them in the last hour (they started step 1 again)' : sent ? 'went to them' : 'could NOT be sent'}`}.\n\nWhatsApp them (the message is ready, with their link): ${wa}\n\nEmail: ${rec.email}\nWhatsApp: ${rec.phone}`,
      'paidnobook:' + id, { backup: false }).catch(() => {});
    // Fee flow 12 (6 Dec, point 4): the 24-hour reminder never at night in their time zone (held to 8 am)
    const rtz = t.isValidTimeZone(rec.timezone) ? rec.timezone : 'Asia/Kolkata';
    await scheduler.schedule('pay-recovery', { key: id, n: 2 }, t.holdToMorning(new Date(Date.now() + 24 * 3600 * 1000), rtz).getTime())
      .catch(err => console.error('⚠️ [Pay reminder not queued]:', logsafe.safe(err.message)));
  }
  if (!plan) await require('./followups').follow('unbooked', id, rec, Date.now() + (n === 1 ? 24 * 3600 * 1000 : 0), rec.paidAt);
  if (n === 2 && !attempt) await stillNoTime(id, rec);
  // The last built-in email went, or will not be tried again: when nobody answered, it is Shubhang's turn
  if (n === 2 && (sent || attempt)) await require('./followups').finish('unbooked', id).catch(err => console.error('⚠️ [Odoo reminder not queued]:', logsafe.safe(err.message)));
  return plan ? 'plan' : sent ? 'sent' : 'not-sent';
}

// ---------- Moving a call for the lead (the WhatsApp inbox, 28 Dec) ----------
// Shubhang moves a call shortly before it starts: it leaves his calendar and the person picks a new time with the same
// payment, through a "Pick your time" link. Not a cancel: no refund, no "who cancelled" check, no move used, and the one
// free re-book (reEntitle) stays unused. It can be done again for each new booking.
//   released:{uid}  { id, uids } while it runs (set before Cal.com is asked, so its webhook is known to be ours),
//                   with `at` once the payment is free. `unsure`: the inbox was told "try again" and may not have the link.
const RELEASE_REASON = 'We are moving this call to a new time'; // the lead reads it in Cal.com's own "cancelled" email: change the words here only
const calOff = (b) => b.status === 'cancelled' || b.status === 'rejected';
const releaseNo = (code) => ({ status: 200, body: { ok: false, code } });
const releaseAgain = () => ({ status: 503, body: { ok: false, code: 'try-again' } });

// Is this payment waiting for, or on, the new time of a moved call? That is not a new booking for Meta (no second Schedule)
const isNewTime = (rec) => !!rec.released && !(rec.reentitled && rec.reentitled.at > rec.released.at);

// The "Pick your time" link, good for 30 days from now
async function freshPickLink(id) {
  const code = await payCodeFor(id);
  await store.set('paycode:' + code, { id }, { ttl: 30 * DAY });
  return `${cfg.siteUrl()}/?p=${code}`;
}
async function releaseYes(id, status) {
  const rec = await getPay(id);
  if (!rec || rec.status !== 'paid') return releaseNo(rec && rec.status === 'refunded' ? 'refunded' : 'not-paid');
  return { status: 200, body: { ok: true, status, link: await freshPickLink(id) } };
}

// Which payment, and which of its bookings, a uid stands for: { id, uid } or { out: the answer }
async function releaseTarget(asked) {
  const link = await store.get('bookingpay:' + asked);
  let r = link && link.id ? await root(link.id) : null;
  if (!r) {
    // Not one we linked (or the linking failed): Cal.com's own record of it
    const b = await cal().bookingForMove(asked);
    if (!b || (b.eventTypeId && b.eventTypeId !== cfg.eventTypeId())) return { out: releaseNo('not-found') };
    const own = b.metadata.paid === 'yes' && b.metadata.lead_event_id ? await root(String(b.metadata.lead_event_id)) : null;
    // A payment that already has another call isn't this booking's
    if (!own || (own.rec.status === 'paid' && own.rec.booking && own.rec.booking.uid !== asked)) return { out: releaseNo('not-paid') };
    r = own;
    if (r.rec.status === 'paid' && !r.rec.booking && !r.rec.released && !r.rec.reentitled) return { id: r.id, uid: asked };
  }
  if (r.rec.status === 'refunded') return { out: releaseNo('refunded') };
  if (r.rec.status !== 'paid') return { out: releaseNo('not-paid') };
  const b = r.rec.booking;
  if (!b) return r.rec.released ? { out: await releaseYes(r.id, 'already') } : { out: releaseNo('cancelled') };
  if (b.uid !== asked && !(b.prev || []).includes(asked)) {
    // Not a uid this call had before a move: the call before the one they have now, which is left alone
    if (r.rec.released) return { out: await releaseYes(r.id, 'already') };
    if (r.rec.reentitled) return { out: releaseNo('cancelled') };
  }
  return { id: r.id, uid: b.uid };
}

// POST /api/bookings/release. { status, body }: 503 = nothing the lead can see is half done, ask again
async function releaseCall(body) {
  const asked = String((body && body.booking_uid) || '').trim();
  if (!asked || asked.length > 200) return releaseNo('not-found');
  try {
    const before = await store.get('released:' + asked);
    if (before && before.at) return await releaseYes(before.id, 'already');
    const target = await releaseTarget(asked);
    if (target.out) return target.out;
    const lock = 'releaselock:' + target.id;
    if (!(await store.set(lock, 1, { nx: true, ttl: 60 }))) {
      // The same request twice at once: this one waits for the other's result
      for (let i = 0; i < 40; i++) {
        await sleep(500);
        const m = await store.get('released:' + target.uid);
        if (m && m.at) return await releaseYes(m.id, 'already');
        if (!(await store.get(lock))) break;
      }
      return releaseAgain();
    }
    try { return await releaseNow(target.id, target.uid, asked); } finally { await store.del(lock).catch(() => {}); }
  } catch (err) {
    console.error('❌ [Move the call]:', logsafe.safe(err.message));
    return releaseAgain();
  }
}

async function releaseNow(id, uid, asked) {
  const mark = (u) => store.get('released:' + u);
  const known = uid;
  let on = await cal().bookingForMove(uid);
  // Moved at Cal.com a moment ago and its webhook isn't here yet: the call that is on is the newest one
  for (let i = 0; i < 5 && on && on.movedTo && calOff(on); i++) { uid = on.movedTo; on = await cal().bookingForMove(uid); }
  if (!on) return releaseNo('not-found');
  const uids = [...new Set([uid, known, asked])];
  if (calOff(on)) {
    // Off already: by our own earlier try (its mark is there), else someone cancelled it, which has its own rules
    if (!(await mark(uid))) return releaseNo('cancelled');
  } else {
    if (Date.parse(on.start || '') <= Date.now()) return releaseNo('call-over');
    await store.set('released:' + uid, { id, uids }, { ttl: DAY });
    try {
      await cal().cancelBooking(uid, RELEASE_REASON);
    } catch (err) {
      console.warn('⚠️ [Move the call]:', logsafe.safe(err.message));
      // It may have cancelled it anyway: its webhook, or Cal.com's own record, says so
      const now = ((await mark(uid)) || {}).at ? { status: 'cancelled' } : await cal().bookingForMove(uid).catch(() => null);
      if (!now || !calOff(now) || now.movedTo) return releaseUnsure(id, uid); // movedTo: they moved it themselves in the same second
    }
  }
  try {
    const done = await finishRelease(id, uids);
    return done === 'refunded' ? releaseNo('refunded') : await releaseYes(id, 'released');
  } catch (err) {
    console.error('❌ [Move the call, not saved]:', logsafe.safe(err.message));
    return releaseUnsure(id, uid);
  }
}

// Not known to be off, or off but not saved: looked at again in 2 minutes, whether or not the inbox asks again
async function releaseUnsure(id, uid) {
  await store.update('released:' + uid, m => (m.at ? null : { unsure: true })).catch(() => {});
  await scheduler.schedule('release-check', { key: uid }, Date.now() + 2 * 60 * 1000)
    .catch(err => console.error('⚠️ [Move the call, check not queued]:', logsafe.safe(err.message)));
  return releaseAgain();
}
async function checkRelease(uid) {
  const m = await store.get('released:' + uid);
  if (!m || m.at) return 'done';
  // The same lock as releaseCall: a new request for this call may be on its way to Cal.com right now
  const lock = 'releaselock:' + m.id;
  if (!(await store.set(lock, 1, { nx: true, ttl: 60 }))) throw new Error('this call is being moved right now'); // the queue tries again
  try {
    const cur = await store.get('released:' + uid);
    if (!cur || cur.at) return 'done';
    const on = await cal().bookingForMove(uid); // no answer: thrown, the queue tries again
    if (on && (!calOff(on) || on.movedTo)) { await store.del('released:' + uid); return 'still-on'; } // a later cancel isn't ours
    return await finishRelease(cur.id, cur.uids);
  } finally { await store.del(lock).catch(() => {}); }
}

// The call is off at Cal.com: only now is the payment free. Safe to run again after a failure half way: the link and the
// "this person has paid" marks change nothing while the booking is there, one write frees it, the rest is once-only.
// uids: the cancelled one first, then the same call's older ones
async function finishRelease(id, uids) {
  const uid = uids[0];
  const m = (await store.get('released:' + uid)) || {};
  const rec = await getPay(id);
  if (!rec || rec.status !== 'paid') { await store.del('released:' + uid); return 'refunded'; } // the refund's own steps go on
  // Not when they have picked a new time already, or an earlier run freed it
  const ours = (cur) => cur.status === 'paid' && (cur.booking ? uids.includes(cur.booking.uid) : (cur.released || {}).uid !== uid);
  const link = await freshPickLink(id);
  if (!rec.booking || ours(rec)) await setEntitlement(id, rec);
  const now = await store.update('pay:' + id, cur => (ours(cur) ? { booking: null, released: { uid, at: Date.now() } } : null));
  if (now && now.status === 'refunded') { await store.del('released:' + uid); return 'refunded'; }
  for (const u of uids) await store.set('released:' + u, { id, uids, at: Date.now() }, { ttl: TTL });
  after.after(() => odooReleased(id, uid, 0));
  if (m.unsure) {
    after.after(() => alerts.send('A call was moved after all',
      `Cal.com did not answer in time when ${rec.name}'s call was being moved, but the call is off now and their payment can book a new time. Please check in WhatsApp that they got this link, and send it if not: ${link}\n\nEmail: ${rec.email}\nWhatsApp: ${rec.phone}`,
      'releasedlate:' + uid, { backup: false }).catch(() => {}));
  }
  return 'released';
}

// Odoo down: tried again every 10 minutes, 3 times, then Shubhang is told
async function odooReleased(id, uid, n) {
  const rec = await getPay(id);
  if (!rec) return 'no-record';
  const r = await odooleads().onReleased({ email: rec.email, phone: rec.phone, test: rec.test }, uid, async () => !((await getPay(id)) || {}).booking);
  if (r !== 'failed') return r;
  if (n < 3) {
    const queued = await scheduler.schedule('odoo-released', { key: id, uid, n: n + 1 }, Date.now() + 10 * 60 * 1000).then(() => true, () => false);
    if (queued) return 'retry-queued';
  }
  await alerts.send('A moved call could not be noted in Odoo',
    `${rec.name}'s call was moved and they got a link to pick a new time, but Odoo could not be updated. Please remove the old call's reminders there by hand.\n\nEmail: ${rec.email}\nWhatsApp: ${rec.phone}`,
    'odooreleased:' + uid, { backup: false }).catch(() => {});
  return r;
}

// ---------- step 3: company details (after the booking; Fee flow 10) ----------
const LEADS_BANDS = ['Under 300', '300–1,000', '1,000–3,000', '3,000+'];
const FIRST_CALL = ['Under 5 min', '5 min to 1 hour', '1 hour to 1 day', 'Over 1 day'];
const PROBLEMS = ['Slow replies', 'Few site visits', 'No-shows', 'Leads lost at handover'];
const GSTIN_CHARS = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ';

// A GSTIN: 2-digit state code, PAN (5 letters, 4 digits, 1 letter), entity number, Z, and a check character
// computed from the first 14 (the GSTN's base-36 checksum). A typo almost always fails it.
function gstinValid(g) {
  const v = String(g || '').toUpperCase();
  if (!/^\d{2}[A-Z]{5}\d{4}[A-Z][1-9A-Z]Z[0-9A-Z]$/.test(v)) return false;
  const state = parseInt(v.slice(0, 2), 10);
  if (state < 1 || state > 99) return false;
  let sum = 0;
  for (let i = 0; i < 14; i++) {
    const p = GSTIN_CHARS.indexOf(v[i]) * (i % 2 === 0 ? 1 : 2);
    sum += Math.floor(p / 36) + (p % 36);
  }
  return GSTIN_CHARS[(36 - (sum % 36)) % 36] === v[14];
}

// The questions step 3 needs (GSTIN is optional): the form's since 28 Dec, or all of the form's before that (a page that
// was still open, records from then). The form changes often: any other field it sends is kept as it is (company.more,
// with the new form's own questions), sent to the WhatsApp inbox and written in the Odoo note.
const NEW_FORM = ['company', 'business', 'city', 'leads', 'lead_sources', 'crm', 'first_call'];
const OLD_FORM = ['company', 'role', 'city', 'leads', 'problem'];
const LONGEST = { company: 100, role: 60, business: 60, city: 60, leads: 60, problem: 60, lead_sources: 300, crm: 60, first_call: 60 };
const MORE_FIELDS = 20;
const MORE_LENGTH = 300;
const NOT_ANSWERS = ['details_code', 'pay_code', 'lead_event_id', 'gstin']; // the GSTIN has its own check, and never goes to the inbox
const tidyText = (v) => String(v == null ? '' : v).trim().replace(/\s+/g, ' ');
const tidyGstin = (v) => tidyText(v).toUpperCase().replace(/\s/g, '');
// The same name the inbox gives a field: "Sales team?" -> "sales_team"
const fieldKey = (k) => String(k).toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 40);

// Whatever fields there are -> { name: text }: text, number, yes/no or a list of them; cut to the limits, never refused.
// An empty answer stays '' here.
function cleanAnswers(raw) {
  const out = {};
  let more = 0;
  for (const [name, v] of Object.entries(raw && typeof raw === 'object' ? raw : {})) {
    const key = fieldKey(name);
    if (!key || NOT_ANSWERS.includes(key)) continue;
    if (v !== null && typeof v === 'object' && !Array.isArray(v)) continue;
    const known = Object.hasOwn(LONGEST, key);
    if (!known && ++more > MORE_FIELDS) continue;
    const list = (Array.isArray(v) ? v : [v]).filter(x => x !== null && typeof x !== 'object').slice(0, 30);
    out[key] = tidyText(list.map(x => (typeof x === 'boolean' ? (x ? 'Yes' : 'No') : x)).join(', ')).slice(0, known ? LONGEST[key] : MORE_LENGTH).trim();
  }
  // The State box (where their business is, for the GST invoice): only a state Odoo has, by its Odoo name; else ''
  if ('state' in out) out.state = gst.stateName(out.state);
  return out;
}

// { name: text } -> the shape of rec.company: the known fields, and the rest in `more` (only when there is any).
// A GSTIN that names a state wins over the State box, so the box's answer is then not kept.
function toCompany(all) {
  const c = { company: all.company || '', role: all.role || '', city: all.city || '', state: gst.fromGstin(all.gstin) ? '' : (all.state || ''), gstin: all.gstin || '', leads: all.leads || '', problem: all.problem || '' };
  // The new form's questions first and always in the same order: the same answers never make a second Odoo note
  const more = [...new Set(NEW_FORM.concat(Object.keys(all)))].filter(k => all[k] && !(k in c));
  if (more.length) c.more = Object.fromEntries(more.map(k => [k, all[k]]));
  return c;
}

// Company 1-100, city 1-60, GSTIN optional (checked), and the form's own questions. New form: what they do 1-60, leads a
// month as 1 to 7 digits, where leads come from 1-300, CRM 1-60, first call from its list. Old form (it always sends role
// and problem): role 1-60, the leads band and the problem from their lists.
// State optional here (the form asks for it only when the city doesn't give it; older pages never send it): a name that
// isn't an Indian state is dropped, never refused, so the invoice falls back to the city or is held for Shubhang.
function validateCompany(body) {
  const s = tidyText;
  const c = toCompany(Object.assign(cleanAnswers(body), {
    company: s(body.company), role: s(body.role), city: s(body.city),
    gstin: tidyGstin(body.gstin), leads: s(body.leads), problem: s(body.problem)
  }));
  const oldForm = 'role' in body || 'problem' in body;
  const errors = [];
  if (c.company.length < 1 || c.company.length > 100) errors.push('company');
  if (c.city.length < 1 || c.city.length > 60) errors.push('city');
  if (c.gstin && !gstinValid(c.gstin)) errors.push('gstin');
  if (oldForm) {
    if (c.role.length < 1 || c.role.length > 60) errors.push('role');
    if (!LEADS_BANDS.includes(c.leads)) errors.push('leads');
    if (!PROBLEMS.includes(c.problem)) errors.push('problem');
  } else {
    if (!/^\d{1,7}$/.test(c.leads)) errors.push('leads');
    const more = c.more || {};
    for (const k of ['business', 'lead_sources', 'crm']) if (!more[k] || s(body[k]).length > LONGEST[k]) errors.push(k);
    if (!FIRST_CALL.includes(more.first_call)) errors.push('first_call');
  }
  return { ok: errors.length === 0, c, errors };
}

const companySig = (c) => [c.company, c.role, c.city, c.gstin, c.leads, c.problem].concat(c.more ? JSON.stringify(c.more) : [], c.state ? 'state:' + c.state : []).join('|');

// ---------- step 3 from the form and from WhatsApp ----------
// rec.company means "step 3 is finished" everywhere (no more emails, the link says done, the GST invoice), so answers
// that don't finish it yet are kept beside it:
//   rec.answers.form      the half-filled form, saved as the person goes
//   rec.answers.whatsapp  what they answered on WhatsApp
//   rec.answers.complete  the inbox said nothing is missing any more
// An answer from the form always wins. rec.company.auto: finished from these, "Finish booking" was not pressed (a press
// that comes later still wins).

// The answers given on the form, as { name: text }: the submitted ones, else the half-filled ones
function formAnswers(rec) {
  const c = rec.company;
  if (!c || c.auto) return (rec.answers && rec.answers.form) || {};
  const { more, at, ...known } = c;
  return Object.fromEntries(Object.entries(Object.assign({}, more, known)).filter(([, v]) => v));
}
const allAnswers = (rec) => Object.assign({}, rec.answers && rec.answers.whatsapp, formAnswers(rec));

// The company record when step 3 can be finished without "Finish booking", else null (not for a cancelled or refunded call)
function readyCompany(rec) {
  if (rec.status !== 'paid' || !rec.booking || rec.booking.cancelledAt) return null;
  const all = allAnswers(rec);
  const complete = !!(rec.answers && rec.answers.complete) && Object.keys(all).length > 0;
  if (rec.company || !(complete || [NEW_FORM, OLD_FORM].some(form => form.every(k => all[k])))) return null;
  return Object.assign({ at: Date.now(), auto: true }, toCompany(all));
}

// The booking step 3 is for: the details link's code, the "Pick your time" link's code, or this visit
async function step3Visit(body) {
  if (body.details_code) {
    const d = await lookupDetailsCode(body.details_code);
    return d ? { id: d.id, rec: d.rec } : null;
  }
  if (body.pay_code) {
    const c = codeRegex.test(String(body.pay_code)) ? await store.get('paycode:' + body.pay_code) : null;
    return c && c.id ? root(c.id) : null;
  }
  return root(body.lead_event_id);
}

// Step 3 is for someone with a call, or whose call was moved and who has not picked the new time yet
const hasStep3 = (rec) => !!rec.booking || (rec.status === 'paid' && !!rec.released);

async function saveCompany(body, req) {
  const v = validateCompany(body);
  if (!v.ok) return { status: 400, body: { ok: false, code: 'invalid', fields: v.errors } };
  const r = await step3Visit(body);
  if (!r || !hasStep3(r.rec)) return { status: 400, body: { ok: false, code: 'not-booked' } };
  // Saved on the pay record first: the Cal.com webhook's Odoo step reads it from there too, so the order never matters.
  // Fee flow 06 (5 Dec, point 5): from an emailed or shared link (/?p=, /?d=) step 3 is saved once. A second save is
  // refused: nothing is written, Odoo and the invoice are untouched; the page just shows it as done.
  // Decided on the record as it is when it is written: WhatsApp may finish step 3 at the same moment.
  let before;
  const rec = await store.update('pay:' + r.id, cur => {
    before = cur.company;
    if (before && !before.auto && (body.details_code || body.pay_code)) return null;
    return { company: Object.assign({ at: Date.now() }, v.c) };
  });
  if (before && !before.auto && (body.details_code || body.pay_code)) return { status: 200, body: { ok: true, already: true, test: !!r.rec.test } };
  step3Done(r.id, rec || r.rec, !before, req);
  // Finished from WhatsApp before: CompanyFormDone went then, so the browser doesn't send it again
  return { status: 200, body: Object.assign({ ok: true }, before && before.auto ? {} : { eventId: r.id + '-company' }, { test: !!r.rec.test }) };
}

// After the reply, when step 3 is finished (by the form, WhatsApp or the wait): Meta, Odoo, the invoice, the inbox.
// first: step 3 was empty until now. req: the visitor's own request; without one, the IP and browser on the pay record.
function step3Done(id, rec, first, req) {
  after.after(() => require('./inbox').sendAnswers(id, 0));
  after.after(async () => {
    // Fee flow 08 point 4: Meta first, so a slow Odoo or invoice chain never holds it back
    if (first) await sendMeta('CompanyFormDone', id + '-company', rec, req ? { ipOverride: meta.clientIp(req) || rec.ip, uaOverride: req.headers['user-agent'] || rec.ua, eventTime: undefined } : {});
    await step3ToOdoo(id, rec, 0);
    // Fee flow 11: the GST invoice now that the company, city and GSTIN are known (production only; once per payment)
    await require('./odooinvoice').issue(id, 'step 3').catch(() => {});
  });
}

// Every answer there is so far -> their Odoo lead. Once per set of answers: a retry, a double tap or the same WhatsApp
// message again adds nothing. Odoo down: tried again 10 minutes later, 3 times.
async function step3ToOdoo(id, rec, n) {
  const c = toCompany(allAnswers(rec));
  const sig = companySig(c);
  if (sig === companySig(toCompany({}))) return 'skipped:nothing';
  const hash = crypto.createHash('sha256').update(sig).digest('hex').slice(0, 16);
  const noteKey = 'companynote:' + id + ':' + hash;
  if (!(await store.set(noteKey, 1, { nx: true, ttl: TTL }).catch(() => true))) return 'duplicate';
  const form = formAnswers(rec);
  const state = gst.stateFor(c);
  const out = await odooleads().onCompany({ email: rec.email, phone: rec.phone, name: rec.name, test: rec.test }, c, state, {
    unfinished: !rec.company, whatsapp: Object.keys((rec.answers && rec.answers.whatsapp) || {}).filter(k => !form[k]), noteKey: 'companynoted:' + id + ':' + hash
  });
  if (out === 'failed') {
    await store.del(noteKey).catch(() => {}); // tried again on the next submit too
    if (n < 3) {
      await scheduler.schedule('step3-settle', { key: id, n: n + 1 }, Date.now() + 10 * 60 * 1000)
        .catch(err => console.error('⚠️ [Odoo step 3 retry not queued]:', logsafe.safe(err.message)));
    }
  }
  return out;
}

// Half-filled answers are looked at once more 30 minutes later (one waiting look per person)
async function waitToSettle(id) {
  const key = 'step3wait:' + id;
  if (!(await store.set(key, 1, { nx: true, ttl: 3600 }))) return;
  await scheduler.schedule('step3-settle', { key: id }, Date.now() + 30 * 60 * 1000).catch(async err => {
    console.error('⚠️ [Step 3 look not queued]:', logsafe.safe(err.message));
    await store.del(key).catch(() => {});
  });
}

// The queued job: everything answered but "Finish booking" never pressed -> step 3 is finished now. Only some answers ->
// Odoo gets the ones there are. n: which Odoo retry this is.
async function settleStep3(id, n) {
  await store.del('step3wait:' + id).catch(() => {});
  if (await finishIfReady(id)) return 'finished';
  const r = await root(id);
  return r ? step3ToOdoo(id, r.rec, n) : 'skipped:no-record';
}

async function finishIfReady(id) {
  let company = null;
  const rec = await store.update('pay:' + id, cur => { company = readyCompany(cur); return company && { company }; });
  if (company) step3Done(id, rec, true);
  return !!company;
}

// POST /api/company-partial: the filled answers, saved as the person goes. Nothing on the page depends on the reply.
// Never finishes step 3 by itself: they may still be typing the GSTIN (runDetailsEmail and settleStep3 look later).
async function savePartial(body, req) {
  const ip = meta.clientIp(req);
  if (ip && (await store.incr('partial-ip:' + ip, 10 * 60).catch(() => 1)) > 1500) return { status: 429, body: { ok: false, code: 'too-many' } };
  const r = await step3Visit(body);
  if (!r || !hasStep3(r.rec)) return { status: 400, body: { ok: false, code: 'not-booked' } };
  const given = cleanAnswers(body);
  if ('gstin' in body) given.gstin = gstinValid(tidyGstin(body.gstin)) ? tidyGstin(body.gstin) : ''; // kept for the invoice only when it is whole
  let changed = false;
  await store.update('pay:' + r.id, cur => {
    const was = (cur.answers && cur.answers.form) || {};
    // '' = they took that answer back
    const form = Object.fromEntries(Object.entries(Object.assign({}, was, given)).filter(([, v]) => v).slice(0, MORE_FIELDS + 11));
    changed = !cur.company && JSON.stringify(form) !== JSON.stringify(was);
    return changed && { answers: Object.assign({}, cur.answers, { form }) };
  });
  if (changed) {
    after.after(() => require('./inbox').sendAnswers(r.id, 0));
    after.after(() => waitToSettle(r.id));
  }
  return { status: 200, body: { ok: true } };
}

// The booking a WhatsApp message is about: its Cal.com uid (a moved call: the old and the new one), else the email, else
// the number
async function bookingOf(b) {
  const phone = normPhone(b.phone);
  for (const key of [b.booking_uid && 'bookingpay:' + b.booking_uid, b.email && 'payused:' + norm(b.email), phone && 'payusedphone:' + phone]) {
    const link = key ? await store.get(key) : null;
    const r = link && link.id ? await root(link.id) : null;
    if (r && (r.rec.booking || r.rec.released)) return r; // released: answers sent before they pick the new time are kept
  }
  return null;
}

// POST /api/whatsapp-answers (signed, checked in server.js): what they answered on WhatsApp so far, all of it each time.
// Saved before the reply; a store failure throws (503), so the inbox sends it again.
async function saveWhatsapp(body) {
  const r = await bookingOf(body);
  if (!r) {
    console.warn('⚠️ [WhatsApp answers]: no booking of ours for', logsafe.maskCode(body.booking_uid));
    return { ok: true, matched: false };
  }
  const given = Object.fromEntries(Object.entries(cleanAnswers(body.answers)).filter(([, v]) => v));
  let company = null;
  const rec = await store.update('pay:' + r.id, cur => {
    const a = cur.answers || {};
    const answers = Object.assign({}, a, { whatsapp: Object.assign({}, a.whatsapp, given), complete: !!a.complete || body.complete === true });
    company = readyCompany(Object.assign({}, cur, { answers }));
    return Object.assign({ answers }, company ? { company } : {});
  });
  // Not finished, or finished before: Odoo gets what is new with the next look (one note, not one per answer)
  if (company) step3Done(r.id, rec, true);
  else after.after(() => waitToSettle(r.id));
  return { ok: true, matched: true };
}

// The step-3 answers for a booking (the Cal.com webhook's Odoo step), or null
async function companyFor(leadEventId) {
  const r = await root(leadEventId).catch(() => null);
  return (r && r.rec.company) || null;
}

function esc(s) { return String(s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c])); }

module.exports = {
  TERMS_VERSION, LEADS_BANDS, PROBLEMS, gstinValid, companyFor, validateStep1, validateCompany, getPay, root, createOrder, markPaid, recordFailure,
  reportFailure, verify, status, callback, webhook, paidFor, bookingState, checkOrder, unsureMove, recordOurMove, checkMove, checkCancel, claimBooking, releaseBooking, useForBooking, reEntitle, checkNoShows, onCalWebhook, entitlementFor, moveAllowed, reserveMove, releaseMove, RESCHEDULE_LIMIT,
  _afterPaid: afterPaid, pickTimeWa, freshPickLink, isNewTime, releaseCall, checkRelease, odooReleased, lookupPayCode, payCodeFor, olderTest, runRecovery, checkAuthorized, retryPurchase, retryOdooPaid, saveCompany, savePartial, saveWhatsapp, settleStep3, formAnswers, syncOrder, lookupDetailsCode, runDetailsEmail, step3Failed, unpaidLead
};
