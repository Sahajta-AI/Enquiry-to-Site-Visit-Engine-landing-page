// Test bookings (Notion "Test bookings", ODOO_V2 only): a booking made with a TEST_EMAILS address is cancelled
// automatically 1 hour after it was made, so test calls never sit in Shubhang's calendar. Its Odoo note says
// "Cancelled by: you" and no rebook reminder is made ("Odoo 11").
// Safety: only an address on the TEST_EMAILS list, checked again on Cal.com's own record right before cancelling.
// A real person's booking is never cancelled.
const cfg = require('./config');
const store = require('./store');
const cal = require('./cal');
const scheduler = require('./scheduler');
const logsafe = require('./logsafe');
const after = require('./after');
const t = require('./time');

const HOUR = 3600 * 1000;
const norm = (e) => String(e || '').trim().toLowerCase();
const isTestEmail = (email) => !!norm(email) && cfg.testEmails().includes(norm(email));

// From the booking webhook (created or moved): queue the cancel for 1 hour later. Never fails the webhook.
async function queueCancel(uid, email) {
  if (!cfg.odooV2() || !uid || !isTestEmail(email)) return 'skipped';
  try {
    await scheduler.schedule('test-cancel', { key: uid }, Date.now() + HOUR);
    return 'queued';
  } catch (err) {
    console.error('⚠️ [Test booking cancel not queued]:', logsafe.safe(err.message));
    return 'failed';
  }
}

async function runCancel(uid, reason) {
  if (!cfg.odooV2()) return 'off';
  if (!cal.configured()) return 'skipped:cal-not-configured';
  if (!(await store.set('testcancel-run:' + uid, 1, { nx: true, ttl: 7 * 86400 }))) return 'duplicate';
  let b;
  try { b = await cal.getBookingFull(uid); } catch (err) { await store.del('testcancel-run:' + uid).catch(() => {}); throw err; }
  if (!isTestEmail(b.email)) return 'skipped:not-a-test-booking';
  if (b.status !== 'accepted') return 'skipped:' + (b.status || 'not-booked');
  // Marked first, so the cancel webhook knows it was us ("Cancelled by: you", no rebook reminder)
  await store.set('testcancel:' + uid, 1, { ttl: 7 * 86400 });
  try {
    await cal.cancelBooking(uid, reason || 'Test booking, cancelled automatically after 1 hour');
  } catch (err) {
    await store.del('testcancel-run:' + uid).catch(() => {}); // the queue tries again
    throw err;
  }
  return 'cancelled';
}

// Shubhang tests again and again with the same email and number (29 Dec): each new visit of a TEST_EMAILS address starts
// clean. What an earlier test left under this email is forgotten, and its call is cancelled (Cal.com allows one per email).
// Their number is never looked up (cal.js, payments.js, unpaid.js), so no real person's payment or call is touched.
async function startOver(visitId, email) {
  if (!isTestEmail(email)) return;
  const e = norm(email);
  try {
    for (const k of ['paidemail:' + e, 'payused:' + e]) {
      const m = await store.get(k);
      if (m && m.id !== visitId) await store.del(k);
    }
    for (const k of ['booked:' + e, `sigday:didnt_book:${e}:${t.istDay()}`, `sigday:no_times:${e}:${t.istDay()}`, `notimes:${e}:${t.istDay()}`]) await store.del(k);
    // The unpaid emails go to the newest visit only
    const was = await store.get('unpaidperson:' + e);
    await store.set('unpaidperson:' + e, { id: visitId }, { ttl: 7 * 86400 });
    if (was && was.id !== visitId) await store.update('unpaidseq:' + was.id, { stopped: 'another-sequence' });
  } catch (err) { console.error('⚠️ [Test: earlier visit not cleared]:', logsafe.safe(err.message)); }
  after.after(() => cancelEarlier(visitId, email));
}

// The calls a tester booked in earlier visits. runCancel checks each one again on Cal.com's own record
async function cancelEarlier(visitId, email) {
  if (!isTestEmail(email) || !cal.configured()) return;
  try {
    const list = await cal.bookingsForEmail(norm(email));
    for (const b of list.filter(x => x.status === 'accepted' && x.start > Date.now() && x.leadEventId !== visitId)) await runCancel(b.uid, 'Test booking, cancelled for the next test');
  } catch (err) { console.error('⚠️ [Test: earlier call not cancelled]:', logsafe.safe(err.message)); }
}

const wasAutoCancelled = async (uid) => !!(uid && await store.get('testcancel:' + uid).catch(() => null));

module.exports = { startOver, cancelEarlier, queueCancel, runCancel, wasAutoCancelled, isTestEmail };
