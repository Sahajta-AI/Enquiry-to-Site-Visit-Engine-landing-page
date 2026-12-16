// Step 3's answers to the WhatsApp inbox (a separate app that messages them before the call), so its messages use what
// they filled in and it asks only for the rest. Signed with SITE_SHARED_SECRET like Cal.com's webhook; not set = nothing
// is sent (previews). Runs after the reply: the visitor never waits for the inbox and never sees an error from it.
const crypto = require('crypto');
const store = require('./store');
const alerts = require('./alerts');
const logsafe = require('./logsafe');
const scheduler = require('./scheduler');

const INBOX_URL = 'https://sahajta-whatsapp-inbox.vercel.app/api/bookings/answers';
const RETRY_MINUTES = [2, 10, 30, 120];

// id: the pay record. n: which retry this is (0 = right after a save). The answers are read when it runs, so a retry
// always sends the newest ones.
async function sendAnswers(id, n) {
  const secret = process.env.SITE_SHARED_SECRET;
  if (!secret) return 'off';
  const payments = require('./payments');
  const rec = await store.get('pay:' + id);
  if (!rec || !rec.booking) return 'skipped:not-booked';
  // Never a GSTIN (also when it was typed into another box) or a payment detail
  const answers = Object.fromEntries(Object.entries(payments.formAnswers(rec))
    .filter(([k, v]) => !/gst|payment|(^|_)(pan|upi|card)(_|$)/.test(k) && !/\d{2}[A-Z]{5}\d{4}[A-Z][1-9A-Z]Z[0-9A-Z]/i.test(v.replace(/\s/g, ''))));
  if (!Object.keys(answers).length) return 'skipped:nothing';
  const phone = require('./cal').normPhone(rec.phone);
  const body = JSON.stringify({
    booking_uid: rec.booking.uid || undefined, booking_code: rec.booking.bookingCode || undefined,
    email: rec.email, phone: phone ? '+' + phone : undefined, answers
  });

  let status = 0;
  let error = 'no answer';
  try {
    const res = await fetch(INBOX_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-sahajta-signature': crypto.createHmac('sha256', secret).update(body).digest('hex') },
      body,
      signal: AbortSignal.timeout(8000)
    });
    status = res.status;
    if (res.ok) {
      if (n) await store.del('inboxretry:' + id).catch(() => {});
      return 'sent';
    }
    error = `${status}: ${(await res.text().catch(() => '')).slice(0, 200)}`;
  } catch (err) { error = err.message; }
  console.warn('⚠️ [WhatsApp inbox]:', logsafe.safe(error));

  // No answer, a 5xx or a 429: later. Anything else (a wrong body or signature) is the same on every try
  const retry = !status || status >= 500 || status === 429;
  if (retry && n < RETRY_MINUTES.length) {
    // One waiting retry per person: each save that fails meanwhile is in it too
    if (!n && !(await store.set('inboxretry:' + id, 1, { nx: true, ttl: 4 * 3600 }))) return 'retry-waiting';
    const queued = await scheduler.schedule('inbox-answers', { key: id, n: n + 1 }, Date.now() + RETRY_MINUTES[n] * 60 * 1000)
      .then(() => true, err => { console.error('⚠️ [WhatsApp inbox retry not queued]:', logsafe.safe(err.message)); return false; });
    if (queued) return 'retry-queued';
  }
  await store.del('inboxretry:' + id).catch(() => {});
  // At most one a day per kind of failure: a wrong secret fails for everyone
  await alerts.rateLimited('inbox-' + status, 86400, 'Form answers did not reach the WhatsApp inbox',
    `The step 3 answers of ${rec.name} could not be sent to the WhatsApp inbox${n ? ` after ${n + 1} tries` : ''}, so WhatsApp may ask them again. The booking, the payment and Odoo are not affected.\n\nThe inbox said: ${error}${status === 401 ? '\nPlease check that SITE_SHARED_SECRET is the same on both Vercel projects.' : ''}\n\nEmail: ${rec.email}\nWhatsApp: ${rec.phone}\n\n(At most one of these a day.)`,
    { backup: false }).catch(() => {});
  return 'failed';
}

module.exports = { sendAnswers };
