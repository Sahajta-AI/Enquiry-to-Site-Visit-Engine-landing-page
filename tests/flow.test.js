// The whole email flow with Gmail, Cal.com, QStash and Resend mocked. Run with: npm test
// The project is copied to a temp folder first, so the real .env (with real keys) is never loaded.
const test = require('node:test');
const assert = require('node:assert');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');

const root = path.join(__dirname, '..');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sahajta-flow-'));
fs.cpSync(path.join(root, 'lib'), path.join(tmp, 'lib'), { recursive: true });
fs.copyFileSync(path.join(root, 'server.js'), path.join(tmp, 'server.js'));
fs.symlinkSync(path.join(root, 'node_modules'), path.join(tmp, 'node_modules'));
fs.mkdirSync(path.join(tmp, 'public'));
fs.copyFileSync(path.join(root, 'public', 'tracking-test.html'), path.join(tmp, 'public', 'tracking-test.html'));
fs.copyFileSync(path.join(root, 'public', 'open-times.html'), path.join(tmp, 'public', 'open-times.html'));

Object.assign(process.env, {
  NODE_ENV: 'test', SITE_URL: 'https://preview.example.test', CAL_EVENT_TYPE_ID: '7785231',
  CAL_API_KEY: 'cal_test', CAL_WEBHOOK_SECRET: 'whsec', GOOGLE_CLIENT_ID: 'id', GOOGLE_CLIENT_SECRET: 'sec', GOOGLE_REFRESH_TOKEN: 'ref',
  GMAIL_SENDER: 'shubhang@sahajta.com', QSTASH_TOKEN: 'qt', QSTASH_CURRENT_SIGNING_KEY: 'cur', QSTASH_NEXT_SIGNING_KEY: 'next',
  RESEND_API_KEY: 're_test', ALERT_EMAIL_TO: 'backup@example.test', NUDGES_ENABLED: '1', NUDGE_DAILY_LIMIT: '2',
  META_SANDBOX_PIXEL_ID: '555000111', META_SANDBOX_CAPI_TOKEN: 'sandbox_tok', META_SANDBOX_TEST_EVENT_CODE: 'TEST999', META_GRAPH_VERSION: 'v26.0',
  ALERT_EMAIL: 'alerts@example.test', TEST_PAGE_PASSWORD: 'tp-secret', TEST_EMAILS: 'tester@example.com',
  RAZORPAY_KEY_ID: 'rzp_test_abc123', RAZORPAY_KEY_SECRET: 'rzsec', RAZORPAY_WEBHOOK_SECRET: 'rzwh'
});
// Razorpay (Fee flow 06): orders made, payments by id
const rzpOrders = [];
let rzpPaymentsDown = false; // Razorpay doesn't answer "was this order paid?"
let rzpDuringOrder = null;   // something that happens while a new order is being made
const rzpPayments = {};
let rzpN = 0;
let rzpOrderDown = false;
let rzpMissingStatus = 400;
let rescheduleTimesOut = false;
const calWho = {}; // uid -> { moved, cancelled }: who Cal.com's own record says did it
const calDown = new Set(); // uids whose Cal.com lookup fails
const calWhoPinned = new Set(); // uids whose record a test set itself (a forged webhook field doesn't change it) // what the fake Razorpay answers for a payment it doesn't have (503 = can't be asked)
delete process.env.UPSTASH_REDIS_REST_URL;

const realFetch = global.fetch;
const sent = [];           // emails Gmail "sent"
const alertsSent = [];     // Resend backup alerts
const published = [];      // QStash publishes
let fuPlan = null;          // the WhatsApp inbox's follow-up plan
let fuPlanStatus = 200;    // what it answers when asked for the plan
let fuPlanReads = 0;
const fuSends = [];        // WhatsApp follow-ups it was asked to send
let fuAnswer = null;       // async (body) => its answer, with `http` for another status
const inboxPosts = [];     // step 3's answers sent to the WhatsApp inbox
let inboxStatus = 200;     // what the inbox answers, or 'down'
let publishDown = false;   // the queue refuses new jobs
const calBookingPosts = [];
const calCancels = [];      // bookings our code cancelled in Cal.com
let calCancelFails = false;
let calOnCancel = null;     // what happens inside Cal.com's cancel: async (uid) => an answer, a throw, or nothing (it goes through)
const calMovedTo = {};     // uid -> the booking it was moved to, in Cal.com's own record
const metaCalls = [];      // events sent to Meta
let calMode = 'ok';        // 'ok' | 'refuse' | 'timeout'
let slotsMode = 'ok';      // 'ok' | 'fail'
let inboxList = []; // the newest messages in the fake Gmail inbox; null: Gmail is down
const threads = {};        // threadId -> message ids
const mailAt = {};         // message id -> when it came
const calStatus = {};      // uid -> status
const calEventType = {};   // uid -> event type id, when not the test event
const rescheduleCalls = []; const takenStarts = []; const refuseStarts = []; let noNewUid = false;
const calStart = {};       // uid -> start time, when it differs from the webhook's
const calMeta = {};        // uid -> the booking's metadata in Cal.com's own record
const calAttendee = {};    // uid -> who booked it, in Cal.com's own record
const calNoMeet = new Set(); // uids whose booking has no Meet link
const calByEmail = {};     // email -> [{createdAt,start,status}]
const calUpcoming = [];    // the event's upcoming bookings (the one-call-per-person check)
let calUpcomingDown = false;
let slotGone = false;
let phoneSearchDown = false; // only the all-upcoming (phone) search fails
let searchHangs = false; // Cal.com's booking searches never answer
let monthSlots = {}; // the month's open times Cal.com gives
let eventNotice = 960; // Cal.com's minimum booking notice, minutes // the picked time is no longer open on Cal.com
let gmailFailures = 0;
let metaDownFor = 0; // the next N Meta sends fail with a 503
let metaDownStatus = 503; // the status those failures answer with (429 = Meta's rate limit)
let metaLeadDelay = 0; // ms a Lead send takes (a slow Meta)
let gmailFailStatus = 500; // the status of a failing Gmail answer (a 4xx is a clear refusal, a 5xx may have sent it)
let gmailLateReply = false;
let n = 0;
const json = (o, status) => new Response(JSON.stringify(o), { status: status || 200, headers: { 'content-type': 'application/json' } });

global.fetch = async (url, opts) => {
  url = String(url); opts = opts || {};
  if (url.startsWith('http://127.0.0.1')) return realFetch(url, opts);
  if (url.startsWith('https://oauth2.googleapis.com/token')) return json({ access_token: 'tok', expires_in: 3600 });
  if (url.endsWith('/messages/send')) {
    if (gmailFailures > 0) { gmailFailures--; return json({ error: { message: 'boom' } }, gmailFailStatus); }
    const body = JSON.parse(opts.body);
    const mime = Buffer.from(body.raw, 'base64url').toString('utf8');
    const header = (name) => {
      const v = (mime.match(new RegExp('^' + name + ': (.*)$', 'mi')) || [])[1];
      const enc = v && v.match(/^=\?UTF-8\?B\?(.+)\?=$/);
      return enc ? Buffer.from(enc[1], 'base64').toString('utf8') : v;
    };
    const parts = mime.split(/--sahajta_[a-z0-9]+/i);
    const dec = (p) => Buffer.from(p.split(/\r?\n\r?\n/)[1].replace(/\s+/g, ''), 'base64').toString('utf8');
    const id = 'm' + (++n);
    const threadId = body.threadId || 't' + n;
    (threads[threadId] = threads[threadId] || []).push(id);
    sent.push({ id, threadId, to: header('To'), subject: header('Subject'), inReplyTo: header('In-Reply-To'), from: header('From'), text: dec(parts[1]), html: dec(parts[2]) });
    if (gmailLateReply) { gmailLateReply = false; throw new DOMException('The operation was aborted due to timeout', 'TimeoutError'); } // sent, but the answer came too late
    return json({ id, threadId });
  }
  if (/\/messages\?labelIds=INBOX/.test(url)) return inboxList ? json({ messages: inboxList }) : json({ error: 'down' }, 503);
  if (/\/messages\/m\d+\?format=metadata/.test(url)) {
    const id = url.match(/messages\/(m\d+)/)[1];
    return json({ payload: { headers: [{ name: 'Message-ID', value: `<${id}@mail.gmail.com>` }] } });
  }
  if (/\/threads\/t\d+/.test(url)) {
    const tid = url.match(/threads\/(t\d+)/)[1];
    return json({ messages: (threads[tid] || []).map(id => ({ id, internalDate: mailAt[id] ? String(Date.parse(mailAt[id])) : undefined })) });
  }
  if (/api\.cal\.com\/v2\/bookings\/[^?]+$/.test(url) && (opts.method || 'GET') === 'GET') {
    const uid = decodeURIComponent(url.split('/').pop());
    if (calDown.has(uid)) return json({ error: 'down' }, 503);
    return json({ data: { status: calStatus[uid] || 'accepted', start: calStart[uid] || '2027-11-10T10:35:00.000Z', meetingUrl: calNoMeet.has(uid) ? '' : 'https://meet.google.com/live-link', eventTypeId: calEventType[uid] || 7785231, ...(calMeta[uid] ? { metadata: calMeta[uid] } : {}), ...(calMovedTo[uid] ? { rescheduledToUid: calMovedTo[uid] } : {}), ...(uid === 'bk-move' ? { attendees: [{ email: 'move@example.com' }] } : {}), ...(calAttendee[uid] ? { attendees: [{ email: calAttendee[uid] }] } : {}),
      // Fee flow 13 (6 Dec): who moved or cancelled it, as Cal.com's own record says (calWho), and the host
      rescheduledByEmail: (calWho[uid] || {}).moved || '', cancelledByEmail: (calWho[uid] || {}).cancelled || '', hosts: [{ email: 'shubhang@sahajta.com' }] } });
  }
  if (/api\.cal\.com\/v2\/bookings\/[^/?]+\/cancel$/.test(url) && opts.method === 'POST') {
    if (calCancelFails) return json({ error: 'refused' }, 400);
    const uid = decodeURIComponent(url.split('/').slice(-2)[0]);
    const other = calOnCancel && await calOnCancel(uid);
    if (other) return other;
    calCancels.push({ uid, reason: JSON.parse(opts.body).cancellationReason });
    calStatus[uid] = 'cancelled';
    return json({ status: 'success' });
  }
  if (/api\.cal\.com\/v2\/bookings\/[^/?]+\/reschedule$/.test(url) && opts.method === 'POST') {
    const uid = decodeURIComponent(url.split('/').slice(-2)[0]);
    const body = JSON.parse(opts.body);
    rescheduleCalls.push({ uid, start: body.start });
    if (rescheduleTimesOut) { const e = new Error('The operation was aborted due to timeout'); e.name = 'TimeoutError'; throw e; }
    if (takenStarts.includes(body.start) || refuseStarts.includes(body.start)) return json({ error: 'refused' }, 400);
    return json({ status: 'success', data: { uid: noNewUid ? '' : uid + '-moved', start: body.start } });
  }
  if (url.startsWith('https://api.cal.com/v2/bookings?') && /status=upcoming/.test(url)) {
    assert.ok(url.includes('eventTypeId=7785231'));
    if (searchHangs) return new Promise(() => {});
    if (calUpcomingDown || phoneSearchDown) return json({ error: 'down' }, 500);
    return json({ data: calUpcoming });
  }
  if (url.startsWith('https://api.cal.com/v2/bookings?')) {
    if (searchHangs) return new Promise(() => {});
    if (calUpcomingDown) return json({ error: 'down' }, 500);
    const email = decodeURIComponent(url.match(/attendeeEmail=([^&]+)/)[1]);
    assert.ok(url.includes('eventTypeId=7785231'), 'the hidden test copy is checked, not the real event');
    return json({ data: calByEmail[email] || [] });
  }
  if (url.startsWith('https://graph.facebook.com/')) {
    const body = JSON.parse(opts.body);
    if (metaDownFor > 0) { metaDownFor--; return json({ error: { message: 'down' } }, metaDownStatus); } // Meta failing (Fee flow 08 point 1)
    if (metaLeadDelay && body.data[0].event_name === 'Lead') await new Promise(r => setTimeout(r, metaLeadDelay));
    metaCalls.push({ url, body, event: body.data[0], at: Date.now() });
    return json({ events_received: 1, messages: [], fbtrace_id: 'trace1' });
  }
  if (url.startsWith('https://api.cal.com/v2/slots?') && !/timeZone=/.test(url) && !(refuseStarts.length + takenStarts.length)) {
    // the exact-time check after a refused booking: still open, unless the test says the time has gone
    const mid = new Date(new Date(decodeURIComponent(url.match(/[?&]start=([^&]+)/)[1])).getTime() + 60000).toISOString();
    return json({ data: slotGone ? {} : { d: [{ start: mid }] } });
  }
  if (url.startsWith('https://api.cal.com/v2/slots?') && !/timeZone=/.test(url) && refuseStarts.length + takenStarts.length) {
    // the exact-time check after a refused move: a refused (not taken) time is still open
    const mid = new Date(new Date(decodeURIComponent(url.match(/[?&]start=([^&]+)/)[1])).getTime() + 60000).toISOString();
    return json({ data: refuseStarts.includes(mid) ? { d: [{ start: mid }] } : {} });
  }
  if (url.startsWith('https://api.cal.com/v2/slots?')) {
    assert.strictEqual(opts.headers['cal-api-version'], '2024-09-04');
    if (slotsMode === 'fail') return json({ error: 'down' }, 500);
    // GET /v2/slots (2024-09-04): { data: { day: [{ start }] } }
    return json({ data: Object.fromEntries(Object.entries(monthSlots).map(([d, l]) => [d, l.map(x => ({ start: x.time }))])) });
  }
  if (/^https:\/\/api\.cal\.com\/v2\/event-types\/\d+$/.test(url)) {
    return json({ data: { bookingUrl: 'https://cal.com/shubhang-sethi/enquiry-to-site-visit-engine', minimumBookingNotice: eventNotice } });
  }
  if (url === 'https://api.cal.com/v2/bookings' && opts.method === 'POST') {
    if (calMode === 'refuse') return json({ error: 'slot taken' }, 400);
    if (calMode === 'refuse-limit' || calMode === 'refuse-limit-found') {
      // Cal.com's own 1-booking limit (its reason names the email); "found": a booking made a moment ago (two tabs)
      if (calMode === 'refuse-limit-found') { const em = JSON.parse(opts.body).attendee.email; calByEmail[em] = [{ uid: 'bk-race', createdAt: new Date().toISOString(), start: new Date(Date.now() + 86400000).toISOString(), status: 'accepted' }]; }
      return json({ status: 'error', error: { code: 'BadRequestException', message: "Attendee with this email can't book because the maximum number of active bookings has been reached.", details: { message: "Attendee with this email can't book because the maximum number of active bookings has been reached.", error: 'Bad Request', statusCode: 400 } } }, 400); // Cal.com API v2's exact reply (its source, errors.service.ts)
    }
    if (calMode === 'refuse-contact') return json({ status: 'error', error: { code: 'BadRequestException', message: 'Attendee email or phone number properties wrong. They must have at least one contact method (email or phone number).' } }, 400);
    if (calMode === 'refuse-email') return json({ status: 'error', error: { code: 'BadRequestException', message: 'Attendee email domain cannot receive emails' } }, 400);
    const b = JSON.parse(opts.body);
    calBookingPosts.push(b);
    return json({ data: { uid: 'bk-resume-' + calBookingPosts.length, id: 9, videoCallUrl: 'https://meet.google.com/x' } });
  }
  if (url.includes('/v2/publish/')) {
    if (publishDown) return json({ error: 'queue down' }, 500);
    published.push({ url, jobId: JSON.parse(opts.body).jobId, notBefore: Number(opts.headers['Upstash-Not-Before']), ran: false });
    return json({ messageId: 'q' + published.length });
  }
  if (url.startsWith('https://api.razorpay.com/v1/')) {
    assert.strictEqual(opts.headers.Authorization, 'Basic ' + Buffer.from('rzp_test_abc123:rzsec').toString('base64'));
    const path1 = url.slice('https://api.razorpay.com/v1'.length);
    if (path1 === '/orders' && opts.method === 'POST') {
      if (rzpOrderDown) return json({ error: { description: 'down' } }, 500);
      const b = JSON.parse(opts.body);
      const o = Object.assign({ id: 'order_T' + String(++rzpN).padStart(6, '0'), status: 'created' }, b);
      rzpOrders.push(o);
      if (rzpDuringOrder) { const f = rzpDuringOrder; rzpDuringOrder = null; await f(); }
      return json(o);
    }
    let m = path1.match(/^\/payments\/([^/]+)$/);
    if (m) return rzpPayments[m[1]] ? json(rzpPayments[m[1]]) : json({ error: { description: 'not found' } }, rzpMissingStatus);
    m = path1.match(/^\/orders\/([^/]+)\/payments$/);
    if (m && rzpPaymentsDown) return json({ error: { description: 'down' } }, 500);
    if (m) return json({ items: Object.values(rzpPayments).filter(p => p.order_id === m[1]) });
  }
  if (url === 'https://sahajta-whatsapp-inbox.vercel.app/api/bookings/answers') {
    inboxPosts.push({ raw: opts.body, signature: opts.headers['x-sahajta-signature'], body: JSON.parse(opts.body) });
    if (inboxStatus === 'down') throw new TypeError('fetch failed');
    return json({ ok: inboxStatus < 300 }, inboxStatus);
  }
  if (url === 'https://sahajta-whatsapp-inbox.vercel.app/api/follow-ups') {
    const b = JSON.parse(opts.body);
    assert.strictEqual(opts.headers['x-sahajta-signature'], sign(opts.body, 'inboxsec'), 'signed');
    if (b.action === 'plan') { fuPlanReads++; return fuPlanStatus === 200 ? json({ ok: true, plan: fuPlan }) : json({ ok: false }, fuPlanStatus); }
    fuSends.push(b);
    const a = (fuAnswer && await fuAnswer(b)) || { ok: true, status: 'sent' };
    return json(a, a.http || 200);
  }
  if (url === 'https://api.resend.com/emails') {
    alertsSent.push(JSON.parse(opts.body));
    return json({ id: 'r1' });
  }
  throw new Error('Unmocked fetch: ' + url);
};

const app = require(path.join(tmp, 'server.js'));
// No network in tests: a fake DNS. Any domain takes mail, except *.nomail.test (doesn't exist) and slow.test (times out)
const fakeDns = {
  resolveMx: async (d) => { if (/nomail\.test$/.test(d)) throw Object.assign(new Error('nx'), { code: 'ENOTFOUND' }); if (d === 'slow.test') return new Promise(() => {}); return [{ exchange: 'mx.' + d, priority: 10 }]; },
  resolve4: async (d) => { if (/nomail\.test$/.test(d)) throw Object.assign(new Error('nx'), { code: 'ENOTFOUND' }); return ['192.0.2.1']; }
};
require(path.join(tmp, 'lib', 'emailcheck.js'))._setResolver(fakeDns);
const store = require(path.join(tmp, 'lib', 'store.js'));
require(path.join(tmp, 'lib', 'leads.js'))._setRecordWaitMs(5);
const tasks = require(path.join(tmp, 'lib', 'tasks.js'));
tasks._setScheduleRetryMs(5);
let server, base;
test.before(async () => {
  await new Promise(r => { server = app.listen(0, r); });
  base = 'http://127.0.0.1:' + server.address().port;
});
test.after(() => { server.close(); global.fetch = realFetch; fs.rmSync(tmp, { recursive: true, force: true }); });

const rawPost = (p, body, headers) => realFetch(base + p, {
  method: 'POST', headers: Object.assign({ 'Content-Type': 'application/json' }, headers || {}), body: typeof body === 'string' ? body : JSON.stringify(body)
});
// Fee flow 06: a booking needs a paid, unused payment. The older booking tests get one made for them (as if they had
// paid: the same record verify writes), unless the body says _unpaid. The payment tests themselves pay through
// /api/pay/order and /api/pay/verify.
async function seedPaid(id, d) {
  if (!id || await store.get('pay:' + id)) return;
  await store.set('pay:' + id, {
    leadEventId: id, status: 'paid', orderId: 'order_seed' + id.slice(0, 8), paymentId: 'pay_seed' + id.slice(0, 8), paidAt: Date.now(),
    name: d.name, email: String(d.email || '').trim(), phone: d.whatsapp_number, timezone: d.timezone || 'Asia/Kolkata', test: true, fails: 0, createdAt: Date.now()
  }, { ttl: 3600 });
}
const post = async (p, body, headers) => {
  if (body && typeof body === 'object' && (p === '/api/submit-lead' || p === '/api/resume')) {
    if (body._unpaid) { body = Object.assign({}, body); delete body._unpaid; }
    else if (body.resume_code || body.code) {
      const n = await store.get('nudge:' + (body.resume_code || body.code));
      if (n) await seedPaid(n.leadEventId, n.lead);
    } else if (p === '/api/submit-lead' && body.email) await seedPaid(body.lead_event_id, body);
  }
  // Fee flow 09: the "didn't book" steps are for someone who paid; /api/lead visits get a paid record unless _unpaid
  if (p === '/api/lead' && body && typeof body === 'object') {
    if (body._unpaid) { body = Object.assign({}, body); delete body._unpaid; }
    else if (/^[0-9a-f-]{36}$/i.test(String(body.lead_event_id || '')) && body.email) await seedPaid(body.lead_event_id, body);
  }
  return rawPost(p, body, headers);
};

function webhookBody(over) {
  return JSON.stringify({
    triggerEvent: 'BOOKING_CREATED',
    payload: Object.assign({
      uid: 'bk-1', eventTypeId: 7785231, startTime: '2027-11-10T10:35:00.000Z', // a Wednesday, ahead (the second email never goes after the call)
      attendees: [{ name: 'Asha Rao', email: 'asha@example.com', timeZone: 'Asia/Kolkata' }],
      videoCallData: { url: 'https://meet.google.com/abc-defg-hij' },
      metadata: { paid: 'yes' } // Fee flow 06: our bookings carry it (one without is flagged as unpaid)
    }, over || {})
  });
}
const sign = (raw, secret) => crypto.createHmac('sha256', secret || 'whsec').update(raw).digest('hex');
// The webhook replies first and does its work after the reply: wait for that work
const lafter = require(path.join(tmp, 'lib', 'after.js'));
// Fee flow 06 (6 Dec, point 3): the paid mark counts only with a paid record. A booking body that carries the mark gets
// our record for it (already linked to that booking, as our server does right after Cal.com accepts), unless a test
// set up its own record or wants none
const WEBHOOK_PAY_ID = '00000000-0000-4000-8000-0000000000aa';
async function seedWebhookPaid(raw) {
  let b; try { b = JSON.parse(raw); } catch (e) { return raw; }
  const p = b && b.payload;
  if (!b || b.triggerEvent !== 'BOOKING_CREATED' || !p || !p.metadata || p.metadata.paid !== 'yes' || p.metadata.lead_event_id) return raw;
  const id = WEBHOOK_PAY_ID.slice(0, 24) + crypto.createHash('sha256').update(String(p.uid)).digest('hex').slice(0, 12);
  const a = (p.attendees || [])[0] || {};
  await seedPaid(id, { name: a.name, email: a.email, whatsapp_number: '+919800000000' });
  await store.update('pay:' + id, { booking: { uid: p.uid, start: p.startTime, at: Date.now() } });
  p.metadata = Object.assign({}, p.metadata, { lead_event_id: id });
  return JSON.stringify(b);
}
function recordWho(raw) {
  try {
    const b = JSON.parse(raw); const p = (b && b.payload) || {};
    if (!p.uid || calWhoPinned.has(p.uid)) return;
    if (b.triggerEvent === 'BOOKING_RESCHEDULED' && p.rescheduledBy) calWho[p.uid] = { moved: p.rescheduledBy };
    if (b.triggerEvent === 'BOOKING_CANCELLED' && p.cancelledBy) calWho[p.uid] = { cancelled: p.cancelledBy };
  } catch (e) {}
}
const sendWebhook = async (raw, secret) => { recordWho(raw); raw = await seedWebhookPaid(raw); const r = await post('/api/cal-webhook', raw, { 'x-cal-signature-256': sign(raw, secret) }); await lafter._idle(); return r; };

function qstashSig(raw) {
  const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
  const now = Math.floor(Date.now() / 1000);
  const data = b64({ alg: 'HS256', typ: 'JWT' }) + '.' + b64({
    iss: 'Upstash', sub: 'https://preview.example.test/api/jobs/run', exp: now + 300, nbf: now - 1, iat: now, jti: 'j',
    body: crypto.createHash('sha256').update(raw).digest('base64url')
  });
  return data + '.' + crypto.createHmac('sha256', 'cur').update(data).digest('base64url');
}
// Runs every published job that has not run yet, like the queue would (in time order, ignoring the wait)
async function runQueue(until) {
  const results = [];
  for (;;) {
    if (until && until()) return results;
    const next = published.filter(p => !p.ran).sort((a, b) => a.notBefore - b.notBefore)[0];
    if (!next) return results;
    next.ran = true;
    const raw = JSON.stringify({ jobId: next.jobId });
    const r = await post('/api/jobs/run', raw, { 'upstash-signature': qstashSig(raw) });
    results.push((await r.json()).result);
  }
}
const reset = () => { store._resetMemory(); fuPlan = null; fuPlanStatus = 200; fuPlanReads = 0; fuSends.length = 0; fuAnswer = null; sent.length = alertsSent.length = published.length = calBookingPosts.length = calCancels.length = 0; calCancelFails = false; calOnCancel = null; for (const k of Object.keys(calMovedTo)) delete calMovedTo[k]; for (const k of Object.keys(threads)) delete threads[k]; for (const k of Object.keys(calStatus)) delete calStatus[k]; for (const k of Object.keys(calEventType)) delete calEventType[k]; rescheduleCalls.length = 0; takenStarts.length = 0; refuseStarts.length = 0; noNewUid = false; for (const k of Object.keys(calStart)) delete calStart[k]; for (const k of Object.keys(calMeta)) delete calMeta[k]; for (const k of Object.keys(calWho)) delete calWho[k]; calDown.clear(); calWhoPinned.clear(); rescheduleTimesOut = false; calNoMeet.clear(); for (const k of Object.keys(calByEmail)) delete calByEmail[k]; gmailFailures = 0; gmailFailStatus = 500; gmailLateReply = false; publishDown = false; metaCalls.length = 0; calMode = 'ok'; slotsMode = 'ok'; calUpcoming.length = 0; calUpcomingDown = false; slotGone = false; phoneSearchDown = false; searchHangs = false; monthSlots = {}; eventNotice = 960; rzpOrders.length = 0; for (const k of Object.keys(rzpPayments)) delete rzpPayments[k]; rzpOrderDown = false; rzpMissingStatus = 400; metaDownFor = 0; metaDownStatus = 503; metaLeadDelay = 0; };

test('8.1: a booking sends the first email at once; the same webhook twice sends one; a wrong secret sends none', async () => {
  reset();
  const raw = webhookBody();
  assert.strictEqual((await sendWebhook(raw, 'wrong')).status, 401);
  assert.strictEqual(sent.length, 0);

  assert.strictEqual((await sendWebhook(raw)).status, 200);
  assert.strictEqual((await sendWebhook(raw)).status, 200);
  const firsts = sent.filter(e => e.to === 'asha@example.com');
  assert.strictEqual(firsts.length, 1);
  const e = firsts[0];
  assert.strictEqual(e.from, 'Shubhang Sethi <shubhang@sahajta.com>');
  assert.strictEqual(e.subject, 'Your Lead Conversion Clarity Call is scheduled for Wed 10 Nov, 4:05 pm IST');
  assert.match(e.text, /Hi Asha, it’s Shubhang/);
  assert.match(e.text, /https:\/\/meet\.google\.com\/abc-defg-hij/);
  assert.ok(!/thank-you|three numbers/.test(e.text), 'no video or numbers line (Shubhang, 28 Dec)');
  assert.match(e.text, /https:\/\/cal\.com\/reschedule\/bk-1/);
  assert.match(e.text, /https:\/\/wa\.me\/919731173205\?text=YES%2C%20confirming%20my%20Lead%20Conversion%20Clarity%20Call%20on%20Wed%2010%20Nov%20at%204%3A05%20pm\.%20Asha/);
  assert.strictEqual((e.html.match(/<b>/g) || []).length, 3);
  // the second email and the 10-minute check were scheduled
  assert.strictEqual(published.length, 2);
});

test('8.1: a cancelled booking and another event send nothing', async () => {
  reset();
  for (const raw of [
    JSON.stringify({ triggerEvent: 'BOOKING_RESCHEDULED', payload: JSON.parse(webhookBody({ eventTypeId: 111 })).payload }),
    JSON.stringify({ triggerEvent: 'BOOKING_CANCELLED', payload: JSON.parse(webhookBody()).payload }),
    webhookBody({ eventTypeId: 111 })
  ]) assert.strictEqual((await sendWebhook(raw)).status, 200);
  assert.strictEqual(sent.length, 0);
});

// ---------- A moved call: one email with the new time ----------
const movedBody = (uid, fromUid, startIso) => JSON.stringify({ triggerEvent: 'BOOKING_RESCHEDULED', payload: Object.assign(JSON.parse(webhookBody({ uid, startTime: startIso })).payload, { rescheduleUid: fromUid }) });
async function atTime(iso, fn) {
  const realNow = Date.now;
  Date.now = () => new Date(iso).getTime();
  try { return await fn(); } finally { Date.now = realNow; }
}
const NEW_START = '2026-11-28T06:00:00.000Z'; // Sat 28 Nov, 11:30 am IST
const NEWER_START = '2026-11-29T08:30:00.000Z'; // Sun 29 Nov, 2:00 pm IST
const movedEmails = () => sent.filter(e => /^Your call is moved to /.test(e.subject));

test('moved: our second email hadn\'t gone, so the moved email replaces it at the second email\'s time', async () => {
  reset();
  calStart['bk-m2'] = NEW_START;
  await atTime('2026-11-25T04:30:00.000Z', () => sendWebhook(webhookBody({ uid: 'bk-m1', startTime: '2026-11-27T06:00:00.000Z' }))); // booked 10 am IST
  const secondDue = new Date('2026-11-25T09:30:00.000Z').getTime(); // 5 hours later
  await atTime('2026-11-25T06:00:00.000Z', () => sendWebhook(movedBody('bk-m2', 'bk-m1', NEW_START)));
  assert.strictEqual(movedEmails().length, 0, 'not sent at once');
  assert.strictEqual(published.filter(p => p.notBefore * 1000 === secondDue).length, 2, 'the second email and the moved email, both at the second email\'s time');
  await atTime('2026-11-25T09:30:00.000Z', () => runQueue());
  assert.strictEqual(sent.length, 2, 'the booking email and the moved email: the lead gets one, not two');
  const e = movedEmails()[0];
  assert.strictEqual(e.subject, 'Your call is moved to Sat 28 Nov at 11:30 am IST');
  assert.match(e.text, /^Hi Asha,\n\nShubhang here\. Your call is now rescheduled to Saturday, 28 November, at 11:30 am IST\. I’ll be on the call with you myself\. Looking forward to it\.\n\nHere’s the Google Meet link: https:\/\/meet\.google\.com\/live-link\n\nIf you have any questions before then, just reply here\.\n\nSee you then,\nShubhang$/);
  assert.ok(!e.inReplyTo, 'its own email, with its own subject');
});

test('moved: our second email already went, so the moved email goes right after the move; each move sends one', async () => {
  reset();
  calStart['bk-n1'] = '2026-11-27T06:00:00.000Z'; calStart['bk-n2'] = NEW_START; calStart['bk-n3'] = NEWER_START;
  await atTime('2026-11-25T04:30:00.000Z', () => sendWebhook(webhookBody({ uid: 'bk-n1', startTime: '2026-11-27T06:00:00.000Z' })));
  await atTime('2026-11-25T09:30:00.000Z', () => runQueue());
  assert.strictEqual(sent.length, 2, 'booking email and second email');
  await atTime('2026-11-25T12:00:00.000Z', () => sendWebhook(movedBody('bk-n2', 'bk-n1', NEW_START))); // 5:30 pm IST
  assert.strictEqual(movedEmails().length, 1);
  await atTime('2026-11-25T12:00:00.000Z', () => sendWebhook(movedBody('bk-n2', 'bk-n1', NEW_START))); // the same webhook again
  assert.strictEqual(movedEmails().length, 1, 'the same move twice: one email');
  await atTime('2026-11-25T13:00:00.000Z', () => sendWebhook(movedBody('bk-n3', 'bk-n2', NEWER_START)));
  assert.strictEqual(movedEmails().length, 2, 'moved again: one new email');
  assert.strictEqual(movedEmails()[1].subject, 'Your call is moved to Sun 29 Nov at 2:00 pm IST');
  await atTime('2026-11-25T13:30:00.000Z', () => runQueue());
  assert.strictEqual(movedEmails().length, 2);
});

test('moved: a move at night (9 pm to 8 am in the lead\'s zone) waits until 8 am', async () => {
  reset();
  calStart['bk-o2'] = NEW_START;
  await atTime('2026-11-25T17:00:00.000Z', () => sendWebhook(movedBody('bk-o2', 'bk-unknown', NEW_START))); // 10:30 pm IST
  assert.strictEqual(movedEmails().length, 0);
  assert.ok(published.some(p => p.notBefore * 1000 === new Date('2026-11-26T02:30:00.000Z').getTime()), 'due 8 am IST');
  await atTime('2026-11-26T02:30:00.000Z', () => runQueue());
  assert.strictEqual(movedEmails().length, 1);
});

test('moved twice before the waiting moved email went: one email, with the latest time', async () => {
  reset();
  calStart['bk-p2'] = NEW_START; calStart['bk-p3'] = NEWER_START;
  await atTime('2026-11-25T04:30:00.000Z', () => sendWebhook(webhookBody({ uid: 'bk-p1', startTime: '2026-11-27T06:00:00.000Z' })));
  await atTime('2026-11-25T06:00:00.000Z', () => sendWebhook(movedBody('bk-p2', 'bk-p1', NEW_START)));
  await atTime('2026-11-25T07:00:00.000Z', () => sendWebhook(movedBody('bk-p3', 'bk-p2', NEWER_START)));
  assert.strictEqual(movedEmails().length, 0, 'both wait for the second email\'s time');
  await atTime('2026-11-25T09:30:00.000Z', () => runQueue());
  assert.strictEqual(sent.length, 2);
  assert.strictEqual(movedEmails()[0].subject, 'Your call is moved to Sun 29 Nov at 2:00 pm IST');
});

test('moved: a moved call that was then cancelled sends nothing', async () => {
  reset();
  calStart['bk-q2'] = NEW_START;
  await atTime('2026-11-25T17:00:00.000Z', () => sendWebhook(movedBody('bk-q2', 'bk-q1', NEW_START)));
  calStatus['bk-q2'] = 'cancelled';
  await atTime('2026-11-26T02:30:00.000Z', () => runQueue());
  assert.strictEqual(movedEmails().length, 0);
});

// ---------- Moved-call review fixes (21 Nov) ----------
const toAsha = () => sent.filter(e => e.to === 'asha@example.com');
const movedBodyWith = (uid, fromUid, startIso, edit) => { const b = JSON.parse(movedBody(uid, fromUid, startIso)); edit(b.payload); return JSON.stringify(b); };
const lwebhookMod = require(path.join(tmp, 'lib', 'webhook.js'));

test('moved fix 1: Gmail sends the moved email but answers too late: never sent again, one "may not have gone" alert', async () => {
  reset();
  calStart['bk-s2'] = NEW_START;
  gmailLateReply = true;
  await atTime('2026-11-25T12:00:00.000Z', () => sendWebhook(movedBody('bk-s2', 'bk-s1', NEW_START))); // 5:30 pm IST: goes now
  await atTime('2026-11-25T12:05:00.000Z', () => runQueue()); // the retries and the 10-minute check
  assert.strictEqual(movedEmails().length, 1, 'only once');
  assert.deepStrictEqual(alertsSent.map(x => x.subject), ['Moved-call email may not have gone']);
  assert.match(alertsSent[0].text, /^Moved-call email may not have gone: Asha Rao, Sat 28 Nov at 11:30 am \(the new time\)\. .*Check Sent in Gmail; if it isn't there, send it by hand\.$/);
});

test('moved fix 1: a Gmail 503 is never resent (one "may not have gone" alert); a clear 4xx refusal is retried and sent once', async () => {
  reset();
  calStart['bk-s4'] = NEW_START;
  gmailFailures = 1; gmailFailStatus = 503;
  await atTime('2026-11-25T12:00:00.000Z', () => sendWebhook(movedBody('bk-s4', 'bk-s3', NEW_START)));
  await atTime('2026-11-25T12:05:00.000Z', () => runQueue());
  assert.strictEqual(movedEmails().length, 0);
  assert.deepStrictEqual(alertsSent.map(x => x.subject), ['Moved-call email may not have gone']);

  reset();
  calStart['bk-s6'] = NEW_START;
  gmailFailures = 1; gmailFailStatus = 429;
  await atTime('2026-11-25T12:00:00.000Z', () => sendWebhook(movedBody('bk-s6', 'bk-s5', NEW_START)));
  await atTime('2026-11-25T12:05:00.000Z', () => runQueue());
  assert.strictEqual(movedEmails().length, 1, 'sent on the retry, once');
  assert.strictEqual(alertsSent.length, 0);
});

test('moved fix 2: a call moved to before the email\'s planned time gets its email right away (by day and at night)', async () => {
  reset();
  const EARLY = '2026-11-25T08:00:00.000Z'; // 1:30 pm IST, before the second email's 3 pm
  calStart['bk-e2'] = EARLY;
  await atTime('2026-11-25T04:30:00.000Z', () => sendWebhook(webhookBody({ uid: 'bk-e1', startTime: '2026-11-27T06:00:00.000Z' })));
  await atTime('2026-11-25T06:00:00.000Z', () => sendWebhook(movedBody('bk-e2', 'bk-e1', EARLY)));
  assert.strictEqual(movedEmails().length, 1, 'sent at once');
  assert.strictEqual(movedEmails()[0].subject, 'Your call is moved to Wed 25 Nov at 1:30 pm IST');
  await atTime('2026-11-25T09:30:00.000Z', () => runQueue());
  assert.strictEqual(toAsha().length, 2, 'the booking email and the moved email, no second email');

  reset();
  const DAWN = '2026-11-26T01:30:00.000Z'; // 7 am IST, before the 8 am hold
  calStart['bk-e4'] = DAWN;
  await atTime('2026-11-25T17:00:00.000Z', () => sendWebhook(movedBody('bk-e4', 'bk-e3', DAWN))); // 10:30 pm IST
  assert.strictEqual(movedEmails().length, 1, 'not held to 8 am: the call is at 7 am');
});

test('moved fix 2: a waiting moved email whose call already started is not sent, and Shubhang is told', async () => {
  reset();
  calStart['bk-t2'] = NEW_START;
  await atTime('2026-11-25T17:00:00.000Z', () => sendWebhook(movedBody('bk-t2', 'bk-t1', NEW_START))); // waits for 8 am
  await atTime('2026-11-28T07:00:00.000Z', () => runQueue()); // the queue only ran after the call
  assert.strictEqual(movedEmails().length, 0);
  assert.deepStrictEqual(alertsSent.map(x => x.subject), ['Moved-call email not sent']);
  assert.match(alertsSent[0].text, /The call came before the email's planned time, so it was not sent\./);
});

test('moved fix 3: the booking email still retrying when the call is moved stops; the moved email is the one the lead gets', async () => {
  reset();
  calStart['bk-f2'] = NEW_START;
  gmailFailures = 1; // the booking email's first try fails (a retry is queued)
  await atTime('2026-11-25T04:30:00.000Z', () => sendWebhook(webhookBody({ uid: 'bk-f1', startTime: '2026-11-27T06:00:00.000Z' })));
  await atTime('2026-11-25T04:31:00.000Z', () => sendWebhook(movedBody('bk-f2', 'bk-f1', NEW_START)));
  await atTime('2026-11-25T04:32:00.000Z', () => runQueue());
  assert.deepStrictEqual(toAsha().map(e => e.subject), ['Your call is moved to Sat 28 Nov at 11:30 am IST']);
  assert.strictEqual(alertsSent.length, 0);
});

test('moved fix 3: a booking email retry checks Cal.com: cancelled or at another time, it stops; Cal.com down, it still goes', async () => {
  for (const scenario of ['cancelled', 'time-changed', 'cal-down']) {
    reset();
    gmailFailures = 1;
    await sendWebhook(webhookBody({ uid: 'bk-g-' + scenario }));
    if (scenario === 'cancelled') calStatus['bk-g-cancelled'] = 'cancelled';
    if (scenario === 'time-changed') calStart['bk-g-time-changed'] = '2026-11-12T10:35:00.000Z';
    const realFetchMock = global.fetch;
    if (scenario === 'cal-down') global.fetch = async (url, opts) => (/api\.cal\.com\/v2\/bookings\/bk-g/.test(String(url)) ? json({ error: 'down' }, 500) : realFetchMock(url, opts));
    try { await runQueue(() => toAsha().length > 0); } finally { global.fetch = realFetchMock; } // Cal.com is down only for the retry
    const firsts = toAsha().filter(e => /is scheduled for/.test(e.subject));
    assert.strictEqual(firsts.length, scenario === 'cal-down' ? 1 : 0, scenario);
    assert.strictEqual(alertsSent.length, 0, scenario + ': no alert');
  }
});

test('moved fix 4: a bad time zone falls back to India time', async () => {
  reset();
  calStart['bk-z2'] = NEW_START;
  await atTime('2026-11-25T06:00:00.000Z', () => sendWebhook(movedBodyWith('bk-z2', 'bk-z1', NEW_START, p => { p.attendees[0].timeZone = 'Not/AZone'; })));
  assert.deepStrictEqual(movedEmails().map(e => e.subject), ['Your call is moved to Sat 28 Nov at 11:30 am IST']);
  assert.strictEqual((await store.get('booking:bk-z2')).tz, 'Asia/Kolkata');
  reset();
  await sendWebhook(webhookBody({ uid: 'bk-z3', attendees: [{ name: 'Asha Rao', email: 'asha@example.com', timeZone: 'Not/AZone' }] }));
  assert.strictEqual((await store.get('booking:bk-z3')).tz, 'Asia/Kolkata', 'the booking webhook too');
  assert.match(toAsha()[0].subject, /4:05 pm IST$/);
});

test('moved fix 4: the move can\'t be recorded: Shubhang is alerted with the new time', async () => {
  reset();
  const realSet = store.set;
  store.set = async (key, obj, opts) => { if (key === 'booking:bk-h2') throw new Error('store down'); return realSet(key, obj, opts); };
  try {
    const r = await atTime('2026-11-25T06:00:00.000Z', () => sendWebhook(movedBody('bk-h2', 'bk-h1', NEW_START)));
    assert.strictEqual(r.status, 200);
  } finally { store.set = realSet; }
  assert.strictEqual(movedEmails().length, 0);
  assert.deepStrictEqual(alertsSent.map(x => x.subject), ['Moved-call email not queued']);
  assert.match(alertsSent[0].text, /^Moved-call email not queued: Asha Rao, now Sat 28 Nov at 11:30 am IST\. The move couldn't be recorded \(store down\), so no email with the new time will go\. Send it by hand\.$/);
});

test('moved fix 4: Cal.com sends the move again and the first try never queued the email: queued now, still sent once', async () => {
  reset();
  calStart['bk-r2'] = NEW_START;
  const raw = movedBody('bk-r2', 'bk-r1', NEW_START);
  const first = await atTime('2026-11-25T06:00:00.000Z', () => lwebhookMod.accept(JSON.parse(raw))); // recorded, then the function stopped
  assert.strictEqual(first.result, 'accepted:moved');
  assert.strictEqual(movedEmails().length, 0);
  await atTime('2026-11-25T06:10:00.000Z', () => sendWebhook(raw));
  assert.strictEqual(movedEmails().length, 1, 'queued (and sent) on the repeat');
  await atTime('2026-11-25T06:20:00.000Z', () => sendWebhook(raw));
  await atTime('2026-11-25T06:30:00.000Z', () => runQueue());
  assert.strictEqual(movedEmails().length, 1, 'never twice');
});

test('moved fix 5: no Meet link on the moved booking: the email says it\'s in the invite, and Shubhang is alerted', async () => {
  reset();
  calStart['bk-k2'] = NEW_START; calNoMeet.add('bk-k2');
  await atTime('2026-11-25T06:00:00.000Z', () => sendWebhook(movedBodyWith('bk-k2', 'bk-k1', NEW_START, p => { delete p.videoCallData; })));
  assert.strictEqual(movedEmails().length, 1);
  assert.match(movedEmails()[0].text, /The Google Meet link is in your calendar invite\./);
  await new Promise(r => setTimeout(r, 50)); // the alert is sent alongside, not waited for
  assert.deepStrictEqual(alertsSent.map(x => x.subject), ['Meet link missing: Asha Rao']);
});

test('8.2: the second email goes under the first, in the same thread, with Re:', async () => {
  reset();
  await sendWebhook(webhookBody());
  const results = await runQueue();
  // 10-minute checks (nothing to alert), the late bounce checks at 4 h and 24 h after each email, and the second email
  assert.deepStrictEqual(results.sort(), ['ok', 'ok', 'ok', 'ok', 'ok', 'ok', 'sent']);
  assert.strictEqual(sent.length, 2);
  const [first, second] = sent;
  assert.strictEqual(second.subject, 'Re: ' + first.subject);
  assert.strictEqual(second.threadId, first.threadId);
  assert.strictEqual(second.inReplyTo, `<${first.id}@mail.gmail.com>`);
  assert.match(second.text, /Shubhang here\. I’ll be on the call with you myself, on Wednesday, 10 November, at 4:05 pm IST/);
  assert.match(second.text, /https:\/\/meet\.google\.com\/live-link/);
});

test('8.2: no second email when the booking was cancelled or moved, or someone replied in the thread', async () => {
  for (const scenario of ['cancelled', 'time-changed', 'replied']) {
    reset();
    await sendWebhook(webhookBody({ uid: 'bk-' + scenario }));
    if (scenario === 'cancelled') calStatus['bk-cancelled'] = 'cancelled';
    else if (scenario === 'time-changed') calStart['bk-time-changed'] = '2026-11-12T10:35:00.000Z'; // still booked, but at another time
    else threads[sent[0].threadId].push('lead-reply');
    await runQueue();
    assert.strictEqual(sent.length, 1, scenario + ': only the first email went');
  }
});

test('8.2: a second email due at night is held until 8 am in the lead\'s zone', async () => {
  reset();
  const realNow = Date.now;
  // Booked at 4:00 pm IST for 6 pm the next day: 5 hours later is 9:00 pm, so the second email waits until 8 am
  Date.now = () => new Date('2026-11-11T10:30:00.000Z').getTime();
  try { await sendWebhook(webhookBody({ uid: 'bk-night', startTime: '2026-11-12T12:30:00.000Z' })); } finally { Date.now = realNow; }
  const secondJob = published.find(p => p.notBefore * 1000 === new Date('2026-11-12T02:30:00.000Z').getTime());
  assert.ok(secondJob, 'second email is due at 8:00 am IST the next day');
});

test('8.2: the queue fails after the booking email went: Shubhang is alerted to send the second email by hand', async () => {
  reset();
  publishDown = true; // the queue refuses new jobs, so the 5-hour email can't be queued
  await sendWebhook(webhookBody({ uid: 'bk-noqueue' }));
  publishDown = false;
  assert.strictEqual(sent.filter(e => e.to === 'asha@example.com').length, 1, 'the booking email went');
  const a = alertsSent.filter(x => /Second email not scheduled/.test(x.subject));
  assert.strictEqual(a.length, 1, 'one alert');
  assert.match(a[0].text, /^Second email not scheduled: Asha Rao, Wed 10 Nov at 4:05 pm\. .*Send it by hand around .* IST, as a reply under the first\.$/);
});

test('26 Nov same-day call (5 h notice): booked 10 am for 3:30 pm -> "See you today" and no numbers line; the second email due at 2 pm; run when the call is under an hour away it stops, nothing goes after the call', async () => {
  reset();
  const start = '2026-12-02T10:00:00.000Z'; // Wed 2 Dec, 3:30 pm IST
  calStart['bk-sd'] = start;
  await atTime('2026-12-02T04:30:00.000Z', () => sendWebhook(webhookBody({ uid: 'bk-sd', startTime: start }))); // 10 am IST
  const first = sent.filter(e => e.to === 'asha@example.com');
  assert.strictEqual(first.length, 1);
  assert.match(first[0].text, /\nSee you today,\nShubhang$/);
  assert.ok(!/ad spend/.test(first[0].text));
  const rec = await store.get('booking:bk-sd');
  assert.strictEqual(rec.second.dueAt, new Date('2026-12-02T08:30:00.000Z').getTime(), 'call - 90 min: 2 pm IST, earlier than 10 am + 5 h');
  // The queue runs it late, 40 minutes before the call: stopped, nothing sent
  assert.strictEqual(await atTime('2026-12-02T09:20:00.000Z', () => tasks.runTask('second', 'bk-sd', 1)), 'stopped:call-passed');
  // After the call too
  reset();
  calStart['bk-sd2'] = start;
  await atTime('2026-12-02T04:30:00.000Z', () => sendWebhook(webhookBody({ uid: 'bk-sd2', startTime: start })));
  assert.strictEqual(await atTime('2026-12-02T11:00:00.000Z', () => tasks.runTask('second', 'bk-sd2', 1)), 'stopped:call-passed');
  assert.strictEqual(sent.filter(e => /^Re: /.test(e.subject)).length, 0, 'no second email after the call');
});

test('26 Nov call under 2 hours away: no second email is queued at all (the booking email has the Meet link)', async () => {
  reset();
  const start = '2026-12-02T06:10:00.000Z'; // 11:40 am IST, booked 10 am
  await atTime('2026-12-02T04:30:00.000Z', () => sendWebhook(webhookBody({ uid: 'bk-close', startTime: start })));
  const rec = await store.get('booking:bk-close');
  assert.deepStrictEqual(rec.second, { skipped: 'call-soon' });
  assert.strictEqual(published.length, 1, 'only the 10-minute check');
});

test('8.1: a failing Gmail is tried 3 times, then Shubhang is alerted both ways, and no second email goes', async () => {
  reset();
  gmailFailures = 99;
  await sendWebhook(webhookBody({ uid: 'bk-fail' }));
  await runQueue();
  gmailFailures = 0;
  assert.strictEqual(sent.filter(e => e.to === 'asha@example.com').length, 0);
  assert.strictEqual(alertsSent.length, 1, 'backup alert through the transactional service');
  assert.strictEqual(alertsSent[0].to[0], 'backup@example.test');
  assert.match(alertsSent[0].text, /^Booking email not sent: Asha Rao, Wed 10 Nov at 4:05 pm\. Send it by hand now\. Then send the second one at \w{3} \d{1,2} \w{3}, \d{1,2}:\d{2} (am|pm) IST, as a reply under the first\.$/);
});

const Q1_FIT = 'We run paid ads but leads go cold because follow-up is slow';
const Q1_OTHER = 'We are still planning or exploring';
const Q2_FIT = 'As soon as possible';
const lead = (over) => Object.assign({
  lead_event_id: crypto.randomUUID(), name: 'Rohan Mehta', company: 'Skyline Homes', email: 'rohan@example.com',
  whatsapp_number: '9876543210', q1_situation: Q1_FIT, q2_urgency: Q2_FIT, timezone: 'Asia/Kolkata',
  hp_note: '', form_ms: 9000, fbp: 'fb.1.111', fbc: 'fb.1.222.TEST123', page_url: 'https://preview.example.test/?utm_source=fb'
}, over || {});
// tomorrow (India time), so the booking time is always in the future and inside the 8 days
const day = (plus) => new Date(Date.now() + 5.5 * 3600 * 1000 + 86400000 * (plus || 1)).toISOString().slice(0, 10);

test('part 7: possible bots (trap filled, sent too fast) and a made-up id send no email', async () => {
  reset();
  const trapped = lead({ hp_note: 'http://spam', _unpaid: true });
  const fast = lead({ form_ms: 300, _unpaid: true });
  await post('/api/lead', trapped); await post('/api/lead', fast);
  for (const id of [trapped.lead_event_id, fast.lead_event_id, 'made_up_event_id_123']) {
    const r = await (await post('/api/lead-signal', { kind: 'didnt_book', lead_event_id: id })).json();
    assert.ok(['no-record', 'skipped:unpaid'].includes(r.result), r.result);
  }
  assert.strictEqual(sent.length, 0);
});

test('part 7: ad-source keys are not saved while NEW_TRACKING is off, and are saved when it is on', async () => {
  reset();
  process.env.NEW_TRACKING = 'off';
  const a = lead();
  await post('/api/lead', a);
  assert.strictEqual((await store.get('lead:' + a.lead_event_id)).lead.fbp, undefined);
  process.env.NEW_TRACKING = 'on';
  try {
    const b = lead();
    await post('/api/lead', b);
    const kept = (await store.get('lead:' + b.lead_event_id)).lead;
    assert.strictEqual(kept.fbp, 'fb.1.111');
    assert.strictEqual(kept.fbc, 'fb.1.222.TEST123');
  } finally { delete process.env.NEW_TRACKING; }
});

test('part 7: another website\'s Origin is refused', async () => {
  const r = await post('/api/lead', lead(), { Origin: 'https://evil.example' });
  assert.strictEqual(r.status, 403);
});

const runQueueUntil = (cond) => runQueue(cond);

test('8.3: someone who books through the form (same visit) gets no nudge and no alert', async () => {
  reset();
  const body = lead({ email: 'neha@example.com', name: 'Neha Iyer' });
  await post('/api/lead', body);
  await post('/api/lead-signal', { kind: 'didnt_book', lead_event_id: body.lead_event_id });
  // they come back and book through the form, carrying this visit's lead_event_id
  const booked = await (await post('/api/submit-lead', {
    name: 'Neha Iyer', company: 'Skyline Homes', email: 'neha@example.com', whatsapp_number: '9876543210',
    q1_situation: Q1_FIT, q2_urgency: Q2_FIT, hp_note: '', form_ms: 9000, slotDate: day(), slotTime: '11:00 AM', bookedSlot: 'x', timezone: 'Asia/Kolkata', lead_event_id: body.lead_event_id
  })).json();
  assert.strictEqual(booked.success, true);
  await runQueue();
  assert.strictEqual(sent.filter(e => e.to === 'neha@example.com' && !['One small step before our call', 'Your details are still missing'].includes(e.subject)).length, 0, 'no nudge (the step-3 emails are their own thing)');
  assert.strictEqual(alertsSent.length, 0);
});

test('8.3: no times shown emails Shubhang with the WhatsApp line and starts no nudges', async () => {
  reset();
  const body = lead({ email: 'zed@example.com', name: 'Zed Khan' });
  await post('/api/lead', body);
  const r = await (await post('/api/lead-signal', { kind: 'no_times', lead_event_id: body.lead_event_id })).json();
  assert.strictEqual(r.result, 'sent');
  assert.strictEqual(sent[0].subject, 'No times shown: Zed Khan');
  assert.ok(sent[0].text.endsWith('No nudge emails for them: WhatsApp them yourself.'));
  const kinds = await Promise.all(published.map(async p => ((await store.get('job:' + p.jobId)) || {}).kind));
  assert.ok(!kinds.includes('task'), 'no nudge jobs (only the unpaid check, which stops at send time for a paid visit)');
});

test('jobs: a call that is not from the queue is refused', async () => {
  const r = await post('/api/jobs/run', { jobId: 'x' });
  assert.strictEqual(r.status, 401);
});

// ======================================================================================
// Backend and Tracking Brief
// ======================================================================================
const waitFor = async (cond, ms) => { const end = Date.now() + (ms || 3000); while (Date.now() < end) { if (cond()) return true; await new Promise(r => setTimeout(r, 25)); } return cond(); };
const bookingBody = (over) => Object.assign({
  name: 'Rohan Mehta', company: 'Skyline Homes', email: 'rohan@example.com', whatsapp_number: '9876543210',
  q1_situation: Q1_FIT, q2_urgency: Q2_FIT, slotDate: day(), slotTime: '11:00 AM', bookedSlot: 'x', timezone: 'Asia/Kolkata',
  lead_event_id: crypto.randomUUID(), schedule_event_id: crypto.randomUUID(), hp_note: '', form_ms: 9000,
  fbp: 'fb.1.111', page_url: 'https://preview.example.test/',
  sv_attrib: { utm_source: 'fb', utm_medium: 'paid_social', utm_campaign: 'test', utm_content: 'ad1', utm_term: 'set1', fbclid: 'TEST123', angle: 'speed',
    landing_url: 'https://preview.example.test/?utm_source=fb', referrer: 'https://l.facebook.com/', first_seen: '2026-11-05T10:00:00.000Z' },
  consent_at: '2026-11-05T10:01:00.000Z'
}, over || {});

test('5.3 Lead: the server sends it to Meta with the shared ID, hashed identity, no value, token in the body, test code on top', async () => {
  reset();
  const b = lead({ lead_event_id: crypto.randomUUID(), name: 'Rohan  Mehta-Rao', email: ' Rohan@Example.com ' });
  const r = await (await post('/api/lead', b)).json();
  assert.deepStrictEqual(r, { ok: true, test: true });
  assert.ok(await waitFor(() => metaCalls.length === 1));
  const { url, body, event } = metaCalls[0];
  assert.strictEqual(url, 'https://graph.facebook.com/v26.0/555000111/events');
  assert.ok(!url.includes('access_token') && !url.includes('sandbox_tok'), 'the token is never in the address');
  assert.strictEqual(body.access_token, 'sandbox_tok');
  assert.strictEqual(body.test_event_code, 'TEST999');          // top level, next to data
  assert.strictEqual(event.event_name, 'Lead');
  assert.strictEqual(event.event_id, b.lead_event_id);
  assert.strictEqual(event.action_source, 'website');
  assert.ok(Math.abs(event.event_time - Math.floor(Date.now() / 1000)) < 5, 'the server clock, in seconds');
  assert.strictEqual(event.custom_data.content_name, 'Step 1: details'); // Fee flow 08
  assert.ok(!('value' in event.custom_data) && !('currency' in event.custom_data));
  const sha = (v) => crypto.createHash('sha256').update(v).digest('hex');
  assert.deepStrictEqual(event.user_data.em, [sha('rohan@example.com')]);
  assert.deepStrictEqual(event.user_data.external_id, [sha('rohan@example.com')]);
  assert.deepStrictEqual(event.user_data.ph, [sha('919876543210')]);
  assert.deepStrictEqual(event.user_data.fn, [sha('rohan')]);
  assert.deepStrictEqual(event.user_data.ln, [sha('mehtarao')]);   // lowercased, no punctuation
  assert.deepStrictEqual(event.user_data.country, [sha('in')]);
  assert.strictEqual(event.user_data.fbp, 'fb.1.111');
  assert.strictEqual(event.user_data.fbc, 'fb.1.222.TEST123');
  assert.ok(event.user_data.client_ip_address && event.user_data.client_user_agent, 'IP and user agent are sent, not hashed');
  assert.ok(!JSON.stringify(body).includes(Q1_FIT), 'the answers are never sent');
  // the same ID again (after Back) is sent again with the same ID, so Meta counts it once
  await post('/api/lead', Object.assign({}, b, { company: 'Changed Co' }));
  assert.ok(await waitFor(() => metaCalls.length === 2));
  assert.strictEqual(metaCalls[1].event.event_id, b.lead_event_id);
});

test('5.3 fbc: built from fbclid when there is no cookie, exactly as received', async () => {
  reset();
  const b = lead({ fbc: '', sv_attrib: { fbclid: 'AbC_Case', first_seen: '2026-11-05T10:00:00.000Z' } });
  await post('/api/lead', b);
  assert.ok(await waitFor(() => metaCalls.length === 1));
  assert.strictEqual(metaCalls[0].event.user_data.fbc, `fb.1.${Date.parse('2026-11-05T10:00:00.000Z')}.AbC_Case`);
});

test('7.1 /api/lead: the server checks every input, not only the form', async () => {
  reset();
  const bad = [
    lead({ email: 'not-an-email' }), lead({ whatsapp_number: '987654321' }), lead({ whatsapp_number: '5876543210' }),
    lead({ whatsapp_number: '+12345' }), lead({ name: 'A' }), lead({ name: 'x'.repeat(81) }),
    lead({ company: 'c'.repeat(101) }), lead({ lead_event_id: 'not-a-uuid' })
  ];
  for (const b of bad) {
    const r = await post('/api/lead', b);
    assert.strictEqual(r.status, 400);
    assert.deepStrictEqual(await r.json(), { ok: false, code: 'invalid' });
  }
  // an international number is fine; Fee flow 05: step 1 has no company or questions (they are optional here)
  assert.strictEqual((await post('/api/lead', lead({ whatsapp_number: '+971501234567' }))).status, 200);
  assert.strictEqual((await post('/api/lead', lead({ company: '', q1_situation: '', q2_urgency: '' }))).status, 200);
  assert.strictEqual((await post('/api/lead', lead({ q1_situation: 'Something made up' }))).status, 200, 'an unknown answer is dropped, not refused');
  assert.strictEqual(metaCalls.length <= 3, true, 'a Lead for each accepted one only');
});

test('7.2 (Fee flow 05 point 11, 4 Dec): a trap or a form sent in under 1.5 seconds (autofill) is still saved, marked "possible bot"; no Meta Lead for it', async () => {
  reset();
  for (const over of [{ hp_note: 'x' }, { form_ms: 1499 }, { form_ms: 0 }]) {
    const b = lead(over);
    assert.strictEqual((await (await post('/api/lead', b)).json()).ok, true);
    assert.ok(await store.get('lead:' + b.lead_event_id), 'the lead is kept');
  }
  await new Promise(r => setTimeout(r, 100));
  assert.strictEqual(metaCalls.filter(c => c.event.event_name === 'Lead').length, 0, 'no Meta Lead');
});

test('a fast real buyer (autofill, 1.5 to 3 seconds) is not a "possible bot": the page no longer waits for the email check before it sends; the page has the same limit', async () => {
  reset();
  for (const form_ms of [1500, 2500]) {
    const b = lead({ form_ms });
    await post('/api/lead', b);
    await lafter._idle();
    assert.strictEqual((await store.get('lead:' + b.lead_event_id)).possibleBot, false, String(form_ms));
    assert.strictEqual(eventsOf('Lead', b.lead_event_id), 1, String(form_ms));
  }
  assert.match(fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'app.js'), 'utf8'), /leadBody\.form_ms < 1500;/);
});

test('5.3 store refuses the write: an error reply so the browser retries, and Shubhang gets the person\'s details', async () => {
  reset();
  const realSet = store.set;
  store.set = async (k, ...rest) => { if (String(k).startsWith('lead:')) throw new Error('store down'); return realSet(k, ...rest); };
  try {
    const b = lead({ name: 'Store Test', email: 'storetest@example.com' });
    const r = await post('/api/lead', b);
    assert.strictEqual(r.status, 503);
    assert.deepStrictEqual(await r.json(), { ok: false, code: 'store' });
    assert.ok(await waitFor(() => sent.some(e => e.subject === 'A lead could not be saved')));
    const mail = sent.find(e => e.subject === 'A lead could not be saved');
    assert.strictEqual(mail.to, 'alerts@example.test');
    assert.match(mail.text, /Name: Store Test[\s\S]*Email: storetest@example\.com/);
  } finally { store.set = realSet; }
});

test('5.3 + Fee flow 08 Schedule: from the server with the shared ID and content_name "Clarity Call booked"; no QualifiedBooking', async () => {
  reset();
  const b = bookingBody({ email: 'q1@example.com' });
  const r = await (await post('/api/submit-lead', b)).json();
  assert.strictEqual(r.success, true);
  assert.strictEqual(r.test, true);
  assert.ok(await waitFor(() => metaCalls.length === 1));
  await new Promise(r => setTimeout(r, 100));
  assert.strictEqual(metaCalls.length, 1, 'Schedule only');
  const schedule = metaCalls[0].event;
  assert.strictEqual(schedule.event_name, 'Schedule');
  assert.strictEqual(schedule.event_id, b.schedule_event_id);
  assert.strictEqual(schedule.custom_data.content_name, 'Clarity Call booked');
  assert.ok(!('value' in schedule.custom_data));
  assert.strictEqual(calBookingPosts[0].metadata.test, 'yes');
});

test('6.2 booking metadata: the source keys are saved (never in the notes) while NEW_TRACKING is on', async () => {
  reset();
  const b = bookingBody({ email: 'src@example.com', fbc: '' });
  await post('/api/submit-lead', b);
  const md = calBookingPosts[0].metadata;
  assert.strictEqual(md.utm_source, 'fb');
  assert.strictEqual(md.utm_campaign, 'test');
  assert.strictEqual(md.angle, 'speed');
  assert.strictEqual(md.fbclid, 'TEST123');
  assert.strictEqual(md.fbc, `fb.1.${Date.parse('2026-11-05T10:00:00.000Z')}.TEST123`);
  assert.strictEqual(md.fbp, 'fb.1.111');
  assert.strictEqual(md.landing_url, 'https://preview.example.test/?utm_source=fb');
  assert.strictEqual(md.referrer, 'https://l.facebook.com/');
  assert.strictEqual(md.first_seen, '2026-11-05T10:00:00.000Z');
  assert.strictEqual(md.lead_event_id, b.lead_event_id);
  assert.strictEqual(md.schedule_event_id, b.schedule_event_id);
  assert.strictEqual(md.consent_at, '2026-11-05T10:01:00.000Z');
  assert.ok(md.client_user_agent && md.client_ip);
  const notes = calBookingPosts[0].bookingFieldsResponses.notes;
  assert.ok(!/TEST123|utm_|fbp|fbc|schedule_event_id/.test(notes), 'none of it in the notes the lead sees');
  Object.entries(md).forEach(([k, v]) => { assert.ok(k.length <= 40 && String(v).length <= 500); });
});

test('6.2 + 12 NEW_TRACKING off: the booking holds only test and qualified, and nothing real goes to the live Pixel', async () => {
  reset();
  process.env.NEW_TRACKING = 'off';
  try {
    await post('/api/submit-lead', bookingBody({ email: 'off@example.com' }));
    assert.deepStrictEqual(Object.keys(calBookingPosts[0].metadata).sort(), ['booking_code', 'lead_event_id', 'paid', 'test'], 'booking_code (Pranamya\'s WhatsApp flow), paid and lead_event_id (Fee flow 06) are always saved');
  } finally { delete process.env.NEW_TRACKING; }
});

test('7.1 /api/submit-lead: a past time, and a time more than 8 days ahead are refused by the server', async () => {
  reset();
  for (const over of [{ slotDate: day(-2) }, { slotDate: day(9) }, { slotTime: 'soon' }]) {
    const r = await post('/api/submit-lead', bookingBody(over));
    assert.strictEqual(r.status, 400, JSON.stringify(over));
    assert.strictEqual((await r.json()).code, 'invalid');
  }
  assert.strictEqual(calBookingPosts.length, 0);
});

test('Fee flow 06.5: no booking without a paid, unused payment; the name, email and number come from the payment, never the request', async () => {
  reset();
  // never paid
  const r = await post('/api/submit-lead', bookingBody({ _unpaid: true }));
  assert.strictEqual(r.status, 402);
  assert.strictEqual((await r.json()).code, 'not-paid');
  // an order that was never paid
  const id = crypto.randomUUID();
  await store.set('pay:' + id, { leadEventId: id, status: 'created', orderId: 'order_x', name: 'Rohan Mehta', email: 'rohan@example.com', phone: '9876543210' }, { ttl: 600 });
  assert.strictEqual((await post('/api/submit-lead', bookingBody({ lead_event_id: id }))).status, 402);
  // a made-up id, no id, a made-up "Pick your time" code
  assert.strictEqual((await post('/api/submit-lead', bookingBody({ lead_event_id: 'nope', _unpaid: true }))).status, 402);
  assert.strictEqual((await post('/api/submit-lead', { pay_code: 'A'.repeat(22), slotDate: day(), slotTime: '11:00 AM', timezone: 'Asia/Kolkata' })).status, 402);
  assert.strictEqual(calBookingPosts.length, 0, 'Cal.com is never called');

  // paid: the booking uses the payment's own details, whatever the request says
  const paidId = crypto.randomUUID();
  await seedPaid(paidId, { name: 'Real Payer', email: 'payer@example.com', whatsapp_number: '9811112222' });
  const ok = await post('/api/submit-lead', bookingBody({ lead_event_id: paidId, name: 'Someone Else', email: 'other@example.com', whatsapp_number: '9000000000' }));
  assert.strictEqual(ok.status, 200);
  assert.strictEqual(calBookingPosts[0].attendee.email, 'payer@example.com');
  assert.strictEqual(calBookingPosts[0].attendee.name, 'Real Payer');
  assert.strictEqual(calBookingPosts[0].bookingFieldsResponses.notes, 'TEST BOOKING\nWhatsApp: +91 98111 12222', 'Fee flow 10: WhatsApp only');
  assert.strictEqual(calBookingPosts[0].metadata.paid, 'yes');
  assert.strictEqual(calBookingPosts[0].metadata.lead_event_id, paidId);
  // used: the same time again gets the same booking back, another time is refused (one call per payment)
  assert.strictEqual((await post('/api/submit-lead', bookingBody({ lead_event_id: paidId }))).status, 200);
  const again = await post('/api/submit-lead', bookingBody({ lead_event_id: paidId, slotTime: '12:00 PM' }));
  assert.strictEqual(again.status, 409);
  assert.strictEqual((await again.json()).code, 'already-booked');
  assert.strictEqual(calBookingPosts.length, 1);
});

test('7.4 Cal.com refuses a booking: the normal error, one alert per person with their details', async () => {
  reset();
  calMode = 'refuse';
  const b = bookingBody({ email: 'refused@example.com', name: 'Refused Person' });
  const r = await post('/api/submit-lead', b);
  assert.strictEqual(r.status, 502);
  assert.ok(await waitFor(() => sent.some(e => e.subject === 'A paid booking could not be made')));
  await post('/api/submit-lead', b); // the same person and time again: still one email
  await new Promise(r => setTimeout(r, 150));
  assert.strictEqual(sent.filter(e => e.subject === 'A paid booking could not be made').length, 1);
  const mail = sent.find(e => e.subject === 'A paid booking could not be made');
  assert.match(mail.text, /Name: Refused Person[\s\S]*Email: refused@example\.com[\s\S]*Time they picked:/);
  assert.strictEqual(metaCalls.length, 0, 'no Schedule for a failed booking');
});

test('26 Nov email check: a domain that takes no mail is refused, a typo of a common provider gets "Did you mean", anything unsure goes through', async () => {
  const ec = require(path.join(tmp, 'lib', 'emailcheck.js'));
  assert.strictEqual(ec.suggest('a@gmial.com'), 'a@gmail.com');
  assert.strictEqual(ec.suggest('a@gamil.com'), 'a@gmail.com');
  assert.strictEqual(ec.suggest('a@gmail.co'), 'a@gmail.com');
  assert.strictEqual(ec.suggest('a@gmail.con'), 'a@gmail.com');
  assert.strictEqual(ec.suggest('a@yahooo.com'), 'a@yahoo.com');
  assert.strictEqual(ec.suggest('a@hotmial.com'), 'a@hotmail.com');
  assert.strictEqual(ec.suggest('a@outlok.com'), 'a@outlook.com');
  for (const ok of ['a@gmail.com', 'a@mail.com', 'a@gmx.com', 'a@sahajta.com', 'a@yahoo.co.in', 'a@me.com', 'a@company.in']) assert.strictEqual(ec.suggest(ok), '', ok);

  const ask = async (email, headers) => { const r = await post('/api/check-email', { email }, headers); return { status: r.status, body: await r.json() }; };
  assert.deepStrictEqual((await ask('jinal@handsintechmology.nomail.test')).body, { ok: false, reason: 'no-domain', suggestion: '' });
  assert.deepStrictEqual((await ask('rohan@skyline.in')).body, { ok: true, reason: 'ok', suggestion: '' });
  assert.deepStrictEqual((await ask('rohan@gmial.com')).body, { ok: true, reason: 'ok', suggestion: 'rohan@gmail.com' });
  const t0 = Date.now();
  assert.deepStrictEqual((await ask('rohan@slow.test')).body, { ok: true, reason: 'unsure', suggestion: '' }, 'slow DNS: never blocks');
  assert.ok(Date.now() - t0 < 4000);
  assert.deepStrictEqual((await ask('not an email')).body, { ok: true, reason: 'unsure', suggestion: '' });

  // the resolver's other answers: exists with no mail servers but an address -> ok; a "null MX" -> none; any other error -> unsure
  const fake = (mx, a) => ({ resolveMx: mx, resolve4: a });
  ec._clearCache();
  assert.strictEqual(await ec.domainStatus('x1.test', { resolver: fake(async () => { throw Object.assign(new Error(''), { code: 'ENODATA' }); }, async () => ['192.0.2.9']) }), 'ok');
  assert.strictEqual(await ec.domainStatus('x2.test', { resolver: fake(async () => [{ exchange: '.', priority: 0 }], async () => ['192.0.2.9']) }), 'none');
  assert.strictEqual(await ec.domainStatus('x3.test', { resolver: fake(async () => { throw Object.assign(new Error(''), { code: 'ESERVFAIL' }); }, async () => []) }), 'unsure');
  assert.strictEqual(await ec.domainStatus('x4.test', { resolver: fake(async () => { throw Object.assign(new Error(''), { code: 'ENODATA' }); }, async () => { throw Object.assign(new Error(''), { code: 'ENODATA' }); }) }), 'none');
});

test('26 Nov + Fee flow: after paying the email can\'t be changed on the page: Cal.com\'s email refusal is the normal error, and Shubhang is asked to WhatsApp them; another refusal keeps its reason', async () => {
  reset();
  calMode = 'refuse-email';
  const r = await post('/api/submit-lead', bookingBody({ email: 'bounce@skyline.in', name: 'Email Person' }));
  assert.strictEqual(r.status, 502);
  assert.strictEqual((await r.json()).code, 'booking');
  assert.ok(await waitFor(() => sent.some(e => e.subject === 'A paid booking could not be made' && /Email Person/.test(e.text))));
  const mail = sent.find(e => /Email Person/.test(e.text));
  assert.match(mail.text, /Cal\.com said: status 400: Attendee email domain cannot receive emails/);
  assert.match(mail.text, /PAID the fee[\s\S]*please WhatsApp them to get a working email/);

  reset();
  calMode = 'refuse';
  const r2 = await post('/api/submit-lead', bookingBody({ email: 'taken@skyline.in', name: 'Taken Person' }));
  assert.strictEqual(r2.status, 502);
  assert.ok(await waitFor(() => sent.some(e => /Taken Person/.test(e.text))));
  assert.match(sent.find(e => /Taken Person/.test(e.text)).text, /Cal\.com said: status 400: slot taken[\s\S]*They can try again; if they don’t, WhatsApp them\./);

  reset();
  calMode = 'refuse-contact';
  const r3 = await post('/api/submit-lead', bookingBody({ email: 'contact@skyline.in', name: 'Contact Person' }));
  assert.strictEqual((await r3.json()).code, 'booking');

  const is = app._isEmailRefusal;
  for (const yes of ['status 400: Attendee email domain cannot receive emails', 'status 400: Email is not deliverable', 'status 400: Invalid email address',
    'status 400: The email address is not valid', 'status 400: Email domain does not exist', "status 400: email domain doesn't exist", 'status 400: No MX record for email domain', 'status 400: Please enter a valid email'])
    assert.strictEqual(is(yes), true, yes);
  for (const no of ['status 400: Attendee email or phone number properties wrong. They must have at least one contact method (email or phone number).',
    "status 400: Attendee with this email can't book because the maximum number of active bookings has been reached.",
    'status 400: slot taken', 'status 409: Booking already exists', 'status 400: Invalid time slot', 'status 500: Internal server error', '', 'status 400: email'])
    assert.strictEqual(is(no), false, no);
});

test('26 Nov short notice: a time that is no longer open -> 409 "taken" ("pick another"), no alert, no booking email; open times carry each exact time and Cal.com\'s notice', async () => {
  reset();
  calMode = 'refuse';
  slotGone = true;
  const r = await post('/api/submit-lead', bookingBody({ email: 'gone@skyline.in', name: 'Gone Person' }));
  assert.strictEqual(r.status, 409);
  const body = await r.json();
  assert.strictEqual(body.code, 'taken');
  assert.strictEqual(body.error, 'That time was just taken. Please pick another.');
  await new Promise(x => setTimeout(x, 100));
  assert.ok(!sent.some(e => /Gone Person/.test(e.text || '')), 'no alert: not a failure');

  reset();
  eventNotice = 300; // Shubhang sets 5 hours: read from Cal.com, never hard-coded
  require(path.join(tmp, 'lib', 'cal.js'))._resetEventCache();
  monthSlots = { '2026-11-30': [{ time: '2026-11-30T04:30:00.000Z' }, { time: '2026-11-30T09:10:00.000Z' }] };
  const j = await (await realFetch(base + '/api/available-slots?month=2026-11&timeZone=Asia/Kolkata')).json();
  assert.deepStrictEqual(j.slotsByDate['2026-11-30'], ['10:00 AM', '02:40 PM']);
  assert.deepStrictEqual(j.startsByDate['2026-11-30'], ['2026-11-30T04:30:00.000Z', '2026-11-30T09:10:00.000Z']);
  assert.strictEqual(j.noticeMinutes, 300);
  assert.ok(Math.abs(j.serverNow - Date.now()) < 5000);
});

test('29 Nov booking code: 5 characters without look-alikes, saved in Cal.com\'s metadata as booking_code and given to the page; every booking a new one; a same-time retry keeps the existing booking\'s code', async () => {
  const bc = require(path.join(tmp, 'lib', 'bookingcode.js'));
  const seen = new Set();
  for (let i = 0; i < 2000; i++) {
    const c = bc.newCode();
    assert.match(c, /^[ABCDEFGHJKMNPQRSTUVWXYZ23456789]{5}$/);
    assert.ok(!/[01OIL]/.test(c));
    seen.add(c);
  }
  assert.ok(seen.size > 1990, 'codes vary');

  reset();
  const r = await post('/api/submit-lead', bookingBody({ email: 'code1@skyline.in', whatsapp_number: '9811110010' }));
  const j = await r.json();
  assert.strictEqual(r.status, 200);
  assert.ok(bc.isCode(j.bookingCode));
  assert.strictEqual(calBookingPosts[0].metadata.booking_code, j.bookingCode, 'the same code on the page and in Cal.com');
  const r2 = await post('/api/submit-lead', bookingBody({ email: 'code2@skyline.in', whatsapp_number: '9811110011' }));
  assert.notStrictEqual((await r2.json()).bookingCode, j.bookingCode, 'a new booking gets a new code');

  // A retry at the same time: the booking that exists answers with its own code
  reset();
  const b = bookingBody({ email: 'retry@skyline.in', whatsapp_number: '9811110012' });
  calByEmail['retry@skyline.in'] = [{ uid: 'bk-retry', createdAt: new Date().toISOString(), start: require(path.join(tmp, 'lib', 'time.js')).zonedTimeToUtc(b.slotDate, 11, 0, 'Asia/Kolkata').toISOString(), status: 'accepted', metadata: { booking_code: 'UD7K2' } }];
  const r3 = await post('/api/submit-lead', b);
  assert.strictEqual(r3.status, 200);
  assert.strictEqual((await r3.json()).bookingCode, 'UD7K2');
  assert.strictEqual(calBookingPosts.length, 0, 'not booked twice');
});

test('27 Nov one upcoming call per person: the same email -> no new booking, "the details are in your email" (never the time or the reschedule link: anyone can type an email), one alert, nudges stopped', async () => {
  reset();
  const start = new Date(Date.now() + 2 * 86400000).toISOString();
  calByEmail['nandu@skyline.in'] = [{ uid: 'bk-nandu-1', createdAt: new Date().toISOString(), start, status: 'accepted' }];
  const b = bookingBody({ email: 'nandu@skyline.in', name: 'Nandu Wankhade', whatsapp_number: '9811110000' });
  const r = await post('/api/submit-lead', b);
  assert.strictEqual(r.status, 409);
  const body = await r.json();
  assert.strictEqual(body.code, 'already-booked');
  assert.strictEqual(body.error, 'You already have a call booked. The details are in your email.');
  assert.strictEqual(body.existing, null);
  assert.ok(!JSON.stringify(body).includes('bk-nandu-1'), 'no booking id, no reschedule link');
  assert.strictEqual(calBookingPosts.length, 0, 'no new Cal.com booking');
  assert.ok(await waitFor(() => sent.some(e => e.subject === 'Tried to book again')));
  assert.match(sent.find(e => e.subject === 'Tried to book again').text, /Nandu Wankhade tried to book another call but already has one on .* \(same email\)\. No new booking was made\./);
  assert.ok(await store.get('booked:nandu@skyline.in'), 'marked booked: no nudges');
  assert.strictEqual(metaCalls.length, 0, 'no Schedule');
  await post('/api/submit-lead', b); // the same try again: still one alert
  await new Promise(x => setTimeout(x, 100));
  assert.strictEqual(sent.filter(e => e.subject === 'Tried to book again').length, 1);
});

test('27 Nov review: the phone search fails -> the email match still stops the second booking; Cal.com hanging -> the booking goes ahead within about 4 s', async () => {
  reset();
  calByEmail['keep@skyline.in'] = [{ uid: 'bk-keep', createdAt: new Date().toISOString(), start: new Date(Date.now() + 86400000).toISOString(), status: 'accepted' }];
  phoneSearchDown = true; // only the phone search (all upcoming bookings) fails
  const r = await post('/api/submit-lead', bookingBody({ email: 'keep@skyline.in', whatsapp_number: '9811110008' }));
  assert.strictEqual(r.status, 409);
  assert.strictEqual((await r.json()).code, 'already-booked');
  assert.strictEqual(calBookingPosts.length, 0);

  reset();
  searchHangs = true; // both searches never answer
  const t0 = Date.now();
  const r2 = await post('/api/submit-lead', bookingBody({ email: 'hang@skyline.in', whatsapp_number: '9811110009' }));
  const took = Date.now() - t0;
  assert.strictEqual(r2.status, 200, 'booked as normal');
  assert.strictEqual(calBookingPosts.length, 1);
  assert.ok(took >= 3900 && took < 6000, 'about the 4 s cap: ' + took);
});

test('27 Nov one upcoming call per person: another email with the same WhatsApp number (any format) -> no new booking and no details shown', async () => {
  reset();
  const start = new Date(Date.now() + 3 * 86400000).toISOString();
  calUpcoming.push({ uid: 'bk-other', status: 'accepted', start, attendees: [{ email: 'first@skyline.in', name: 'Nandu' }], bookingFieldsResponses: { notes: 'Company or project: Skyline\nWhatsApp: +91 98111 10000\nWhat’s happening right now: x' } });
  const r = await post('/api/submit-lead', bookingBody({ email: 'second@skyline.in', whatsapp_number: '9811110000' }));
  assert.strictEqual(r.status, 409);
  const body = await r.json();
  assert.strictEqual(body.code, 'already-booked');
  assert.strictEqual(body.error, 'You already have a call booked with us.');
  assert.strictEqual(body.existing, null, 'no time, no link for a phone match');
  assert.ok(!JSON.stringify(body).includes('bk-other'));
  assert.strictEqual(calBookingPosts.length, 0);
  assert.ok(await waitFor(() => sent.some(e => e.subject === 'Tried to book again' && /\(same phone\)/.test(e.text))));
});

test('27 Nov one upcoming call per person: a cancelled call, a call that already passed, another person, or Cal.com down -> they book as normal', async () => {
  const cases = [
    ['cancelled', () => { calByEmail['a1@skyline.in'] = [{ uid: 'x1', createdAt: new Date().toISOString(), start: new Date(Date.now() + 86400000).toISOString(), status: 'cancelled' }]; }, 'a1@skyline.in', '9811110001'],
    ['passed', () => { calByEmail['a2@skyline.in'] = [{ uid: 'x2', createdAt: new Date().toISOString(), start: new Date(Date.now() - 3600000).toISOString(), status: 'accepted' }]; }, 'a2@skyline.in', '9811110002'],
    ['another person', () => { calUpcoming.push({ uid: 'x3', status: 'accepted', start: new Date(Date.now() + 86400000).toISOString(), attendees: [{ email: 'z@other.in' }], bookingFieldsResponses: { notes: 'WhatsApp: +91 99999 88888' } }); }, 'a3@skyline.in', '9811110003'],
    ['Cal.com down', () => { calUpcomingDown = true; }, 'a4@skyline.in', '9811110004']
  ];
  for (const [label, setup, email, phone] of cases) {
    reset();
    setup();
    const r = await post('/api/submit-lead', bookingBody({ email, whatsapp_number: phone }));
    assert.strictEqual(r.status, 200, label);
    assert.strictEqual(calBookingPosts.length, 1, label + ': booked');
  }
});

test('27 Nov Cal.com\'s own 1-booking limit refuses: "You already have a call booked. The details are in your email.", never "check your email", no extra lookup, no details', async () => {
  reset();
  calMode = 'refuse-limit';
  const r = await post('/api/submit-lead', bookingBody({ email: 'limit@skyline.in', name: 'Limit Person', whatsapp_number: '9811110006' }));
  assert.strictEqual(r.status, 409);
  const body = await r.json();
  assert.strictEqual(body.code, 'already-booked');
  assert.strictEqual(body.error, 'You already have a call booked. The details are in your email.');
  assert.strictEqual(body.existing, null);
  assert.ok(await waitFor(() => sent.some(e => e.subject === 'Tried to book again' && /Limit Person/.test(e.text))));
  assert.match(sent.find(e => e.subject === 'Tried to book again').text, /\(Cal\.com’s 1-booking limit\)/);
  assert.ok(!sent.some(e => e.subject === 'A booking could not be made'));

  reset();
  calMode = 'refuse-limit-found';
  const r2 = await post('/api/submit-lead', bookingBody({ email: 'race@skyline.in', whatsapp_number: '9811110007' }));
  assert.strictEqual(r2.status, 409);
  const b2 = await r2.json();
  assert.strictEqual(b2.error, 'You already have a call booked. The details are in your email.');
  assert.strictEqual(b2.existing, null, 'never the link, even when the call exists');
});

test('4 no Cal.com key: the booking fails with the normal error, never a fake "booked", and Shubhang gets the details', async () => {
  reset();
  const key = process.env.CAL_API_KEY;
  delete process.env.CAL_API_KEY;
  try {
    const r = await post('/api/submit-lead', bookingBody({ email: 'nokey@example.com', name: 'No Key' }));
    assert.strictEqual(r.status, 503);
    assert.strictEqual(calBookingPosts.length, 0);
    assert.ok(await waitFor(() => sent.some(e => e.subject === 'A booking could not be made' && /No Key/.test(e.text))));
    assert.strictEqual(metaCalls.length, 0, 'no Schedule for a failed booking');
  } finally { process.env.CAL_API_KEY = key; }
});

test('7.2 a retry with the same email and time does not book twice: reply with the booking that exists, Schedule again with the same ID', async () => {
  reset();
  const b = bookingBody({ email: 'retry@example.com' });
  const startMs = new Date(`${b.slotDate}T05:30:00.000Z`).getTime(); // 11:00 AM IST
  calByEmail['retry@example.com'] = [{ uid: 'existing-uid', createdAt: new Date().toISOString(), start: new Date(startMs).toISOString(), status: 'accepted' }];
  const r = await (await post('/api/submit-lead', b)).json();
  assert.strictEqual(r.success, true);
  assert.strictEqual(r.rescheduleUrl, 'https://cal.com/reschedule/existing-uid');
  assert.strictEqual(calBookingPosts.length, 0, 'no second booking');
  assert.ok(await waitFor(() => metaCalls.some(c => c.event.event_name === 'Schedule')));
  assert.strictEqual(metaCalls.find(c => c.event.event_name === 'Schedule').event.event_id, b.schedule_event_id);
  // Fee flow 08: no QualifiedBooking any more
  await new Promise(r => setTimeout(r, 100));
  assert.strictEqual(metaCalls.filter(c => c.event.event_name === 'QualifiedBooking').length, 0);
});

test('4 /api/config: the Sandbox Pixel on a preview, never the booking link, never a fallback to the live Pixel', async () => {
  const cfgRes = await (await realFetch(base + '/api/config')).json();
  assert.strictEqual(cfgRes.metaPixelId, '555000111');
  assert.strictEqual(cfgRes.pixelKind, 'sandbox');
  assert.ok(!('calendarEmbedUrl' in cfgRes));
  assert.strictEqual(typeof cfgRes.newTracking, 'boolean');
  assert.ok(!JSON.stringify(cfgRes).includes('909588332098654'));
  // no Sandbox values: no Pixel at all
  const saved = process.env.META_SANDBOX_PIXEL_ID;
  delete process.env.META_SANDBOX_PIXEL_ID;
  try { assert.strictEqual((await (await realFetch(base + '/api/config')).json()).metaPixelId, ''); } finally { process.env.META_SANDBOX_PIXEL_ID = saved; }
});

test('7.4 open times failing to load: one alert per 30 minutes, also by the backup path', async () => {
  reset();
  slotsMode = 'fail';
  const r1 = await realFetch(base + '/api/available-slots?month=2026-11&timeZone=Asia/Kolkata');
  // a failure, not "no open times": the form then shows "We couldn't load open times" and "Try again"
  assert.strictEqual(r1.status, 503);
  assert.deepStrictEqual(await r1.json(), { ok: false, error: 'slots-unavailable' });
  await realFetch(base + '/api/available-slots?month=2026-11&timeZone=Asia/Kolkata');
  assert.ok(await waitFor(() => sent.some(e => e.subject === 'Open times are not loading')));
  await new Promise(r => setTimeout(r, 150));
  assert.strictEqual(sent.filter(e => e.subject === 'Open times are not loading').length, 1);
  assert.ok(alertsSent.some(a => a.subject === 'Open times are not loading'), 'the backup alert path too');
  // Cal.com working with no free times is still a normal, empty answer
  slotsMode = 'ok';
  const r2 = await realFetch(base + '/api/available-slots?month=2026-11&timeZone=Asia/Kolkata');
  assert.strictEqual(r2.status, 200);
});

test('7.4 a bad time zone (or month) is refused with an error and sends no "Open times are not loading" alert', async () => {
  reset();
  for (const q of ['month=2026-11&timeZone=Not/AZone', 'month=2026-11&timeZone=%3Cscript%3E', 'month=2026-13&timeZone=Asia/Kolkata', 'month=abc&timeZone=Asia/Kolkata']) {
    const r = await realFetch(base + '/api/available-slots?' + q);
    assert.strictEqual(r.status, 400, q);
  }
  await new Promise(r => setTimeout(r, 150));
  assert.strictEqual(sent.filter(e => e.subject === 'Open times are not loading').length, 0);
  assert.strictEqual(alertsSent.length, 0);
  // a real zone still works
  assert.strictEqual((await realFetch(base + '/api/available-slots?month=2026-11&timeZone=Asia/Dubai')).status, 200);
});

test('reschedule with our own picker: moves the booking through Cal.com; refuses a taken time, a cancelled booking, another event, a bad request', async () => {
  reset();
  // two days from now at 11:30 am IST, as the picker sends it
  const day = new Date(Date.now() + 2 * 86400000 + 5.5 * 3600000).toISOString().slice(0, 10);
  const startIso = new Date(day + 'T06:00:00.000Z').toISOString(); // 11:30 am IST
  const body = (over) => Object.assign({ uid: 'bk-move', slotDate: day, slotTime: '11:30 AM', timezone: 'Asia/Kolkata' }, over || {});
  const go = async (b) => { const r = await post('/api/reschedule', b); return { status: r.status, d: await r.json() }; };
  const soon = new Date(Date.now() + 86400000).toISOString();
  for (const u of ['bk-move', 'bk-gone', 'bk-other']) calStart[u] = soon; // the current calls are tomorrow

  const ok = await go(body());
  assert.strictEqual(ok.status, 200);
  assert.deepStrictEqual(ok.d, { ok: true, uid: 'bk-move-moved', start: startIso });
  assert.deepStrictEqual(rescheduleCalls[0], { uid: 'bk-move', start: startIso });

  takenStarts.push(startIso);
  assert.deepStrictEqual((await go(body())).d, { ok: false, code: 'taken' });
  takenStarts.length = 0;

  calStatus['bk-gone'] = 'cancelled';
  assert.strictEqual((await go(body({ uid: 'bk-gone' }))).d.code, 'not-booked');
  calEventType['bk-other'] = 999;
  assert.strictEqual((await go(body({ uid: 'bk-other' }))).d.code, 'not-found');
  assert.strictEqual((await go(body({ uid: 'x' }))).status, 400);
  assert.strictEqual((await go(body({ slotTime: 'soon' }))).status, 400);
  assert.strictEqual((await go(body({ slotDate: '2020-01-01' }))).d.code, 'time');
  assert.strictEqual((await post('/api/reschedule', body(), { Origin: 'https://evil.example' })).status, 403);
  assert.strictEqual(rescheduleCalls.length, 2, 'only the two real attempts reached Cal.com');

  // not real times
  for (const t of ['0:30 AM', '11:99 AM', '13:00 PM', '11:60 AM']) assert.strictEqual((await go(body({ slotTime: t }))).d.code, 'invalid', t);
  // a call that already happened can't be moved
  calStart['bk-old'] = new Date(Date.now() - 3600000).toISOString();
  assert.strictEqual((await go(body({ uid: 'bk-old' }))).d.code, 'past');
  // Cal.com refuses but the time is still open: not "taken", so the page shows the Cal.com link
  refuseStarts.push(startIso);
  assert.deepStrictEqual((await go(body())).d, { ok: false, code: 'failed' });
  refuseStarts.length = 0;
  // no new uid from Cal.com: looked up again by the attendee's email
  noNewUid = true;
  calByEmail['move@example.com'] = [{ uid: 'bk-move', start: soon, status: 'cancelled' }, { uid: 'bk-move-found', start: startIso, status: 'accepted' }];
  assert.deepStrictEqual((await go(body())).d, { ok: true, uid: 'bk-move-found', start: startIso });
  noNewUid = false;
  // a light rate limit per address
  let last;
  for (let i = 0; i < 25; i++) last = await go(body({ slotTime: 'bad' }));
  assert.strictEqual(last.status, 429);
});

test('4 Origin: the live address, the boss\'s address and preview addresses are allowed; other sites are not', async () => {
  for (const origin of ['https://warmchain.sahajta.com', 'https://site-visit-engine-landing-page.vercel.app', 'https://preview.example.test']) {
    assert.strictEqual((await post('/api/lead', lead({ form_ms: 0 }), { Origin: origin })).status, 200, origin);
  }
  for (const origin of ['https://evil.example', 'https://warmchain.sahajta.com.evil.example']) {
    assert.strictEqual((await post('/api/lead', lead(), { Origin: origin })).status, 403, origin);
    assert.strictEqual((await post('/api/submit-lead', bookingBody(), { Origin: origin })).status, 403, origin);
  }
});

test('27 Nov Shubhang\'s Open times page: hidden (noindex, no link, not in robots.txt), no Pixel or Clarity, read-only on the form\'s open-times call in IST', async () => {
  for (const u of ['/open-times', '/open-times.html']) {
    const r = await realFetch(base + u);
    assert.strictEqual(r.status, 200, u);
    assert.strictEqual(r.headers.get('x-robots-tag'), 'noindex', u);
  }
  const html = await (await realFetch(base + '/open-times')).text();
  assert.match(html, /<meta name="robots" content="noindex, nofollow">/);
  assert.ok(!/fbq|fbevents|clarity|sv-core|app\.js/.test(html), 'no Pixel, no Clarity, no form code');
  assert.ok(!/submit-lead|\/api\/lead|method:\s*'POST'/.test(html), 'nothing is sent, only read');
  assert.match(html, /\/api\/available-slots\?month=/);
  assert.match(html, /Asia\/Kolkata/);
  assert.doesNotThrow(() => new Function(html.split('<script>')[1].split('</script>')[0]), 'its script parses');
  assert.ok(!/open-times/.test(fs.readFileSync(path.join(root, 'public', 'robots.txt'), 'utf8')));
  for (const f of fs.readdirSync(path.join(root, 'public')).filter(f => f.endsWith('.html') && f !== 'open-times.html')) {
    assert.ok(!/open-times/.test(fs.readFileSync(path.join(root, 'public', f), 'utf8')), f + ' does not link to it');
  }
});

test('11 test page: noindex, no link anywhere, and not listed in robots.txt', async () => {
  const r = await realFetch(base + '/tracking-test');
  assert.strictEqual(r.status, 200);
  assert.strictEqual(r.headers.get('x-robots-tag'), 'noindex');
  const html = await r.text();
  assert.match(html, /<meta name="robots" content="noindex, nofollow">/);
  assert.ok(!/clarity\.ms|tracking\.js/.test(html), 'never Clarity (or the shared tracking script that loads it) on the test page');
  const robots = fs.readFileSync(path.join(root, 'public', 'robots.txt'), 'utf8');
  assert.ok(!/tracking-test/.test(robots));
  for (const f of ['index.html', 'thank-you.html']) {
    assert.ok(!/tracking-test/.test(fs.readFileSync(path.join(root, 'public', f), 'utf8')), f + ' does not link to it');
  }
});

const tt = (body, pw) => post('/api/tracking-test', body, pw === undefined ? { 'x-test-password': 'tp-secret' } : { 'x-test-password': pw });

test('11 test page endpoint: a wrong or missing password is refused every time; the right one works', async () => {
  reset();
  assert.strictEqual((await tt({ action: 'info' }, 'wrong')).status, 401);
  assert.strictEqual((await tt({ action: 'info' }, '')).status, 401);
  assert.strictEqual((await post('/api/tracking-test', { action: 'info' })).status, 401);
  assert.strictEqual((await tt({ action: 'info' })).status, 200);
  // without a password set on the server, nothing works
  const saved = process.env.TEST_PAGE_PASSWORD;
  delete process.env.TEST_PAGE_PASSWORD;
  try { assert.strictEqual((await tt({ action: 'info' }, 'anything')).status, 503); } finally { process.env.TEST_PAGE_PASSWORD = saved; }
});

test('11 test page: the top shows yes or no for the token and test code, never the values', async () => {
  const d = await (await tt({ action: 'info' })).json();
  assert.strictEqual(d.sandbox.pixelId, '555000111');
  assert.strictEqual(d.sandbox.tokenSet, true);
  assert.strictEqual(d.sandbox.testCodeSet, true);
  assert.strictEqual(d.graphVersion, 'v26.0');
  const text = JSON.stringify(d);
  assert.ok(!text.includes('sandbox_tok') && !text.includes('TEST999'));
});

test('11 test page: Lead, Schedule and QualifiedBooking go to the Sandbox from the server with the page\'s event ID; the dummy lead is Test Lead', async () => {
  reset();
  const id = crypto.randomUUID();
  const d = await (await tt({ action: 'send', event: 'Lead', eventId: id, target: 'sandbox' })).json();
  assert.strictEqual(d.ok, true);
  assert.strictEqual(d.eventsReceived, 1);
  assert.strictEqual(d.fbtraceId, 'trace1');
  assert.deepStrictEqual(Object.keys(d.matchKeys).sort(), ['country', 'email', 'external_id', 'fbc', 'fbp', 'ip', 'name', 'phone', 'user_agent']);
  assert.strictEqual(metaCalls.length, 1);
  assert.strictEqual(metaCalls[0].event.event_id, id);
  assert.strictEqual(metaCalls[0].body.test_event_code, 'TEST999');
  const sha = (v) => crypto.createHash('sha256').update(v).digest('hex');
  assert.deepStrictEqual(metaCalls[0].event.user_data.em, [sha('tester@example.com')], 'the first email in TEST_EMAILS');
  assert.deepStrictEqual(metaCalls[0].event.user_data.fn, [sha('test')]);
  assert.strictEqual(metaCalls[0].event.custom_data.content_name, 'Step 1: details');
  // Fee flow 08: Purchase is the ₹299 fee (value 299 INR); QualifiedBooking is gone
  await tt({ action: 'send', event: 'Purchase', eventId: id + '-pay', target: 'sandbox' });
  assert.strictEqual(metaCalls[1].event.event_id, id + '-pay');
  assert.deepStrictEqual(metaCalls[1].event.custom_data, { content_name: 'Application fee', value: 299, currency: 'INR' });
  for (const ev of ['InitiateCheckout', 'PaymentFailed', 'CompanyFormDone']) assert.strictEqual((await (await tt({ action: 'send', event: ev, eventId: id, target: 'sandbox' })).json()).ok, true, ev);
  assert.strictEqual((await (await tt({ action: 'send', event: 'QualifiedBooking', eventId: id, target: 'sandbox' })).json()).ok, false);
});

test('11 test page: nothing real reaches the live Pixel: no Lead or Schedule, and the live check works on production only', async () => {
  reset();
  for (const body of [
    { action: 'send', event: 'Lead', target: 'live' },
    { action: 'send', event: 'Schedule', target: 'live' },
    { action: 'send', event: 'TrackingCheck', target: 'live' },     // not production here
    { action: 'send', event: 'TrackingCheck', target: 'sandbox' },
    { action: 'send', event: 'NotAnEvent', target: 'sandbox' }
  ]) {
    const d = await (await tt(body)).json();
    assert.strictEqual(d.ok, false, JSON.stringify(body));
  }
  assert.strictEqual(metaCalls.length, 0);
});

test('4/5 production with NEW_TRACKING off: the server sends nothing real to the live Pixel', async () => {
  reset();
  const meta = require(path.join(tmp, 'lib', 'meta.js'));
  process.env.META_PIXEL_ID = '999111222'; process.env.META_CAPI_TOKEN = 'live_tok'; process.env.NEW_TRACKING = 'off';
  try {
    const out = await meta.send({ eventName: 'Lead', eventId: crypto.randomUUID(), req: { headers: {}, socket: {} }, person: { name: 'A B', email: 'a@b.co', phone: '9876543210' }, target: 'live' });
    assert.strictEqual(out.skipped, 'new-tracking-off');
    assert.strictEqual(metaCalls.length, 0);
    process.env.NEW_TRACKING = 'on';
    const on = await meta.send({ eventName: 'Lead', eventId: crypto.randomUUID(), req: { headers: {}, socket: {} }, person: { name: 'A B', email: 'a@b.co', phone: '9876543210' }, target: 'live' });
    assert.strictEqual(on.ok, true);
    assert.strictEqual(metaCalls[0].url, 'https://graph.facebook.com/v26.0/999111222/events');
    assert.strictEqual(metaCalls[0].body.test_event_code, undefined, 'no test code on a real live send');
  } finally { delete process.env.META_PIXEL_ID; delete process.env.META_CAPI_TOKEN; delete process.env.NEW_TRACKING; }
});

test('7.4 Meta refuses an event: one alert per kind every 30 minutes, with Meta\'s message', async () => {
  reset();
  const prev = global.fetch;
  const base0 = prev;
  global.fetch = async (url, opts) => {
    if (String(url).startsWith('https://graph.facebook.com/')) return json({ error: { message: 'Invalid parameter', fbtrace_id: 'ABC' } }, 400);
    return base0(url, opts);
  };
  try {
    const meta = require(path.join(tmp, 'lib', 'meta.js'));
    const args = { eventName: 'Lead', eventId: crypto.randomUUID(), req: { headers: {}, socket: {} }, person: { name: 'A B', email: 'a@b.co', phone: '9876543210' }, target: 'sandbox' };
    assert.strictEqual((await meta.send(args)).ok, false);
    await meta.send(Object.assign({}, args, { eventId: crypto.randomUUID() }));
    assert.ok(await waitFor(() => sent.some(e => e.subject === 'Meta refused an event: Lead')));
    await new Promise(r => setTimeout(r, 100));
    const mails = sent.filter(e => e.subject === 'Meta refused an event: Lead');
    assert.strictEqual(mails.length, 1);
    assert.match(mails[0].text, /Invalid parameter/);
    assert.match(mails[0].text, /fbtrace_id: ABC/);
  } finally { global.fetch = prev; }
});


// ---------------------------------------------------------------------------
// Fee flow 05 to 08: the ₹299 application fee
// ---------------------------------------------------------------------------
const rzpSign = (orderId, payId) => crypto.createHmac('sha256', 'rzsec').update(orderId + '|' + payId).digest('hex');
const step1 = (over) => Object.assign({
  lead_event_id: crypto.randomUUID(), name: 'Pay Person', email: 'pay@example.com', whatsapp_number: '9822233344', consent: true,
  hp_note: '', form_ms: 9000, timezone: 'Asia/Kolkata', page_url: 'https://preview.example.test/', fbp: 'fb.1.555'
}, over || {});
const payOrder = async (b, headers) => { const r = await rawPost('/api/pay/order', b, headers); return { status: r.status, body: await r.json() }; };
function capture(orderId, over) {
  const id = 'pay_T' + String(++rzpN).padStart(8, '0');
  rzpPayments[id] = Object.assign({ id, order_id: orderId, status: 'captured', amount: 29900, currency: 'INR', method: 'upi' }, over || {});
  return rzpPayments[id];
}
const verifyPay = async (id, p, sig) => (await rawPost('/api/pay/verify', { lead_event_id: id, order_id: p.order_id, payment_id: p.id, signature: sig || rzpSign(p.order_id, p.id) })).json();
async function payNow(b) {
  const o = await payOrder(b);
  const p = capture(o.body.checkout.orderId);
  const v = await verifyPay(b.lead_event_id, p);
  await lafter._idle();
  return { o, p, v };
}
const rzpHook = (body, eventId, secret) => {
  const raw = JSON.stringify(body);
  return rawPost('/api/razorpay-webhook', raw, { 'x-razorpay-signature': crypto.createHmac('sha256', secret || 'rzwh').update(raw).digest('hex'), 'x-razorpay-event-id': eventId || crypto.randomUUID() });
};
const payStatus = async (q) => (await realFetch(base + '/api/pay/status?' + q)).json();
const slotFor = (over) => Object.assign({ slotDate: day(), slotTime: '11:00 AM', bookedSlot: 'x', timezone: 'Asia/Kolkata', schedule_event_id: crypto.randomUUID() }, over || {});

test('Fee flow 06.1 order: no tick, bad details and other sites are refused (no order); no bot check before payment (Shubhang, 4 Dec); a good step 1 makes one ₹299 order, never sends the email to Razorpay, and InitiateCheckout goes with {id}-checkout', async () => {
  reset();
  for (const over of [{ consent: false }, { consent: 'yes' }, { email: 'bad' }, { whatsapp_number: '123' }, { name: 'A' }, { lead_event_id: 'nope' }]) {
    const r = await payOrder(step1(over));
    assert.ok(r.status === 400, JSON.stringify(over));
  }
  assert.strictEqual((await payOrder(step1(), { Origin: 'https://evil.example' })).status, 403);
  assert.strictEqual(rzpOrders.length, 0);
  // a filled trap field or a fast form (autofill) no longer stops a payment
  for (const over of [{ hp_note: 'x', email: 'fast1@example.com', whatsapp_number: '9822233301' }, { form_ms: 1200, email: 'fast2@example.com', whatsapp_number: '9822233302' }]) {
    assert.strictEqual((await payOrder(step1(over))).status, 200, JSON.stringify(over));
  }
  rzpOrders.length = 0;
  reset();

  const b = step1();
  const r = await payOrder(b);
  assert.strictEqual(r.status, 200);
  assert.strictEqual(r.body.paid, false);
  const c = r.body.checkout;
  assert.strictEqual(c.key, 'rzp_test_abc123');
  assert.strictEqual(c.amount, 29900);
  assert.strictEqual(c.currency, 'INR');
  assert.strictEqual(c.contact, '+919822233344');
  assert.strictEqual(c.callbackUrl, 'https://preview.example.test/api/pay/callback');
  assert.strictEqual(c.email, 'pay@example.com', 'Shubhang, 2 Dec: the step-1 email goes to Razorpay prefilled and locked');
  assert.deepStrictEqual(rzpOrders[0], { id: c.orderId, status: 'created', amount: 29900, currency: 'INR', receipt: b.lead_event_id, notes: { lead_event_id: b.lead_event_id, email: 'pay@example.com' } });
  const rec = await store.get('pay:' + b.lead_event_id);
  assert.strictEqual(rec.status, 'created');
  assert.strictEqual(rec.termsVersion, '2026-12-29');
  assert.ok(rec.consentAt && rec.ip && rec.ua);
  assert.deepStrictEqual(await store.get('order:' + c.orderId), { id: b.lead_event_id, amount: 29900 });
  await lafter._idle();
  const ic = metaCalls.find(m => m.event.event_name === 'InitiateCheckout');
  assert.strictEqual(ic.event.event_id, b.lead_event_id + '-checkout');
  assert.deepStrictEqual(ic.event.custom_data, { value: 299, currency: 'INR', order_id: c.orderId });

  // the same visit again (Back, "Try again", a second tab): the same order, never a second
  const again = await payOrder(b);
  assert.strictEqual(again.body.checkout.orderId, c.orderId);
  assert.strictEqual(rzpOrders.length, 1);
});

// 26 Dec: the fee went from ₹352.82 (₹299 + GST) to ₹299, GST included. An order as the old version saved it: no amount
async function oldOrder(over) {
  const b = step1(over);
  const o = await payOrder(b);
  const orderId = o.body.checkout.orderId;
  const rec = await store.get('pay:' + b.lead_event_id);
  delete rec.amount;
  await store.set('pay:' + b.lead_event_id, rec, { ttl: 3600 });
  await store.set('order:' + orderId, { id: b.lead_event_id }, { ttl: 3600 });
  rzpOrders.find(x => x.id === orderId).amount = 35282;
  await lafter._idle();
  rzpOrders.length = metaCalls.length = sent.length = 0;
  return { b, orderId };
}
const captured = (p) => ({ event: 'payment.captured', payload: { payment: { entity: p } } });

test('26 Dec ₹299: an unpaid ₹352.82 order is never opened again: Razorpay is asked, then one new ₹299 order, also from two tabs at once', async () => {
  reset();
  const { b, orderId } = await oldOrder({ email: 'old1@example.com', whatsapp_number: '9822244401' });
  const both = await Promise.all([payOrder(b), payOrder(b)]);
  await lafter._idle();
  assert.strictEqual(rzpOrders.length, 1, 'one new order');
  for (const r of both) {
    assert.notStrictEqual(r.body.checkout.orderId, orderId);
    assert.deepStrictEqual([r.body.checkout.orderId, r.body.checkout.amount, r.body.feeValue], [rzpOrders[0].id, 29900, 299]);
  }
  assert.strictEqual(metaCalls.find(m => m.event.event_name === 'InitiateCheckout').event.custom_data.value, 299);
  // Each order only at its own amount
  const bad = capture(rzpOrders[0].id, { amount: 35282 });
  assert.strictEqual((await (await rzpHook(captured(bad))).json()).result, 'ignored:amount');
  delete rzpPayments[bad.id];
  assert.strictEqual((await verifyPay(b.lead_event_id, capture(rzpOrders[0].id))).status, 'paid');
  assert.strictEqual((await store.get('pay:' + b.lead_event_id)).amount, 29900);
});

test('26 Dec ₹299: a ₹352.82 order paid after the change counts at ₹352.82 (record, Purchase, page, refund), also when a ₹299 order was made meanwhile; their emails name no amount', async () => {
  for (const replaced of [false, true]) {
    reset();
    metaCalls.length = 0;
    const { b, orderId } = await oldOrder({ email: 'old2@example.com', whatsapp_number: '9822244402' });
    if (replaced) await payOrder(b);
    const wrong = capture(orderId, { amount: 29900 });
    assert.strictEqual((await (await rzpHook(captured(wrong))).json()).result, 'ignored:amount');
    delete rzpPayments[wrong.id];
    const p = capture(orderId, { amount: 35282 });
    if (replaced) assert.strictEqual(await require(path.join(tmp, 'lib', 'payments.js')).checkOrder(b.lead_event_id, orderId, 1), 'paid:counted');
    else assert.strictEqual((await (await rzpHook(captured(p))).json()).result, 'paid');
    await lafter._idle();
    const rec = await store.get('pay:' + b.lead_event_id);
    assert.deepStrictEqual([rec.status, rec.amount, rec.orderId], ['paid', 35282, orderId]);
    assert.strictEqual(metaCalls.find(m => m.event.event_name === 'Purchase').event.custom_data.value, 352.82);
    assert.strictEqual((await payStatus('lead_event_id=' + b.lead_event_id)).feeValue, 352.82);
    await runQueue(() => sent.filter(e => e.to === 'old2@example.com').length >= 2);
    const mails = sent.filter(e => e.to === 'old2@example.com');
    assert.deepStrictEqual(mails.map(e => e.subject), ['Got your fee. Next: pick a time', 'Your call still needs a time']);
    mails.forEach(e => assert.ok(!/₹|299|352/.test(e.subject + e.text)));
    // ₹299 of their ₹352.82 is a part refund; all of it is a full one
    const refund = (id, amount) => rzpHook({ event: 'refund.processed', payload: { refund: { entity: { id, payment_id: p.id, amount } }, payment: { entity: p } } }).then(r => r.json());
    assert.strictEqual((await refund('rfnd_part', 29900)).result, 'noted:partial');
    assert.strictEqual((await refund('rfnd_full', 35282)).result, 'refunded');
    await lafter._idle();
  }
});

test('26 Dec ₹299: "Pay" again on a ₹352.82 order that was paid -> step 2, no second order; paid while the new order is made -> the same; Razorpay not answering -> no new order', async () => {
  reset();
  const one = await oldOrder({ email: 'old3@example.com', whatsapp_number: '9822244403' });
  capture(one.orderId, { amount: 35282 });
  assert.deepStrictEqual((await payOrder(one.b)).body, { ok: true, paid: true, feeValue: 352.82 });
  assert.strictEqual(rzpOrders.length, 0);

  const two = await oldOrder({ email: 'old4@example.com', whatsapp_number: '9822244404' });
  rzpDuringOrder = () => rzpHook(captured(capture(two.orderId, { amount: 35282 })));
  assert.deepStrictEqual((await payOrder(two.b)).body, { ok: true, paid: true, feeValue: 352.82 });
  const rec = await store.get('pay:' + two.b.lead_event_id);
  assert.deepStrictEqual([rec.status, rec.amount, rec.orderId], ['paid', 35282, two.orderId]);

  const three = await oldOrder({ email: 'old5@example.com', whatsapp_number: '9822244405' });
  rzpPaymentsDown = true;
  try {
    const r = await payOrder(three.b);
    assert.deepStrictEqual([r.status, r.body.code, rzpOrders.length], [502, 'unavailable', 0]);
  } finally { rzpPaymentsDown = false; }
  await lafter._idle();
  assert.ok(sent.some(e => e.subject === 'A payment could not start' && /order open at ₹352\.82/.test(e.text)));
});

test('26 Dec ₹299: the booking email thanks a ₹352.82 payer without an amount', () => {
  const mail = (over) => emailsLib.bookingEmail(Object.assign({ first: 'Asha', d: { time: '11:00 am', zone: 'IST', dayLong: 'Monday', dayShort: 'Mon' }, paid: true }, over)).text;
  assert.ok(mail({}).includes('We’ve received your ₹299 (incl. GST) application fee. If we work together, the ₹299 comes off your first bill.'));
  assert.ok(mail({ oldFee: true }).includes('We’ve received your application fee. If we work together, it comes off your first bill.'));
  assert.ok(!mail({ oldFee: true }).includes('₹'));
});

test('Fee flow 06: a live Razorpay key on a preview is refused (never a live fallback): no order, one alert; Razorpay down: no order, the page says try again', async () => {
  reset();
  process.env.RAZORPAY_KEY_ID = 'rzp_live_real';
  try {
    const r = await payOrder(step1());
    assert.strictEqual(r.status, 503);
    assert.strictEqual(r.body.code, 'unavailable');
    assert.ok(await waitFor(() => sent.some(e => e.subject === 'A payment could not start' && /live Razorpay key is set on a preview/.test(e.text))));
  } finally { process.env.RAZORPAY_KEY_ID = 'rzp_test_abc123'; }
  assert.strictEqual(rzpOrders.length, 0);
  rzpOrderDown = true;
  const r2 = await payOrder(step1({ email: 'down@example.com', whatsapp_number: '9822233300' }));
  assert.strictEqual(r2.status, 502);
  assert.ok(await waitFor(() => sent.some(e => e.subject === 'A payment could not start' && /Razorpay did not create an order/.test(e.text) && /down@example\.com/.test(e.text))));
});

test('Fee flow 06.3 verify: a bad signature, another order or a wrong amount is never "paid"; a real capture is paid once, with one Purchase ({id}-pay, ₹299, paid_at, the buyer\'s own IP), one Odoo-free note path and the recovery job queued', async () => {
  reset();
  const b = step1();
  const o = await payOrder(b);
  const orderId = o.body.checkout.orderId;
  const p = capture(orderId);
  assert.strictEqual((await rawPost('/api/pay/verify', { lead_event_id: b.lead_event_id, order_id: orderId, payment_id: p.id, signature: 'f'.repeat(64) })).status, 400);
  assert.strictEqual((await rawPost('/api/pay/verify', { lead_event_id: b.lead_event_id, order_id: 'order_other', payment_id: p.id, signature: rzpSign('order_other', p.id) })).status, 400);
  const cheap = capture(orderId, { amount: 100 });
  assert.strictEqual((await verifyPay(b.lead_event_id, cheap)).status, 'pending');
  const auth = capture(orderId, { status: 'authorized' });
  assert.strictEqual((await verifyPay(b.lead_event_id, auth)).status, 'pending', 'authorised, not captured: keep asking');
  assert.strictEqual((await store.get('pay:' + b.lead_event_id)).status, 'created');

  delete rzpPayments[cheap.id]; delete rzpPayments[auth.id];
  assert.deepStrictEqual(await verifyPay(b.lead_event_id, p), { ok: true, status: 'paid' });
  await lafter._idle();
  const rec = await store.get('pay:' + b.lead_event_id);
  assert.strictEqual(rec.status, 'paid');
  assert.strictEqual(rec.paymentId, p.id);
  const purchases = metaCalls.filter(m => m.event.event_name === 'Purchase');
  assert.strictEqual(purchases.length, 1);
  const pe = purchases[0].event;
  assert.strictEqual(pe.event_id, b.lead_event_id + '-pay');
  assert.deepStrictEqual(pe.custom_data, { content_name: 'Application fee', value: 299, currency: 'INR', order_id: orderId });
  assert.strictEqual(pe.event_time, Math.floor(rec.paidAt / 1000));
  assert.strictEqual(pe.user_data.client_ip_address, rec.ip);
  assert.strictEqual(pe.user_data.fbp, 'fb.1.555');
  assert.ok(published.some(j => j.jobId), 'the 30-minute "paid but didn\'t book" job is queued');

  // the webhook for the same payment, and verify again: still one Purchase
  const w = await rzpHook({ event: 'payment.captured', payload: { payment: { entity: p } } });
  assert.strictEqual((await w.json()).result, 'already');
  await verifyPay(b.lead_event_id, p);
  await lafter._idle();
  assert.strictEqual(metaCalls.filter(m => m.event.event_name === 'Purchase').length, 1);
  assert.deepStrictEqual(await payStatus('lead_event_id=' + b.lead_event_id), { ok: true, status: 'paid', booked: false, test: true, feeValue: 299 });
  // paid: the order step goes straight to step 2
  assert.deepStrictEqual((await payOrder(b)).body, { ok: true, paid: true, feeValue: 299 });
});

test('Fee flow 07 webhook: a bad signature is refused; another account order is ignored; payment.captured alone marks paid; a repeated event id does nothing; payment.failed gives PaymentFailed {id}-fail-n and never downgrades paid', async () => {
  reset();
  const b = step1();
  const o = await payOrder(b);
  const orderId = o.body.checkout.orderId;
  const failed = capture(orderId, { status: 'failed' });
  const raw = { event: 'payment.failed', payload: { payment: { entity: failed } } };
  assert.strictEqual((await rzpHook(raw, 'evt1', 'wrong')).status, 401);
  assert.strictEqual((await (await rzpHook({ event: 'payment.captured', payload: { payment: { entity: Object.assign({}, failed, { order_id: 'order_elsewhere', status: 'captured' }) } } })).json()).result, 'ignored:not-ours');

  assert.strictEqual((await (await rzpHook(raw, 'evt1')).json()).result, 'failed');
  assert.strictEqual((await (await rzpHook(raw, 'evt1')).json()).result, 'duplicate');
  await lafter._idle();
  assert.strictEqual((await store.get('pay:' + b.lead_event_id)).status, 'failed');
  // the browser reports the same failed payment: the same n, no second event
  const rep = await (await rawPost('/api/pay/failed', { lead_event_id: b.lead_event_id, payment_id: failed.id })).json();
  assert.strictEqual(rep.n, 1);
  await lafter._idle();
  assert.deepStrictEqual(metaCalls.filter(m => m.event.event_name === 'PaymentFailed').map(m => m.event.event_id), [b.lead_event_id + '-fail-1']);
  // a closed checkout (no payment): the next n
  assert.strictEqual((await (await rawPost('/api/pay/failed', { lead_event_id: b.lead_event_id })).json()).n, 2);

  const good = capture(orderId);
  assert.strictEqual((await (await rzpHook({ event: 'payment.captured', payload: { payment: { entity: good } } })).json()).result, 'paid');
  await lafter._idle();
  assert.strictEqual(metaCalls.filter(m => m.event.event_name === 'Purchase').length, 1);
  // a late failure of an earlier try never turns paid back
  const late = capture(orderId, { status: 'failed' });
  await rzpHook({ event: 'payment.failed', payload: { payment: { entity: late } } });
  assert.strictEqual((await store.get('pay:' + b.lead_event_id)).status, 'paid');
  assert.strictEqual((await (await rzpHook({ event: 'order.paid', payload: {} })).json()).result, 'logged');
});

test('Fee flow 06.4 status: a captured payment nobody reported (UPI return, closed tab) is found by asking Razorpay; the redirect callback comes back with a short code only', async () => {
  reset();
  const b = step1();
  const o = await payOrder(b);
  assert.strictEqual((await payStatus('lead_event_id=' + b.lead_event_id)).status, 'created');
  capture(o.body.checkout.orderId);
  await new Promise(r => setTimeout(r, 3100)); // at most one look every 3 seconds
  assert.strictEqual((await payStatus('lead_event_id=' + b.lead_event_id)).status, 'paid');
  await lafter._idle();
  assert.strictEqual(metaCalls.filter(m => m.event.event_name === 'Purchase').length, 1);
  assert.deepStrictEqual(await payStatus('lead_event_id=' + crypto.randomUUID()), { ok: true, status: 'none' });

  // redirect mode (Facebook/Instagram in-app browser): Razorpay posts a form; we send them back with pay_s only
  const b2 = step1({ email: 'inapp@example.com', whatsapp_number: '9822233355' });
  const o2 = await payOrder(b2);
  const p2 = capture(o2.body.checkout.orderId);
  const form = new URLSearchParams({ razorpay_payment_id: p2.id, razorpay_order_id: p2.order_id, razorpay_signature: rzpSign(p2.order_id, p2.id) });
  const cb = await realFetch(base + '/api/pay/callback', { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded', Origin: 'https://api.razorpay.com' }, body: form.toString(), redirect: 'manual' });
  assert.strictEqual(cb.status, 302);
  const to = cb.headers.get('location');
  assert.match(to, /^https:\/\/preview\.example\.test\/\?pay_s=[A-Za-z0-9_-]{22}$/);
  assert.ok(!to.includes(p2.id) && !to.includes(p2.order_id) && !to.includes(b2.lead_event_id));
  const st = await payStatus('pay_s=' + to.split('pay_s=')[1]);
  assert.strictEqual(st.status, 'paid');
  assert.strictEqual(st.lead_event_id, b2.lead_event_id);
  // a failed redirect: back with the code, status failed
  const b3 = step1({ email: 'inapp3@example.com', whatsapp_number: '9822233356' });
  const o3 = await payOrder(b3);
  const f3 = capture(o3.body.checkout.orderId, { status: 'failed' });
  const form3 = new URLSearchParams({ 'error[code]': 'BAD_REQUEST_ERROR', 'error[metadata]': JSON.stringify({ payment_id: f3.id, order_id: f3.order_id }) });
  const cb3 = await realFetch(base + '/api/pay/callback', { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: form3.toString(), redirect: 'manual' });
  assert.strictEqual((await payStatus('pay_s=' + cb3.headers.get('location').split('pay_s=')[1])).status, 'failed');
});

test('Fee flow 05.3 (Shubhang, 4 Dec): the same person (email OR WhatsApp number) with an unused payment never pays twice: no order, "You\'ve already paid", and the "Pick your time" link goes at once to the email the payment was made with (at most once in 10 minutes); that visit still can\'t book with it; the payer\'s own visit books', async () => {
  reset();
  const b = step1();
  await payNow(b);
  await lafter._idle();
  sent.length = 0;
  // another visit / device with the payer's number but another email: no order, the link goes to the PAYER's email
  const v2 = step1({ email: 'other-address@example.com' });
  const r1 = await payOrder(v2);
  assert.strictEqual(r1.status, 409);
  assert.deepStrictEqual(r1.body, { ok: false, code: 'already-paid', error: 'You’ve already paid. We’ve just emailed you a link to pick your time.' });
  assert.strictEqual(rzpOrders.length, 1, 'no second order');
  await lafter._idle();
  const links = sent.filter(e => e.subject === 'Got your ₹299 (incl. GST). Next: pick a time');
  assert.strictEqual(links.length, 1);
  assert.strictEqual(links[0].to, 'pay@example.com', 'only the payer\'s own email');
  assert.ok(!sent.some(e => e.to === 'other-address@example.com'));
  const code = links[0].text.match(/\?p=([A-Za-z0-9_-]{22})/)[1];
  // the same email again a minute later: still no order, no second email within 10 minutes
  assert.strictEqual((await payOrder(step1({ whatsapp_number: '9822299999' }))).body.code, 'already-paid');
  await lafter._idle();
  assert.strictEqual(sent.filter(e => e.subject === 'Got your ₹299 (incl. GST). Next: pick a time').length, 1);
  // the other visit can't book with it
  assert.strictEqual((await rawPost('/api/submit-lead', slotFor({ lead_event_id: v2.lead_event_id }))).status, 402);
  assert.strictEqual(calBookingPosts.length, 0);
  // the link books (that's how another device gets to step 2)
  assert.deepStrictEqual(await (await rawPost('/api/pay/resume', { code })).json(), { ok: true, firstName: 'Pay' });
  const booked = await (await rawPost('/api/submit-lead', slotFor({ pay_code: code }))).json();
  assert.strictEqual(booked.success, true);
  assert.strictEqual(calBookingPosts[0].attendee.email, 'pay@example.com');
  assert.strictEqual((await payStatus('lead_event_id=' + b.lead_event_id)).booked, true);
  // used: a new step 1 by the same person is a normal payment again (a new call)
  assert.ok((await payOrder(step1({ lead_event_id: crypto.randomUUID() }))).body.checkout);

  // someone with an upcoming call: "already booked", no order
  reset();
  calByEmail['busy@example.com'] = [{ uid: 'up-1', createdAt: new Date().toISOString(), start: new Date(Date.now() + 86400000).toISOString(), status: 'accepted' }];
  const r = await payOrder(step1({ email: 'busy@example.com', whatsapp_number: '9822233366' }));
  assert.strictEqual(r.status, 409);
  assert.strictEqual(r.body.code, 'already-booked');
  assert.strictEqual(rzpOrders.length, 0);
});

test('Fee flow 07 recovery: 30 minutes after paying with no booking, a "Pick your time" email (/?p= link), a WhatsApp-ready link for Shubhang, a reminder 24 hours later; the link opens step 2 and books; nothing after booking', async () => {
  reset();
  const b = step1({ email: 'late@example.com', name: 'Late Payer', whatsapp_number: '9822233377' });
  await payNow(b);
  await runQueue(() => sent.some(e => e.to === 'late@example.com'));
  const mail = sent.find(e => e.to === 'late@example.com');
  assert.strictEqual(mail.subject, 'Got your ₹299 (incl. GST). Next: pick a time');
  assert.ok(mail.text.startsWith('Hi Late, this is Shubhang from Sahajta AI.\n\nI got your ₹299 (incl. GST) fee. Thank you.\n\nYour call is not booked yet. Please pick a time here:\n'));
  assert.ok(!/slot is held/i.test(mail.text));
  const code = mail.text.match(/\?p=([A-Za-z0-9_-]{22})/)[1];
  assert.ok(sent.some(e => e.subject === 'Paid but didn’t pick a time' && /https:\/\/wa\.me\/919822233377\?text=/.test(e.text)));
  const waAlert = sent.find(e => e.subject === 'Paid but didn’t pick a time');
  const waMsg = decodeURIComponent(waAlert.text.match(/wa\.me\/919822233377\?text=(\S+)/)[1]);
  assert.match(waMsg, /Your ₹299 \(incl\. GST\) payment came through\./);
  assert.ok(!waMsg.includes('352.82'));
  assert.deepStrictEqual(await (await rawPost('/api/pay/resume', { code })).json(), { ok: true, firstName: 'Late' });
  assert.deepStrictEqual(await (await rawPost('/api/pay/resume', { code: 'B'.repeat(22) })).json(), { ok: false, reason: 'invalid' });
  const r = await (await rawPost('/api/submit-lead', slotFor({ pay_code: code }))).json();
  assert.strictEqual(r.success, true);
  assert.strictEqual(calBookingPosts[0].attendee.email, 'late@example.com');
  // Fee flow 06 point g: after booking, the link only opens step 3, until the company details are saved once
  const st3 = await (await rawPost('/api/pay/resume', { code })).json();
  assert.deepStrictEqual([st3.ok, st3.firstName, st3.step], [true, 'Late', 3]);
  assert.match(st3.detailsCode, /^[A-Za-z0-9_-]{22}$/, 'the page goes to the thank-you page with this code');
  await rawPost('/api/company-details', { pay_code: code, company: 'Late Homes', role: 'Owner', city: 'Pune', gstin: '', leads: '3,000+', problem: 'No-shows' });
  assert.deepStrictEqual(await (await rawPost('/api/pay/resume', { code })).json(), { ok: false, reason: 'booked' }, 'saved: the link stops, and says why');
  await runQueue();
  assert.strictEqual(sent.filter(e => e.to === 'late@example.com' && !['One small step before our call', 'Your details are still missing'].includes(e.subject)).length, 1, 'no reminder after booking');
});

test('Fee flow 06.7 + 06.6: a booking without paid = yes is flagged (alert); a paid call cancelled by the host can book once more (alert with a new link); cancelled by them: no', async () => {
  reset();
  await sendWebhook(webhookBody({ uid: 'bk-unpaid', metadata: {} }));
  assert.ok(sent.some(e => e.subject === 'A call was booked without paying' && /bk-unpaid/.test(e.text)));

  reset();
  const b = step1({ email: 'cancel@example.com', whatsapp_number: '9822233388' });
  await payNow(b);
  await rawPost('/api/submit-lead', slotFor({ lead_event_id: b.lead_event_id }));
  const cancelBody = (by) => JSON.stringify({ triggerEvent: 'BOOKING_CANCELLED', payload: {
    uid: 'bk-resume-1', eventTypeId: 7785231, startTime: new Date(Date.now() + 86400000).toISOString(), cancelledBy: by,
    organizer: { email: 'shubhang@sahajta.com' }, attendees: [{ name: 'Pay Person', email: 'cancel@example.com', timeZone: 'Asia/Kolkata' }],
    metadata: { paid: 'yes', lead_event_id: b.lead_event_id }
  } });
  await sendWebhook(cancelBody('cancel@example.com'));
  assert.strictEqual((await store.get('pay:' + b.lead_event_id)).booking.uid, 'bk-resume-1', 'cancelled by them: still used');
  await sendWebhook(cancelBody('shubhang@sahajta.com'));
  const rec = await store.get('pay:' + b.lead_event_id);
  assert.strictEqual(rec.booking, null);
  assert.ok(rec.reentitled);
  const alert = sent.find(e => e.subject === 'Their payment can book again');
  assert.match(alert.text, /\/\?p=[A-Za-z0-9_-]{22}/);
  assert.strictEqual((await (await rawPost('/api/submit-lead', slotFor({ lead_event_id: b.lead_event_id, slotTime: '12:00 PM' }))).json()).success, true);
  assert.strictEqual(calBookingPosts.length, 2);
});

test('Fee flow 06 (6 Dec, 1): a Razorpay test key on the live site is refused: no order, Shubhang is told why', async () => {
  reset();
  const rzp = require(path.join(tmp, 'lib', 'razorpay.js'));
  process.env.VERCEL_ENV = 'production';
  try {
    assert.strictEqual(rzp.configured(), false);
    assert.match(rzp.problem(), /test key \(rzp_test_\) is set on the live site/);
    process.env.RAZORPAY_KEY_ID = 'rzp_live_real';
    // Fee flow 17 point 16: a live key is fine, but never with the store in memory (no Upstash) on Production
    assert.strictEqual(rzp.configured(), false, 'no Upstash on Production: refused');
    assert.match(rzp.problem(), /UPSTASH_REDIS_REST_URL or UPSTASH_REDIS_REST_TOKEN is not set on the live site/);
    process.env.RAZORPAY_KEY_ID = 'rzp_test_abc123';
    const r = await payOrder(step1({ email: 'prodtest@example.com', whatsapp_number: '9822233301' }));
    assert.strictEqual(r.status, 503);
    assert.strictEqual(r.body.code, 'unavailable');
    assert.ok(await waitFor(() => sent.some(e => e.subject === 'A payment could not start' && /test key \(rzp_test_\) is set on the live site/.test(e.text) && /prodtest@example\.com/.test(e.text))));
  } finally { delete process.env.VERCEL_ENV; process.env.RAZORPAY_KEY_ID = 'rzp_test_abc123'; }
  assert.strictEqual(rzpOrders.length, 0);
});

test('Fee flow 06 (6 Dec, 2 + 3): the paid mark needs a paid record; Cal.com made the booking after our timeout: the webhook links the payment', async () => {
  reset();
  // 3: paid = yes with no record (or a visit that never paid) is a booking without paying
  await sendWebhook(JSON.stringify({ triggerEvent: 'BOOKING_CREATED', payload: {
    uid: 'bk-forged', eventTypeId: 7785231, startTime: '2027-11-10T10:35:00.000Z',
    attendees: [{ name: 'Forged', email: 'forged@example.com', timeZone: 'Asia/Kolkata' }],
    metadata: { paid: 'yes', lead_event_id: '11111111-2222-4333-8444-555555555555' }
  } }));
  assert.ok(sent.some(e => e.subject === 'A call was booked without paying' && /bk-forged/.test(e.text) && /no payment of ours matches it/.test(e.text)));
  const unpaidVisit = step1({ email: 'notpaid@example.com', whatsapp_number: '9822233302' });
  await payOrder(unpaidVisit); // an order, never paid
  await sendWebhook(JSON.stringify({ triggerEvent: 'BOOKING_CREATED', payload: {
    uid: 'bk-orderonly', eventTypeId: 7785231, startTime: '2027-11-10T10:35:00.000Z',
    attendees: [{ name: 'Not Paid', email: 'notpaid@example.com', timeZone: 'Asia/Kolkata' }],
    metadata: { paid: 'yes', lead_event_id: unpaidVisit.lead_event_id }
  } }));
  assert.ok(sent.some(e => e.subject === 'A call was booked without paying' && /bk-orderonly/.test(e.text)));

  // 2: paid, Cal.com timed out on our side but made the booking; the person then tries another time: already booked
  reset();
  const b = step1({ email: 'late@example.com', whatsapp_number: '9822233303' });
  await payNow(b);
  const created = (uid) => JSON.stringify({ triggerEvent: 'BOOKING_CREATED', payload: {
    uid, eventTypeId: 7785231, startTime: '2027-11-10T10:35:00.000Z',
    attendees: [{ name: 'Late Person', email: 'late@example.com', timeZone: 'Asia/Kolkata' }],
    videoCallData: { url: 'https://meet.google.com/abc-defg-hij' },
    metadata: { paid: 'yes', lead_event_id: b.lead_event_id }
  } });
  await sendWebhook(created('bk-late'));
  const rec = await store.get('pay:' + b.lead_event_id);
  assert.strictEqual(rec.booking.uid, 'bk-late', 'the payment is used by the booking Cal.com made');
  assert.ok(rec.detailsCode, 'the details link is made as for any booking');
  assert.ok(sent.some(e => e.subject === 'A paid booking was made after all' && /bk-late/.test(e.text) && /late@example\.com/.test(e.text)));
  assert.strictEqual(await store.get('paidemail:late@example.com'), null, 'no longer an unused payment');
  const again = await rawPost('/api/submit-lead', slotFor({ lead_event_id: b.lead_event_id }));
  assert.strictEqual(again.status, 409, 'one call per payment');
  // the same webhook again: nothing new
  const n = sent.length;
  await sendWebhook(created('bk-late'));
  assert.strictEqual(sent.filter(e => e.subject === 'A paid booking was made after all').length, 1);
  // a second booking with the same paid mark: never silent
  await sendWebhook(created('bk-late-2'));
  assert.ok(sent.slice(n).some(e => e.subject === 'One payment has two bookings' && /bk-late-2/.test(e.text) && /bk-late\b/.test(e.text)));
  assert.strictEqual((await store.get('pay:' + b.lead_event_id)).booking.uid, 'bk-late', 'the first booking keeps the payment');
});

test('Fee flow 06 (6 Dec, small): "Try again" never leaves a paid record as "created"', async () => {
  reset();
  const b = step1({ email: 'retry@example.com', whatsapp_number: '9822233304' });
  const o = await payOrder(b);
  const p = capture(o.body.checkout.orderId);
  // the moment of the race: the payment claimed the visit, then "Try again"'s whole-record write put "created" back
  await store.set('paidvisit:' + b.lead_event_id, { paymentId: p.id }, { ttl: 3600 });
  const pay = require(path.join(tmp, 'lib', 'payments.js'));
  const store2 = require(path.join(tmp, 'lib', 'store.js'));
  const realUpdate = store2.update;
  let once = true;
  store2.update = async (key, patch) => {
    const out = await realUpdate(key, patch);
    if (once && key === 'pay:' + b.lead_event_id && !patch.status) { once = false; await realUpdate(key, { status: 'created' }); return Object.assign({}, out, { status: 'created' }); }
    return out;
  };
  // Razorpay's order list misses it this once (so syncOrder doesn't find it first)
  const saved = rzpPayments[p.id]; delete rzpPayments[p.id];
  const realFetch = require(path.join(tmp, 'lib', 'razorpay.js')).fetchPayment;
  require(path.join(tmp, 'lib', 'razorpay.js')).fetchPayment = async (id) => (id === p.id ? saved : realFetch(id));
  try {
    const r = await payOrder(b);
    assert.strictEqual(r.status, 200);
    assert.strictEqual(r.body.paid, true, 'goes on to step 2');
    assert.strictEqual((await store.get('pay:' + b.lead_event_id)).status, 'paid');
  } finally {
    store2.update = realUpdate;
    require(path.join(tmp, 'lib', 'razorpay.js')).fetchPayment = realFetch;
    rzpPayments[p.id] = saved;
  }
  assert.ok(pay);
});

test('Fee flow 05 (6 Dec, 3 + 7): status says booked only for a call that is on (with its details code while step 3 is open); a cancelled or past call is "used" and Pay asks for a new visit', async () => {
  reset();
  const b = step1({ email: 'state@example.com', whatsapp_number: '9822233310' });
  await payNow(b);
  await rawPost('/api/submit-lead', slotFor({ lead_event_id: b.lead_event_id }));
  const st = () => payStatus('lead_event_id=' + b.lead_event_id);
  let s1 = await st();
  const rec = await store.get('pay:' + b.lead_event_id);
  assert.deepStrictEqual([s1.status, s1.booked, s1.used, s1.detailsCode], ['paid', true, undefined, rec.detailsCode], 'point 7: the details code goes back');
  assert.strictEqual((await payOrder(b)).body.code, 'already-booked');
  // their own cancel
  await store.update('pay:' + b.lead_event_id, { booking: Object.assign({}, rec.booking, { cancelledAt: Date.now() }) });
  s1 = await st();
  assert.deepStrictEqual([s1.booked, s1.used, s1.detailsCode], [false, true, undefined]);
  const again = await payOrder(b);
  assert.deepStrictEqual([again.status, again.body.code], [409, 'used'], 'Pay on this visit: a new visit, never "already booked"');
  // the call is over (45 minutes after its start)
  await store.update('pay:' + b.lead_event_id, { booking: Object.assign({}, rec.booking, { start: new Date(Date.now() - 46 * 60000).toISOString() }) });
  s1 = await st();
  assert.deepStrictEqual([s1.booked, s1.used], [false, true]);
  // a new visit by the same person pays normally
  const fresh = await payOrder(step1({ email: 'state@example.com', whatsapp_number: '9822233310' }));
  assert.strictEqual(fresh.status, 200);
  assert.ok(fresh.body.checkout && fresh.body.checkout.orderId);
  // step 3 saved: no details code any more
  await store.update('pay:' + b.lead_event_id, { booking: rec.booking, company: { company: 'X' } });
  s1 = await st();
  assert.deepStrictEqual([s1.booked, s1.detailsCode], [true, undefined]);
});

test('Fee flow 05 (6 Dec, 11): the booking reply was lost and another time picked: "already booked" with that booking\'s own time and details code (step 3 opens); none once step 3 is saved', async () => {
  reset();
  const b = step1({ email: 'lost@example.com', whatsapp_number: '9822233311' });
  await payNow(b);
  assert.strictEqual((await (await rawPost('/api/submit-lead', slotFor({ lead_event_id: b.lead_event_id }))).json()).success, true);
  const r = await rawPost('/api/submit-lead', slotFor({ lead_event_id: b.lead_event_id, slotTime: '12:00 PM' }));
  const j = await r.json();
  const rec = await store.get('pay:' + b.lead_event_id);
  assert.strictEqual(r.status, 409);
  assert.strictEqual(j.code, 'already-booked');
  assert.strictEqual(j.booking.detailsCode, rec.detailsCode);
  assert.deepStrictEqual([j.booking.slotDate, j.booking.slotTime], [day(), '11:00 AM'], 'the booking\'s own time, not the one just picked');
  assert.strictEqual(calBookingPosts.length, 1, 'no second booking');
  await store.update('pay:' + b.lead_event_id, { company: { company: 'X' } });
  const j2 = await (await rawPost('/api/submit-lead', slotFor({ lead_event_id: b.lead_event_id, slotTime: '12:00 PM' }))).json();
  assert.strictEqual(j2.booking, undefined);
});

test('Fee flow 05 (6 Dec, 4 + 10): an old link says why it no longer works; /thank-you?d= gets the slot and reschedule link only while the call is on', async () => {
  reset();
  const payments = require(path.join(tmp, 'lib', 'payments.js'));
  const b = step1({ email: 'oldlink@example.com', whatsapp_number: '9822233312' });
  await payNow(b);
  const code = await payments.payCodeFor(b.lead_event_id);
  await rawPost('/api/submit-lead', slotFor({ pay_code: code }));
  const rec = await store.get('pay:' + b.lead_event_id);
  const dres = async () => (await rawPost('/api/details/resume', { code: rec.detailsCode })).json();
  let d = await dres();
  assert.deepStrictEqual([d.ok, d.active, d.state, d.slotTime], [true, true, 'active', '11:00 AM']);
  assert.ok('rescheduleUrl' in d);
  await store.update('pay:' + b.lead_event_id, { company: { company: 'X' } });
  assert.deepStrictEqual(await (await rawPost('/api/pay/resume', { code })).json(), { ok: false, reason: 'booked' });
  await store.update('pay:' + b.lead_event_id, { company: null, booking: Object.assign({}, rec.booking, { cancelledAt: Date.now() }) });
  d = await dres();
  assert.deepStrictEqual([d.ok, d.active, d.state], [true, false, 'cancelled']);
  assert.ok(!('slotDate' in d) && !('rescheduleUrl' in d) && !('bookingCode' in d), 'point 10: no slot or link for a cancelled call');
  assert.deepStrictEqual(await (await rawPost('/api/pay/resume', { code })).json(), { ok: false, reason: 'cancelled' });
  await store.update('pay:' + b.lead_event_id, { booking: Object.assign({}, rec.booking, { start: new Date(Date.now() - 46 * 60000).toISOString() }) });
  d = await dres();
  assert.deepStrictEqual([d.active, d.state, d.slotDate], [false, 'past', undefined]);
  assert.deepStrictEqual(await (await rawPost('/api/pay/resume', { code })).json(), { ok: false, reason: 'past' });
});

test('Fee flow 05 (6 Dec, 9): /api/step3-failed only for a paid booking whose step 3 is open, and an IP limit', async () => {
  reset();
  const unpaid = step1({ email: 'np3@example.com', whatsapp_number: '9822233313' });
  await payOrder(unpaid);
  const fail = async (body, ip) => (await rawPost('/api/step3-failed', Object.assign({ answers: { company: 'X' } }, body), { 'X-Forwarded-For': ip || '10.9.9.1' })).json();
  assert.strictEqual((await fail({ lead_event_id: unpaid.lead_event_id })).result, 'not-booked');
  assert.strictEqual((await fail({ lead_event_id: crypto.randomUUID() })).result, 'no-record');
  const b = step1({ email: 'ok3@example.com', whatsapp_number: '9822233314' });
  await payNow(b);
  assert.strictEqual((await fail({ lead_event_id: b.lead_event_id })).result, 'not-booked', 'paid but no booking yet');
  await rawPost('/api/submit-lead', slotFor({ lead_event_id: b.lead_event_id }));
  assert.strictEqual((await fail({ lead_event_id: b.lead_event_id })).result, 'alerted');
  assert.ok(sent.some(e => e.subject === 'Step 3 could not be saved'));
  await store.del('step3fail:' + b.lead_event_id);
  await store.update('pay:' + b.lead_event_id, { company: { company: 'X' } });
  assert.strictEqual((await fail({ lead_event_id: b.lead_event_id })).result, 'done');
  for (let i = 0; i < 10; i++) await fail({ lead_event_id: crypto.randomUUID() }, '10.9.9.2');
  assert.strictEqual((await fail({ lead_event_id: b.lead_event_id }, '10.9.9.2')).result, 'too-many');
});

test('Fee flow 05 (6 Dec, 2): a "Pick your time" link (/?p=) with no times in 7 days sends the "no times" signal', async () => {
  reset();
  const payments = require(path.join(tmp, 'lib', 'payments.js'));
  const b = step1({ name: 'Nita Rao', email: 'notimes@example.com', whatsapp_number: '9822233315' });
  await payNow(b);
  await store.del('lead:' + b.lead_event_id); // the visit's lead record is gone (older than 24 hours)
  const code = await payments.payCodeFor(b.lead_event_id);
  const r = await (await rawPost('/api/lead-signal', { kind: 'no_times', pay_code: code })).json();
  assert.strictEqual(r.ok, true);
  assert.ok(/^(sent|noted|gmail-not-configured)/.test(r.result), r.result);
  if (r.result === 'sent') assert.ok(sent.some(e => e.subject === 'No times shown: Nita Rao'));
  assert.strictEqual((await (await rawPost('/api/lead-signal', { kind: 'didnt_book', pay_code: code })).json()).result, 'skipped:pay-link');
  assert.strictEqual((await (await rawPost('/api/lead-signal', { kind: 'no_times', pay_code: 'C'.repeat(22) })).json()).result, 'skipped:not-unused');
});

test('Fee flow 05 step 3: company details only after a booking; a bad GSTIN or band is refused; CompanyFormDone goes once with {id}-company', async () => {
  reset();
  const b = step1({ email: 'co@example.com', whatsapp_number: '9822233399' });
  await payNow(b);
  const co = { lead_event_id: b.lead_event_id, company: 'Skyline Homes', role: 'Director', city: 'Pune', gstin: '27AAPFU0939F1ZV', leads: '300–1,000', problem: 'No-shows' };
  assert.strictEqual((await rawPost('/api/company-details', co)).status, 400, 'not booked yet');
  await rawPost('/api/submit-lead', slotFor({ lead_event_id: b.lead_event_id }));
  assert.strictEqual((await rawPost('/api/company-details', Object.assign({}, co, { gstin: 'NOTAGSTIN' }))).status, 400);
  assert.strictEqual((await rawPost('/api/company-details', Object.assign({}, co, { leads: '5' }))).status, 400);
  assert.strictEqual((await rawPost('/api/company-details', Object.assign({}, co, { company: '' }))).status, 400);
  metaCalls.length = 0;
  const r = await (await rawPost('/api/company-details', co)).json();
  assert.deepStrictEqual(r, { ok: true, eventId: b.lead_event_id + '-company', test: true });
  await rawPost('/api/company-details', co);
  await lafter._idle();
  assert.deepStrictEqual(metaCalls.filter(m => m.event.event_name === 'CompanyFormDone').map(m => m.event.event_id), [b.lead_event_id + '-company']);
  assert.strictEqual((await store.get('pay:' + b.lead_event_id)).company.gstin, '27AAPFU0939F1ZV');
});

test('Fee flow 07 reminder: paid, no time picked: email 2 (24 h later) is its own email, "Your call still needs a time" (Shubhang\'s 1 Dec copy), not a reply', async () => {
  reset();
  const b = step1({ email: 'thread7@example.com', name: 'Tara Shah', whatsapp_number: '9822233378' });
  await payNow(b);
  await runQueue(() => sent.filter(e => e.to === 'thread7@example.com').length >= 2);
  const [first, second] = sent.filter(e => e.to === 'thread7@example.com');
  assert.strictEqual(first.subject, 'Got your ₹299 (incl. GST). Next: pick a time');
  assert.strictEqual(second.subject, 'Your call still needs a time');
  assert.ok(!first.inReplyTo && !second.inReplyTo);
  assert.ok(second.text.startsWith('Hi Tara, Shubhang here.\n\nThanks again for paying the ₹299 (incl. GST) fee.'));
});

test('Fee flow 13: a paid booking can be moved twice (counted on our server from Cal.com\'s webhook, once per move); the third move is refused by /api/reschedule; a move through Cal.com\'s own link past the limit alerts Shubhang; the payment follows the moved booking', async () => {
  reset();
  const b = step1({ email: 'mover@example.com', whatsapp_number: '9822233390' });
  await payNow(b);
  await rawPost('/api/submit-lead', slotFor({ lead_event_id: b.lead_event_id }));
  const md = { paid: 'yes', lead_event_id: b.lead_event_id };
  const day = new Date(Date.now() + 2 * 86400000 + 5.5 * 3600000).toISOString().slice(0, 10);
  const go = async (uid) => { const r = await post('/api/reschedule', { uid, slotDate: day, slotTime: '11:30 AM', timezone: 'Asia/Kolkata' }); return { status: r.status, d: await r.json() }; };
  const moved = (uid, from) => JSON.stringify({ triggerEvent: 'BOOKING_RESCHEDULED', payload: {
    uid, rescheduleUid: from, eventTypeId: 7785231, startTime: new Date(Date.now() + 3 * 86400000).toISOString(),
    organizer: { email: 'shubhang@sahajta.com' }, attendees: [{ name: 'Mo Ver', email: 'mover@example.com', timeZone: 'Asia/Kolkata' }], metadata: md
  } });
  const soon = new Date(Date.now() + 86400000).toISOString();
  for (const u of ['bk-mv0', 'bk-mv1', 'bk-mv2']) { calStart[u] = soon; calMeta[u] = md; }
  assert.strictEqual((await go('bk-mv0')).status, 200, 'move 1');
  await sendWebhook(moved('bk-mv1', 'bk-mv0'));
  await sendWebhook(moved('bk-mv1', 'bk-mv0')); // the same webhook twice counts once
  assert.strictEqual((await store.get('pay:' + b.lead_event_id)).moves, 1);
  assert.strictEqual((await store.get('pay:' + b.lead_event_id)).booking.uid, 'bk-mv1', 'the payment follows the moved booking');
  assert.strictEqual((await go('bk-mv1')).status, 200, 'move 2');
  await sendWebhook(moved('bk-mv2', 'bk-mv1'));
  const calls = rescheduleCalls.length;
  assert.deepStrictEqual((await go('bk-mv2')).d, { ok: false, code: 'limit', limit: 2 });
  assert.strictEqual(rescheduleCalls.length, calls, 'Cal.com is never asked for the third move');
  assert.strictEqual(sent.filter(e => e.subject === 'A call was moved more times than allowed').length, 0);
  // a third move through Cal.com's own link can't be blocked: Shubhang is told, once (Cal.com's record says the lead moved it)
  calWho['bk-mv3'] = { moved: 'mover@example.com' };
  await sendWebhook(moved('bk-mv3', 'bk-mv2'));
  await sendWebhook(moved('bk-mv3', 'bk-mv2'));
  assert.strictEqual(sent.filter(e => e.subject === 'A call was moved more times than allowed').length, 1);
  // a booking without our payment (the free call) is never limited
  calStart['bk-free'] = soon;
  assert.strictEqual((await go('bk-free')).status, 200);
});

test('Fee flow 13 (4 Dec night): only the lead\'s moves count (Shubhang\'s own move in Cal.com does not); two quick moves can\'t both pass the limit; a host cancel starts the count again', async () => {
  reset();
  const b = step1({ email: 'mover2@example.com', whatsapp_number: '9822233391' });
  await payNow(b);
  await rawPost('/api/submit-lead', slotFor({ lead_event_id: b.lead_event_id }));
  const md = { paid: 'yes', lead_event_id: b.lead_event_id };
  const day = new Date(Date.now() + 2 * 86400000 + 5.5 * 3600000).toISOString().slice(0, 10);
  const go = async (uid, time) => { const r = await post('/api/reschedule', { uid, slotDate: day, slotTime: time || '11:30 AM', timezone: 'Asia/Kolkata' }); return { status: r.status, d: await r.json() }; };
  const moved = (uid, from, by) => JSON.stringify({ triggerEvent: 'BOOKING_RESCHEDULED', payload: Object.assign({
    uid, rescheduleUid: from, eventTypeId: 7785231, startTime: new Date(Date.now() + 3 * 86400000).toISOString(),
    organizer: { email: 'shubhang@sahajta.com' }, attendees: [{ name: 'Mo Ver', email: 'mover2@example.com', timeZone: 'Asia/Kolkata' }], metadata: md
  }, by ? { rescheduledBy: by } : {}) });
  const soon = new Date(Date.now() + 86400000).toISOString();
  for (const u of ['bk-host0', 'bk-host1', 'bk-host2', 'bk-host3']) { calStart[u] = soon; calMeta[u] = md; }
  // Shubhang moves it himself in Cal.com: not counted, the booking follows
  await sendWebhook(moved('bk-host1', 'bk-host0', 'shubhang@sahajta.com'));
  let rec = await store.get('pay:' + b.lead_event_id);
  assert.strictEqual(rec.moves || 0, 0, 'the host\'s move is not the lead\'s');
  assert.strictEqual(rec.booking.uid, 'bk-host1');
  assert.strictEqual(sent.filter(e => e.subject === 'A call was moved more times than allowed').length, 0);
  // the lead moves once through our site (counted once, also when its webhook comes)
  assert.strictEqual((await go('bk-host1')).status, 200);
  await sendWebhook(moved('bk-host2', 'bk-host1'));
  assert.strictEqual((await store.get('pay:' + b.lead_event_id)).moves, 1);
  // two quick moves at the same moment (the webhook of the first not here yet): only one passes
  const [x, y] = await Promise.all([go('bk-host2', '11:30 AM'), go('bk-host2', '12:00 PM')]);
  assert.deepStrictEqual([x.status, y.status].sort(), [200, 409]);
  assert.strictEqual((await store.get('pay:' + b.lead_event_id)).moves, 2);
  // Shubhang cancels the call: the payment can book once more, with 2 moves again
  const payments = require(path.join(tmp, 'lib', 'payments.js'));
  assert.strictEqual(await payments.reEntitle(b.lead_event_id, 'cancelled by Sahajta'), true);
  rec = await store.get('pay:' + b.lead_event_id);
  assert.strictEqual(rec.moves, 0);
  assert.strictEqual((await payments.moveAllowed(md)).ok, true);
  const res = await payments.reserveMove(md, 'bk-new1');
  assert.strictEqual(res.slot, 1, 'the count starts again');
});

test('Fee flow 07 emails: Shubhang\'s final 1 Dec copy word for word, the fee written "₹299 (incl. GST)"; never "Your slot is still waiting"; a blank first name reads "there", never "Hi ,"', () => {
  const emails = require(path.join(tmp, 'lib', 'emails.js'));
  const r = emails.payRecoveryEmail({ first: '', link: 'https://x/?p=abc' });
  assert.strictEqual(r.subject, 'Got your ₹299 (incl. GST). Next: pick a time');
  assert.strictEqual(r.text, 'Hi there, this is Shubhang from Sahajta AI.\n\nI got your ₹299 (incl. GST) fee. Thank you.\n\nYour call is not booked yet. Please pick a time here:\nhttps://x/?p=abc\n\nIt takes about a minute.\n\nOn the call, we will:\n1. See how your leads come in\n2. Find where they go cold\n3. Make a plan to fix it\n\nLink not working? Or no time suits you? Just reply with a time. I will book it or send you the closest one.\n\nTalk soon,\nShubhang');
  const r2 = emails.payReminderEmail({ first: 'Asha', link: 'https://x/?p=abc' });
  assert.strictEqual(r2.subject, 'Your call still needs a time');
  assert.strictEqual(r2.text, 'Hi Asha, Shubhang here.\n\nThanks again for paying the ₹299 (incl. GST) fee.\n\nYour call is not booked yet. Please pick a time here:\nhttps://x/?p=abc\n\nIt takes about a minute.\n\nOn the call, we will find where your leads go cold. Then we will plan how to fix it.\n\nLink not working? Or no time suits you? Just reply with a time. I will book it or send you the closest one.\n\nTalk soon,\nShubhang');
  for (const t of [r.text, r2.text]) assert.ok(!/slot/i.test(t), 'nothing is held');
  // the HTML shows the link as short text "Pick your time" (like the other emails); the plain copy keeps the address
  for (const t of [r, r2]) {
    const html = emails.toHtml(t.htmlText, t.boldLines);
    assert.ok(html.includes('>Pick your time</a>') && html.includes('href="https://x/?p=abc"'));
    assert.ok(!/>https:\/\/x\/\?p=abc</.test(html), 'no raw address as the link text');
  }
  const inv = emails.invoiceEmail({ first: 'Asha' });
  assert.strictEqual(inv.subject, 'Your GST invoice for the ₹299 (incl. GST) application fee');
  assert.strictEqual(inv.html, '<p>Hi Asha,</p><p>Your GST invoice for the Lead Conversion Clarity Call application fee is attached.</p><p>If we work together, this ₹299 comes off your first bill.</p><p>Shubhang</p>');
});

test('Fee flow 07 refund (Shubhang, 17 Dec): marked refunded, and a call that is on is cancelled in Cal.com, once, with an email to Shubhang', async () => {
  reset();
  const b = step1({ email: 'refund@example.com', whatsapp_number: '9822233311' });
  const { p } = await payNow(b);
  await rawPost('/api/submit-lead', slotFor({ lead_event_id: b.lead_event_id }));
  const uid = (await store.get('pay:' + b.lead_event_id)).booking.uid;
  const hook = { event: 'refund.processed', payload: { refund: { entity: { id: 'rfnd_1', payment_id: p.id, amount: 29900 } }, payment: { entity: p } } };
  const r = await (await rzpHook(hook)).json();
  assert.strictEqual(r.result, 'refunded');
  await lafter._idle();
  assert.strictEqual((await store.get('pay:' + b.lead_event_id)).status, 'refunded');
  assert.deepStrictEqual(calCancels, [{ uid, reason: 'The application fee was refunded' }]);
  assert.ok(sent.some(e => e.subject === 'Call cancelled after a full refund'));
  assert.ok(!sent.some(e => e.subject === 'Refunded, and they have a call booked'));
  await rzpHook(hook); await lafter._idle();
  assert.strictEqual(calCancels.length, 1, 'Razorpay sending it again cancels nothing more');
});

test('Refund (17 Dec): the call is kept, with an alert, when they have another paid payment left or Cal.com refuses', async () => {
  reset();
  const b = step1({ email: 'keep@example.com', whatsapp_number: '9822233312' });
  const { p } = await payNow(b);
  await rawPost('/api/submit-lead', slotFor({ lead_event_id: b.lead_event_id }));
  const b2 = step1({ email: 'keep@example.com', whatsapp_number: '9822233312' });
  await payNow(b2); // a second payment, not booked yet
  await rzpHook({ event: 'refund.processed', payload: { refund: { entity: { id: 'rfnd_k1', payment_id: p.id, amount: 29900 } }, payment: { entity: p } } });
  await lafter._idle();
  assert.strictEqual(calCancels.length, 0);
  const kept = sent.find(e => e.subject === 'Refunded, and they have a call booked');
  assert.ok(kept && /another paid payment/.test(kept.text));

  reset(); calCancelFails = true;
  const c = step1({ email: 'refuse@example.com', whatsapp_number: '9822233313' });
  const { p: pc } = await payNow(c);
  await rawPost('/api/submit-lead', slotFor({ lead_event_id: c.lead_event_id }));
  await rzpHook({ event: 'refund.processed', payload: { refund: { entity: { id: 'rfnd_k2', payment_id: pc.id, amount: 29900 } }, payment: { entity: pc } } });
  await lafter._idle();
  const refused = sent.find(e => e.subject === 'Refunded, and they have a call booked');
  assert.ok(refused && /Cal\.com refused/.test(refused.text));
  assert.ok(!sent.some(e => e.subject === 'Call cancelled after a full refund'));
});

test('Fee flow 09: "didn\'t book" acts on the payment: not paid -> nothing (row 12 covers it); paid, no time -> Shubhang\'s email but never the old nudges; booked -> nothing', async () => {
  reset();
  const unpaid = lead({ email: 'unpaid9@example.com', _unpaid: true });
  await post('/api/lead', unpaid);
  assert.strictEqual((await (await post('/api/lead-signal', { kind: 'didnt_book', lead_event_id: unpaid.lead_event_id })).json()).result, 'skipped:unpaid');
  const paid = lead({ email: 'paid9@example.com', whatsapp_number: '9811110091' });
  await post('/api/lead', paid);
  assert.strictEqual((await (await post('/api/lead-signal', { kind: 'didnt_book', lead_event_id: paid.lead_event_id })).json()).result, 'sent');
  await runQueue();
  assert.strictEqual(sent.filter(e => e.to === 'paid9@example.com').length, 0, 'no nudge emails');
  const booked = lead({ email: 'booked9@example.com', whatsapp_number: '9811110092' });
  await post('/api/lead', booked);
  await store.update('pay:' + booked.lead_event_id, { booking: { uid: 'x' } });
  assert.strictEqual((await (await post('/api/lead-signal', { kind: 'didnt_book', lead_event_id: booked.lead_event_id })).json()).result, 'skipped:booked');
});

test('Fee flow 10: WhatsApp numbers compare as E.164 digits; the GSTIN check digit; step 3 needs company, role, city, a band and a problem', async () => {
  const cal = require(path.join(tmp, 'lib', 'cal.js'));
  for (const v of ['+91 98765 43210', '09876543210', '9876543210', '919876543210', '0091 98765 43210']) assert.strictEqual(cal.normPhone(v), '919876543210', v);
  assert.strictEqual(cal.normPhone('+971 50 123 4567'), '971501234567');
  assert.strictEqual(cal.phoneFromNotes('TEST BOOKING\nWhatsApp: +91 98765 43210'), '919876543210');
  const pay = require(path.join(tmp, 'lib', 'payments.js'));
  assert.strictEqual(pay.gstinValid('29ABSCS8297F1ZB'), true);
  assert.strictEqual(pay.gstinValid('29ABSCS8297F1ZC'), false, 'one wrong character');
  assert.strictEqual(pay.gstinValid('27ABCDE1234F1Z5'), false, 'right shape, wrong check digit');
  const ok = { company: 'Skyline', role: 'Director', city: 'Pune', gstin: '', leads: '3,000+', problem: 'No-shows' };
  assert.strictEqual(pay.validateCompany(ok).ok, true);
  for (const [k, v] of [['role', ''], ['city', ''], ['role', 'r'.repeat(61)], ['city', 'c'.repeat(61)], ['company', ''], ['leads', ''], ['problem', 'Other']])
    assert.strictEqual(pay.validateCompany(Object.assign({}, ok, { [k]: v })).ok, false, k);
});

test('Step 3, the new form (28 Dec): what it needs; a page still open with the old form is checked by the old rules', async () => {
  const pay = require(path.join(tmp, 'lib', 'payments.js'));
  const bad = (extra) => pay.validateCompany(Object.assign({}, NEW_ANSWERS, extra)).errors;
  assert.deepStrictEqual(bad({}), []);
  for (const leads of ['0', '7', '9999999', 450]) assert.deepStrictEqual(bad({ leads }), [], String(leads));
  for (const leads of ['', '12345678', '1,000', '-5', '4.5', 'about 50', '500-600', '1.5k', '2 lakh', '300–1,000', '٣٠٠']) assert.deepStrictEqual(bad({ leads }), ['leads'], leads);
  for (const k of ['company', 'business', 'city', 'lead_sources', 'crm', 'first_call']) {
    assert.deepStrictEqual(bad({ [k]: ' ' }), [k]);
    assert.deepStrictEqual(bad({ [k]: undefined }), [k]);
  }
  for (const [k, max] of [['business', 60], ['crm', 60], ['lead_sources', 300]]) assert.deepStrictEqual([bad({ [k]: 'x'.repeat(max) }), bad({ [k]: 'x'.repeat(max + 1) })], [[], [k]]);
  assert.deepStrictEqual(bad({ first_call: 'Tomorrow' }), ['first_call'], 'only from its list');
  assert.deepStrictEqual(bad({ gstin: 'NOTAGSTIN' }), ['gstin']);
  assert.deepStrictEqual(pay.validateCompany(NEW_ANSWERS).c.more, { business: 'Builder or developer', lead_sources: 'Meta ads, 99acres', crm: 'LeadRat', first_call: 'Under 5 min' });
  // The old form: a typed number, or a question left out, is not its answer
  assert.deepStrictEqual(pay.validateCompany(ANSWERS).errors, []);
  assert.deepStrictEqual(pay.validateCompany(Object.assign({}, ANSWERS, { leads: '450' })).errors, ['leads']);
  assert.deepStrictEqual(pay.validateCompany(Object.assign({}, NEW_ANSWERS, { role: '' })).errors, ['role', 'leads', 'problem']);
});

test('Fee flow 05.4 + 05.5 + 05.9 (Shubhang, 4 Dec): status says whether the order has a payment (none / failed / pending) so a closed checkout is never called a failure while UPI is still going; "Try again" and a failure report always ask Razorpay first (an order that is already paid goes to step 2); the "Pick your time" email is due 5 minutes after paying', async () => {
  reset();
  const b = step1({ email: 'upi5@example.com', whatsapp_number: '9822233395' });
  const o = await payOrder(b);
  const orderId = o.body.checkout.orderId;
  // checkout closed with nothing tried: no payment on the order
  assert.strictEqual((await payStatus('lead_event_id=' + b.lead_event_id)).attempt, 'none');
  // a UPI payment still going on in the app (Razorpay: created): pending, never "failed"
  const upi = capture(orderId, { status: 'created' });
  await new Promise(r => setTimeout(r, 3100)); // one look every 3 s
  const st = await payStatus('lead_event_id=' + b.lead_event_id);
  assert.deepStrictEqual([st.status, st.attempt], ['pending', 'pending']);
  // only a failed try: failed
  upi.status = 'failed';
  await new Promise(r => setTimeout(r, 3100));
  assert.strictEqual((await payStatus('lead_event_id=' + b.lead_event_id)).attempt, 'failed');
  // the money went through after all, then "Try again" at once (inside the 3-second window): paid, no second checkout
  await payStatus('lead_event_id=' + b.lead_event_id);
  capture(orderId);
  const again = await payOrder(b);
  assert.deepStrictEqual(again.body, { ok: true, paid: true, feeValue: 299 });
  assert.strictEqual(rzpOrders.length, 1);

  // "Order already paid" inside Razorpay's window: the failure report finds the order paid -> step 2
  reset();
  const c = step1({ email: 'dup5@example.com', whatsapp_number: '9822233396' });
  const oc = await payOrder(c);
  await payStatus('lead_event_id=' + c.lead_event_id); // a look just now (the 3-second window)
  capture(oc.body.checkout.orderId);
  const rep = await (await rawPost('/api/pay/failed', { lead_event_id: c.lead_event_id, payment_id: '' })).json();
  assert.strictEqual(rep.status, 'paid');

  // the "Pick your time" email: queued for 5 minutes after paying
  reset();
  const d = step1({ email: 'five5@example.com', whatsapp_number: '9822233397' });
  const t0 = Date.now();
  await payNow(d);
  await lafter._idle();
  const due = published.map(p => p.notBefore * 1000).filter(x => x > t0 + 4 * 60000 && x < t0 + 6 * 60000 + 5000);
  assert.ok(due.length >= 1, 'a job about 5 minutes after paying');
  assert.ok(!published.some(p => Math.abs(p.notBefore * 1000 - (t0 + 30 * 60000)) < 60000), 'nothing at 30 minutes');
});

test('Fee flow 05 (4 Dec night): point 8 is dropped: a payment still going on elsewhere never blocks a new order (never miss a payer); if both go through, "They may have paid twice"', async () => {
  reset();
  const a = step1({ email: 'twodev@example.com', whatsapp_number: '9822233371' });
  const oa = await payOrder(a);
  const pa = capture(oa.body.checkout.orderId, { status: 'created' }); // the UPI app is open on device A
  const b = step1({ email: 'twodev@example.com', whatsapp_number: '9822233371' }); // device B
  const ob = await payOrder(b);
  assert.ok(ob.body.checkout, 'device B can pay');
  pa.status = 'captured';
  await rzpHook({ event: 'payment.captured', payload: { payment: { entity: pa } } });
  await rzpHook({ event: 'payment.captured', payload: { payment: { entity: capture(ob.body.checkout.orderId) } } });
  await lafter._idle();
  assert.strictEqual(sent.filter(e => e.subject === 'They may have paid twice').length, 1);
});

test('Fee flow 05 (4 Dec night) point b: after a refund the same browser gets a NEW order (Razorpay refuses the old one) and the new payment counts', async () => {
  reset();
  const b = step1({ email: 'refund-again@example.com', whatsapp_number: '9822233379' });
  const { p } = await payNow(b);
  await rzpHook({ event: 'refund.processed', payload: { refund: { entity: { id: 'rfnd_x', payment_id: p.id, amount: 29900 } }, payment: { entity: Object.assign({}, p, { refund_status: 'full', amount_refunded: 29900 }) } } });
  await lafter._idle();
  const again = await payOrder(b);
  assert.ok(again.body.checkout);
  assert.notStrictEqual(again.body.checkout.orderId, p.order_id, 'a new order');
  const p2 = capture(again.body.checkout.orderId);
  assert.strictEqual((await verifyPay(b.lead_event_id, p2)).status, 'paid');
  assert.ok(!sent.some(e => e.subject === 'Charged twice: please refund one payment'));
});

test('Fee flow 05 points 10 + 13 (4 Dec): the "already paid" email goes at most once an hour per person (by email or by number); a TEST_EMAILS payment never blocks a real try from the same number', async () => {
  reset();
  const a = step1({ email: 'hour@example.com', whatsapp_number: '9822233373' });
  await payNow(a);
  await lafter._idle();
  sent.length = 0;
  const msgs = [];
  for (const over of [{ email: 'hour@example.com' }, { email: 'other-hour@example.com' }, { email: 'hour@example.com', whatsapp_number: '9822299998' }]) {
    const r = await payOrder(step1(Object.assign({ whatsapp_number: '9822233373' }, over)));
    assert.strictEqual(r.body.code, 'already-paid');
    msgs.push(r.body.error);
  }
  await lafter._idle();
  assert.strictEqual(sent.filter(e => e.subject === 'Got your ₹299 (incl. GST). Next: pick a time').length, 1, 'one email in the hour');
  // point d: the screen says what happened
  assert.deepStrictEqual(msgs, ['You’ve already paid. We’ve just emailed you a link to pick your time.', 'You’ve already paid. Check your email for the link to pick your time.', 'You’ve already paid. Check your email for the link to pick your time.']);
  // point 2: another email than the payer's -> Shubhang gets both emails and the link
  const alert = sent.find(e => e.subject === 'Already paid, but with another email');
  assert.ok(alert && /Paid with: hour@example\.com/.test(alert.text) && /Typed now: other-hour@example\.com/.test(alert.text) && /\/\?p=[A-Za-z0-9_-]{22}/.test(alert.text));
  // a test payment (TEST_EMAILS) by this number: a real email from the same number pays as normal
  reset();
  const cfgLib = require(path.join(tmp, 'lib', 'config.js'));
  const realIsTest = cfgLib.isTest;
  cfgLib.isTest = (e) => String(e || '').toLowerCase() === 'tester@example.com'; // as on production
  try {
    await payNow(step1({ email: 'tester@example.com', whatsapp_number: '9822233374' }));
    const real = await payOrder(step1({ email: 'real-person@example.com', whatsapp_number: '9822233374' }));
    assert.ok(real.body.checkout, 'not blocked by the test payment');
    // and the tester can pay again (Shubhang, 29 Dec: the same email and number for every test)
    assert.ok((await payOrder(step1({ email: 'tester@example.com', whatsapp_number: '9822233374' }))).body.checkout, 'a new test');
  } finally { cfgLib.isTest = realIsTest; }
});

test('Repeat tests (29 Dec): a TEST_EMAILS address pays and books again and again with the same email and number; its earlier test call is cancelled, a real call on that number never is', async () => {
  reset();
  process.env.ODOO_V2 = 'on';
  const me = { email: 'Tester@example.com', whatsapp_number: '9822233376' };
  const upcoming = (uid, email, visit) => { calAttendee[uid] = email; return { uid, createdAt: new Date().toISOString(), start: new Date(Date.now() + 2 * 86400000).toISOString(), status: 'accepted', metadata: { lead_event_id: visit } }; };
  try {
    // someone else's real call and real unused payment carry the same number
    calUpcoming.push(Object.assign(upcoming('bk-real', 'real@example.com', 'x'), { attendees: [{ email: 'real@example.com' }], bookingFieldsResponses: { notes: 'WhatsApp: +91 98222 33376' } }));
    const real = step1({ email: 'real@example.com', whatsapp_number: me.whatsapp_number });
    await store.set('pay:' + real.lead_event_id, { leadEventId: real.lead_event_id, status: 'paid', paymentId: 'pay_real', paidAt: Date.now(), name: 'Real', email: real.email, phone: real.whatsapp_number });
    for (const k of ['paidemail:real@example.com', 'paidphone:919822233376']) await store.set(k, { id: real.lead_event_id });

    let last = null;
    for (let i = 1; i <= 3; i++) {
      const b = step1(me);
      assert.strictEqual((await rawPost('/api/lead', b)).status, 200);
      const { v } = await payNow(b);
      assert.strictEqual(v.status, 'paid', 'test ' + i + ' pays');
      if (last) assert.ok(calCancels.some(c => c.uid === last.uid && c.reason === 'Test booking, cancelled for the next test'), 'the call before is cancelled');
      calByEmail['tester@example.com'] = last ? [Object.assign(last, { status: 'cancelled' })] : [];
      const r = await rawPost('/api/submit-lead', slotFor({ lead_event_id: b.lead_event_id }));
      assert.strictEqual(r.status, 200, 'test ' + i + ' books');
      last = upcoming('bk-resume-' + calBookingPosts.length, 'tester@example.com', b.lead_event_id);
      calByEmail['tester@example.com'] = [last];
      // the same visit sent again keeps its own call and payment
      await rawPost('/api/lead', b);
      await lafter._idle();
      assert.ok(!calCancels.some(c => c.uid === last.uid), 'its own call stays');
      assert.strictEqual((await payOrder(b)).body.code, 'already-booked');
    }
    assert.strictEqual(calBookingPosts.length, 3);
    assert.deepStrictEqual(calCancels.map(c => c.uid), ['bk-resume-1', 'bk-resume-2']);
    assert.ok(!sent.some(e => /Tried to book again|They may have paid twice|Already paid/.test(e.subject)));

    // paid with no time, then a new test: a new payment, not "already paid"
    await payNow(step1(me));
    assert.ok((await payOrder(step1(me))).body.checkout);

    // the real person is as before: their payment is still theirs, and their call is untouched
    assert.strictEqual((await payOrder(step1({ email: 'real@example.com', whatsapp_number: '9822233377' }))).body.code, 'already-paid');
    // any other address with an upcoming call is stopped as before
    calByEmail['other@example.com'] = [upcoming('bk-other', 'other@example.com', 'y')];
    assert.strictEqual((await payOrder(step1({ email: 'other@example.com', whatsapp_number: '9822233378' }))).body.code, 'already-booked');
    assert.ok(!calCancels.some(c => c.uid === 'bk-real' || c.uid === 'bk-other'));
  } finally { delete process.env.ODOO_V2; for (const k of Object.keys(calAttendee)) delete calAttendee[k]; }
});

test('Repeat tests (29 Dec): nothing more goes out about an older test payment; a test never takes the place of a real payment on the same number; a call that is still on is cancelled at booking', async () => {
  const me = { email: 'tester@example.com', whatsapp_number: '9822233381' };
  const cfgLib = require(path.join(tmp, 'lib', 'config.js')), isTest = cfgLib.isTest;
  try {
    // older payments: the built-in emails, then a plan set in Claude
    await withPlan(null, async () => {
      const a = step1(me), b = step1(me);
      await payNow(a); await rawPost('/api/lead', b); await payNow(b); await lafter._idle();
      assert.strictEqual(await lpay.runRecovery(a.lead_event_id, 1), 'skipped:another-sequence');
      assert.strictEqual(await lpay.runRecovery(b.lead_event_id, 1), 'sent');
    });
    await withPlan({ unbooked: trk([em('pick', 5)]) }, async () => {
      const a = await paidPerson(me.email, me.whatsapp_number);
      await rawPost('/api/lead', step1(me)); await lafter._idle();
      await play(100);
      assert.strictEqual(mailsTo(me.email).filter(e => e.subject === 'About pick').length, 0);
      assert.ok(!(await store.get('unbookedseq:' + a)) || (await store.get('unbookedseq:' + a)).stopped === 'another-sequence');
    });
    reset();
    process.env.ODOO_V2 = 'on';
    cfgLib.isTest = (e) => String(e || '').toLowerCase() === 'tester@example.com'; // as on production
    await payNow(step1({ email: 'realpayer@example.com', whatsapp_number: me.whatsapp_number }));
    const c = step1(me);
    await payNow(c);
    assert.strictEqual((await payOrder(step1({ email: 'realpayer2@example.com', whatsapp_number: me.whatsapp_number }))).body.code, 'already-paid');
    // the earlier test call was booked after this visit started
    calAttendee['bk-late'] = me.email;
    calByEmail[me.email] = [{ uid: 'bk-late', createdAt: new Date().toISOString(), start: new Date(Date.now() + 2 * 86400000).toISOString(), get status() { return calStatus['bk-late'] || 'accepted'; }, metadata: { lead_event_id: 'other-visit' } }];
    assert.strictEqual((await rawPost('/api/submit-lead', slotFor({ lead_event_id: c.lead_event_id }))).status, 200);
    assert.deepStrictEqual(calCancels.map(x => x.uid), ['bk-late']);
  } finally { cfgLib.isTest = isTest; delete process.env.ODOO_V2; for (const k of Object.keys(calAttendee)) delete calAttendee[k]; }
});

test('Repeat tests (29 Dec): the unpaid emails start again for each new test and stop for the one before; a real person still gets one sequence', async () => {
  reset();
  const unpaid = require(path.join(tmp, 'lib', 'unpaid.js'));
  const step = async (over) => { const b = step1(over); await rawPost('/api/lead', b); await lafter._idle(); return b.lead_event_id; };
  const me = { email: 'tester@example.com', whatsapp_number: '9822233379' };
  const one = await step(me);
  assert.strictEqual(await unpaid.run(one, 1), 'sent');
  const two = await step(me);
  assert.strictEqual(await unpaid.run(one, 2), 'stopped:another-sequence');
  assert.strictEqual(await unpaid.run(two, 1), 'sent');
  const three = await step(me), four = await step(me); // two started before the first email was due
  assert.strictEqual(await unpaid.run(three, 1), 'stopped:another-sequence');
  store.del('unpaidday:' + require(path.join(tmp, 'lib', 'time.js')).istDay());
  assert.strictEqual(await unpaid.run(four, 1), 'sent');
  const real = { email: 'realseq@example.com', whatsapp_number: '9822233380' };
  store.del('unpaidday:' + require(path.join(tmp, 'lib', 'time.js')).istDay());
  assert.strictEqual(await unpaid.run(await step(real), 1), 'sent');
  assert.strictEqual(await unpaid.run(await step(real), 1), 'skipped:another-sequence');
});

test('Fee flow 06 card (4 Dec): two payments on one visit at the same moment: one counts, the other alerts "Charged twice"; an old carry-over record (ref) can\'t book or see the payment', async () => {
  reset();
  const b = step1({ email: 'race@example.com', whatsapp_number: '9822233375' });
  const o = await payOrder(b);
  const p1 = capture(o.body.checkout.orderId);
  const p2 = capture(o.body.checkout.orderId);
  await Promise.all([
    rzpHook({ event: 'payment.captured', payload: { payment: { entity: p1 } } }),
    rzpHook({ event: 'payment.captured', payload: { payment: { entity: p2 } } })
  ]);
  await lafter._idle();
  const rec = await store.get('pay:' + b.lead_event_id);
  assert.ok([p1.id, p2.id].includes(rec.paymentId));
  assert.strictEqual(sent.filter(e => e.subject === 'Charged twice: please refund one payment').length, 1);
  assert.strictEqual(metaCalls.filter(c => c.event.event_name === 'Purchase').length, 1, 'one Purchase');
  // an old ref record
  const old = crypto.randomUUID();
  await store.set('pay:' + old, { leadEventId: old, ref: b.lead_event_id, status: 'paid' }, { ttl: 600 });
  assert.strictEqual((await rawPost('/api/submit-lead', slotFor({ lead_event_id: old }))).status, 402);
  assert.strictEqual((await payStatus('lead_event_id=' + old)).status, 'none');
});

test('Fee flow 05 point 5 (4 Dec): a paid booking without step 3 gets a "Complete your details" code (/?d=): it opens step 3 for that booking and saves it; Shubhang\'s two emails (word for word, with the call time); nothing once step 3 is done or the call is cancelled', async () => {
  reset();
  const b = step1({ email: 'details@example.com', name: 'Dia Shah', whatsapp_number: '9822233376' });
  await payNow(b);
  const booked = await (await rawPost('/api/submit-lead', slotFor({ lead_event_id: b.lead_event_id }))).json();
  assert.strictEqual(booked.success, true);
  assert.match(booked.detailsCode, /^[A-Za-z0-9_-]{22}$/);
  const r = await (await rawPost('/api/details/resume', { code: booked.detailsCode })).json();
  assert.deepStrictEqual([r.ok, r.firstName, r.done, r.active], [true, 'Dia', false, true]);
  // the thank-you page gets the booking to show (the emailed link opens it with the form)
  assert.match(r.slotDate, /^\d{4}-\d{2}-\d{2}$/);
  assert.strictEqual(r.slotTime, '11:00 AM');
  assert.strictEqual(r.timezone, 'Asia/Kolkata');
  assert.deepStrictEqual(await (await rawPost('/api/details/resume', { code: 'nope-nope-nope-nope-1' })).json(), { ok: false, state: 'invalid' });
  await lafter._idle();
  const payments = require(path.join(tmp, 'lib', 'payments.js'));
  // step 3 through the link
  const saved = await (await rawPost('/api/company-details', { details_code: booked.detailsCode, company: 'Shah Homes', role: 'Owner', city: 'Pune', gstin: '', leads: '3,000+', problem: 'No-shows' })).json();
  assert.strictEqual(saved.ok, true);
  assert.strictEqual((await store.get('pay:' + b.lead_event_id)).company.company, 'Shah Homes');
  assert.strictEqual((await (await rawPost('/api/details/resume', { code: booked.detailsCode })).json()).done, true);
  assert.strictEqual(await payments.runDetailsEmail(b.lead_event_id, 1), 'skipped:done');
  // Shubhang's copy, word for word, with the call's day, date and time; once; the reminder has its own subject
  const c = step1({ email: 'details2@example.com', name: 'Om Rao', whatsapp_number: '9822233377' });
  await payNow(c);
  await rawPost('/api/submit-lead', slotFor({ lead_event_id: c.lead_event_id, slotTime: '12:00 PM' }));
  assert.strictEqual(await payments.runDetailsEmail(c.lead_event_id, 1), 'sent');
  assert.strictEqual(await payments.runDetailsEmail(c.lead_event_id, 1), 'duplicate');
  const mail = sent.find(e => e.subject === 'One small step before our call');
  assert.strictEqual(mail.to, 'details2@example.com');
  const link = mail.text.match(/https:\/\/\S+\/thank-you\?d=[A-Za-z0-9_-]{22}/)[0]; // the thank-you page, form open
  assert.match(mail.text, /^Hi Om,\n\nYour call is booked for \w+day, \d{1,2} \w+ at 12:00 pm IST\.\n\nBefore we talk, I need a few details about your company\.\nIt takes about a minute\.\n\n/);
  assert.ok(mail.text.endsWith(link + '\n\nWith these, I can come ready for your project.\nThen we use the full 45 minutes on you.\n\nTalk soon,\nShubhang'));
  assert.ok(mail.html.includes('>Complete your details</a>'), 'the link shows as "Complete your details"');
  assert.strictEqual(await payments.runDetailsEmail(c.lead_event_id, 2), 'sent');
  assert.ok(sent.some(e => e.subject === 'Your details are still missing'));
  // a cancelled booking: nothing more, and the saved visit is no longer "booked"
  const cd = (await store.get('pay:' + c.lead_event_id)).detailsCode;
  await store.update('pay:' + c.lead_event_id, { booking: Object.assign({}, (await store.get('pay:' + c.lead_event_id)).booking, { cancelledAt: Date.now() }) });
  assert.strictEqual((await (await rawPost('/api/details/resume', { code: cd })).json()).active, false);
});

test('Fee flow 06 (4 Dec night) points 1 + 6: every payment that can\'t start is told to Shubhang per person (no 30-minute cap); "Try again" on the same visit\'s order never counts toward the IP limit', async () => {
  reset();
  rzpOrderDown = true;
  await payOrder(step1({ email: 'lost1@example.com', name: 'Lost One', whatsapp_number: '9822233361' }));
  await payOrder(step1({ email: 'lost2@example.com', name: 'Lost Two', whatsapp_number: '9822233362' }));
  await lafter._idle();
  const cant = sent.filter(e => e.subject === 'A payment could not start');
  assert.strictEqual(cant.length, 2, 'both people named');
  assert.ok(/Lost One/.test(cant[0].text) && /lost1@example\.com/.test(cant[0].text) && /9822233361/.test(cant[0].text));
  assert.ok(/Lost Two/.test(cant[1].text));
  rzpOrderDown = false;
  reset();
  const b = step1({ email: 'retry@example.com', whatsapp_number: '9822233363' });
  for (let i = 0; i < 25; i++) assert.ok((await payOrder(b)).body.checkout, 'try ' + (i + 1));
  assert.strictEqual(rzpOrders.length, 1);
});

test('Fee flow 06 (4 Dec night) point 2: a payment still "authorised" 10 minutes later (not captured) alerts Shubhang; one captured meanwhile does not', async () => {
  reset();
  const b = step1({ email: 'held@example.com', name: 'Held Payer', whatsapp_number: '9822233364' });
  const o = await payOrder(b);
  const p = capture(o.body.checkout.orderId, { status: 'authorized' });
  assert.strictEqual((await verifyPay(b.lead_event_id, p)).status, 'pending');
  await runQueue(() => sent.some(e => e.subject === 'A payment is held but not captured'));
  const a = sent.find(e => e.subject === 'A payment is held but not captured');
  assert.ok(a && /Held Payer/.test(a.text) && a.text.includes(p.id));
  reset();
  const c = step1({ email: 'held2@example.com', whatsapp_number: '9822233365' });
  const oc = await payOrder(c);
  const pc = capture(oc.body.checkout.orderId, { status: 'authorized' });
  await verifyPay(c.lead_event_id, pc);
  pc.status = 'captured';
  await runQueue();
  assert.ok(!sent.some(e => e.subject === 'A payment is held but not captured'));
});

test('Fee flow 06 (4 Dec night) point 3: Shubhang books a payer by hand in Cal.com: their unused payment (same email or number) is used for it, no "booked without paying" alert, no more "Pick your time" email', async () => {
  reset();
  const b = step1({ email: 'byhand@example.com', name: 'Hand Booked', whatsapp_number: '9822233366' });
  await payNow(b);
  await sendWebhook(webhookBody({ uid: 'bk-hand', metadata: {}, attendees: [{ name: 'Hand Booked', email: 'byhand@example.com', timeZone: 'Asia/Kolkata' }] }));
  assert.ok(!sent.some(e => e.subject === 'A call was booked without paying'));
  const rec = await store.get('pay:' + b.lead_event_id);
  assert.strictEqual(rec.booking.uid, 'bk-hand');
  const payments = require(path.join(tmp, 'lib', 'payments.js'));
  assert.strictEqual(await payments.runRecovery(b.lead_event_id, 2), 'skipped:booked');
  // by number (another email typed in Cal.com, the number in the notes)
  reset();
  const c = step1({ email: 'byhand2@example.com', whatsapp_number: '9822233367' });
  await payNow(c);
  await sendWebhook(webhookBody({ uid: 'bk-hand2', metadata: {}, attendees: [{ name: 'X', email: 'someone-else@example.com', timeZone: 'Asia/Kolkata' }], responses: { notes: { value: 'WhatsApp: +91 98222 33367' } } }));
  assert.strictEqual((await store.get('pay:' + c.lead_event_id)).booking.uid, 'bk-hand2');
  assert.ok(!sent.some(e => e.subject === 'A call was booked without paying'));
  // nobody with a payment: still flagged
  await sendWebhook(webhookBody({ uid: 'bk-free', metadata: {}, attendees: [{ name: 'Y', email: 'nopay@example.com', timeZone: 'Asia/Kolkata' }] }));
  assert.ok(sent.some(e => e.subject === 'A call was booked without paying' && /bk-free/.test(e.text)));
});

test('Fee flow 06 (4 Dec night) points 4 + 5: a failed try never sets a paid visit back to "failed"; a no-show is matched by the WhatsApp number too', async () => {
  reset();
  const b = step1({ email: 'notfail@example.com', whatsapp_number: '9822233368' });
  const { p } = await payNow(b);
  const f = capture(p.order_id, { status: 'failed' });
  await rzpHook({ event: 'payment.failed', payload: { payment: { entity: f } } });
  assert.strictEqual((await store.get('pay:' + b.lead_event_id)).status, 'paid');
  assert.strictEqual((await payStatus('lead_event_id=' + b.lead_event_id)).status, 'paid');
  // a failure written in the gap before the capture's claim is put back to "paid"
  const payments = require(path.join(tmp, 'lib', 'payments.js'));
  const c = step1({ email: 'notfail2@example.com', whatsapp_number: '9822233369' });
  const oc = await payOrder(c);
  const pc = capture(oc.body.checkout.orderId);
  const realUpdate = store.update;
  let once = true;
  store.update = async (k, v, ...r) => {
    const out = await realUpdate(k, v, ...r);
    if (once && v && v.status === 'failed') { once = false; await payments.markPaid(c.lead_event_id, pc, 'webhook'); }
    return out;
  };
  try { await payments.recordFailure(c.lead_event_id, 'pay_FAILRACE01'); } finally { store.update = realUpdate; }
  assert.strictEqual((await store.get('pay:' + c.lead_event_id)).status, 'paid');

  // no-show by number: the Odoo lead has another email, the same number
  reset();
  const d = step1({ email: 'noshow@example.com', whatsapp_number: '9822233370' });
  await payNow(d);
  await rawPost('/api/submit-lead', slotFor({ lead_event_id: d.lead_event_id }));
  const odoo = require(path.join(tmp, 'lib', 'odoo.js'));
  const keep = { configured: odoo.configured, cached: odoo.cached, searchRead: odoo.searchRead, firstId: odoo.firstId };
  process.env.ODOO_V2 = '1';
  odoo.configured = () => true;
  odoo.cached = async () => 5;
  odoo.searchRead = async () => [{ id: 1, email_from: 'typo@exmaple.com', phone: '+91 98222 33370' }];
  try {
    assert.strictEqual(await payments.checkNoShows(), 'reentitled:1');
  } finally { Object.assign(odoo, keep); delete process.env.ODOO_V2; }
  assert.strictEqual((await store.get('pay:' + d.lead_event_id)).booking, null, 'can book once more');
});

test('Fee flow 08 (4 Dec night): a server Purchase that fails is retried with the same ID; a paid booking uses the paying visit\'s ad source; a fast-form payer\'s Lead goes once they pay; /api/config gives the fee value', async () => {
  // 1. Meta down for the first Purchase: queued again, sent later with the same event ID
  reset();
  const b = step1({ email: 'metadown@example.com', whatsapp_number: '9822233381' });
  const o = await payOrder(b);
  metaDownFor = 1;
  await verifyPay(b.lead_event_id, capture(o.body.checkout.orderId));
  await lafter._idle();
  assert.strictEqual(metaCalls.filter(c => c.event.event_name === 'Purchase').length, 0, 'the first send failed');
  await runQueue(() => metaCalls.some(c => c.event.event_name === 'Purchase'));
  const purchases = metaCalls.filter(c => c.event.event_name === 'Purchase');
  assert.strictEqual(purchases.length, 1);
  assert.strictEqual(purchases[0].event.event_id, b.lead_event_id + '-pay');

  // 3. paid in one browser (fbp A, an Instagram campaign), booked the next day in another (fbp B, no campaign)
  reset();
  const c = step1({ email: 'adsource@example.com', whatsapp_number: '9822233382', fbp: 'fb.1.111.AAA', sv_attrib: { utm_source: 'ig', utm_campaign: 'camp-A', fbclid: 'IwAR-A', first_seen: Date.now() } });
  const oc = await payOrder(c);
  await verifyPay(c.lead_event_id, capture(oc.body.checkout.orderId));
  await lafter._idle();
  const codeLink = await require(path.join(tmp, 'lib', 'payments.js')).payCodeFor(c.lead_event_id);
  metaCalls.length = 0;
  process.env.NEW_TRACKING = 'on';
  try {
    const r = await (await rawPost('/api/submit-lead', slotFor({ pay_code: codeLink, fbp: 'fb.1.222.BBB', sv_attrib: {} }))).json();
    assert.strictEqual(r.success, true);
    await lafter._idle();
  } finally { delete process.env.NEW_TRACKING; }
  const sched = metaCalls.find(x => x.event.event_name === 'Schedule');
  assert.ok(sched && sched.event.user_data.fbp === 'fb.1.111.AAA', 'Schedule carries the paying visit\'s fbp');
  const md = calBookingPosts[calBookingPosts.length - 1].metadata;
  assert.strictEqual(md.fbp, 'fb.1.111.AAA');
  assert.strictEqual(md.utm_campaign, 'camp-A');

  // 5. a fast form (autofill): no Lead at step 1; once they pay, the server Lead goes (same ID as the visit)
  reset();
  const f = lead({ email: 'fastpay@example.com', whatsapp_number: '9822233383', form_ms: 900, _unpaid: true });
  await post('/api/lead', f);
  await lafter._idle();
  assert.strictEqual(metaCalls.filter(x => x.event.event_name === 'Lead').length, 0);
  const of = await payOrder(step1({ lead_event_id: f.lead_event_id, email: 'fastpay@example.com', whatsapp_number: '9822233383', form_ms: 900 }));
  await verifyPay(f.lead_event_id, capture(of.body.checkout.orderId));
  await lafter._idle();
  const leads = metaCalls.filter(x => x.event.event_name === 'Lead');
  assert.strictEqual(leads.length, 1);
  assert.strictEqual(leads[0].event.event_id, f.lead_event_id);

  // 6. the fee value for the browser
  const conf = await (await realFetch(base + '/api/config')).json();
  assert.strictEqual(conf.feeValue, 299);
});

test('Fee flow 07 (4 Dec night): the "already paid" email and the 5-minute "Pick your time" email never both go within an hour; a 24-hour reminder that fails alerts Shubhang and is tried once more', async () => {
  const payments = require(path.join(tmp, 'lib', 'payments.js'));
  const SUBJ = 'Got your ₹299 (incl. GST). Next: pick a time';
  // "already paid" first, then the 5-minute job: one email
  reset();
  const a = step1({ email: 'once@example.com', whatsapp_number: '9822233384' });
  await payNow(a);
  await payOrder(step1({ email: 'once@example.com', whatsapp_number: '9822233384' }));
  await lafter._idle();
  assert.strictEqual(sent.filter(e => e.subject === SUBJ).length, 1);
  assert.strictEqual(await payments.runRecovery(a.lead_event_id, 1), 'sent');
  assert.strictEqual(sent.filter(e => e.subject === SUBJ).length, 1, 'not twice');
  assert.ok(sent.some(e => e.subject === 'Paid but didn’t pick a time'), 'Shubhang still gets his alert');
  // the 5-minute job first, then "already paid": one email, and the screen says "Check your email"
  reset();
  const b = step1({ email: 'once2@example.com', whatsapp_number: '9822233385' });
  await payNow(b);
  assert.strictEqual(await payments.runRecovery(b.lead_event_id, 1), 'sent');
  const r = await payOrder(step1({ email: 'once2@example.com', whatsapp_number: '9822233385' }));
  assert.strictEqual(r.body.error, 'You’ve already paid. Check your email for the link to pick your time.');
  await lafter._idle();
  assert.strictEqual(sent.filter(e => e.subject === SUBJ).length, 1);
  // the 24-hour reminder fails: an alert, one more try queued; that fails too: a second alert, no third try
  reset();
  const c = step1({ email: 'remind@example.com', whatsapp_number: '9822233386' });
  await payNow(c);
  gmailFailures = 1; gmailFailStatus = 400;
  const before = published.length;
  assert.strictEqual(await payments.runRecovery(c.lead_event_id, 2), 'not-sent');
  assert.strictEqual(published.length, before + 1, 'tried once more');
  gmailFailures = 1;
  assert.strictEqual(await payments.runRecovery(c.lead_event_id, 2, 1), 'not-sent');
  const after = await Promise.all(published.slice(before).map(async p => (await store.get('job:' + p.jobId)).kind));
  assert.deepStrictEqual(after, ['pay-recovery', 'followup-over'], 'no third try; it is Shubhang\'s turn now');
  const alerts = sent.filter(e => e.subject === 'The “Pick your time” reminder could not be sent');
  assert.strictEqual(alerts.length, 2);
  assert.ok(/wa\.me\//.test(alerts[0].text));
});

test('Fee flow 12 (4 Dec night): the daily limit defaults to 200; a lead the limit stopped still gets Shubhang\'s "Payment pending" reminder at +24 h; a returning person with no upcoming call and no unused payment gets the follow-up again', async () => {
  const cfgLib = require(path.join(tmp, 'lib', 'config.js'));
  const unpaid = require(path.join(tmp, 'lib', 'unpaid.js'));
  const keepLimit = process.env.NUDGE_DAILY_LIMIT;
  delete process.env.NUDGE_DAILY_LIMIT;
  assert.strictEqual(cfgLib.nudgeDailyLimit(), 200);
  process.env.NUDGE_DAILY_LIMIT = '1';
  try {
    reset();
    const a = lead({ email: 'lim1@example.com', whatsapp_number: '9811100401', _unpaid: true });
    const b = lead({ email: 'lim2@example.com', whatsapp_number: '9811100402', _unpaid: true });
    await post('/api/lead', a); await post('/api/lead', b);
    await lafter._idle();
    assert.strictEqual(await unpaid.run(a.lead_event_id, 1), 'sent');
    const before = published.length;
    assert.strictEqual(await unpaid.run(b.lead_event_id, 1), 'skipped:daily-limit');
    assert.strictEqual(published.length, before + 1, 'the reminder job is queued');
    assert.strictEqual(await unpaid.runReminderOnly(b.lead_event_id), 'reminder');
  } finally { if (keepLimit === undefined) delete process.env.NUDGE_DAILY_LIMIT; else process.env.NUDGE_DAILY_LIMIT = keepLimit; }
  // back after an old payment and booking (the marks are still there), but no upcoming call and no unused payment
  reset();
  await store.set('payused:back@example.com', { id: 'old' }, { ttl: 600 });
  await store.set('booked:back@example.com', { at: Date.now() }, { ttl: 600 });
  const rec = { leadEventId: crypto.randomUUID(), lead: { name: 'Back Again', email: 'back@example.com', phone: '9811100403' }, sent: {} };
  assert.strictEqual(await unpaid.stopReason(rec), null, 'gets the follow-up');
  // with a real upcoming call: stopped
  calByEmail['back@example.com'] = [{ uid: 'up-back', createdAt: new Date().toISOString(), start: new Date(Date.now() + 86400000).toISOString(), status: 'accepted' }];
  assert.strictEqual(await unpaid.stopReason(rec), 'booked');
});

test('Fee flow 05 (5 Dec): step 3 saved twice without luck -> Shubhang gets the person\'s details and the answers they typed (once an hour)', async () => {
  reset();
  const b = step1({ email: 'savefail@example.com', name: 'Save Fail', whatsapp_number: '9822233387' });
  await payNow(b);
  const booked = await (await rawPost('/api/submit-lead', slotFor({ lead_event_id: b.lead_event_id }))).json();
  const answers = { company: 'Fail Homes', role: 'Owner', city: 'Pune', gstin: '', leads: '3,000+', problem: 'No-shows' };
  assert.strictEqual((await (await rawPost('/api/step3-failed', { details_code: booked.detailsCode, answers })).json()).result, 'alerted');
  assert.strictEqual((await (await rawPost('/api/step3-failed', { details_code: booked.detailsCode, answers })).json()).result, 'recent');
  await lafter._idle();
  const a = sent.filter(e => e.subject === 'Step 3 could not be saved');
  assert.strictEqual(a.length, 1);
  assert.ok(/Save Fail/.test(a[0].text) && /savefail@example\.com/.test(a[0].text) && /9822233387/.test(a[0].text) && /Company: Fail Homes/.test(a[0].text) && /Biggest problem: No-shows/.test(a[0].text));

  // the new form (28 Dec): its own questions, and no empty lines for the old ones
  const b2 = step1({ email: 'savefail2@example.com', name: 'Save Fail', whatsapp_number: '9822233386' });
  await payNow(b2);
  const booked2 = await (await rawPost('/api/submit-lead', slotFor({ lead_event_id: b2.lead_event_id }))).json();
  await rawPost('/api/step3-failed', { details_code: booked2.detailsCode, answers: NEW_ANSWERS });
  await lafter._idle();
  const text = sent.filter(e => e.subject === 'Step 3 could not be saved').at(-1).text;
  assert.ok(text.endsWith('Company: Skyline Homes\nWhat they do: Builder or developer\nCity: Pune\nLeads a month: 450\nLeads come from: Meta ads, 99acres\nCRM: LeadRat\nFirst call or message to a new lead: Under 5 min'), text);
});

test('Fee flow 10: the same number in another format is the same person: "already paid", no second order', async () => {
  reset();
  const b = step1({ email: 'fmt1@example.com', whatsapp_number: '9822200011' });
  await payNow(b);
  const r = await payOrder(step1({ email: 'fmt2@example.com', whatsapp_number: '+919822200011' }));
  assert.strictEqual(r.body.code, 'already-paid');
  assert.strictEqual(rzpOrders.length, 1);
});

test('Fee flow 06 fix (3 Dec): two /api/pay/order calls for one visit at the same moment make ONE order; a payment on an older order of the visit still counts; one that can\'t be matched alerts once instead of failing the webhook forever', async () => {
  reset();
  const b = step1({ email: 'tabs@example.com', whatsapp_number: '9822233381' });
  const [r1, r2] = await Promise.all([payOrder(b), payOrder(b)]);
  assert.strictEqual(rzpOrders.length, 1, 'one order');
  assert.strictEqual(r1.body.checkout.orderId, r2.body.checkout.orderId);

  // a visit whose record moved on to a newer order (as before the lock): a payment on the old order is theirs
  reset();
  const c = step1({ email: 'oldorder@example.com', whatsapp_number: '9822233382' });
  const o = await payOrder(c);
  const oldOrder = o.body.checkout.orderId;
  await store.set('order:order_NEWER1', { id: c.lead_event_id }, { ttl: 600 });
  await store.update('pay:' + c.lead_event_id, { orderId: 'order_NEWER1' });
  const p = capture(oldOrder);
  const h = await (await rzpHook({ event: 'payment.captured', payload: { payment: { entity: p } } })).json();
  assert.strictEqual(h.result, 'paid');
  const rec = await store.get('pay:' + c.lead_event_id);
  assert.strictEqual(rec.status, 'paid');
  assert.strictEqual(rec.orderId, oldOrder);
  assert.strictEqual((await (await rawPost('/api/submit-lead', slotFor({ lead_event_id: c.lead_event_id }))).json()).success, true);

  // an order whose visit record is gone: 200 (no endless retries) and one alert
  reset();
  const d = step1({ email: 'gone@example.com', whatsapp_number: '9822233383' });
  const od = await payOrder(d);
  await store.del('pay:' + d.lead_event_id);
  const pd = capture(od.body.checkout.orderId);
  const res = await rzpHook({ event: 'payment.captured', payload: { payment: { entity: pd } } });
  assert.strictEqual(res.status, 200);
  assert.strictEqual((await res.json()).result, 'ignored:no-record');
  await rzpHook({ event: 'payment.captured', payload: { payment: { entity: pd } } });
  await lafter._idle();
  assert.strictEqual(sent.filter(e => e.subject === 'Money taken but not counted').length, 1);
});

test('Fee flow 07 refund fix (3 Dec): refunding a double charge or a part of the fee changes nothing (Odoo note + alert); only a full refund of the booking\'s own payment marks it refunded', async () => {
  reset();
  const b = step1({ email: 'dbl@example.com', whatsapp_number: '9822233384' });
  const { p } = await payNow(b);
  await rawPost('/api/submit-lead', slotFor({ lead_event_id: b.lead_event_id }));
  // a second capture on the same order (charged twice), then its refund
  const p2 = capture(p.order_id);
  await rzpHook({ event: 'payment.captured', payload: { payment: { entity: p2 } } });
  await lafter._idle();
  assert.ok(sent.some(e => e.subject === 'Charged twice: please refund one payment'));
  let r = await (await rzpHook({ event: 'refund.processed', payload: { refund: { entity: { id: 'rfnd_d1', payment_id: p2.id, amount: 29900 } }, payment: { entity: p2 } } })).json();
  assert.strictEqual(r.result, 'noted:other-payment');
  await lafter._idle();
  let rec = await store.get('pay:' + b.lead_event_id);
  assert.strictEqual(rec.status, 'paid');
  assert.strictEqual(rec.paymentId, p.id);
  assert.ok(rec.booking);
  assert.ok(sent.some(e => e.subject === 'A refund that changed nothing' && e.text.includes(p2.id)));
  assert.ok(!sent.some(e => e.subject === 'Refunded, and they have a call booked'));
  // a partial refund of the real payment: still paid
  r = await (await rzpHook({ event: 'refund.processed', payload: { refund: { entity: { id: 'rfnd_d2', payment_id: p.id, amount: 10000 } }, payment: { entity: Object.assign({}, p, { refund_status: 'partial' }) } } })).json();
  assert.strictEqual(r.result, 'noted:partial');
  assert.strictEqual((await store.get('pay:' + b.lead_event_id)).status, 'paid');
  // the rest of it (Razorpay now says the payment is fully refunded): refunded
  r = await (await rzpHook({ event: 'refund.processed', payload: { refund: { entity: { id: 'rfnd_d3', payment_id: p.id, amount: 25282 } }, payment: { entity: Object.assign({}, p, { refund_status: 'full' }) } } })).json();
  assert.strictEqual(r.result, 'refunded');
  assert.strictEqual((await store.get('pay:' + b.lead_event_id)).status, 'refunded');
});

// ---------------------------------------------------------------------------
// Fee flow 12: the unpaid follow-up
// ---------------------------------------------------------------------------
const emailsLib = require(path.join(tmp, 'lib', 'emails.js'));
async function withCopy(fn) { const keep = emailsLib.UNPAID_COPY_COMPLETE; emailsLib.UNPAID_COPY_COMPLETE = true; try { await fn(); } finally { emailsLib.UNPAID_COPY_COMPLETE = keep; } }

test('Fee flow 12: Shubhang\'s full copy is in (3 Dec): no cut-off line left; with the copy marked incomplete nothing is sent', async () => {
  reset();
  assert.strictEqual(emailsLib.UNPAID_COPY_COMPLETE, true);
  for (const n of [1, 2, 3, 4]) assert.ok(!emailsLib.unpaidEmail(n, { first: 'A', link: 'L' }).text.includes(emailsLib.CUT));
  assert.match(emailsLib.unpaidEmail(3, { first: 'A', link: 'L' }).text, /they go to developers who want this running soon\./);
  emailsLib.UNPAID_COPY_COMPLETE = false;
  try {
  const b = lead({ email: 'cut12@example.com', whatsapp_number: '9811112201', _unpaid: true });
  await post('/api/lead', b);
  await lafter._idle();
  const results = await runQueue();
  assert.ok(results.includes('skipped:copy-incomplete'));
  assert.strictEqual(sent.filter(e => e.to === 'cut12@example.com').length, 0);
  } finally { emailsLib.UNPAID_COPY_COMPLETE = true; }
});

test('Fee flow 12: not paid after 15 min -> 4 emails (+15 min, +8 h, +24 h, +48 h) in one thread with their own /?u= link, "Re:" after the first; the link shows the first name only and pays with the saved details', async () => {
  reset();
  await withCopy(async () => {
    const b = lead({ email: 'seq12@example.com', name: 'Meera Nair', whatsapp_number: '9811112202', _unpaid: true });
    await post('/api/lead', b);
    await lafter._idle();
    const job = published.find(p => !p.ran);
    const started = Date.now();
    const unpaidLib = require(path.join(tmp, 'lib', 'unpaid.js'));
    assert.ok(Math.abs(job.notBefore * 1000 - unpaidLib.dueAt(1, started)) < 5000, 'first one 15 minutes after step 1 (8 am IST if that falls at night)');
    await runQueue();
    const mails = sent.filter(e => e.to === 'seq12@example.com');
    assert.deepStrictEqual(mails.map(m => m.subject), ['One step left: book your call', 'Re: One step left: book your call', 'Re: One step left: book your call', 'Re: One step left: book your call']);
    assert.ok(mails.slice(1).every(m => m.threadId === mails[0].threadId), 'one thread');
    assert.ok(mails[0].text.startsWith('Hi Meera, it’s Shubhang from Sahajta AI.'));
    assert.ok(mails[0].text.endsWith('Not interested? Reply STOP.'));
    const code = mails[0].text.match(/\?u=([A-Za-z0-9_-]{22})/)[1];
    assert.ok(mails.every(m => m.text.includes('/?u=' + code)));
    const f = await (await rawPost('/api/pay/followup', { code })).json();
    assert.deepStrictEqual(f, { ok: true, firstName: 'Meera', lead_event_id: b.lead_event_id });
    const o = await payOrder({ lead_event_id: b.lead_event_id, consent: true, follow_code: code });
    assert.strictEqual(o.status, 200);
    assert.strictEqual(rzpOrders[0].notes.email, 'seq12@example.com', 'the saved details, not the page\'s');
  });
});

// The page doesn't wait for /api/lead before Razorpay: /api/pay/order makes sure the lead is on the server
const eventsOf = (name, id) => metaCalls.filter(m => m.event.event_name === name && m.event.event_id === id).length;
async function withOdooSpy(run) {
  const odl = require(path.join(tmp, 'lib', 'odooleads.js'));
  const real = odl.onLead;
  const toOdoo = [];
  odl.onLead = async (l) => { toOdoo.push(l); return 'off'; };
  try { await run(toOdoo); } finally { odl.onLead = real; }
}

test('/api/pay/order alone saves the lead as /api/lead does: the record, Odoo, one Lead with the visit\'s ID, the unpaid follow-up; "Pay" again changes nothing', async () => {
  reset();
  await withOdooSpy(async (toOdoo) => {
    const b = step1({ email: 'only-order@example.com', whatsapp_number: '9811113301' });
    for (let i = 0; i < 2; i++) {
      assert.ok((await payOrder(b)).body.checkout);
      await lafter._idle();
    }
    const rec = await store.get('lead:' + b.lead_event_id);
    assert.deepStrictEqual([rec.lead.name, rec.lead.email, rec.lead.whatsapp_number, rec.booked], [b.name, b.email, b.whatsapp_number, false]);
    assert.deepStrictEqual(toOdoo.map(l => [l.leadEventId, l.email]), [[b.lead_event_id, b.email]]);
    assert.strictEqual(eventsOf('Lead', b.lead_event_id), 1);
    assert.strictEqual((await jobsOf('unpaid')).length, 1);
  });
});

test('/api/lead and /api/pay/order together, and in both orders: one Lead, one unpaid follow-up; a corrected email still reaches Odoo when only the order arrives', async () => {
  const ways = {
    'lead first': async (b) => { await rawPost('/api/lead', b); await payOrder(b); },
    'order first': async (b) => { await payOrder(b); await lafter._idle(); await rawPost('/api/lead', b); },
    together: async (b) => { await Promise.all([payOrder(b), rawPost('/api/lead', b)]); }
  };
  for (const [way, run] of Object.entries(ways)) {
    reset();
    await withOdooSpy(async (toOdoo) => {
      const b = step1({ email: 'race@example.com', whatsapp_number: '9811113302' });
      await run(b);
      await lafter._idle();
      assert.strictEqual(eventsOf('Lead', b.lead_event_id), 1, way);
      assert.strictEqual(metaCalls.filter(m => m.event.event_name === 'Lead').length, 1, way + ': no other ID');
      assert.strictEqual((await jobsOf('unpaid')).length, 1, way);
      assert.ok(toOdoo.length >= 1 && toOdoo.every(l => l.leadEventId === b.lead_event_id), way);
      const fixed = Object.assign({}, b, { email: 'race.fixed@example.com' });
      await payOrder(fixed);
      await lafter._idle();
      assert.strictEqual(toOdoo[toOdoo.length - 1].email, 'race.fixed@example.com', way);
      assert.strictEqual((await store.get('lead:' + b.lead_event_id)).lead.email, 'race.fixed@example.com', way);
    });
  }
});

test('/api/pay/order keeps /api/lead\'s rules: a possible bot gets no Lead and no emails until a normal tap; over the IP limit no emails, also on the second request; bad details save nothing', async () => {
  reset();
  const bot = step1({ email: 'bot-order@example.com', whatsapp_number: '9811113303', form_ms: 500 });
  await payOrder(bot);
  await lafter._idle();
  assert.strictEqual((await store.get('lead:' + bot.lead_event_id)).possibleBot, true);
  assert.deepStrictEqual([eventsOf('Lead', bot.lead_event_id), (await jobsOf('unpaid')).length], [0, 0]);
  await payOrder(Object.assign({}, bot, { form_ms: 9000 }));
  await lafter._idle();
  assert.strictEqual((await store.get('lead:' + bot.lead_event_id)).possibleBot, false);
  assert.deepStrictEqual([eventsOf('Lead', bot.lead_event_id), (await jobsOf('unpaid')).length], [1, 1]);

  reset();
  const ip = { 'X-Forwarded-For': '10.7.7.21' };
  for (let i = 0; i < 20; i++) await rawPost('/api/lead', step1({ email: `lim${i}@example.com`, whatsapp_number: '98112' + String(10000 + i) }), ip);
  const over = step1({ email: 'lim21@example.com', whatsapp_number: '9811290021' });
  await rawPost('/api/lead', over, ip);
  await lafter._idle();
  await payOrder(Object.assign({}, over, { email: 'lim21b@example.com' }), ip);
  await lafter._idle();
  assert.strictEqual((await store.get('lead:' + over.lead_event_id)).ipLimited, true);
  assert.strictEqual(await store.get('unpaidseq:' + over.lead_event_id), null);

  reset();
  const bad = step1({ email: 'not-an-email' });
  assert.strictEqual((await payOrder(bad)).status, 400);
  await lafter._idle();
  assert.strictEqual(await store.get('lead:' + bad.lead_event_id), null);
});

test('back in the same browser, unpaid: the page shows only the first name, Razorpay gets the saved email and number, also with the unpaid emails off; same event IDs', async () => {
  reset();
  const nudges = process.env.NUDGES_ENABLED;
  process.env.NUDGES_ENABLED = '0';
  try {
  const b = step1({ name: 'Meera Nair', email: 'back1@example.com', whatsapp_number: '9811113304' });
  await payOrder(b);
  await lafter._idle();
  const saved = async (id, headers) => { const r = await rawPost('/api/pay/followup', { lead_event_id: id }, headers); return { status: r.status, body: await r.json() }; };
  assert.deepStrictEqual((await saved(b.lead_event_id)).body, { ok: true, firstName: 'Meera', lead_event_id: b.lead_event_id });
  const o = await payOrder({ lead_event_id: b.lead_event_id, consent: true, follow_code: 'saved' });
  await lafter._idle();
  assert.deepStrictEqual([o.body.checkout.orderId, o.body.checkout.email, o.body.checkout.contact], [rzpOrders[0].id, 'back1@example.com', '+919811113304']);
  assert.strictEqual(rzpOrders.length, 1, 'the order they already had');
  assert.strictEqual(eventsOf('Lead', b.lead_event_id), 1);
  assert.strictEqual(metaCalls.filter(m => m.event.event_name === 'InitiateCheckout' && m.event.event_id !== b.lead_event_id + '-checkout').length, 0);

  // nobody else: an unknown id, no id, an email, another website
  for (const id of [crypto.randomUUID(), '', undefined, 'back1@example.com']) assert.deepStrictEqual((await saved(id)).body, { ok: false });
  assert.strictEqual((await saved(b.lead_event_id, { Origin: 'https://evil.example' })).status, 403);
  assert.strictEqual((await payOrder({ lead_event_id: crypto.randomUUID(), consent: true, follow_code: 'saved' })).body.code, 'invalid');
  assert.strictEqual((await payOrder({ lead_event_id: b.lead_event_id, follow_code: 'saved' })).body.code, 'consent');

  // paid: no "Welcome back" any more, and no second payment
  await verifyPay(b.lead_event_id, capture(rzpOrders[0].id));
  assert.deepStrictEqual((await saved(b.lead_event_id)).body, { ok: false });
  assert.strictEqual((await payOrder({ lead_event_id: b.lead_event_id, consent: true, follow_code: 'saved' })).body.paid, true);
  await store.update('pay:' + b.lead_event_id, { status: 'refunded' });
  assert.deepStrictEqual((await saved(b.lead_event_id)).body, { ok: false });
  // the details are gone (24 hours)
  await store.del('lead:' + b.lead_event_id);
  assert.strictEqual((await payOrder({ lead_event_id: b.lead_event_id, consent: true, follow_code: 'saved' })).body.code, 'invalid');

  const ip = { 'X-Forwarded-For': '10.7.7.22' };
  for (let i = 0; i < 200; i++) assert.strictEqual((await saved(crypto.randomUUID(), ip)).status, 200, 'buyers on one mobile network share an address');
  assert.strictEqual((await saved(crypto.randomUUID(), ip)).status, 429);
  } finally { if (nudges === undefined) delete process.env.NUDGES_ENABLED; else process.env.NUDGES_ENABLED = nudges; }
});

test('a corrected email before anything was sent: the unpaid emails go to it, at the same times; after email 1 the sequence keeps its address', async () => {
  reset();
  await withCopy(async () => {
    const b = step1({ email: 'typo@exmaple.com', whatsapp_number: '9811113306' });
    await payOrder(b);
    await lafter._idle();
    const was = await store.get('unpaidseq:' + b.lead_event_id);
    await payOrder(Object.assign({}, b, { email: 'fixed@example.com' }));
    await lafter._idle();
    const now = await store.get('unpaidseq:' + b.lead_event_id);
    assert.deepStrictEqual([now.lead.email, now.startedAt, (await jobsOf('unpaid')).length], ['fixed@example.com', was.startedAt, 1]);
    await runQueue(() => sent.some(e => /One step left/.test(e.subject)));
    await payOrder(Object.assign({}, b, { email: 'later@example.com' }));
    await lafter._idle();
    assert.strictEqual((await store.get('unpaidseq:' + b.lead_event_id)).lead.email, 'fixed@example.com');
    assert.deepStrictEqual([...new Set(sent.filter(e => /One step left/.test(e.subject)).map(e => e.to))], ['fixed@example.com']);
  });
});

test('a slow first order never puts the old email back over the correction; a correction whose own order is quicker or slower is kept', async () => {
  const real = lpay.createOrder;
  // how long the first (typo) and the second (corrected) order take, and whether /api/lead arrives for the correction
  for (const [slow1, slow2, leadToo] of [[80, 0, true], [80, 0, false], [30, 80, false]]) {
    reset();
    await withOdooSpy(async (toOdoo) => {
      const b = step1({ email: 'old@exmaple.com', whatsapp_number: '9811113307' });
      const fixed = Object.assign({}, b, { email: 'new@example.com' });
      lpay.createOrder = async (body, req) => { await new Promise(r => setTimeout(r, body.email === b.email ? slow1 : slow2)); return real(body, req); };
      try {
        const first = payOrder(b);
        await new Promise(r => setTimeout(r, 15));
        await Promise.all([first, payOrder(fixed), leadToo ? rawPost('/api/lead', fixed) : null]);
        await lafter._idle();
      } finally { lpay.createOrder = real; }
      const way = JSON.stringify([slow1, slow2, leadToo]);
      assert.strictEqual((await store.get('lead:' + b.lead_event_id)).lead.email, 'new@example.com', way);
      assert.strictEqual(toOdoo[toOdoo.length - 1].email, 'new@example.com', way);
    });
  }
});

test('back in the same browser after the 26 Dec change: an unpaid ₹352.82 order is replaced by one ₹299 order', async () => {
  reset();
  const { b, orderId } = await oldOrder({ email: 'back2@example.com', whatsapp_number: '9811113305' });
  const o = await payOrder({ lead_event_id: b.lead_event_id, consent: true, follow_code: 'saved' });
  assert.notStrictEqual(o.body.checkout.orderId, orderId);
  assert.deepStrictEqual([rzpOrders.length, o.body.checkout.amount], [1, 29900]);
});

test('Fee flow 12: stops at send time: paid (even on another visit), a reply in the thread, or a second sequence for the same person', async () => {
  reset();
  await withCopy(async () => {
    // paid after email 1: nothing more
    const b = lead({ email: 'stop12@example.com', whatsapp_number: '9811112203', _unpaid: true });
    await post('/api/lead', b);
    await lafter._idle();
    await runQueue(() => sent.some(e => e.to === 'stop12@example.com'));
    await seedPaid(crypto.randomUUID(), { name: 'x', email: 'stop12@example.com', whatsapp_number: '9811112203' });
    await store.set('paidemail:stop12@example.com', { id: (await store.get('paidemail:stop12@example.com') || {}).id || 'none' }, { ttl: 600 });
    const p2 = step1({ email: 'stop12@example.com', whatsapp_number: '9811112203' });
    await payNow(p2);
    const r = await runQueue();
    assert.ok(r.includes('stopped:paid'), JSON.stringify(r));
    assert.strictEqual(sent.filter(e => e.to === 'stop12@example.com' && /One step left/.test(e.subject)).length, 1);

    // a reply (STOP or anything): nothing more
    reset();
    const c = lead({ email: 'reply12@example.com', whatsapp_number: '9811112204', _unpaid: true });
    await post('/api/lead', c);
    await lafter._idle();
    await runQueue(() => sent.some(e => e.to === 'reply12@example.com'));
    const first = sent.find(e => e.to === 'reply12@example.com');
    threads[first.threadId].push('m-their-reply');
    assert.ok((await runQueue()).includes('stopped:replied'));
    assert.strictEqual(sent.filter(e => e.to === 'reply12@example.com').length, 1);

    // the same person again (another visit, same number): one sequence only
    reset();
    const d1 = lead({ email: 'one12@example.com', whatsapp_number: '9811112205', _unpaid: true });
    const d2 = lead({ email: 'other12@example.com', whatsapp_number: '+919811112205', _unpaid: true });
    await post('/api/lead', d1); await post('/api/lead', d2);
    await lafter._idle();
    const res = await runQueue(() => sent.length >= 1 && published.every(p => p.ran || !/unpaid/.test(p.jobId)));
    assert.strictEqual(new Set(sent.filter(e => /One step left: book/.test(e.subject) && !/^Re:/.test(e.subject)).map(e => e.to)).size, 1, JSON.stringify(res));
  });
});

test('Fee flow 12: the booking email thanks them for the ₹299 when the booking was paid', () => {
  const t0 = require(path.join(tmp, 'lib', 'time.js'));
  const d = t0.describe(new Date(Date.now() + 3 * 86400000), 'Asia/Kolkata');
  const base = { first: 'Asha', d, meetLink: 'https://meet.google.com/x', rel: 'later', reschedLink: 'r', waLink: 'w' };
  assert.match(emailsLib.bookingEmail(Object.assign({ paid: true }, base)).text, /Thanks for booking your Lead Conversion Clarity Call\.\n\nWe’ve received your ₹299 \(incl\. GST\) application fee\. If we work together, the ₹299 comes off your first bill\.\n\nIt’s scheduled for/);
  assert.match(emailsLib.bookingEmail(Object.assign({ paid: true }, base)).text, /turn into site visits\.\n\nJust so you know, this call isn’t a free consultation\. The setup and the work start once we start working together\.\n\nBefore we meet:/);
  assert.ok(!/₹299|free consultation/.test(emailsLib.bookingEmail(base).text));
});

// ---------------------------------------------------------------------------
// Fee flow 15: the tests the row lists that weren't covered yet
// ---------------------------------------------------------------------------
test('Fee flow 15 order: a rate limit per address (100 orders in 10 minutes, then 429, no Razorpay order)', async () => {
  reset();
  let last;
  for (let i = 0; i < 101; i++) last = await payOrder(step1({ email: `rate${i}@example.com`, whatsapp_number: '98222' + String(10000 + i) }));
  assert.strictEqual(last.status, 429);
  assert.strictEqual(last.body.code, 'too-many');
  assert.strictEqual(rzpOrders.length, 100);
});

test('Fee flow 15 verify: another currency is never "paid"', async () => {
  reset();
  const b = step1();
  const orderId = (await payOrder(b)).body.checkout.orderId;
  assert.strictEqual((await verifyPay(b.lead_event_id, capture(orderId, { currency: 'USD' }))).status, 'pending');
  assert.strictEqual((await store.get('pay:' + b.lead_event_id)).status, 'created');
});

test('Fee flow 15 webhook: the store fails -> 5xx, so Razorpay tries again; the retry (same event id) is then counted; verify + webhook together give one Purchase and one Odoo note', async () => {
  reset();
  const ol = require(path.join(tmp, 'lib', 'odooleads.js'));
  const keep = ol.onPaid;
  let odooNotes = 0;
  ol.onPaid = async () => { odooNotes++; return 'done'; };
  const keepUpdate = store.update;
  try {
    const b = step1();
    const orderId = (await payOrder(b)).body.checkout.orderId;
    const p = capture(orderId);
    store.update = async () => { throw new Error('store down'); };
    const r1 = await rzpHook({ event: 'payment.captured', payload: { payment: { entity: p } } }, 'evt-down');
    store.update = keepUpdate;
    assert.strictEqual(r1.status, 500);
    const r2 = await rzpHook({ event: 'payment.captured', payload: { payment: { entity: p } } }, 'evt-down');
    assert.strictEqual((await r2.json()).result, 'paid');
    await verifyPay(b.lead_event_id, p);
    await lafter._idle();
    assert.strictEqual(metaCalls.filter(m => m.event.event_name === 'Purchase').length, 1);
    assert.strictEqual(odooNotes, 1);
  } finally { ol.onPaid = keep; store.update = keepUpdate; }
});

test('Fee flow 15 resume: a "Pick your time" link stops working once the payment is refunded (no booking without payment)', async () => {
  reset();
  const b = step1({ email: 'refres@example.com', whatsapp_number: '9822233391' });
  await payNow(b);
  const payments = require(path.join(tmp, 'lib', 'payments.js'));
  const code = await payments.payCodeFor(b.lead_event_id);
  assert.deepStrictEqual((await (await rawPost('/api/pay/resume', { code })).json()).ok, true);
  await store.update('pay:' + b.lead_event_id, { status: 'refunded' });
  assert.deepStrictEqual(await (await rawPost('/api/pay/resume', { code })).json(), { ok: false, reason: 'refunded' });
  assert.strictEqual((await (await rawPost('/api/submit-lead', slotFor({ pay_code: code }))).json()).success, false);
  assert.strictEqual(calBookingPosts.length, 0);
});

test('Fee flow 15 unpaid: a bounced address stops the sequence (one bounce step, no more emails); no email goes at night (held to 8 am IST, email 1 too)', async () => {
  reset();
  const b = lead({ email: 'bounce12@example.com', whatsapp_number: '9811112209', _unpaid: true });
  await post('/api/lead', b);
  await lafter._idle();
  await runQueue(() => sent.some(e => e.to === 'bounce12@example.com'));
  await store.set('bounced:bounce12@example.com', { at: Date.now() }, { ttl: 600 });
  assert.ok((await runQueue()).includes('stopped:bounced'));
  assert.strictEqual(sent.filter(e => e.to === 'bounce12@example.com' && /One step left/.test(e.subject)).length, 1);

  const unpaid = require(path.join(tmp, 'lib', 'unpaid.js'));
  const lateNight = Date.parse('2026-12-03T17:00:00Z'); // 10:30 pm IST
  const due2 = new Date(unpaid.dueAt(2, lateNight)); // +8 h 15 min = 6:45 am IST, but email 1 goes at 8 am: 4 h after it (5 Dec)
  assert.strictEqual(due2.toISOString(), '2026-12-04T06:30:00.000Z');
  // Fee flow 12 (4 Dec night): email 1 is held too
  assert.strictEqual(new Date(unpaid.dueAt(1, lateNight)).toISOString(), '2026-12-04T02:30:00.000Z', 'email 1 at night waits until 8 am IST');
  const midday = Date.parse('2026-12-03T06:30:00Z'); // 12 noon IST
  assert.strictEqual(unpaid.dueAt(1, midday), midday + 15 * 60 * 1000, 'in the day: 15 minutes after');
  const noon = Date.parse('2026-12-03T06:30:00Z'); // 12 pm IST: +24 h 15 min is 12:15 pm, no hold
  assert.strictEqual(unpaid.dueAt(3, noon), noon + (24 * 60 + 15) * 60 * 1000);
});

test('Fee flow 15 browser: the event ID reaches fbq (Meta counts browser + server once); the leave signal is armed only after the payment (a UPI app switch never counts as leaving)', async () => {
  const vm = require('vm');
  const calls = [];
  const win = {
    svPixel: { id: '123' }, fbq: function () { calls.push(Array.from(arguments)); },
    location: { search: '', href: 'https://x/' }, localStorage: { getItem: () => null, setItem: () => {} }
  };
  const ctx = { window: win, document: { referrer: '' }, URLSearchParams, Date, JSON, setTimeout, Promise,
    fetch: async () => ({ json: async () => ({ newTracking: true, pixelKind: 'sandbox' }) }) };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'sv-core.js'), 'utf8'), ctx);
  await win.SVTrack.config();
  win.SVTrack.standard('Lead', { content_name: 'Step 1: details' }, 'lead-1');
  win.SVTrack.newEvent('Purchase', { value: 299, currency: 'INR' }, false, 'lead-1-pay');
  // (the page's objects come from another realm: compared as JSON)
  assert.strictEqual(JSON.stringify(calls.find(c => c[1] === 'Lead')[3]), '{"eventID":"lead-1"}');
  const purchase = calls.find(c => c[1] === 'Purchase');
  assert.strictEqual(JSON.stringify([purchase[0], purchase[3]]), '["track",{"eventID":"lead-1-pay"}]');

  // app.js: the only place the leave signal is armed is step 2, and only once the server said it is paid
  const app = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'app.js'), 'utf8');
  const arms = app.split('\n').filter(l => /leaveArmed\s*=\s*true/.test(l));
  assert.strictEqual(arms.length, 1);
  assert.match(arms[0], /step === '2'.*wizardState\.paid && !wizardState\.booked\) leaveArmed = true/);
});

// ---------------------------------------------------------------------------
// Fee flow 06 (Shubhang's review of 320bede, 5 Dec): the 7 points left on the card
// ---------------------------------------------------------------------------
test('Fee flow 06 (5 Dec) points 1 + 2: a call booked by hand is treated like any paid booking (his cancel gives the payment back, their cancel stops the details emails, a move follows it); each such use alerts Shubhang', async () => {
  reset();
  const b = step1({ email: 'hand5@example.com', name: 'Hand Five', whatsapp_number: '9822233301' });
  await payNow(b);
  await sendWebhook(webhookBody({ uid: 'bk-h5a', metadata: {}, attendees: [{ name: 'Hand Five', email: 'hand5@example.com', timeZone: 'Asia/Kolkata' }] }));
  const used = sent.filter(e => e.subject === 'A payment was used for a booking made in Cal.com');
  assert.strictEqual(used.length, 1);
  assert.ok(['Payer: Hand Five', 'Email: hand5@example.com', 'WhatsApp: ', 'Booking: bk-h5a', 'matched by email'].every(s => used[0].text.includes(s)));
  // the lead moves it in Cal.com (no paid mark): it follows the booking and counts
  const moved = (uid, from, by) => JSON.stringify({ triggerEvent: 'BOOKING_RESCHEDULED', payload: Object.assign({
    uid, rescheduleUid: from, eventTypeId: 7785231, startTime: new Date(Date.now() + 3 * 86400000).toISOString(),
    organizer: { email: 'shubhang@sahajta.com' }, attendees: [{ name: 'Hand Five', email: 'hand5@example.com', timeZone: 'Asia/Kolkata' }], metadata: {}
  }, by ? { rescheduledBy: by } : {}) });
  await sendWebhook(moved('bk-h5b', 'bk-h5a', 'hand5@example.com'));
  let rec = await store.get('pay:' + b.lead_event_id);
  assert.strictEqual(rec.booking.uid, 'bk-h5b');
  assert.strictEqual(rec.moves, 1);
  // Shubhang cancels it: the payment can book again, the details emails stop
  const cancel = (uid, by) => JSON.stringify({ triggerEvent: 'BOOKING_CANCELLED', payload: {
    uid, eventTypeId: 7785231, startTime: new Date(Date.now() + 86400000).toISOString(), cancelledBy: by,
    organizer: { email: 'shubhang@sahajta.com' }, attendees: [{ name: 'Hand Five', email: 'hand5@example.com', timeZone: 'Asia/Kolkata' }], metadata: {}
  } });
  await sendWebhook(cancel('bk-h5a', 'shubhang@sahajta.com')); // the old uid (moved): nothing
  assert.ok((await store.get('pay:' + b.lead_event_id)).booking);
  await sendWebhook(cancel('bk-h5b', 'shubhang@sahajta.com'));
  rec = await store.get('pay:' + b.lead_event_id);
  assert.strictEqual(rec.booking, null);
  assert.ok(rec.reentitled);
  assert.ok(sent.some(e => e.subject === 'Their payment can book again'));
  const payments = require(path.join(tmp, 'lib', 'payments.js'));
  assert.strictEqual(await payments.runDetailsEmail(b.lead_event_id, 1), 'skipped:not-booked');
  assert.ok(!sent.some(e => e.subject === 'A call was booked without paying'));
  // they cancel a hand booking themselves: marked cancelled, so the details emails stop
  reset();
  const c = step1({ email: 'hand6@example.com', name: 'Hand Six', whatsapp_number: '9822233302' });
  await payNow(c);
  await sendWebhook(webhookBody({ uid: 'bk-h6', metadata: {}, attendees: [{ name: 'Other Name', email: 'other6@example.com', timeZone: 'Asia/Kolkata' }], responses: { attendeePhoneNumber: { value: '+919822233302' } } }));
  assert.ok(sent.some(e => e.subject === 'A payment was used for a booking made in Cal.com' && e.text.includes('matched by WhatsApp number') && e.text.includes('Booked as: Other Name · other6@example.com')));
  await sendWebhook(JSON.stringify({ triggerEvent: 'BOOKING_CANCELLED', payload: { uid: 'bk-h6', eventTypeId: 7785231, cancelledBy: 'other6@example.com', organizer: { email: 'shubhang@sahajta.com' }, attendees: [{ name: 'Other Name', email: 'other6@example.com' }], metadata: {} } }));
  rec = await store.get('pay:' + c.lead_event_id);
  assert.ok(rec.booking.cancelledAt);
  assert.strictEqual(await payments.runDetailsEmail(c.lead_event_id, 1), 'skipped:cancelled');
  // a cancel of a booking nobody paid for is still ignored
  assert.strictEqual(await payments.onCalWebhook({ triggerEvent: 'BOOKING_CANCELLED', payload: { uid: 'bk-nobody', eventTypeId: 7785231, metadata: {} } }), 'ignored:unpaid');
});

test('Fee flow 06 (5 Dec) points 3 + 4: a refund webhook whose payment Razorpay can\'t give answers 5xx (Razorpay retries); the double-charge refund alert no longer says "cancel it by hand"', async () => {
  reset();
  const b = step1({ email: 'rf5@example.com', whatsapp_number: '9822233303' });
  const { p } = await payNow(b);
  await rawPost('/api/submit-lead', slotFor({ lead_event_id: b.lead_event_id }));
  // no payment entity, and Razorpay can't be asked
  const keep = rzpPayments[p.id];
  delete rzpPayments[p.id];
  rzpMissingStatus = 503; // Razorpay can't be asked (a 4xx is final: Fee flow 07, 6 Dec)
  let res = await rzpHook({ event: 'refund.processed', payload: { refund: { entity: { id: 'rfnd_f1', payment_id: p.id, amount: 29900 } } } });
  assert.strictEqual(res.status, 500);
  rzpMissingStatus = 400;
  assert.strictEqual((await store.get('pay:' + b.lead_event_id)).status, 'paid');
  // Razorpay's retry, once it can answer: counted
  rzpPayments[p.id] = keep;
  res = await rzpHook({ event: 'refund.processed', payload: { refund: { entity: { id: 'rfnd_f1', payment_id: p.id, amount: 29900 } } } });
  assert.strictEqual(res.status, 200);
  assert.strictEqual((await res.json()).result, 'refunded');
  // a refund with no payment at all: nothing to retry
  assert.strictEqual((await (await rzpHook({ event: 'refund.processed', payload: { refund: { entity: { id: 'rfnd_f2' } } } })).json()).result, 'ignored:incomplete');
  // the double charge's refund: no "cancel it by hand"; a part refund still says it
  reset();
  const c = step1({ email: 'rf6@example.com', whatsapp_number: '9822233304' });
  const pc = (await payNow(c)).p;
  const p2 = capture(pc.order_id);
  await rzpHook({ event: 'payment.captured', payload: { payment: { entity: p2 } } });
  await rzpHook({ event: 'refund.processed', payload: { refund: { entity: { id: 'rfnd_f3', payment_id: p2.id, amount: 29900 } }, payment: { entity: p2 } } });
  await rzpHook({ event: 'refund.processed', payload: { refund: { entity: { id: 'rfnd_f4', payment_id: pc.id, amount: 10000 } }, payment: { entity: Object.assign({}, pc, { refund_status: 'partial' }) } } });
  await lafter._idle();
  const dbl = sent.find(e => e.subject === 'A refund that changed nothing' && e.text.includes(p2.id));
  assert.ok(!/cancel it by hand/.test(dbl.text));
  assert.match(dbl.text, /If this was the double charge, nothing more is needed: their call stays paid\./);
  const part = sent.find(e => e.subject === 'A refund that changed nothing' && e.text.includes('rfnd_f4'));
  assert.match(part.text, /If the call should not go ahead, cancel it by hand\./);
});

test('Fee flow 06 (5 Dec) point 5: once step 3 is saved, a second save from a /?d= or /?p= code is refused (nothing written, no Odoo, no second CompanyFormDone)', async () => {
  reset();
  const b = step1({ email: 'once5@example.com', whatsapp_number: '9822233305' });
  await payNow(b);
  const booked = await (await rawPost('/api/submit-lead', slotFor({ lead_event_id: b.lead_event_id }))).json();
  const co = { company: 'First Co', role: 'Owner', city: 'Pune', gstin: '', leads: '3,000+', problem: 'No-shows' };
  const r1 = await (await rawPost('/api/company-details', Object.assign({ details_code: booked.detailsCode }, co))).json();
  assert.ok(r1.eventId);
  await lafter._idle();
  metaCalls.length = 0;
  const r2 = await (await rawPost('/api/company-details', Object.assign({ details_code: booked.detailsCode }, co, { company: 'Changed Co' }))).json();
  assert.deepStrictEqual([r2.ok, r2.already, r2.eventId], [true, true, undefined]);
  const payments = require(path.join(tmp, 'lib', 'payments.js'));
  const code = await payments.payCodeFor(b.lead_event_id);
  const r3 = await (await rawPost('/api/company-details', Object.assign({ pay_code: code }, co, { company: 'Changed Again' }))).json();
  assert.strictEqual(r3.already, true);
  await lafter._idle();
  assert.strictEqual((await store.get('pay:' + b.lead_event_id)).company.company, 'First Co');
  assert.strictEqual(metaCalls.filter(m => m.event.event_name === 'CompanyFormDone').length, 0);
});

test('Fee flow 06 (5 Dec) point 6: a store failure before the order and the IP limit (429) both alert Shubhang; the IP one at most once in 10 minutes', async () => {
  reset();
  const b = step1({ email: 'storedown@example.com', name: 'Store Down', whatsapp_number: '9822233306' });
  const realGet = store.get;
  store.get = async (k) => { if (String(k).startsWith('pay:')) throw new Error('upstash down'); return realGet.call(store, k); };
  let r;
  try { r = await payOrder(b); } finally { store.get = realGet; }
  assert.strictEqual(r.status, 503);
  await lafter._idle();
  const a = sent.find(e => e.subject === 'A payment could not start');
  assert.ok(a && a.text.includes('upstash down') && a.text.includes('Email: storedown@example.com') && a.text.includes('Name: Store Down'));
  reset();
  let last;
  for (let i = 0; i < 103; i++) last = await payOrder(step1({ email: `ipl${i}@example.com`, whatsapp_number: '98223' + String(10000 + i) }));
  assert.strictEqual(last.status, 429);
  await lafter._idle();
  const ipAlerts = sent.filter(e => e.subject === 'Payments refused: too many tries from one place');
  assert.strictEqual(ipAlerts.length, 1, 'three refusals, one alert');
  assert.ok(ipAlerts[0].text.includes('Email: ipl100@example.com'));
});

test('Fee flow 06 (5 Dec) point 7: .env.example lists payment.authorized among the Razorpay webhook events', () => {
  const env = fs.readFileSync(path.join(__dirname, '..', '.env.example'), 'utf8');
  assert.match(env, /events: payment\.captured, payment\.authorized, payment\.failed, order\.paid, refund\.processed/);
});

// ---------------------------------------------------------------------------
// Fee flow 08 (Shubhang's review of bd223db, 5 Dec): three small ones
// ---------------------------------------------------------------------------
test('Fee flow 08 (5 Dec) point 2: a Meta 429 is retried like a timeout (same ID); after the last failed try Shubhang is told once', async () => {
  reset();
  const b = step1({ email: 'meta429@example.com', whatsapp_number: '9822233311' });
  const o = await payOrder(b);
  metaDownStatus = 429;
  metaDownFor = 1;
  await verifyPay(b.lead_event_id, capture(o.body.checkout.orderId));
  await lafter._idle();
  assert.strictEqual(metaCalls.filter(c => c.event.event_name === 'Purchase').length, 0);
  await runQueue(() => metaCalls.some(c => c.event.event_name === 'Purchase'));
  assert.deepStrictEqual(metaCalls.filter(c => c.event.event_name === 'Purchase').map(c => c.event.event_id), [b.lead_event_id + '-pay']);
  assert.ok(!sent.some(e => e.subject === 'A Purchase could not be sent to Meta'));
  // every try fails (the first + 3 more): one alert, after the last
  const payments = require(path.join(tmp, 'lib', 'payments.js'));
  metaDownFor = 100;
  assert.strictEqual(await payments.retryPurchase(b.lead_event_id, 1), 'retry-queued');
  assert.strictEqual(await payments.retryPurchase(b.lead_event_id, 2), 'retry-queued');
  assert.ok(!sent.some(e => e.subject === 'A Purchase could not be sent to Meta'));
  assert.strictEqual(await payments.retryPurchase(b.lead_event_id, 3), 'failed');
  assert.strictEqual(await payments.retryPurchase(b.lead_event_id, 3), 'failed');
  const a = sent.filter(e => e.subject === 'A Purchase could not be sent to Meta');
  assert.strictEqual(a.length, 1);
  assert.ok(a[0].text.includes(b.lead_event_id + '-pay') && a[0].text.includes('(429)') && a[0].text.includes('after 4 tries'));
});

test('Fee flow 08 (5 Dec) point 3: the held Lead at payment never delays Purchase (a slow Meta on the Lead)', async () => {
  reset();
  const f = lead({ email: 'slowlead@example.com', whatsapp_number: '9822233312', form_ms: 900, _unpaid: true });
  await post('/api/lead', f);
  await lafter._idle();
  const of = await payOrder(step1({ lead_event_id: f.lead_event_id, email: 'slowlead@example.com', whatsapp_number: '9822233312', form_ms: 900 }));
  metaLeadDelay = 1500;
  const t0 = Date.now();
  await verifyPay(f.lead_event_id, capture(of.body.checkout.orderId));
  await lafter._idle();
  const purchase = metaCalls.find(c => c.event.event_name === 'Purchase');
  const leadEv = metaCalls.find(c => c.event.event_name === 'Lead');
  assert.ok(purchase && leadEv);
  assert.ok(purchase.at < leadEv.at, 'Purchase first');
  assert.ok(purchase.at - t0 < 1200, 'Purchase did not wait for the Lead');
  assert.strictEqual(leadEv.event.event_id, f.lead_event_id);
});

test('Fee flow 08 (5 Dec) point 1: the browser keeps "Lead owed at payment" with the visit (sv_lead_owed via keep), fired after Purchase and cleared', () => {
  const app = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'app.js'), 'utf8');
  assert.match(app, /if \(looksLikeBot\(\)\) \{ leadHeldAsBot = true; keep\.set\('sv_lead_owed', wizardState\.lead_event_id\); \}/);
  const paid = app.slice(app.indexOf('function onPaid('), app.indexOf('function onBookedElsewhere('));
  assert.ok(paid.indexOf("trackPay('Purchase'") < paid.indexOf("trackPay('Lead'"), 'Purchase before Lead');
  assert.match(paid, /keep\.get\('sv_lead_owed'\) === id/);
  assert.match(paid, /keep\.del\('sv_lead_owed'\)/);
});

// ---------------------------------------------------------------------------
// Fee flow 12 (Shubhang's review of 320bede, 5 Dec): two things the changes caused
// ---------------------------------------------------------------------------
test('Fee flow 12 (5 Dec) point 1: unpaid emails 1 and 2 never arrive together: at least 4 hours apart (a form at night, and a late email 1)', () => {
  const unpaid = require(path.join(tmp, 'lib', 'unpaid.js'));
  const H = 3600 * 1000;
  const ist = (ms) => new Date(ms + 5.5 * H).toISOString().slice(0, 16).replace('T', ' ');
  // every 15 minutes from 8:30 pm to midnight IST (the window Shubhang found: about 8:45 to 11:45 pm)
  for (let m = 0; m <= 210; m += 15) {
    const start = Date.parse('2026-12-03T15:00:00Z') + m * 60000; // 8:30 pm IST + m
    const d1 = unpaid.dueAt(1, start), d2 = unpaid.dueAt(2, start);
    assert.ok(d2 - d1 >= 4 * H, `form at ${ist(start)}: email 1 ${ist(d1)}, email 2 ${ist(d2)}`);
  }
  // 10:30 pm IST: email 1 at 8:00 am, email 2 at 12:00 noon
  const late = Date.parse('2026-12-03T17:00:00Z');
  assert.deepStrictEqual([ist(unpaid.dueAt(1, late)), ist(unpaid.dueAt(2, late))], ['2026-12-04 08:00', '2026-12-04 12:00']);
  // email 1 went late (Gmail retried): email 2 still waits 4 h after it really went
  const noon = Date.parse('2026-12-03T06:30:00Z');
  const sentLate = noon + 4.5 * H; // 4:30 pm IST -> email 2 at 8:30 pm, not 8:15 pm
  assert.strictEqual(unpaid.dueAt(2, noon, sentLate), sentLate + 4 * H);
  // in the day nothing changes: +8 h 15 min
  assert.strictEqual(unpaid.dueAt(2, noon), noon + (8 * 60 + 15) * 60000);
});

test('Fee flow 12 (5 Dec) point 2: Cal.com gives no answer -> the "booked" mark stops "you haven\'t paid" emails; when Cal.com answers "no call", the old mark doesn\'t', async () => {
  const unpaid = require(path.join(tmp, 'lib', 'unpaid.js'));
  reset();
  await store.set('booked:down12@example.com', { at: Date.now() }, { ttl: 600 });
  const rec = { leadEventId: crypto.randomUUID(), lead: { name: 'Down Cal', email: 'down12@example.com', phone: '9811100412' }, sent: {} };
  calUpcomingDown = true;
  assert.strictEqual(await unpaid.stopReason(rec), 'booked-unsure', 'Cal.com down: the mark holds this send (6 Dec: tried again later, never "stopped")');
  calUpcomingDown = false;
  phoneSearchDown = true; // only the phone search failed: still no full answer
  assert.strictEqual(await unpaid.stopReason(rec), 'booked-unsure');
  phoneSearchDown = false;
  assert.strictEqual(await unpaid.stopReason(rec), null, 'Cal.com answered "no upcoming call": the old mark doesn\'t stop it');
  // Cal.com down and no mark: emails go on
  await store.del('booked:down12@example.com');
  calUpcomingDown = true;
  assert.strictEqual(await unpaid.stopReason(rec), null);
  calUpcomingDown = false;
});

// ---------------------------------------------------------------------------
// Fee flow 07 (Shubhang's review of 43b3576, 6 Dec): no payer is ever missed
// ---------------------------------------------------------------------------
test('Fee flow 07 (6 Dec) point 1: the webhook never came: the 10-minute check counts a capture, and the unpaid emails ask Razorpay first', async () => {
  reset();
  const payments = require(path.join(tmp, 'lib', 'payments.js'));
  const unpaid = require(path.join(tmp, 'lib', 'unpaid.js'));
  const b = step1({ email: 'nohook@example.com', whatsapp_number: '9822233320' });
  const o = await payOrder(b);
  // authorised first (the webhook said so), captured later; no captured webhook, no browser report
  const p = capture(o.body.checkout.orderId, { status: 'captured' });
  metaCalls.length = 0;
  assert.strictEqual(await payments.checkAuthorized(b.lead_event_id, p.id), 'paid:counted');
  const rec = await store.get('pay:' + b.lead_event_id);
  assert.deepStrictEqual([rec.status, rec.paymentId], ['paid', p.id]);
  await lafter._idle();
  assert.strictEqual(metaCalls.filter(m => m.event.event_name === 'Purchase').length, 1, 'Purchase once');
  assert.strictEqual(await payments.checkAuthorized(b.lead_event_id, p.id), 'ok:captured', 'nothing twice');

  // the unpaid sequence: before any email, Razorpay is asked
  reset();
  const c = step1({ email: 'nohook2@example.com', whatsapp_number: '9822233321' });
  const oc = await payOrder(c);
  capture(oc.body.checkout.orderId);
  const urec = { leadEventId: c.lead_event_id, lead: { name: 'No Hook', email: 'nohook2@example.com', phone: '9822233321' }, sent: {} };
  assert.strictEqual(await unpaid.stopReason(urec), 'paid');
  assert.strictEqual((await store.get('pay:' + c.lead_event_id)).status, 'paid', 'counted, not only skipped');
});

test('Fee flow 07 (6 Dec) point 2: the webhook mark is set only after the work: a crash mid-way is done again on the retry; a copy while one runs gets 503', async () => {
  reset();
  const b = step1({ email: 'crash@example.com', whatsapp_number: '9822233322' });
  const o = await payOrder(b);
  const p = capture(o.body.checkout.orderId);
  const body = { event: 'payment.captured', payload: { payment: { entity: p } } };
  // the first try dies in the middle (the store write fails)
  const store2 = require(path.join(tmp, 'lib', 'store.js'));
  const realUpdate = store2.update;
  store2.update = async () => { throw new Error('killed'); };
  let res;
  try { res = await rzpHook(body, 'evt_crash_1'); } finally { store2.update = realUpdate; }
  assert.strictEqual(res.status, 500);
  assert.strictEqual(await store.get('rzpevent:evt_crash_1'), null, 'no "done" mark');
  // a copy while one is running: busy, Razorpay sends it again
  await store.set('rzpeventlock:evt_crash_1', 1, { ttl: 60 });
  assert.strictEqual((await rzpHook(body, 'evt_crash_1')).status, 503);
  await store.del('rzpeventlock:evt_crash_1');
  // the retry: done this time
  res = await rzpHook(body, 'evt_crash_1');
  assert.deepStrictEqual([res.status, (await res.json()).result], [200, 'paid']);
  assert.strictEqual((await store.get('pay:' + b.lead_event_id)).status, 'paid');
  assert.strictEqual((await (await rzpHook(body, 'evt_crash_1')).json()).result, 'duplicate', 'after the work: a duplicate');
  // a function killed with no reply at all (no finally): the lock ends by itself (60 s), the mark was never set
  assert.strictEqual(await store.get('rzpeventlock:evt_crash_1'), null);
});

test('Fee flow 07 (6 Dec) point 3: the recovery or invoice job can\'t be queued -> Shubhang is alerted (not only logged)', async () => {
  reset();
  const b = step1({ email: 'noqueue@example.com', whatsapp_number: '9822233323' });
  const o = await payOrder(b);
  const p = capture(o.body.checkout.orderId);
  const scheduler = require(path.join(tmp, 'lib', 'scheduler.js'));
  const real = scheduler.schedule;
  scheduler.schedule = async (kind, ...rest) => { if (kind === 'pay-recovery') throw new Error('queue down'); return real(kind, ...rest); };
  try {
    await verifyPay(b.lead_event_id, p);
    await lafter._idle();
  } finally { scheduler.schedule = real; }
  const a = sent.find(e => e.subject === 'A follow-up could not be queued');
  assert.ok(a, sent.map(e => e.subject).join(' | '));
  assert.match(a.text, /Pick your time/);
  assert.match(a.text, /noqueue@example\.com/);
  assert.match(a.text, /queue down/);
});

test('Fee flow 07 (6 Dec) point 4: a refund whose payment fetch gets a 4xx is final (200, alert); 429 and 5xx still retry', async () => {
  reset();
  const ev = (id) => ({ event: 'refund.processed', payload: { refund: { entity: { id, payment_id: 'pay_gone123', amount: 29900 } } } });
  rzpMissingStatus = 400;
  let res = await rzpHook(ev('rfnd_4xx'));
  assert.deepStrictEqual([res.status, (await res.json()).result], [200, 'ignored:payment-fetch-400']);
  await lafter._idle();
  assert.ok(sent.some(e => e.subject === 'A refund could not be matched' && /rfnd_4xx/.test(e.text) && /pay_gone123/.test(e.text)));
  rzpMissingStatus = 429;
  assert.strictEqual((await rzpHook(ev('rfnd_429'))).status, 500, '429: Razorpay tries again');
  rzpMissingStatus = 502;
  assert.strictEqual((await rzpHook(ev('rfnd_5xx'))).status, 500, '5xx: Razorpay tries again');
});

test('Fee flow 07 (6 Dec) small: a replayed hand-booking webhook is never "booked without paying"', async () => {
  reset();
  const b = step1({ email: 'hand@example.com', whatsapp_number: '9822233324' });
  await payNow(b);
  const hook = JSON.stringify({ triggerEvent: 'BOOKING_CREATED', payload: {
    uid: 'bk-hand-1', eventTypeId: 7785231, startTime: new Date(Date.now() + 2 * 86400000).toISOString(),
    attendees: [{ name: 'Hand Person', email: 'hand@example.com', timeZone: 'Asia/Kolkata' }], metadata: {}
  } });
  await sendWebhook(hook);
  assert.strictEqual((await store.get('pay:' + b.lead_event_id)).booking.uid, 'bk-hand-1');
  assert.ok(sent.some(e => e.subject === 'A payment was used for a booking made in Cal.com'));
  await sendWebhook(hook); // Cal.com sends it again
  assert.ok(!sent.some(e => e.subject === 'A call was booked without paying'), sent.map(e => e.subject).join(' | '));
});

// ---------------------------------------------------------------------------
// Fee flow 12 (Shubhang's review of 43b3576, 6 Dec)
// ---------------------------------------------------------------------------
const jobsOf = async (kind) => (await Promise.all(published.map(async p => Object.assign({ notBefore: p.notBefore, ran: p.ran, jobId: p.jobId }, await store.get('job:' + p.jobId))))).filter(j => j.kind === kind);

test('Fee flow 12 (6 Dec): 21 step-1 forms from one address in 10 minutes (an office sharing one connection): the 21st is still saved and goes to Odoo; only its unpaid emails are skipped; Shubhang is told with their details', async () => {
  reset();
  const odl = require(path.join(tmp, 'lib', 'odooleads.js'));
  const realOnLead = odl.onLead;
  const toOdoo = [];
  odl.onLead = async (l) => { toOdoo.push(l.email); return 'off'; };
  try {
    const ip = { 'X-Forwarded-For': '10.7.7.7' };
    for (let i = 0; i < 20; i++) {
      const r = await post('/api/lead', lead({ email: `ipl${i}@example.com`, whatsapp_number: '98111' + String(10000 + i), _unpaid: true }), ip);
      assert.strictEqual(r.status, 200, 'visit ' + (i + 1));
    }
    const l21 = lead({ email: 'ipl21@example.com', whatsapp_number: '9811110021', name: 'Office Twentyone', _unpaid: true });
    const r21 = await post('/api/lead', l21, ip);
    await lafter._idle();
    assert.strictEqual(r21.status, 200, 'never refused: never lose a lead');
    const rec = await store.get('lead:' + l21.lead_event_id);
    assert.ok(rec && rec.ipLimited, 'saved, marked over the limit');
    assert.ok(toOdoo.includes('ipl21@example.com'), 'goes to Odoo like anyone');
    assert.strictEqual(await store.get('unpaidseq:' + l21.lead_event_id), null, 'no unpaid follow-up emails for it');
    const al = sent.find(e => e.subject === 'Many step-1 forms from one place');
    assert.ok(al && /ipl21@example\.com/.test(al.text) && /Office Twentyone/.test(al.text) && /9811110021/.test(al.text), 'the alert has the name, email and number');
    // the first 20 still get their follow-up (armed)
    const first = await store.get('unpaidseq:' + (await (async () => { for (const p of published) { const j = await store.get('job:' + p.jobId); if (j && j.kind === 'unpaid') return j.payload.key; } return ''; })()));
    assert.ok(first, 'the others are armed as before');
    // another address is not limited
    const other = lead({ email: 'other@example.com', whatsapp_number: '9811110099', _unpaid: true });
    assert.strictEqual((await post('/api/lead', other, { 'X-Forwarded-For': '10.7.7.8' })).status, 200);
    await lafter._idle();
    assert.ok(!(await store.get('lead:' + other.lead_event_id)).ipLimited);
  } finally { odl.onLead = realOnLead; }
});

test('Fee flow 12 (6 Dec) points 2 + 4: details emails are per booking: a move queues the reminder again for the new time; a re-booked call gets its own; never at night', async () => {
  reset();
  const payments = require(path.join(tmp, 'lib', 'payments.js'));
  const b = step1({ email: 'det12@example.com', whatsapp_number: '9822233330' });
  await payNow(b);
  await rawPost('/api/submit-lead', slotFor({ lead_event_id: b.lead_event_id }));
  await lafter._idle();
  const rec = await store.get('pay:' + b.lead_event_id);
  const uid1 = rec.booking.uid;
  let jobs = await jobsOf('details-email');
  assert.ok(jobs.length >= 1 && jobs.every(j => j.payload.uid === uid1), 'queued for this booking');
  // moved (Cal.com's Rescheduled webhook): the reminder again, for the new booking and time
  const newStart = new Date(Date.now() + 5 * 86400000).toISOString();
  await sendWebhook(JSON.stringify({ triggerEvent: 'BOOKING_RESCHEDULED', payload: {
    uid: 'bk-moved-12', rescheduleUid: uid1, eventTypeId: 7785231, startTime: newStart, rescheduledBy: 'det12@example.com',
    organizer: { email: 'shubhang@sahajta.com' }, attendees: [{ name: 'Pay Person', email: 'det12@example.com', timeZone: 'Asia/Kolkata' }],
    metadata: { paid: 'yes', lead_event_id: b.lead_event_id }
  } }));
  await lafter._idle();
  jobs = await jobsOf('details-email');
  const moved = jobs.filter(j => j.payload.uid === 'bk-moved-12');
  assert.deepStrictEqual(moved.map(j => j.payload.n).sort(), [1, 2], 'email 1 had not gone yet (Fee flow 17): both, for the new booking');
  assert.ok(Math.abs(moved.find(j => j.payload.n === 2).runAt - (Date.parse(newStart) - 24 * 3600000)) < 12 * 3600000, 'about 24 h before the new time (held to the morning if at night)');
  // a job for the old booking does nothing now
  assert.strictEqual(await payments.runDetailsEmail(b.lead_event_id, 2, uid1), 'skipped:other-booking');
  // the moved booking's reminder sends; a second delivery doesn't
  assert.strictEqual(await payments.runDetailsEmail(b.lead_event_id, 2, 'bk-moved-12'), 'sent');
  assert.strictEqual(await payments.runDetailsEmail(b.lead_event_id, 2, 'bk-moved-12'), 'duplicate');
  // re-booked (after a host cancel): email 1 for the new booking is not blocked by the first booking's
  await store.update('pay:' + b.lead_event_id, { booking: Object.assign({}, (await store.get('pay:' + b.lead_event_id)).booking, { uid: 'bk-first-x' }) });
  assert.strictEqual(await payments.runDetailsEmail(b.lead_event_id, 1, 'bk-first-x'), 'sent');
  await store.update('pay:' + b.lead_event_id, { booking: Object.assign({}, (await store.get('pay:' + b.lead_event_id)).booking, { uid: 'bk-rebook-y' }) });
  assert.strictEqual(await payments.runDetailsEmail(b.lead_event_id, 1, 'bk-rebook-y'), 'sent', 'the re-booked call gets its own');

  // point 4: booked at 11:30 pm IST -> email 1 at 8 am IST, not at midnight
  reset();
  const c = step1({ email: 'night12@example.com', whatsapp_number: '9822233331' });
  await payNow(c);
  published.length = 0;
  await atTime('2026-12-06T18:00:00.000Z', async () => { // 11:30 pm IST
    await payments.useForBooking(c.lead_event_id, { uid: 'bk-night', start: '2026-12-09T06:30:00.000Z' });
    await lafter._idle();
  });
  const nj = await atTime('2026-12-06T18:00:00.000Z', () => jobsOf('details-email')); // read at that time too: a job is kept 8 days
  const e1 = nj.find(j => j.payload.n === 1);
  assert.strictEqual(new Date(e1.runAt).toISOString(), '2026-12-07T02:30:00.000Z', '8:00 am IST');
  const e2 = nj.find(j => j.payload.n === 2);
  const h = (new Date(e2.runAt).getUTCHours() + 5.5) % 24;
  assert.ok(h >= 8 && h < 21, 'the reminder in the day');
});

test('Fee flow 12 (6 Dec) point 4: the 24-hour "Pick your time" reminder is held to the morning', async () => {
  reset();
  const payments = require(path.join(tmp, 'lib', 'payments.js'));
  const b = step1({ email: 'pyt12@example.com', whatsapp_number: '9822233332' });
  await payNow(b);
  published.length = 0;
  await atTime('2026-12-06T17:00:00.000Z', () => payments.runRecovery(b.lead_event_id, 1, 0)); // 10:30 pm IST
  const j = (await atTime('2026-12-06T17:00:00.000Z', () => jobsOf('pay-recovery'))).find(x => x.payload.n === 2);
  assert.strictEqual(new Date(j.runAt).toISOString(), '2026-12-08T02:30:00.000Z', 'next day 10:30 pm -> the morning after, 8 am IST');
});

test('Fee flow 12 (6 Dec) point 3: Cal.com gives no answer and an old "booked" mark exists: this email waits and is tried again, never "stopped"', async () => {
  reset();
  const unpaid = require(path.join(tmp, 'lib', 'unpaid.js'));
  const a = lead({ email: 'unsure12@example.com', whatsapp_number: '9811100412', _unpaid: true });
  await post('/api/lead', a);
  await lafter._idle();
  await store.set('booked:unsure12@example.com', { at: Date.now() }, { ttl: 600 });
  calUpcomingDown = true;
  const before = published.length;
  try { assert.strictEqual(await unpaid.run(a.lead_event_id, 1), 'later:cal-no-answer'); } finally { calUpcomingDown = false; }
  const rec = await store.get('unpaidseq:' + a.lead_event_id);
  assert.ok(rec && !rec.stopped, 'not stopped');
  assert.strictEqual(published.length, before + 1, 'tried again later');
  // Cal.com answers next time ("no upcoming call"): it goes
  assert.strictEqual(await unpaid.run(a.lead_event_id, 1), 'sent');
});

test('Fee flow 12 (6 Dec) point 5 + small: no unpaid email to someone who paid in another visit (call on) or was refunded; a double delivery sends once', async () => {
  reset();
  const unpaid = require(path.join(tmp, 'lib', 'unpaid.js'));
  // paid and booked in another visit
  const paidVisit = step1({ email: 'other12@example.com', whatsapp_number: '9822233333' });
  await payNow(paidVisit);
  await rawPost('/api/submit-lead', slotFor({ lead_event_id: paidVisit.lead_event_id }));
  const rec = { leadEventId: crypto.randomUUID(), lead: { name: 'Other', email: 'other12@example.com', phone: '9822233333' }, sent: {} };
  assert.strictEqual(await unpaid.stopReason(rec), 'paid');
  // refunded there
  await store.update('pay:' + paidVisit.lead_event_id, { status: 'refunded' });
  assert.strictEqual(await unpaid.stopReason(rec), 'refunded');
  // refunded on this very visit
  const own = step1({ email: 'own12@example.com', whatsapp_number: '9822233334' });
  await payNow(own);
  await store.update('pay:' + own.lead_event_id, { status: 'refunded' });
  assert.strictEqual(await unpaid.stopReason({ leadEventId: own.lead_event_id, lead: { name: 'Own', email: 'own12@example.com', phone: '9822233334' }, sent: {} }), 'refunded');
  // the call is over (another visit): the follow-up may go again (4 Dec night rule)
  await store.update('pay:' + paidVisit.lead_event_id, { status: 'paid', booking: Object.assign({}, (await store.get('pay:' + paidVisit.lead_event_id)).booking, { start: new Date(Date.now() - 2 * 3600000).toISOString() }) });
  calUpcoming.length = 0;
  assert.strictEqual(await unpaid.stopReason(rec), null);

  // a double delivery of the same job: one email
  reset();
  const d = lead({ email: 'dbl12@example.com', whatsapp_number: '9811100413', _unpaid: true });
  await post('/api/lead', d);
  await lafter._idle();
  const [r1, r2] = await Promise.all([unpaid.run(d.lead_event_id, 1), unpaid.run(d.lead_event_id, 1)]);
  assert.deepStrictEqual([r1, r2].sort(), ['duplicate', 'sent']);
  assert.strictEqual(sent.filter(e => e.to === 'dbl12@example.com').length, 1);
});

// ---------------------------------------------------------------------------
// Fee flow 13 (Shubhang's reviews of 301ef0b + 43b3576, 6 Dec)
// ---------------------------------------------------------------------------
async function bookedVisit(email, phone) {
  const b = step1({ email, whatsapp_number: phone });
  await payNow(b);
  await rawPost('/api/submit-lead', slotFor({ lead_event_id: b.lead_event_id }));
  return { b, md: { paid: 'yes', lead_event_id: b.lead_event_id } };
}
const movedHook = (uid, from, email, md, by) => JSON.stringify({ triggerEvent: 'BOOKING_RESCHEDULED', payload: Object.assign({
  uid, rescheduleUid: from, eventTypeId: 7785231, startTime: new Date(Date.now() + 3 * 86400000).toISOString(),
  organizer: { email: 'shubhang@sahajta.com' }, attendees: [{ name: 'Mo Ver', email, timeZone: 'Asia/Kolkata' }], metadata: md
}, by ? { rescheduledBy: by } : {}) });

test('Fee flow 13 (6 Dec) points 1 + 2: Cal.com\'s own record decides who moved it: the visitor -> counted; the host -> not; can\'t be told -> not counted; the webhook\'s rescheduledBy alone never decides; the new reschedule link is saved', async () => {
  reset();
  const { b, md } = await bookedVisit('who13@example.com', '9822233340');
  const moves = async () => (await store.get('pay:' + b.lead_event_id)).moves || 0;
  // Cal.com doesn't say who moved it: not counted (an Odoo note)
  await sendWebhook(movedHook('bk-w1', 'bk-w0', 'who13@example.com', md));
  assert.strictEqual(await moves(), 0, 'unknown mover: not counted');
  const rec = await store.get('pay:' + b.lead_event_id);
  assert.deepStrictEqual([rec.booking.uid, rec.booking.rescheduleUrl], ['bk-w1', 'https://cal.com/reschedule/bk-w1'], 'the new reschedule link');
  // forged: the lead types the host's email into the link, but Cal.com's record says the lead -> counted
  calWho['bk-w2'] = { moved: 'who13@example.com' }; calWhoPinned.add('bk-w2');
  await sendWebhook(movedHook('bk-w2', 'bk-w1', 'who13@example.com', md, 'shubhang@sahajta.com'));
  assert.strictEqual(await moves(), 1, 'the record wins over the webhook field');
  // the host really moved it (record and field agree): not counted
  await sendWebhook(movedHook('bk-w3', 'bk-w2', 'who13@example.com', md, 'shubhang@sahajta.com'));
  assert.strictEqual(await moves(), 1);
  // Cal.com can't be asked: not counted
  calDown.add('bk-w4');
  await sendWebhook(movedHook('bk-w4', 'bk-w3', 'who13@example.com', md, 'who13@example.com'));
  assert.strictEqual(await moves(), 1, 'can\'t be told: not counted');
});

test('Fee flow 13 (6 Dec) point 2: a cancel is decided by Cal.com\'s record, never the webhook\'s cancelledBy alone; Cal.com down -> checked again later', async () => {
  reset();
  const { b, md } = await bookedVisit('cx13@example.com', '9822233341');
  const uid = (await store.get('pay:' + b.lead_event_id)).booking.uid;
  const cancel = (by) => JSON.stringify({ triggerEvent: 'BOOKING_CANCELLED', payload: {
    uid, eventTypeId: 7785231, startTime: new Date(Date.now() + 86400000).toISOString(), cancelledBy: by,
    organizer: { email: 'shubhang@sahajta.com' }, attendees: [{ name: 'Cx', email: 'cx13@example.com', timeZone: 'Asia/Kolkata' }], metadata: md
  } });
  // forged: the lead put the host's email in cancelledBy; Cal.com's record says the lead cancelled
  calWho[uid] = { cancelled: 'cx13@example.com' }; calWhoPinned.add(uid);
  await sendWebhook(cancel('shubhang@sahajta.com'));
  assert.ok(!(await store.get('pay:' + b.lead_event_id)).reentitled, 'no free re-book');
  // Cal.com can't be asked: a check is queued; when it answers "the host", the payment can book again
  const c = await bookedVisit('cx13b@example.com', '9822233342');
  const uid2 = (await store.get('pay:' + c.b.lead_event_id)).booking.uid;
  calDown.add(uid2);
  published.length = 0;
  await sendWebhook(JSON.stringify({ triggerEvent: 'BOOKING_CANCELLED', payload: {
    uid: uid2, eventTypeId: 7785231, cancelledBy: 'shubhang@sahajta.com', organizer: { email: 'shubhang@sahajta.com' },
    attendees: [{ name: 'Cx', email: 'cx13b@example.com', timeZone: 'Asia/Kolkata' }], metadata: c.md
  } }));
  assert.ok(!(await store.get('pay:' + c.b.lead_event_id)).reentitled, 'not decided yet');
  const job = (await jobsOf('cancel-check'))[0];
  assert.ok(job && job.payload.uid === uid2, 'checked again later');
  const payments = require(path.join(tmp, 'lib', 'payments.js'));
  assert.strictEqual(await payments.checkCancel(c.b.lead_event_id, uid2), 'later:cal-no-answer', 'still down: asked again in 10 minutes');
  calDown.delete(uid2);
  calWho[uid2] = { cancelled: 'shubhang@sahajta.com' };
  assert.strictEqual(await payments.checkCancel(c.b.lead_event_id, uid2), 'reentitled');
});

test('Fee flow 13 (6 Dec) point 3: a refused move gives the slot and the "our move" mark back (a later Cal.com-link move counts); a timeout keeps the slot and checks Cal.com again', async () => {
  reset();
  const { b, md } = await bookedVisit('slot13@example.com', '9822233343');
  const payments = require(path.join(tmp, 'lib', 'payments.js'));
  const day = new Date(Date.now() + 2 * 86400000 + 5.5 * 3600000).toISOString().slice(0, 10);
  const go = async (uid, time) => { const r = await post('/api/reschedule', { uid, slotDate: day, slotTime: time || '11:30 AM', timezone: 'Asia/Kolkata' }); return { status: r.status, d: await r.json() }; };
  const soon = new Date(Date.now() + 86400000).toISOString();
  for (const u of ['bk-slot0', 'bk-slot1', 'bk-slot2']) { calStart[u] = soon; calMeta[u] = md; }
  // refused by Cal.com (not "taken"): slot back, mark gone
  const startIso = require(path.join(tmp, 'lib', 'time.js')).zonedTimeToUtc(day, 11, 30, 'Asia/Kolkata').toISOString();
  refuseStarts.push(startIso);
  const refused = await go('bk-slot0');
  assert.strictEqual(refused.status, 502, JSON.stringify(refused.d));
  refuseStarts.length = 0;
  assert.strictEqual((await store.get('pay:' + b.lead_event_id)).moves || 0, 0);
  assert.strictEqual(await store.get('ourmove:bk-slot0'), null, 'the mark is gone');
  // they then move it through Cal.com's own link: counted
  await sendWebhook(movedHook('bk-slot1', 'bk-slot0', 'slot13@example.com', md, 'slot13@example.com'));
  assert.strictEqual((await store.get('pay:' + b.lead_event_id)).moves, 1, 'the Cal.com-link move counts');
  // a timeout: the slot is kept, Cal.com is asked again in 5 minutes
  published.length = 0;
  rescheduleTimesOut = true;
  assert.strictEqual((await go('bk-slot1')).status, 502);
  rescheduleTimesOut = false;
  assert.strictEqual((await store.get('pay:' + b.lead_event_id)).moves, 2, 'kept (it may have moved)');
  const job = (await jobsOf('move-check'))[0];
  assert.ok(job && job.payload.oldUid === 'bk-slot1');
  // Cal.com: the old booking is still on -> it didn't move: slot and mark back
  assert.strictEqual(await payments.checkMove(b.lead_event_id, job.payload.slot, 'bk-slot1'), 'released:not-moved');
  assert.strictEqual((await store.get('pay:' + b.lead_event_id)).moves, 1);
  assert.strictEqual(await store.get('ourmove:bk-slot1'), null);
  // and when it did move (old booking cancelled by the move): kept
  calStatus['bk-slot2'] = 'cancelled';
  assert.strictEqual(await payments.checkMove(b.lead_event_id, 2, 'bk-slot2'), 'kept:moved');
});

// ---------------------------------------------------------------------------
// Fee flow 05 (Shubhang's review of 9238c9e, 6 Dec): the host cancels a paid booking -> they book again free, never pay again
// ---------------------------------------------------------------------------
test('Fee flow 05 (6 Dec): host cancel: (a) while Cal.com hasn\'t said who cancelled, status is never "used" and Pay never opens; once it says the host, they pick a time free', async () => {
  reset();
  const payments = require(path.join(tmp, 'lib', 'payments.js'));
  const { b, md } = await bookedVisit('hc05@example.com', '9822233350');
  const uid = (await store.get('pay:' + b.lead_event_id)).booking.uid;
  calDown.add(uid); // Cal.com hasn't answered who cancelled
  await sendWebhook(JSON.stringify({ triggerEvent: 'BOOKING_CANCELLED', payload: {
    uid, eventTypeId: 7785231, cancelledBy: 'shubhang@sahajta.com', organizer: { email: 'shubhang@sahajta.com' },
    attendees: [{ name: 'Hc', email: 'hc05@example.com', timeZone: 'Asia/Kolkata' }], metadata: md
  } }));
  let st = await payStatus('lead_event_id=' + b.lead_event_id);
  assert.deepStrictEqual([st.status, st.booked, st.used, st.cancelCheck], ['paid', false, undefined, true], 'never "used" while pending');
  const orders = rzpOrders.length;
  const pay = await payOrder(b);
  assert.deepStrictEqual([pay.status, pay.body.code], [409, 'cancel-pending']);
  assert.match(pay.body.error, /you won’t pay again/);
  // another device, same email: no second payment either
  const other = await payOrder(step1({ email: 'hc05@example.com', whatsapp_number: '9822233350' }));
  assert.strictEqual(other.body.code, 'cancel-pending');
  assert.strictEqual(rzpOrders.length, orders, 'no order made');
  // no "you haven't paid" email meanwhile
  const unpaid = require(path.join(tmp, 'lib', 'unpaid.js'));
  assert.strictEqual(await unpaid.stopReason({ leadEventId: crypto.randomUUID(), lead: { name: 'Hc', email: 'hc05@example.com', phone: '9822233350' }, sent: {} }), 'paid');
  // Cal.com answers: the host -> free re-book; this visit goes to "pick a time"
  calDown.delete(uid);
  calWho[uid] = { cancelled: 'shubhang@sahajta.com' };
  assert.strictEqual(await payments.checkCancel(b.lead_event_id, uid, 'hc05@example.com'), 'reentitled');
  st = await payStatus('lead_event_id=' + b.lead_event_id);
  assert.deepStrictEqual([st.status, st.booked, st.used, st.cancelCheck], ['paid', false, undefined, undefined]);
  assert.strictEqual((await payOrder(b)).body.paid, true, 'Pay goes straight to step 2 (no charge)');
  assert.strictEqual((await (await rawPost('/api/submit-lead', slotFor({ lead_event_id: b.lead_event_id, slotTime: '12:00 PM' }))).json()).success, true, 'books again free');
});

test('Fee flow 05 (6 Dec): host cancel: (b) Cal.com names nobody or a different host -> free re-book (Shubhang told when it can\'t be told); the lead\'s own cancel stays used; Cal.com down an hour -> free re-book + alert', async () => {
  reset();
  const payments = require(path.join(tmp, 'lib', 'payments.js'));
  const cancelHook = (uid, email, md) => JSON.stringify({ triggerEvent: 'BOOKING_CANCELLED', payload: {
    uid, eventTypeId: 7785231, organizer: { email: 'shubhang@sahajta.com' }, attendees: [{ name: 'X', email, timeZone: 'Asia/Kolkata' }], metadata: md
  } });
  // no canceller
  const a = await bookedVisit('nob05@example.com', '9822233351');
  const ua = (await store.get('pay:' + a.b.lead_event_id)).booking.uid;
  calWho[ua] = { cancelled: '' }; calWhoPinned.add(ua);
  await sendWebhook(cancelHook(ua, 'nob05@example.com', a.md));
  assert.ok((await store.get('pay:' + a.b.lead_event_id)).reentitled, 'free re-book');
  assert.ok(sent.some(e => e.subject === 'Who cancelled a paid call can’t be told' && e.text.includes('nob05@example.com')));
  // a different host (a teammate)
  const d = await bookedVisit('dh05@example.com', '9822233352');
  const ud = (await store.get('pay:' + d.b.lead_event_id)).booking.uid;
  calWho[ud] = { cancelled: 'teammate@sahajta.com' }; calWhoPinned.add(ud);
  await sendWebhook(cancelHook(ud, 'dh05@example.com', d.md));
  assert.ok((await store.get('pay:' + d.b.lead_event_id)).reentitled, 'another host: free re-book');
  // the lead cancelled it: used (a new booking needs a new payment), not pending
  const l = await bookedVisit('own05@example.com', '9822233353');
  const ul = (await store.get('pay:' + l.b.lead_event_id)).booking.uid;
  calWho[ul] = { cancelled: 'own05@example.com' }; calWhoPinned.add(ul);
  await sendWebhook(cancelHook(ul, 'own05@example.com', l.md));
  const st = await payStatus('lead_event_id=' + l.b.lead_event_id);
  assert.deepStrictEqual([st.used, st.cancelCheck], [true, undefined]);
  // Cal.com down for an hour: after the last check, a free re-book and an alert
  const h = await bookedVisit('down05@example.com', '9822233354');
  const uh = (await store.get('pay:' + h.b.lead_event_id)).booking.uid;
  calDown.add(uh);
  await sendWebhook(cancelHook(uh, 'down05@example.com', h.md));
  for (let i = 0; i < 5; i++) assert.strictEqual(await payments.checkCancel(h.b.lead_event_id, uh, 'down05@example.com'), 'later:cal-no-answer');
  assert.strictEqual(await payments.checkCancel(h.b.lead_event_id, uh, 'down05@example.com'), 'reentitled');
  assert.ok(sent.some(e => e.subject === 'Who cancelled a paid call can’t be told' && /didn’t answer for an hour/.test(e.text)));
});

test('Fee flow 07 (6 Dec): every order is checked with Razorpay 15 minutes later: paid with no webhook and the tab closed -> counted, Purchase + "Pick your time", Shubhang told; nothing twice; pending -> once more', async () => {
  reset();
  const payments = require(path.join(tmp, 'lib', 'payments.js'));
  const keepNudges = process.env.NUDGES_ENABLED;
  process.env.NUDGES_ENABLED = '0';
  try {
    const b = step1({ email: 'nohook7@example.com', whatsapp_number: '9822233360' });
    published.length = 0;
    const o = await payOrder(b);
    await lafter._idle();
    const job = (await jobsOf('pay-ordercheck'))[0];
    assert.ok(job && job.payload.orderId === o.body.checkout.orderId, 'queued with the order');
    assert.ok(Math.abs(job.runAt - (Date.now() + 15 * 60000)) < 60000, 'about 15 minutes later');
    capture(o.body.checkout.orderId); // paid; the page and the webhook never report it
    metaCalls.length = 0;
    assert.strictEqual(await payments.checkOrder(b.lead_event_id, job.payload.orderId, 1), 'paid:counted');
    await lafter._idle();
    assert.strictEqual((await store.get('pay:' + b.lead_event_id)).status, 'paid');
    assert.strictEqual(metaCalls.filter(m => m.event.event_name === 'Purchase').length, 1);
    assert.ok(sent.some(e => e.subject === 'A payment was found by the 15-minute check' && /nohook7@example\.com/.test(e.text)));
    assert.ok((await jobsOf('pay-recovery')).length >= 1, 'the "Pick your time" email is queued');
    assert.strictEqual(await payments.checkOrder(b.lead_event_id, job.payload.orderId, 1), 'ok:paid', 'nothing twice');
    // a payment still going on (a UPI app): asked once more
    const c = step1({ email: 'pend7@example.com', whatsapp_number: '9822233361' });
    const oc = await payOrder(c);
    capture(oc.body.checkout.orderId, { status: 'authorized' });
    assert.strictEqual(await payments.checkOrder(c.lead_event_id, oc.body.checkout.orderId, 1), 'later:pending');
    assert.strictEqual(await payments.checkOrder(c.lead_event_id, oc.body.checkout.orderId, 2), 'ok:pending');
    // nothing paid: nothing happens
    const d = step1({ email: 'none7@example.com', whatsapp_number: '9822233362' });
    const od = await payOrder(d);
    assert.strictEqual(await payments.checkOrder(d.lead_event_id, od.body.checkout.orderId, 1), 'ok:none');
  } finally { if (keepNudges === undefined) delete process.env.NUDGES_ENABLED; else process.env.NUDGES_ENABLED = keepNudges; }
});

// ---------------------------------------------------------------------------
// Fee flow 17 (Shubhang's low-priority list, 6 Dec)
// ---------------------------------------------------------------------------
test('Fee flow 17 (6 Dec): a store timeout right after paidonce never skips the work after paying: a later look reruns it once', async () => {
  reset();
  const payments = require(path.join(tmp, 'lib', 'payments.js'));
  const b = step1({ email: 'ap17@example.com', whatsapp_number: '9822233370' });
  const o = await payOrder(b);
  const p = capture(o.body.checkout.orderId);
  // the winner's claim is saved, but its run died before any work (no afterpaid mark, no Purchase)
  await store.set('paidonce:' + p.id, { id: b.lead_event_id, via: 'verify', at: Date.now() - 5 * 60000 }, { ttl: 3600 });
  await store.update('pay:' + b.lead_event_id, { status: 'paid', paymentId: p.id, paidAt: Date.now() - 5 * 60000 });
  metaCalls.length = 0;
  assert.strictEqual(await payments.checkOrder(b.lead_event_id, o.body.checkout.orderId, 1), 'ok:paid');
  await lafter._idle();
  assert.strictEqual(metaCalls.filter(m => m.event.event_name === 'Purchase').length, 1, 'Purchase went');
  assert.ok(await store.get('afterpaid:' + p.id), 'marked done');
  assert.strictEqual(await payments.checkOrder(b.lead_event_id, o.body.checkout.orderId, 1), 'ok:paid');
  await lafter._idle();
  assert.strictEqual(metaCalls.filter(m => m.event.event_name === 'Purchase').length, 1, 'not twice');
});

test('Fee flow 17 (6 Dec): our own move saves the new booking at once (a missed webhook never shows "past"); a Cal.com 5xx on a move is like a timeout; 2 moves by an unnamed mover alert Shubhang; move-check never stops silently', async () => {
  reset();
  const payments = require(path.join(tmp, 'lib', 'payments.js'));
  const { b, md } = await bookedVisit('mv17@example.com', '9822233371');
  const day = new Date(Date.now() + 2 * 86400000 + 5.5 * 3600000).toISOString().slice(0, 10);
  const go = async (uid) => { const r = await post('/api/reschedule', { uid, slotDate: day, slotTime: '11:30 AM', timezone: 'Asia/Kolkata' }); return { status: r.status, d: await r.json() }; };
  const soon = new Date(Date.now() + 86400000).toISOString();
  const uid0 = (await store.get('pay:' + b.lead_event_id)).booking.uid;
  calStart[uid0] = soon; calMeta[uid0] = md;
  const r = await go(uid0);
  assert.strictEqual(r.status, 200);
  const rec = await store.get('pay:' + b.lead_event_id);
  assert.deepStrictEqual([rec.booking.uid, rec.booking.start, rec.booking.rescheduleUrl], [r.d.uid, r.d.start, 'https://cal.com/reschedule/' + r.d.uid], 'saved before any webhook');
  assert.strictEqual(payments.bookingState(rec), 'active', 'never "past"');
  // unnamed mover twice -> one alert
  await sendWebhook(movedHook('bk-un1', r.d.uid, 'mv17@example.com', md));
  assert.ok(!sent.some(e => e.subject === 'A call was moved again by someone Cal.com doesn’t name'));
  await sendWebhook(movedHook('bk-un2', 'bk-un1', 'mv17@example.com', md));
  assert.ok(sent.some(e => e.subject === 'A call was moved again by someone Cal.com doesn’t name'));
  // move-check: Cal.com down for an hour -> alert, not silence
  calDown.add('bk-gone');
  for (let i = 0; i < 5; i++) assert.strictEqual(await payments.checkMove(b.lead_event_id, 1, 'bk-gone'), 'later:cal-no-answer');
  assert.strictEqual(await payments.checkMove(b.lead_event_id, 1, 'bk-gone'), 'gave-up:alerted');
  assert.ok(sent.some(e => e.subject === 'A move couldn’t be confirmed'));
});

test('Fee flow 17 (6 Dec): a server error on a link lookup says "try again" (503 error), never "expired"', async () => {
  reset();
  const payments = require(path.join(tmp, 'lib', 'payments.js'));
  const real = payments.lookupPayCode;
  payments.lookupPayCode = async () => { throw new Error('store down'); };
  const realD = payments.lookupDetailsCode;
  payments.lookupDetailsCode = async () => { throw new Error('store down'); };
  try {
    const r = await rawPost('/api/pay/resume', { code: 'A'.repeat(22) });
    assert.deepStrictEqual([r.status, await r.json()], [503, { ok: false, reason: 'error' }]);
    const d = await rawPost('/api/details/resume', { code: 'A'.repeat(22) });
    assert.deepStrictEqual([d.status, await d.json()], [503, { ok: false, state: 'error' }]);
  } finally { payments.lookupPayCode = real; payments.lookupDetailsCode = realD; }
});

test('Fee flow 17 (6 Dec): the unpaid "Cal.com didn\'t answer" re-check is held to the morning and capped', async () => {
  reset();
  const unpaid = require(path.join(tmp, 'lib', 'unpaid.js'));
  const a = lead({ email: 'cap17@example.com', whatsapp_number: '9811100417', _unpaid: true });
  await post('/api/lead', a);
  await lafter._idle();
  await store.set('booked:cap17@example.com', { at: Date.now() }, { ttl: 3 * 86400 }); // outlives the test's fake clock
  calUpcomingDown = true;
  try {
    published.length = 0;
    await atTime('2026-12-06T17:00:00.000Z', () => unpaid.run(a.lead_event_id, 1)); // 10:30 pm IST
    const j = (await atTime('2026-12-06T17:00:00.000Z', () => jobsOf('unpaid')))[0];
    assert.strictEqual(new Date(j.runAt).toISOString(), '2026-12-07T02:30:00.000Z', 'held to 8 am IST');
    let last;
    for (let i = 0; i < 12; i++) last = await unpaid.run(a.lead_event_id, 1);
    assert.match(last, /^skipped:cal-no-answer/, 'capped');
    assert.strictEqual(sent.filter(e => e.to === 'cap17@example.com').length, 0, 'never "you haven\'t paid" meanwhile');
  } finally { calUpcomingDown = false; }
});

test('Fee flow 17 point 7: Cal.com\'s cancel half of a move (BOOKING_CANCELLED with rescheduled = true, no canceller) never re-opens the payment', async () => {
  reset();
  const b = step1({ email: 'movecancel@example.com', whatsapp_number: '9822233377' });
  await payNow(b);
  await rawPost('/api/submit-lead', slotFor({ lead_event_id: b.lead_event_id }));
  await sendWebhook(JSON.stringify({ triggerEvent: 'BOOKING_CANCELLED', payload: {
    uid: 'bk-resume-1', eventTypeId: 7785231, startTime: new Date(Date.now() + 86400000).toISOString(), rescheduled: true,
    organizer: { email: 'shubhang@sahajta.com' }, attendees: [{ name: 'Pay Person', email: 'movecancel@example.com', timeZone: 'Asia/Kolkata' }],
    metadata: { paid: 'yes', lead_event_id: b.lead_event_id }
  } }));
  await new Promise(r => setTimeout(r, 100));
  const rec = await store.get('pay:' + b.lead_event_id);
  assert.strictEqual(rec.booking.uid, 'bk-resume-1', 'still used by the (moved) call');
  assert.ok(!rec.booking.cancelledAt && !rec.booking.cancelPending, 'not marked cancelled');
  assert.ok(!rec.reentitled, 'no free extra call');
  assert.ok(!sent.some(e => e.subject === 'Their payment can book again'));
});

test('Fee flow 17 point 8: an alert that no path could send (Gmail and Resend both down) is not marked sent: the next try goes out', async () => {
  reset();
  const alerts = require(path.join(tmp, 'lib', 'alerts.js'));
  const realFetch = global.fetch;
  global.fetch = async (url, opts) => (String(url).includes('gmail.googleapis.com') || String(url) === 'https://api.resend.com/emails') ? new Response('{}', { status: 500 }) : realFetch(url, opts);
  let first;
  try { first = await alerts.send('Money alert', 'text', 'once-key-8'); } finally { global.fetch = realFetch; }
  assert.strictEqual(first, false);
  assert.strictEqual(await store.get('alerted:once-key-8'), null, 'the once-key is gone');
  assert.strictEqual(await alerts.send('Money alert', 'text', 'once-key-8'), true, 'sent on the next try');
  assert.strictEqual(await alerts.send('Money alert', 'text', 'once-key-8'), false, 'and only once after that');
});

// ---------- Step 3 and the WhatsApp inbox: answers both ways, and the half-filled form ----------
const ANSWERS = { company: 'Skyline Homes', role: 'Director', city: 'Pune', leads: '300–1,000', problem: 'No-shows' }; // the form before 28 Dec
const NEW_ANSWERS = { company: 'Skyline Homes', business: 'Builder or developer', city: 'Pune', leads: '450', lead_sources: 'Meta ads, 99acres', crm: 'LeadRat', first_call: 'Under 5 min' };
const GSTIN = '27AAPFU0939F1ZV';
const lpay = require(path.join(tmp, 'lib', 'payments.js'));
// A booked visit with the shared secret set; Odoo and the invoice are recorded instead of run
async function withInbox(email, phone, fn) {
  reset();
  const odl = require(path.join(tmp, 'lib', 'odooleads.js')), inv = require(path.join(tmp, 'lib', 'odooinvoice.js'));
  const real = [odl.onCompany, inv.issue];
  const odoo = [], invoices = [];
  let odooSays = 'done';
  odl.onCompany = async (person, c, state, o) => { odoo.push({ person, c, state, o }); return odooSays; };
  inv.issue = async (id) => { invoices.push(id); };
  process.env.SITE_SHARED_SECRET = 'inboxsec';
  inboxStatus = 200;
  try {
    const { b } = await bookedVisit(email, phone);
    await lafter._idle();
    inboxPosts.length = metaCalls.length = odoo.length = invoices.length = 0;
    const id = b.lead_event_id;
    await fn({
      id, b, odoo, invoices, odooSays: (v) => { odooSays = v; },
      rec: () => store.get('pay:' + id),
      partial: async (a, headers) => { const r = await rawPost('/api/company-partial', Object.assign({ lead_event_id: id }, a), headers); await lafter._idle(); return r; },
      submit: async (a) => { const r = await rawPost('/api/company-details', Object.assign({ lead_event_id: id }, a)); const out = await r.json(); await lafter._idle(); return out; },
      whatsapp: async (body, secret) => {
        const raw = JSON.stringify(body);
        const r = await rawPost('/api/whatsapp-answers', raw, secret === null ? {} : { 'x-sahajta-signature': sign(raw, secret || 'inboxsec') });
        const out = { status: r.status, body: await r.json() };
        await lafter._idle();
        return out;
      },
      done: () => metaCalls.filter(m => m.event.event_name === 'CompanyFormDone')
    });
  } finally { [odl.onCompany, inv.issue] = real; delete process.env.SITE_SHARED_SECRET; inboxStatus = 200; inboxPosts.length = 0; }
}

test('WhatsApp inbox: step 3 is sent there signed, with the booking and a new form field, never the GSTIN; without the secret nothing is sent', async () => {
  await withInbox('wi1@example.com', '9822244401', async (v) => {
    const r = await v.submit(Object.assign({ gstin: GSTIN, team_size: ' 12 ', 'Sales tools?': ['Excel', 'CRM'], note: 'our number is ' + GSTIN.toLowerCase(), payment_id: 'pay_1', long: 'x'.repeat(900) }, ANSWERS));
    assert.strictEqual(r.ok, true);
    assert.strictEqual(inboxPosts.length, 1);
    const [p] = inboxPosts;
    assert.strictEqual(p.signature, crypto.createHmac('sha256', 'inboxsec').update(p.raw).digest('hex'));
    const rec = await v.rec();
    assert.deepStrictEqual(p.body, {
      booking_uid: rec.booking.uid, ...(rec.booking.bookingCode ? { booking_code: rec.booking.bookingCode } : {}), email: 'wi1@example.com', phone: '+919822244401',
      answers: Object.assign({ team_size: '12', sales_tools: 'Excel, CRM', long: 'x'.repeat(300) }, ANSWERS)
    });
    assert.ok(!p.raw.toUpperCase().includes(GSTIN), 'the GSTIN never goes, not even inside another answer');
    assert.strictEqual(rec.company.gstin, GSTIN, 'kept for the invoice');
    assert.strictEqual(v.odoo[0].c.more.team_size, '12', 'the new field reaches the Odoo note');
    const many = Object.fromEntries(Array.from({ length: 50 }, (_, i) => ['extra' + i, 'y']));
    await v.submit(Object.assign(many, ANSWERS));
    assert.strictEqual(Object.keys((await v.rec()).company.more).length, 20, 'a limit on how many');

    delete process.env.SITE_SHARED_SECRET;
    inboxPosts.length = 0; sent.length = 0; published.length = 0;
    assert.strictEqual((await v.submit(Object.assign({}, ANSWERS, { city: 'Mumbai' }))).ok, true);
    assert.deepStrictEqual([inboxPosts.length, published.length, sent.length], [0, 0, 0], 'no secret: quiet');
  });
});

test('Step 3, the new form (28 Dec): half filled is never finished; "Finish booking" saves it, sends it to the inbox and counts it once; the same answers in another order are not saved again', async () => {
  await withInbox('wi20@example.com', '9822244420', async (v) => {
    for (const k of Object.keys(NEW_ANSWERS)) {
      await v.partial(Object.assign({}, NEW_ANSWERS, { [k]: '' }));
      const w = await v.whatsapp({ email: 'wi20@example.com', answers: { note: 'missing ' + k } });
      assert.strictEqual(w.status, 200);
      assert.ok(!(await v.rec()).company, 'not finished without ' + k);
    }
    assert.strictEqual(v.done().length, 0);
    assert.strictEqual((await v.submit(NEW_ANSWERS)).ok, true);
    const rec = await v.rec();
    assert.deepStrictEqual([rec.company.leads, rec.company.role, rec.company.more.crm, rec.company.more.first_call], ['450', '', 'LeadRat', 'Under 5 min']);
    const got = inboxPosts.at(-1).body.answers;
    for (const [k, a] of Object.entries(NEW_ANSWERS)) assert.strictEqual(got[k], a, k);
    assert.strictEqual(v.done().length, 1);
    const saves = v.odoo.length;
    await v.submit(Object.fromEntries(Object.entries(NEW_ANSWERS).reverse()));
    assert.strictEqual(v.done().length, 1);
    assert.strictEqual(v.odoo.length, saves, 'no second Odoo note');
    assert.strictEqual((await v.submit(ANSWERS)).ok, true, 'the old form still saves');
    assert.deepStrictEqual([(await v.rec()).company.role, (await v.rec()).company.problem], ['Director', 'No-shows']);
  });
});

test('Step 3, the new form (28 Dec): the form and WhatsApp together have every answer -> finished without the button', async () => {
  await withInbox('wi21@example.com', '9822244421', async (v) => {
    const { crm, first_call, ...some } = NEW_ANSWERS;
    await v.partial(some);
    await v.whatsapp({ email: 'wi21@example.com', answers: { crm } });
    assert.ok(!(await v.rec()).company);
    await v.whatsapp({ email: 'wi21@example.com', answers: { first_call } });
    const c = (await v.rec()).company;
    assert.deepStrictEqual([c.company, c.leads, c.more.crm, c.more.first_call], ['Skyline Homes', '450', 'LeadRat', 'Under 5 min']);
    assert.strictEqual(v.done().length, 1);
  });
});

test('Step 3 State box (Shubhang, 21 Dec): a state Odoo has is kept by its Odoo name, anything else is dropped (never refused); a GSTIN that names a state wins, so the box is not kept; Odoo gets the chosen state', async () => {
  const st = (extra) => lpay.validateCompany(Object.assign({ gstin: '' }, ANSWERS, { city: 'Delhi NCR' }, extra));
  assert.deepStrictEqual([st({ state: '  haryana ' }).ok, st({ state: '  haryana ' }).c.state], [true, 'Haryana']);
  for (const bad of ['NCR', 'Delhi NCR', 'Atlantis', '<b>Goa</b>', ['Goa', 'Kerala'], { name: 'Goa' }, 42, null]) {
    assert.deepStrictEqual([st({ state: bad }).ok, st({ state: bad }).c.state], [true, ''], JSON.stringify(bad));
  }
  assert.deepStrictEqual([st({}).ok, st({}).c.state], [true, ''], 'an older page sends no state');
  assert.strictEqual(st({ gstin: GSTIN.toLowerCase(), state: 'Haryana' }).c.state, '', 'the GSTIN (Maharashtra) wins');
  assert.strictEqual(st({ gstin: '97AAPFU0939F1ZO', state: 'goa' }).c.state, 'Goa', 'a GSTIN whose code names no state: the box is used');

  await withInbox('wi9s@example.com', '9822244419', async (v) => {
    await v.partial({ state: 'Atlantis' });
    const form = ((await v.rec()).answers || {}).form || {};
    assert.ok(!('state' in form), 'a made-up state is not kept');
    assert.strictEqual((await v.submit(Object.assign({ state: 'haryana' }, ANSWERS, { city: 'Delhi NCR' }))).ok, true);
    assert.deepStrictEqual([(await v.rec()).company.state, v.odoo.at(-1).state, v.odoo.at(-1).c.city], ['Haryana', 'Haryana', 'Delhi NCR']);
    assert.strictEqual(inboxPosts.at(-1).body.answers.state, 'Haryana');
    assert.strictEqual((await v.submit(Object.assign({ state: 'Haryana', gstin: GSTIN }, ANSWERS, { city: 'Delhi NCR' }))).ok, true);
    assert.deepStrictEqual([(await v.rec()).company.state, v.odoo.at(-1).state], ['', 'Maharashtra'], 'the GSTIN state, and the box is not kept');
  });
});

test('WhatsApp inbox down: the visitor sees nothing, it is tried again with the newest answers, with a limit and one alert; a refusal (401, 400) is not tried again', async () => {
  await withInbox('wi2@example.com', '9822244402', async (v) => {
    const alerted = () => sent.filter(e => e.subject === 'Form answers did not reach the WhatsApp inbox').length;
    const retries = () => jobsOf('inbox-answers');
    published.length = 0;
    inboxStatus = 503;
    assert.strictEqual((await v.submit(ANSWERS)).ok, true);
    inboxStatus = 'down';
    assert.strictEqual((await v.submit(Object.assign({}, ANSWERS, { city: 'Nashik' }))).ok, true);
    assert.strictEqual((await retries()).length, 1, 'one waiting retry per person');
    inboxStatus = 202;
    await runQueue();
    assert.strictEqual(inboxPosts.length, 3);
    assert.strictEqual(inboxPosts[2].body.answers.city, 'Nashik', 'the newest answers');
    assert.strictEqual(alerted(), 0);

    inboxPosts.length = 0;
    inboxStatus = 500;
    await v.submit(ANSWERS);
    await runQueue();
    assert.strictEqual(inboxPosts.length, 5, 'the first try and 4 more, then it stops');
    assert.strictEqual(alerted(), 1);

    for (const status of [401, 400]) {
      inboxPosts.length = sent.length = published.length = 0;
      inboxStatus = status;
      await v.submit(ANSWERS);
      await v.submit(ANSWERS);
      assert.deepStrictEqual([inboxPosts.length, (await retries()).length, alerted()], [2, 0, 1], String(status));
    }
    assert.ok(!sent.some(e => e.text.includes('inboxsec')), 'the secret is in no alert');
  });
});

test('Step 3 half filled: kept apart from a finished step 3, sent to the inbox, in Odoo 30 minutes later in one note; an emptied box is taken back; "Finish booking" wins', async () => {
  await withInbox('wi3@example.com', '9822244403', async (v) => {
    assert.strictEqual((await v.partial({ city: 'Pune' }, { Origin: 'https://evil.example' })).status, 403);
    assert.strictEqual((await rawPost('/api/company-partial', { lead_event_id: crypto.randomUUID(), city: 'Pune' })).status, 400);
    published.length = 0;
    assert.strictEqual((await v.partial({ leads: '3,000+', gstin: '27AAP' })).status, 200);
    await v.partial({ leads: '3,000+', company: 'Sky', gstin: GSTIN });
    await v.partial({ leads: '3,000+', company: 'Sky', gstin: GSTIN });
    await v.partial({ company: 'Skyline Homes', leads: '', problem: 'No-shows' });
    let rec = await v.rec();
    assert.strictEqual(rec.company, undefined, 'step 3 is not finished');
    assert.deepStrictEqual(rec.answers.form, { company: 'Skyline Homes', gstin: GSTIN, problem: 'No-shows' });
    assert.deepStrictEqual(inboxPosts.map(p => p.body.answers), [{ leads: '3,000+' }, { leads: '3,000+', company: 'Sky' }, { company: 'Skyline Homes', problem: 'No-shows' }], 'only when something changed, never the GSTIN');
    assert.deepStrictEqual([v.odoo.length, v.done().length, v.invoices.length], [0, 0, 0]);
    const looks = await jobsOf('step3-settle');
    assert.strictEqual(looks.length, 1);
    assert.ok(Math.abs(looks[0].runAt - Date.now() - 30 * 60000) < 60000);
    assert.strictEqual(await lpay.settleStep3(v.id, 0), 'done');
    assert.strictEqual(await lpay.settleStep3(v.id, 0), 'duplicate', 'one note per set of answers');
    assert.deepStrictEqual([v.odoo.length, v.odoo[0].o.unfinished, v.odoo[0].c.company, v.odoo[0].c.city], [1, true, 'Skyline Homes', '']);
    assert.strictEqual((await v.rec()).company, undefined);
    assert.strictEqual(await lpay.runDetailsEmail(v.id, 1), 'sent', 'not finished: the email still goes');

    const r = await v.submit(Object.assign({}, ANSWERS, { company: 'Final Homes' }));
    assert.deepStrictEqual(r, { ok: true, eventId: v.id + '-company', test: true });
    await v.partial({ company: 'Too Late' });
    rec = await v.rec();
    assert.deepStrictEqual([rec.company.company, rec.company.auto, rec.answers.form.company], ['Final Homes', undefined, 'Skyline Homes']);
    assert.deepStrictEqual([v.done().length, v.invoices.length], [1, 1]);
    assert.strictEqual(await lpay.runDetailsEmail(v.id, 2), 'skipped:done');
  });
});

test('Step 3 filled but never pressed: finished when the first details email is due, and that email does not go; a cancelled call is left alone', async () => {
  await withInbox('wi4@example.com', '9822244404', async (v) => {
    await v.partial(ANSWERS);
    assert.strictEqual((await v.rec()).company, undefined, 'not at once: they may still be typing');
    const booking = (await v.rec()).booking;
    await store.update('pay:' + v.id, { booking: Object.assign({}, booking, { cancelledAt: Date.now() }) });
    await lpay.settleStep3(v.id, 0);
    assert.strictEqual((await v.rec()).company, undefined, 'cancelled');
    await store.update('pay:' + v.id, { booking });
    v.odoo.length = 0;
    assert.strictEqual(await lpay.runDetailsEmail(v.id, 1), 'skipped:done');
    await lafter._idle();
    assert.strictEqual((await v.rec()).company.city, 'Pune');
    assert.deepStrictEqual([v.done().length, v.invoices.length], [1, 1]);
    assert.ok(!sent.some(e => e.subject === 'One small step before our call'));
    const late = await v.submit(Object.assign({}, ANSWERS, { city: 'Mumbai' }));
    assert.deepStrictEqual(late, { ok: true, test: true }, 'a press later is saved; no second CompanyFormDone');
    assert.deepStrictEqual([(await v.rec()).company.city, v.done().length], ['Mumbai', 1]);
  });
});

test('/api/whatsapp-answers: the signature (right, wrong, none), the secret missing, someone who never booked, the store down', async () => {
  await withInbox('wi5@example.com', '9822244405', async (v) => {
    const body = { email: 'wi5@example.com', answers: { city: 'Pune' } };
    assert.strictEqual((await v.whatsapp(body, 'other')).status, 401);
    assert.strictEqual((await v.whatsapp(body, null)).status, 401);
    assert.strictEqual((await v.rec()).answers, undefined, 'nothing saved');
    delete process.env.SITE_SHARED_SECRET;
    assert.strictEqual((await v.whatsapp(body)).status, 503);
    process.env.SITE_SHARED_SECRET = 'inboxsec';
    assert.deepStrictEqual(await v.whatsapp({ booking_uid: 'nope', email: 'nobody@example.com', phone: '+919800011111', answers: { city: 'Pune' } }), { status: 200, body: { ok: true, matched: false } });
    const real = store.update;
    store.update = async () => { throw new Error('store down'); };
    try { assert.strictEqual((await v.whatsapp(body)).status, 503, 'the inbox will send it again'); } finally { store.update = real; }
    assert.deepStrictEqual(await v.whatsapp(body), { status: 200, body: { ok: true, matched: true } });
    assert.deepStrictEqual((await v.rec()).answers.whatsapp, { city: 'Pune' });
  });
});

test('WhatsApp fills the rest: step 3 is finished once, like a form submit; the same message again changes nothing; the buyer\'s own IP and browser go to Meta', async () => {
  await withInbox('wi6@example.com', '9822244406', async (v) => {
    await store.update('pay:' + v.id, { ip: '203.0.113.9', ua: 'Buyer browser' });
    await v.partial({ leads: '300–1,000', gstin: GSTIN });
    const uid = (await v.rec()).booking.uid;
    await v.whatsapp({ booking_uid: uid, answers: { city: 'Pune', role: 'r'.repeat(90) }, missing: ['company', 'problem'], complete: false });
    assert.strictEqual((await v.rec()).company, undefined, 'still some missing');
    assert.strictEqual(v.odoo.length, 0, 'no note per answer');
    // the rest, in their own words; the form's answer (the leads band) wins
    const rest = { booking_uid: uid, answers: { city: 'Pune', role: 'Director', company: ' Skyline   Homes ', problem: 'calls go unanswered', leads: 'about 50', gstin: 'x' }, missing: [], complete: true };
    assert.deepStrictEqual((await v.whatsapp(rest)).body, { ok: true, matched: true });
    await v.whatsapp(rest);
    const c = (await v.rec()).company;
    assert.deepStrictEqual([c.company, c.role, c.city, c.leads, c.problem, c.gstin, c.auto], ['Skyline Homes', 'Director', 'Pune', '300–1,000', 'calls go unanswered', GSTIN, true]);
    assert.strictEqual(v.done().length, 1);
    assert.strictEqual(v.done()[0].event.event_id, v.id + '-company');
    assert.deepStrictEqual([v.done()[0].event.user_data.client_ip_address, v.done()[0].event.user_data.client_user_agent], ['203.0.113.9', 'Buyer browser']);
    assert.strictEqual(v.invoices.length, 1);
    await runQueue();
    assert.strictEqual(v.odoo.length, 1, 'one note');
    assert.deepStrictEqual([v.odoo[0].o.unfinished, v.odoo[0].o.whatsapp.sort(), v.odoo[0].state], [false, ['city', 'company', 'problem', 'role'], 'Maharashtra']);
    assert.ok(!sent.some(e => ['One small step before our call', 'Your details are still missing'].includes(e.subject)), 'no details email');
    assert.ok(inboxPosts.every(p => Object.keys(p.body.answers).join() === 'leads'), 'their WhatsApp answers are not sent back');
    // the form pressed later, from the emailed link: it wins
    const r = await (await rawPost('/api/company-details', Object.assign({ details_code: (await v.rec()).detailsCode }, ANSWERS, { city: 'Mumbai' }))).json();
    await lafter._idle();
    assert.deepStrictEqual([r.ok, r.already, (await v.rec()).company.city, v.done().length], [true, undefined, 'Mumbai', 1]);
    await v.whatsapp(Object.assign({}, rest, { answers: { city: 'Delhi' } }));
    assert.strictEqual((await v.rec()).company.city, 'Mumbai', 'WhatsApp never replaces the form');
  });
});

test('WhatsApp answers only a few: Odoo gets them in one note, tried again when Odoo is down; "complete" from the inbox finishes step 3', async () => {
  await withInbox('wi7@example.com', '9822244407', async (v) => {
    published.length = 0;
    await v.whatsapp({ email: 'WI7@example.com', answers: { city: 'Pune' }, missing: ['role'] });
    await v.whatsapp({ phone: '+919822244407', answers: { city: 'Pune', role: 'Owner' } });
    assert.strictEqual((await jobsOf('step3-settle')).length, 1);
    v.odooSays('failed');
    await runQueue();
    assert.strictEqual(v.odoo.length, 4, 'the first look and 3 retries, then it stops');
    v.odooSays('done');
    assert.strictEqual(await lpay.settleStep3(v.id, 0), 'done');
    assert.deepStrictEqual([v.odoo[4].c.city, v.odoo[4].c.role, v.odoo[4].c.company, v.odoo[4].o.unfinished], ['Pune', 'Owner', '', true]);
    assert.strictEqual((await v.rec()).company, undefined);
    await v.whatsapp({ phone: '+919822244407', answers: { city: 'Pune', role: 'Owner', company: 'Seven Homes' }, missing: [], complete: true });
    assert.deepStrictEqual([(await v.rec()).company.company, v.done().length, v.invoices.length], ['Seven Homes', 1, 1]);
  });
});

test('WhatsApp answers after the call was moved: found by the old booking and by the new one', async () => {
  await withInbox('wi8@example.com', '9822244408', async (v) => {
    const old = (await v.rec()).booking.uid;
    await sendWebhook(movedHook('bk-wi8-new', old, 'wi8@example.com', { paid: 'yes', lead_event_id: v.id }));
    assert.strictEqual((await v.rec()).booking.uid, 'bk-wi8-new');
    assert.strictEqual((await v.whatsapp({ booking_uid: old, answers: { city: 'Pune' } })).body.matched, true);
    assert.strictEqual((await v.whatsapp({ booking_uid: 'bk-wi8-new', answers: { role: 'Owner' } })).body.matched, true);
    assert.deepStrictEqual((await v.rec()).answers.whatsapp, { city: 'Pune', role: 'Owner' });
    inboxPosts.length = 0;
    await v.partial({ company: 'Moved Homes' });
    assert.strictEqual(inboxPosts[0].body.booking_uid, 'bk-wi8-new', 'the inbox gets the booking they have now');
  });
});

test('Step 3 from everywhere at the same moment: no answer is lost and it is finished once', async () => {
  await withInbox('wi9@example.com', '9822244409', async (v) => {
    const uid = (await v.rec()).booking.uid;
    await Promise.all([v.partial({ company: 'Nine Homes', role: 'Owner' }), v.whatsapp({ booking_uid: uid, answers: { city: 'Pune' } }), v.whatsapp({ booking_uid: uid, answers: { problem: 'No-shows' } })]);
    const rec = await v.rec();
    assert.deepStrictEqual([rec.answers.form, rec.answers.whatsapp], [{ company: 'Nine Homes', role: 'Owner' }, { city: 'Pune', problem: 'No-shows' }]);
    await Promise.all([store.update('pay:' + v.id, { raceA: 1 }), store.update('pay:' + v.id, { raceB: 2 })]);
    assert.deepStrictEqual([(await v.rec()).raceA, (await v.rec()).raceB], [1, 2], 'two writes in the same tick');
    const last = { booking_uid: uid, answers: { leads: '3,000+' } };
    await Promise.all([v.submit(ANSWERS), v.whatsapp(last), v.whatsapp(last), lpay.settleStep3(v.id, 0), v.partial({ company: 'Half' })]);
    await lafter._idle();
    assert.strictEqual((await v.rec()).company.company, 'Skyline Homes', 'the form that was pressed');
    assert.strictEqual(v.done().length, 1);
  });
});

// ---------- "Move the call" (28 Dec): POST /api/bookings/release from the WhatsApp inbox ----------
const release = async (uid, secret) => {
  const raw = JSON.stringify({ event: 'release_call', booking_uid: uid, sent_at: new Date().toISOString() });
  const r = await rawPost('/api/bookings/release', raw, secret === null ? {} : { 'x-sahajta-signature': sign(raw, secret || 'inboxsec') });
  const out = { status: r.status, body: await r.json() };
  await lafter._idle();
  return out;
};
const cancelHook = (uid, email, md, over) => JSON.stringify({ triggerEvent: 'BOOKING_CANCELLED', payload: Object.assign({
  uid, eventTypeId: 7785231, startTime: '2027-11-10T10:35:00.000Z', cancelledBy: 'shubhang@sahajta.com', organizer: { email: 'shubhang@sahajta.com' },
  attendees: [{ name: 'Mo Ver', email, timeZone: 'Asia/Kolkata' }], metadata: md
}, over || {}) });
const codeOf = (link) => link.split('/?p=')[1];
// withInbox, plus: pick (a new time through the link, never paying) and what the person was emailed
async function withRelease(email, phone, fn) {
  await withInbox(email, phone, async (v) => {
    sent.length = published.length = 0;
    const md = { paid: 'yes', lead_event_id: v.id };
    await fn(Object.assign(v, {
      md, uid: (await v.rec()).booking.uid,
      cancelled: (uid, over) => sendWebhook(cancelHook(uid, email, md, over)),
      pick: async (link) => { const r = await (await rawPost('/api/submit-lead', slotFor({ pay_code: codeOf(link), slotTime: '03:00 PM' }))).json(); await lafter._idle(); return r; },
      opens: async (link) => (await rawPost('/api/pay/resume', { code: codeOf(link) })).json(),
      toLead: () => sent.filter(e => e.to === email),
      alerts: () => sent.filter(e => e.to === 'alerts@example.test').map(e => e.subject)
    }));
  });
}
const freed = (rec) => rec.status === 'paid' && !rec.booking;

test('Move the call: the call leaves the calendar, the link books a new time with the same payment, again and again; no email, no alert, no move used, the one free re-book stays; the same request twice gives the same link', async () => {
  await withRelease('mv1@example.com', '9822255501', async (v) => {
    assert.deepStrictEqual([(await release(v.uid, 'other')).status, (await release(v.uid, null)).status], [401, 401]);
    delete process.env.SITE_SHARED_SECRET;
    assert.strictEqual((await release(v.uid)).status, 503);
    process.env.SITE_SHARED_SECRET = 'inboxsec';
    assert.strictEqual(calCancels.length, 0);

    await store.update('pay:' + v.id, { moves: 1, reentitled: { at: 1, reason: 'x' } }); // one move and the free re-book used before
    const orders = rzpOrders.length;
    let uid = v.uid;
    for (let round = 1; round <= 3; round++) {
      const a = await release(uid);
      assert.deepStrictEqual([a.status, a.body.ok, a.body.status], [200, true, 'released']);
      assert.match(a.body.link, /^https:\/\/preview\.example\.test\/\?p=[A-Za-z0-9_-]{22}$/);
      assert.deepStrictEqual(calCancels.map(c => c.uid).at(-1), uid);
      await v.cancelled(uid);
      const rec = await v.rec();
      assert.ok(freed(rec));
      assert.deepStrictEqual([rec.moves, rec.reentitled.at], [1, 1]);
      assert.deepStrictEqual((await release(uid)).body, { ok: true, status: 'already', link: a.body.link });
      assert.strictEqual(calCancels.length, round, 'never cancelled twice');
      assert.deepStrictEqual(await v.opens(a.body.link), { ok: true, firstName: 'Pay' });
      // the same phone, the site opened again; and another phone or visit: never a second payment
      const st = await payStatus('lead_event_id=' + v.id);
      assert.deepStrictEqual([st.status, st.booked, st.used, st.cancelCheck], ['paid', false, undefined, undefined]);
      assert.strictEqual((await payOrder(v.b)).body.paid, true);
      assert.deepStrictEqual([v.toLead().length, v.alerts()], [0, []]);
      const other = await payOrder(step1({ email: round === 1 ? 'mv1@example.com' : 'else@example.com', whatsapp_number: '9822255501' }));
      assert.deepStrictEqual([other.status, other.body.code], [409, 'already-paid']);
      await lafter._idle();
      sent.length = 0;
      const booked = await v.pick(a.body.link);
      assert.strictEqual(booked.success, true);
      const now = await v.rec();
      assert.ok(now.booking.uid && now.booking.uid !== uid);
      assert.strictEqual((await release(uid)).body.status, 'already', 'the old uid never touches the new call');
      assert.strictEqual((await v.rec()).booking.uid, now.booking.uid);
      uid = now.booking.uid;
    }
    assert.strictEqual(rzpOrders.length, orders, 'no new order');
    // the new booking gets its normal email
    sent.length = 0;
    await sendWebhook(webhookBody({ uid, attendees: [{ name: 'Pay Person', email: 'mv1@example.com', timeZone: 'Asia/Kolkata' }], metadata: v.md }));
    assert.strictEqual(v.toLead().length, 1);
    assert.match(v.toLead()[0].subject, /^Your Lead Conversion Clarity Call is scheduled/);
  });
});

test('Move the call: Cal.com\'s webhooks before our code is done, twice and hours later never count as a cancel, a new booking or a move, and never touch the new call', async () => {
  await withRelease('mv2@example.com', '9822255502', async (v) => {
    calWho[v.uid] = { cancelled: 'shubhang@sahajta.com' };
    calOnCancel = async (uid) => { calStatus[uid] = 'cancelled'; calOnCancel = null; await v.cancelled(uid); calCancels.push({ uid }); return json({ status: 'success' }); };
    const a = await release(v.uid);
    assert.deepStrictEqual([a.body.ok, a.body.status], [true, 'released']);
    await v.cancelled(v.uid);
    assert.ok(freed(await v.rec()));
    assert.strictEqual((await v.rec()).reentitled, undefined);
    // the first webhooks of the old booking, late: no booking email, not linked again
    await sendWebhook(webhookBody({ uid: v.uid, attendees: [{ name: 'Mo', email: 'mv2@example.com', timeZone: 'Asia/Kolkata' }], metadata: v.md }));
    await sendWebhook(movedHook(v.uid, 'bk-before', 'mv2@example.com', v.md));
    assert.ok(freed(await v.rec()));
    await v.pick(a.body.link);
    const now = (await v.rec()).booking.uid;
    await v.cancelled(v.uid);
    await sendWebhook(movedHook(v.uid, 'bk-before', 'mv2@example.com', v.md));
    const rec = await v.rec();
    assert.deepStrictEqual([rec.booking.uid, rec.booking.cancelledAt, rec.booking.cancelPending, rec.reentitled, rec.moves || 0], [now, undefined, undefined, undefined, 0]);
    assert.deepStrictEqual([v.toLead().length, v.alerts()], [0, []]);
    // the new call cancelled by the host the usual way: the usual rules, still once
    calWho[now] = { cancelled: 'shubhang@sahajta.com' }; calStatus[now] = 'cancelled';
    await v.cancelled(now);
    assert.ok((await v.rec()).reentitled);
    assert.deepStrictEqual(v.alerts(), ['Their payment can book again']);
  });
});

test('Move the call: nothing is queued or sent for the old call or for "paid but did not pick"; step 3 answered before is not asked again and reaches the inbox for the new booking; not answered: its emails go for the new call', async () => {
  await withRelease('mv3@example.com', '9822255503', async (v) => {
    const a = await release(v.uid);
    for (const n of [1, 2]) {
      assert.strictEqual(await lpay.runRecovery(v.id, n), 'skipped:released');
      assert.strictEqual(await lpay.runDetailsEmail(v.id, n, v.uid), 'skipped:not-booked');
    }
    const b = await v.pick(a.body.link);
    assert.deepStrictEqual([b.step3Done, /^[A-Za-z0-9_-]{22}$/.test(b.detailsCode)], [false, true]);
    const second = (await v.rec()).booking.uid;
    assert.strictEqual(await lpay.runDetailsEmail(v.id, 1, v.uid), 'skipped:other-booking');
    assert.ok((await jobsOf('details-email')).some(j => j.payload.uid === second && j.payload.n === 1));
    await v.submit(ANSWERS);
    const c = await release(second);
    assert.strictEqual((await v.rec()).company.company, 'Skyline Homes', 'kept');
    inboxPosts.length = published.length = 0;
    const d = await v.pick(c.body.link);
    assert.strictEqual(d.step3Done, true);
    assert.deepStrictEqual((await jobsOf('details-email')).length, 0);
    await runQueue();
    const third = (await v.rec()).booking.uid;
    assert.deepStrictEqual(inboxPosts.map(p => [p.body.booking_uid, p.body.answers.company]), [[third, 'Skyline Homes']]);
    assert.strictEqual(v.toLead().length, 0);
  });
  // the numbers come on WhatsApp after the call was moved and before the new time is picked: kept, and not asked again
  await withRelease('mv3b@example.com', '9822255515', async (v) => {
    const a = await release(v.uid);
    assert.strictEqual((await v.whatsapp({ booking_uid: v.uid, answers: ANSWERS, complete: true })).body.matched, true);
    assert.strictEqual((await v.rec()).company, undefined, 'no call yet');
    assert.strictEqual((await v.pick(a.body.link)).step3Done, true);
    assert.strictEqual((await v.rec()).company.city, 'Pune');
  });
});

test('Move the call: what is refused, and why', async () => {
  await withRelease('mv4@example.com', '9822255504', async (v) => {
    const code = async (uid) => { const r = await release(uid); assert.strictEqual(r.status, 200); return r.body.ok ? r.body.status : r.body.code; };
    const n = calCancels.length;
    calEventType['bk-elsewhere'] = 42;
    assert.deepStrictEqual([await code(''), await code('bk-elsewhere'), await code('bk-free')], ['not-found', 'not-found', 'not-paid']);
    calStart[v.uid] = new Date(Date.now() - 60000).toISOString();
    assert.strictEqual(await code(v.uid), 'call-over', 'started a minute ago');
    delete calStart[v.uid];
    calStatus[v.uid] = 'cancelled';
    assert.strictEqual(await code(v.uid), 'cancelled', 'before its webhook');
    await v.cancelled(v.uid, { cancelledBy: 'mv4@example.com' });
    assert.strictEqual(await code(v.uid), 'cancelled');
    assert.strictEqual((await payStatus('lead_event_id=' + v.id)).used, true, 'their own cancel still uses the payment');
    await store.update('pay:' + v.id, { status: 'refunded' });
    assert.strictEqual(await code(v.uid), 'refunded');
    assert.strictEqual(calCancels.length, n, 'nothing was cancelled');
  });
  // the host cancelled it by hand (the usual free re-book): final too
  await withRelease('mv4b@example.com', '9822255505', async (v) => {
    calWho[v.uid] = { cancelled: 'shubhang@sahajta.com' }; calStatus[v.uid] = 'cancelled';
    await v.cancelled(v.uid);
    assert.ok((await v.rec()).reentitled);
    assert.deepStrictEqual((await release(v.uid)).body, { ok: false, code: 'cancelled' });
  });
});

test('Move the call: a refund after it: nothing to cancel, no "still has a call" alert, and the link says why; asked again: refunded', async () => {
  await withRelease('mv5@example.com', '9822255506', async (v) => {
    const a = await release(v.uid);
    const rec = await v.rec();
    await rzpHook({ event: 'refund.processed', payload: { refund: { entity: { id: 'rfnd_mv5', payment_id: rec.paymentId, amount: 29900 } }, payment: { entity: rzpPayments[rec.paymentId] } } });
    await lafter._idle();
    assert.strictEqual((await v.rec()).status, 'refunded');
    assert.strictEqual(calCancels.length, 1);
    assert.deepStrictEqual(v.alerts(), []);
    assert.deepStrictEqual(await v.opens(a.body.link), { ok: false, reason: 'refunded' });
    assert.deepStrictEqual((await release(v.uid)).body, { ok: false, code: 'refunded' });
  });
});

test('Move the call: after a move, the old uid and the new one both find the call; a move whose webhook never came; a booking Shubhang made by hand in Cal.com', async () => {
  await withRelease('mv6@example.com', '9822255507', async (v) => {
    await sendWebhook(movedHook('bk-mv6-b', v.uid, 'mv6@example.com', v.md));
    const a = await release(v.uid);
    assert.deepStrictEqual([a.body.status, calCancels.at(-1).uid], ['released', 'bk-mv6-b']);
    assert.strictEqual((await release('bk-mv6-b')).body.status, 'already');
    await v.pick(a.body.link);
    const c = (await v.rec()).booking.uid;
    for (const old of [v.uid, 'bk-mv6-b']) assert.strictEqual((await release(old)).body.status, 'already');
    assert.strictEqual((await v.rec()).booking.uid, c, 'the new call is left alone');
    // moved at Cal.com, the webhook lost: the call that is on is the one that goes, and the late webhook changes nothing
    calStatus[c] = 'cancelled'; calMovedTo[c] = 'bk-mv6-d';
    assert.deepStrictEqual([(await release(c)).body.status, calCancels.at(-1).uid], ['released', 'bk-mv6-d']);
    await sendWebhook(movedHook('bk-mv6-d', c, 'mv6@example.com', v.md));
    await v.cancelled(c, { rescheduled: true });
    await v.cancelled('bk-mv6-d');
    assert.ok(freed(await v.rec()));
    // Shubhang books them by hand with a new time: the payment is used by it, and it can be moved like any other
    sent.length = 0;
    await sendWebhook(webhookBody({ uid: 'bk-hand', attendees: [{ name: 'Mo', email: 'mv6@example.com', timeZone: 'Asia/Kolkata' }], metadata: {} }));
    assert.strictEqual((await v.rec()).booking.uid, 'bk-hand');
    assert.strictEqual((await release('bk-hand')).body.status, 'released');
    sent.length = 0;
    await sendWebhook(cancelHook('bk-hand', 'mv6@example.com', {}));
    assert.ok(freed(await v.rec()));
    assert.deepStrictEqual(v.alerts(), []);
  });
});

test('Move the call: Cal.com slow or down, the store failing half way, two requests at once: the payment is free only when the call is off, and it always ends right', async () => {
  const timeout = () => { throw new DOMException('The operation was aborted due to timeout', 'TimeoutError'); };
  // too slow, but it did cancel: asked, and done
  await withRelease('mv7@example.com', '9822255508', async (v) => {
    calOnCancel = async (uid) => { calStatus[uid] = 'cancelled'; timeout(); };
    assert.strictEqual((await release(v.uid)).body.status, 'released');
    assert.ok(freed(await v.rec()));
  });
  // too slow and can't be asked either: "try again", the payment untouched; its webhook finishes it and Shubhang gets the link
  await withRelease('mv8@example.com', '9822255509', async (v) => {
    calOnCancel = async (uid) => { calDown.add(uid); timeout(); };
    assert.deepStrictEqual(await release(v.uid), { status: 503, body: { ok: false, code: 'try-again' } });
    assert.strictEqual((await v.rec()).booking.uid, v.uid);
    await v.cancelled(v.uid);
    assert.ok(freed(await v.rec()));
    assert.deepStrictEqual(v.alerts(), ['A call was moved after all']);
    assert.match(sent.at(-1).text, /\/\?p=[A-Za-z0-9_-]{22}/);
    assert.strictEqual((await release(v.uid)).body.status, 'already');
  });
  // no webhook and nobody asks again: our own check 2 minutes later finishes it
  await withRelease('mv9@example.com', '9822255510', async (v) => {
    calOnCancel = async (uid) => { calDown.add(uid); timeout(); };
    await release(v.uid);
    calDown.clear(); calStatus[v.uid] = 'cancelled';
    published.splice(0, published.length, ...published.filter(p => !p.ran).slice(-1));
    assert.deepStrictEqual(await runQueue(), ['released']);
    assert.ok(freed(await v.rec()));
  });
  // Cal.com refused and the call is still on: nothing changed, and a later cancel by the lead is the lead's
  await withRelease('mv10@example.com', '9822255511', async (v) => {
    calCancelFails = true;
    assert.strictEqual((await release(v.uid)).status, 503);
    assert.strictEqual((await payStatus('lead_event_id=' + v.id)).booked, true);
    published.splice(0, published.length, ...published.slice(-1));
    assert.deepStrictEqual(await runQueue(), ['still-on']);
    calStatus[v.uid] = 'cancelled';
    await v.cancelled(v.uid, { cancelledBy: 'mv10@example.com' });
    assert.strictEqual((await payStatus('lead_event_id=' + v.id)).used, true);
  });
  // Cal.com can't be asked at all: nothing is touched
  await withRelease('mv11@example.com', '9822255512', async (v) => {
    calDown.add(v.uid);
    assert.strictEqual((await release(v.uid)).status, 503);
    assert.deepStrictEqual([calCancels.length, (await v.rec()).booking.uid], [0, v.uid]);
  });
  // the store fails at each write after the cancel, one after another: asked again, it ends the same
  await withRelease('mv12@example.com', '9822255513', async (v) => {
    const real = { set: store.set, update: store.update };
    const failing = ['paycode:', 'paidemail:', 'pay:', 'released:'];
    let off = false;
    calOnCancel = async (uid) => { off = true; calOnCancel = null; calStatus[uid] = 'cancelled'; return json({ status: 'success' }); };
    const bad = (k) => { if (off && failing.length && String(k).startsWith(failing[0])) { failing.shift(); throw new Error('store down'); } };
    store.set = async (k, ...r) => { bad(k); return real.set(k, ...r); };
    store.update = async (k, ...r) => { if (String(k).startsWith('pay:')) bad(k); return real.update(k, ...r); };
    try {
      for (let i = 0; i < 4; i++) assert.strictEqual((await release(v.uid)).status, 503, 'try ' + i);
      const r = await release(v.uid);
      assert.strictEqual(r.body.ok, true);
      assert.deepStrictEqual(await v.opens(r.body.link), { ok: true, firstName: 'Pay' });
      assert.ok(await store.get('paidemail:mv12@example.com'));
    } finally { Object.assign(store, real); }
    await v.cancelled(v.uid);
    assert.strictEqual((await v.rec()).reentitled, undefined);
  });
  // two at once: one cancel, both get the link
  await withRelease('mv13@example.com', '9822255514', async (v) => {
    const [x, y] = await Promise.all([release(v.uid), release(v.uid)]);
    assert.deepStrictEqual([x.body.status, y.body.status].sort(), ['already', 'released']);
    assert.strictEqual(x.body.link, y.body.link);
    assert.strictEqual(calCancels.length, 1);
  });
});

test('Move the call: step 3 on the website between the move and the new pick: every answer is kept, the page goes on, and it is not asked again', async () => {
  const typed = Object.assign({ company: 'Skyline Homes' }, ANSWERS);
  // half filled
  await withRelease('mw1@example.com', '9822255521', async (v) => {
    const a = await release(v.uid);
    assert.strictEqual((await v.partial({ company: 'Half Homes', city: 'Pune' })).status, 200);
    const b = await v.pick(a.body.link);
    assert.strictEqual(b.step3Done, false);
    assert.deepStrictEqual((await v.rec()).answers.form, { company: 'Half Homes', city: 'Pune' });
  });
  // finished, by the visit, by the details link's code and by the pick link's code; CompanyFormDone goes once
  for (const [i, by] of ['visit', 'details_code', 'pay_code'].entries()) {
    await withRelease(`mw2${i}@example.com`, '982225553' + i, async (v) => {
      const code = (await v.rec()).detailsCode;
      const a = await release(v.uid);
      const key = { visit: { lead_event_id: v.id }, details_code: { details_code: code }, pay_code: { pay_code: codeOf(a.body.link) } }[by];
      const r = await rawPost('/api/company-details', Object.assign({}, typed, key));
      assert.deepStrictEqual([r.status, (await r.json()).ok], [200, true], by);
      await lafter._idle();
      assert.strictEqual((await v.rec()).company.company, 'Skyline Homes');
      assert.strictEqual((await v.pick(a.body.link)).step3Done, true);
      assert.strictEqual(v.done().length, 1);
    });
  }
  // could not be saved twice: Shubhang gets the answers. The details link goes to "pick a time"
  await withRelease('mw3@example.com', '9822255524', async (v) => {
    const code = (await v.rec()).detailsCode;
    const a = await release(v.uid);
    assert.strictEqual((await (await rawPost('/api/step3-failed', { details_code: code, answers: typed })).json()).result, 'alerted');
    assert.deepStrictEqual(await (await rawPost('/api/details/resume', { code })).json(), { ok: true, firstName: 'Pay', done: false, active: false, state: 'released', pickLink: a.body.link });
    await v.pick(a.body.link);
    const on = await (await rawPost('/api/details/resume', { code })).json();
    assert.deepStrictEqual([on.state, on.active, on.pickLink], ['active', true, undefined]);
  });
  // refunded after the move: closed
  await withRelease('mw4@example.com', '9822255525', async (v) => {
    await release(v.uid);
    await store.update('pay:' + v.id, { status: 'refunded' });
    assert.strictEqual((await v.partial({ company: 'X' })).status, 400);
    assert.strictEqual((await rawPost('/api/company-details', Object.assign({ lead_event_id: v.id }, typed))).status, 400);
  });
});

test('Move the call: no open times for the new pick: Shubhang is told, by the link and on the same phone; nothing else starts', async () => {
  for (const by of ['pay_code', 'lead_event_id']) {
    await withRelease('mt1@example.com', '9822255526', async (v) => {
      const signal = async (kind, code) => (await (await rawPost('/api/lead-signal', Object.assign({ kind }, code))).json()).result;
      const visit = { lead_event_id: v.id };
      assert.strictEqual(await signal('no_times', visit), 'skipped:booked', 'a call is on');
      await store.del('sig:' + v.id + ':no_times'); await store.del('sigday:no_times:mt1@example.com:' + require(path.join(tmp, 'lib', 'time.js')).istDay());
      const a = await release(v.uid);
      assert.strictEqual(await signal('didnt_book', visit), 'skipped:booked');
      assert.strictEqual(await signal('no_times', by === 'pay_code' ? { pay_code: codeOf(a.body.link) } : visit), 'sent', by);
      assert.ok(await store.get('booked:mt1@example.com'));
    });
  }
});

test('Move the call: they move it themselves in the same second: never "released", the call they moved to stays', async () => {
  await withRelease('ms1@example.com', '9822255527', async (v) => {
    calOnCancel = async (uid) => { calStatus[uid] = 'cancelled'; calMovedTo[uid] = 'bk-self-moved'; return json({ error: 'already cancelled' }, 400); };
    assert.strictEqual((await release(v.uid)).status, 503);
    assert.strictEqual((await v.rec()).booking.uid, v.uid);
    // our own check 2 minutes later sees the move too
    published.splice(0, published.length, ...published.filter(p => !p.ran).slice(-1));
    assert.deepStrictEqual(await runQueue(), ['still-on']);
    assert.strictEqual((await v.rec()).booking.uid, v.uid);
    assert.strictEqual(await store.get('released:' + v.uid), null);
  });
});

test('Move the call: our own check waits while the same call is being moved', async () => {
  await withRelease('ml1@example.com', '9822255528', async (v) => {
    await store.set('released:' + v.uid, { id: v.id, uids: [v.uid] });
    calStatus[v.uid] = 'cancelled';
    await store.set('releaselock:' + v.id, 1);
    await assert.rejects(lpay.checkRelease(v.uid), /being moved/);
    assert.strictEqual((await v.rec()).booking.uid, v.uid);
    await store.del('releaselock:' + v.id);
    assert.strictEqual(await lpay.checkRelease(v.uid), 'released');
    assert.strictEqual(await store.get('releaselock:' + v.id), null);
  });
});

test('Move the call: the new pick sends no second Schedule to Meta, from the server or the page; a free re-book after it does, as before', async () => {
  await withRelease('mm1@example.com', '9822255529', async (v) => {
    const schedules = () => metaCalls.filter(c => c.event.event_name === 'Schedule').length;
    let link = (await release(v.uid)).body.link;
    const again = await v.pick(link);
    assert.deepStrictEqual([again.success, again.newTime, schedules()], [true, true, 0]);
    assert.deepStrictEqual([(await v.pick(link)).newTime, schedules()], [true, 0], 'the same pick sent again');
    const other = await (await rawPost('/api/submit-lead', slotFor({ pay_code: codeOf(link), slotTime: '04:00 PM' }))).json();
    assert.deepStrictEqual([other.code, other.booking.newTime], ['already-booked', true], 'its reply was lost and another time picked');
    assert.ok(await lpay.reEntitle(v.id, 'cancelled by the host'));
    link = await lpay.freshPickLink(v.id);
    assert.deepStrictEqual([(await v.pick(link)).newTime, schedules()], [false, 1]);
  });
  reset();
  await bookedVisit('mm2@example.com', '9822255530');
  await lafter._idle();
  assert.strictEqual(metaCalls.filter(c => c.event.event_name === 'Schedule').length, 1, 'the first booking');
});

test('Move the call: a refund in the same second: no "still has a call" alert when Cal.com says the call is off, and the payment is not freed', async () => {
  const refund = async (v) => { const rec = await v.rec(); await rzpHook({ event: 'refund.processed', payload: { refund: { entity: { id: 'rfnd_' + v.id.slice(0, 6), payment_id: rec.paymentId, amount: 29900 } }, payment: { entity: rzpPayments[rec.paymentId] } } }); await lafter._idle(); };
  for (const [state, movedTo, alerts] of [['cancelled', '', []], ['accepted', '', ['Refunded, and they have a call booked']], ['cancelled', 'bk-next', ['Refunded, and they have a call booked']]]) {
    await withRelease('mr1@example.com', '9822255541', async (v) => {
      calOnCancel = async (uid) => { calStatus[uid] = state; if (movedTo) calMovedTo[uid] = movedTo; return json({ error: 'cannot be cancelled' }, 400); };
      await refund(v);
      assert.deepStrictEqual(v.alerts(), alerts, state + movedTo);
    });
  }
  // the refund comes while the release is being saved
  await withRelease('mr2@example.com', '9822255542', async (v) => {
    const real = store.update;
    store.update = async (k, f, ...r) => {
      if (k === 'pay:' + v.id && typeof f === 'function') { store.update = real; await real(k, { status: 'refunded' }); }
      return real(k, f, ...r);
    };
    try { assert.deepStrictEqual((await release(v.uid)).body, { ok: false, code: 'refunded' }); } finally { store.update = real; }
    const rec = await v.rec();
    assert.deepStrictEqual([rec.status, rec.booking.uid, rec.released], ['refunded', v.uid, undefined]);
    assert.strictEqual(await store.get('released:' + v.uid), null);
  });
});

// ---------- The follow-ups set from Claude (28 Dec): lib/followups.js ----------
const fu = require(path.join(tmp, 'lib', 'followups.js'));
const unpaidJs = require(path.join(tmp, 'lib', 'unpaid.js'));
const em = (id, afterMinutes, over) => Object.assign({ id, on: true, channel: 'email', afterMinutes, subject: 'About ' + id, text: `Hi {first_name}, ${id}\n\n{link}\n\nor open {link} now` }, over);
const wa = (id, afterMinutes, over) => Object.assign({ id, on: true, channel: 'whatsapp', afterMinutes, template: 'tpl_' + id }, over);
const trk = (steps, over) => Object.assign({ on: true, sendFrom: '08:00', sendTo: '21:00', minGapMinutes: 0, stopOnReply: true, steps }, over);
const DAY1 = '2026-12-29T04:30:00.000Z'; // Tue 10 am IST
const plus = (min, from) => new Date(Date.parse(from || DAY1) + min * 60000).toISOString();
// The clock goes from job to job, as the queue would bring them. Gives [minutes after `from`, result] of each follow-up job
async function play(untilMin, from) {
  const log = [];
  const end = Date.parse(plus(untilMin, from));
  for (let i = 0; i < 80; i++) {
    const next = published.filter(p => !p.ran && p.notBefore * 1000 <= end).sort((a, b) => a.notBefore - b.notBefore)[0];
    if (!next) return log;
    const job = await store.get('job:' + next.jobId);
    if (!job) { next.ran = true; continue; }
    await atTime(new Date(next.notBefore * 1000 + 1000).toISOString(), async () => {
      next.ran = true;
      if (!/^(followup|unpaid|unpaid-reminder|pay-recovery|followup-over|followup-heard)$/.test(job.kind)) return;
      let r;
      try { r = await tasksLib.runJob(job); } catch (e) { r = 'thrown: ' + e.message; }
      await lafter._idle();
      if (job.kind === 'followup') log.push([Math.round((next.notBefore * 1000 - Date.parse(from || DAY1)) / 60000), r]);
    });
  }
  throw new Error('the jobs never end');
}
const tasksLib = require(path.join(tmp, 'lib', 'tasks.js'));
async function withPlan(plan, fn) {
  reset();
  const odl = require(path.join(tmp, 'lib', 'odooleads.js'));
  const NAMES = ['notePerson', 'paymentPendingReminder', 'followUpsOver', 'stillWaiting', 'replyToThem', 'noFollowUpReminders'];
  const real = NAMES.map(n => odl[n]), limit = process.env.NUDGE_DAILY_LIMIT;
  const notes = [], pending = [], over = [], still = [], replies = [], cleared = [];
  const now = () => new Date(Date.now()).toISOString();
  odl.followUpsOver = async (p, track, link) => { assert.match(link, /^https:\/\/wa\.me\/91\d{10}\?text=/); over.push([p.email, track, now()]); return 'done'; };
  odl.stillWaiting = async (p, event) => { still.push([p.email, event]); return 'done'; };
  odl.replyToThem = async (p, how) => { replies.push([p.email, how]); return 'done'; };
  odl.noFollowUpReminders = async (p, bounced) => { cleared.push([p.email, bounced ? 'bounce' : 'all']); return 'done'; };
  odl.notePerson = async (p, html) => { notes.push(html); return 'noted'; };
  odl.paymentPendingReminder = async (p) => { pending.push([p.email, new Date(Date.now()).toISOString()]); return 'done'; };
  process.env.SITE_SHARED_SECRET = 'inboxsec';
  process.env.NUDGE_DAILY_LIMIT = '50';
  fuPlan = plan;
  try { await fn({ notes, pending, over, still, replies, cleared }); } finally {
    NAMES.forEach((n, i) => { odl[n] = real[i]; }); process.env.NUDGE_DAILY_LIMIT = limit;
    delete process.env.SITE_SHARED_SECRET; fuPlan = null;
  }
}
// Step 1 done at `at`, with the tick on record (an order was opened) unless noTick
async function unpaidPerson(email, phone, at, over) {
  const b = step1(Object.assign({ email, whatsapp_number: phone, name: 'Mira Shah' }, over));
  await atTime(at || DAY1, async () => {
    if (!(over && over.noTick)) await store.set('pay:' + b.lead_event_id, { leadEventId: b.lead_event_id, status: 'failed', consentAt: new Date().toISOString(), name: b.name, email, phone }, { ttl: 90 * 86400 });
    await unpaidJs.arm(b.lead_event_id, b);
  });
  return b.lead_event_id;
}
// Paid at `at`, no time picked
async function paidPerson(email, phone, at, over) {
  const id = crypto.randomUUID();
  await atTime(at || DAY1, async () => {
    const rec = Object.assign({ leadEventId: id, status: 'paid', amount: 29900, paymentId: 'pay_' + id.slice(0, 8), orderId: 'o', paidAt: Date.now(), consentAt: new Date().toISOString(), name: 'Mira Shah', email, phone, timezone: 'Asia/Kolkata', test: true }, over);
    await store.set('pay:' + id, rec, { ttl: 90 * 86400 });
    await lpay._afterPaid(id, rec, 'test');
  });
  return id;
}
const mailsTo = (email) => sent.filter(e => e.to === email);
const stopIt = async (phone, over, secret) => {
  const raw = JSON.stringify(Object.assign({ event: 'stop_follow_ups', phone, reason: 'stop' }, over));
  const r = await rawPost('/api/follow-ups/stop', raw, secret === null ? {} : { 'x-sahajta-signature': sign(raw, secret || 'inboxsec') });
  return { status: r.status, body: await r.json() };
};

test('Follow-ups, no plan: exactly the emails of before, at the same times, no WhatsApp: null, each track null, the inbox down or not there, no secret', async () => {
  const runs = [];
  for (const [plan, status, secret] of [[null, 200, false], [null, 200, true], [{ unpaid: null, unbooked: null }, 200, true], [null, 503, true], [null, 404, true]]) {
    await withPlan(plan, async (v) => {
      fuPlanStatus = status;
      if (!secret) delete process.env.SITE_SHARED_SECRET;
      const a = await unpaidPerson('np1@example.com', '9833300001');
      const b = await paidPerson('np2@example.com', '9833300002');
      await play(4000);
      assert.strictEqual(fuSends.length, 0);
      if (!secret) assert.strictEqual(fuPlanReads, 0, 'never asked');
      const same = (s) => s.replace(/(\?|%3F)[up](=|%3D)[A-Za-z0-9_-]{22}/g, '?LINK').replace(/m\d+@/g, 'm@');
      runs.push(JSON.stringify([sent.map(e => [e.to, e.subject, same(e.text), same(e.html)]), v.notes.map(same), v.pending, v.over, v.still,
        published.map(p => p.notBefore - Date.parse(DAY1) / 1000), (await store.get('unpaidseq:' + a)).stopped, await store.get('unbookedseq:' + b)]));
      assert.strictEqual(mailsTo('np1@example.com').length, 4);
      assert.strictEqual(mailsTo('np2@example.com').length, 2);
      // Shubhang's reminder: once, right after the last built-in email of each (30 Dec), nothing at 24 hours
      assert.deepStrictEqual(v.pending, []);
      assert.deepStrictEqual(v.over.map(x => x.slice(0, 2)), [['np2@example.com', 'unbooked'], ['np1@example.com', 'unpaid']]);
      assert.deepStrictEqual(v.still.sort(), [['np1@example.com', 'not_paid'], ['np2@example.com', 'paid_no_time']]);
    });
  }
  for (const r of runs) assert.strictEqual(r, runs[0]);
});

test('Follow-ups: the built-in texts copied into a plan go out at the same times as the built-in emails, also in the evening and at night', async () => {
  const copy = {
    unpaid: trk([15, 495, 1455, 2895].map((m, i) => em('e' + i, m, { subject: i ? 'Re: One step left: book your call' : 'One step left: book your call' })), { minGapMinutes: 240 }),
    unbooked: trk([em('pick', 5, { anyHour: true }), em('remind', 1445)])
  };
  for (const at of ['2026-12-29T04:30:00.000Z', '2026-12-29T15:20:00.000Z', '2026-12-29T17:30:00.000Z', '2026-12-29T21:00:00.000Z']) {
    const times = [];
    for (const plan of [null, copy]) {
      await withPlan(plan, async () => {
        const log = [];
        const real = require(path.join(tmp, 'lib', 'gmail.js'));
        const send = real.send;
        real.send = async (m) => { if (m.to.startsWith('cp')) log.push(m.to + ' ' + Math.round((Date.now() - Date.parse(at)) / 60000)); return send(m); };
        try {
          await unpaidPerson('cp1@example.com', '9833300003', at);
          await paidPerson('cp2@example.com', '9833300004', at, { timezone: 'Asia/Dubai' });
          await play(5000, at);
        } finally { real.send = send; }
        times.push(log.sort());
      });
    }
    assert.strictEqual(times[0].length, 6);
    assert.deepStrictEqual(times[1], times[0], at);
  }
});

test('Follow-ups, unpaid with a plan: emails and WhatsApp in the order of time, with the pay link, the button line and the thread; "Payment pending" after the last one', async () => {
  await withPlan({ unpaid: trk([wa('w1', 10), em('late', 600, { subject: 'Re: Your call' }), em('first', 20, { subject: 'Your call, {first_name}' }), em('off', 30, { on: false }), em('mid', 300, { subject: 'Your call' })], { minGapMinutes: 60 }), unbooked: null }, async (v) => {
    const id = await unpaidPerson('un1@example.com', '9833300005');
    const log = await play(5000);
    assert.deepStrictEqual(log.map(x => x[1]), ['sent', 'sent', 'next:mid', 'sent', 'sent']);
    assert.deepStrictEqual(log.map(x => x[0]).slice(0, 4), [10, 20, 30, 300]);
    const link = `https://preview.example.test/?u=${(await store.get('unpaidseq:' + id)).code}`;
    assert.deepStrictEqual(fuSends, [{ action: 'send', track: 'unpaid', step: 'w1', key: `unpaid:${id}:w1`, lead: { first_name: 'Mira', name: 'Mira Shah', email: 'un1@example.com', phone: '+919833300005' }, link, started_at: plus(0), test: true }]);
    const m = mailsTo('un1@example.com');
    assert.deepStrictEqual(m.map(e => e.subject), ['Your call, Mira', 'Your call', 'Re: Your call']);
    assert.strictEqual(m[0].text, `Hi Mira, first\n\n${link}\n\nor open ${link} now`);
    assert.ok(m[0].html.includes(`<a href="${link}">Book your call</a>`) && m[0].html.includes(`or open <a href="${link}">${link}</a> now`));
    assert.deepStrictEqual(v.pending, []);
    assert.deepStrictEqual(v.over.map(x => [x[0], x[1], Math.round((Date.parse(x[2]) - Date.parse(DAY1)) / 60000)]), [['un1@example.com', 'unpaid', 600]]);
    assert.deepStrictEqual(v.still, [['un1@example.com', 'not_paid']]);
    assert.deepStrictEqual(await (await rawPost('/api/pay/followup', { code: link.split('?u=')[1] })).json(), { ok: true, firstName: 'Mira', lead_event_id: id });
  });
});

test('Follow-ups: hours, the gap for each channel, anyHour, the lead\'s own zone, and the night rule for unpaid people', async () => {
  const at = async (track, tr, start, over) => {
    let out;
    await withPlan({ [track]: tr }, async () => {
      const id = track === 'unpaid' ? await unpaidPerson('hr@example.com', '9833300006', start) : await paidPerson('hr@example.com', '9833300006', start, over);
      out = (await play(20000, start)).filter(x => x[1] === 'sent').map(x => x[0]);
      assert.ok(id);
    });
    return out;
  };
  // 10 am IST. Hours 12:00 to 13:00
  assert.deepStrictEqual(await at('unpaid', trk([wa('a', 5), wa('b', 200)], { sendFrom: '12:00', sendTo: '13:00' }), DAY1), [120, 120 + 1440]);
  // the gap is per channel; two at the same minute both go
  assert.deepStrictEqual(await at('unpaid', trk([wa('a', 5), em('b', 5), wa('c', 6), em('d', 7)], { minGapMinutes: 100 }), DAY1), [5, 5, 105, 105]);
  // any hour (00:00 to 00:00): unpaid people still sleep; paid people get it
  const night = '2026-12-29T18:30:00.000Z'; // midnight IST
  const any = { sendFrom: '00:00', sendTo: '00:00' };
  assert.deepStrictEqual(await at('unpaid', trk([wa('a', 5)], any), night), [480]);
  assert.deepStrictEqual(await at('unpaid', trk([wa('a', 5, { anyHour: true })]), night), [5]);
  assert.deepStrictEqual(await at('unbooked', trk([wa('a', 5)], any), night), [5]);
  assert.deepStrictEqual(await at('unbooked', trk([wa('a', 5, { anyHour: true }), em('b', 60)]), night), [5, 480]);
  // midnight IST is 10:30 pm in Dubai: 8 am there is 9:30 am IST. Hours over midnight
  assert.deepStrictEqual(await at('unbooked', trk([em('b', 60)]), night, { timezone: 'Asia/Dubai' }), [570]);
  assert.deepStrictEqual(await at('unbooked', trk([em('b', 60)], { sendFrom: '22:00', sendTo: '02:00' }), night), [60]);
  // hours that are all at night never hang: 8 am
  assert.deepStrictEqual(await at('unpaid', trk([em('b', 60)], { sendFrom: '22:00', sendTo: '23:00' }), night), [480]);
  // 30 days: longer than a queued job lives, so it wakes up in between
  await withPlan({ unbooked: trk([em('b', 43200)]) }, async () => {
    await paidPerson('hr30@example.com', '9833300007');
    assert.ok((await play(43300)).length >= 5);
    assert.strictEqual(mailsTo('hr30@example.com').length, 1);
  });
});

test('Follow-ups, paid and no time picked: the plan writes, the founder\'s alert and Odoo notes stay; it ends when they book, are refunded, or their call was moved', async () => {
  const plan = { unbooked: trk([em('pick', 5), wa('w', 60), em('again', 1500)]) };
  await withPlan(plan, async (v) => {
    const id = await paidPerson('ub1@example.com', '9833300008');
    await play(5000);
    const link = `https://preview.example.test/?p=${(await store.get('pay:' + id)).recoveryCode}`;
    const m = mailsTo('ub1@example.com');
    assert.deepStrictEqual(m.map(e => e.subject), ['About pick', 'About again'], 'none of the built-in ones');
    assert.ok(m[0].html.includes(`<a href="${link}">Pick your time</a>`));
    assert.deepStrictEqual(fuSends.map(s => [s.track, s.key, s.link, s.started_at]), [['unbooked', `unbooked:${id}:w`, link, plus(0)]]);
    assert.deepStrictEqual(v.notes, ['Paid but no time picked after 5 minutes: the follow-ups set in Claude take over', 'Still no time picked after 24 hours']);
    const alert = sent.filter(e => e.subject === 'Paid but didn’t pick a time');
    assert.strictEqual(alert.length, 1);
    assert.match(alert[0].text, /They get the follow-ups you set in Claude\./);
  });
  for (const [change, why] of [
    [{ booking: { uid: 'bk-x', start: '2027-11-10T10:35:00.000Z' } }, 'booked'], [{ status: 'refunded' }, 'refunded'],
    [{ released: { uid: 'bk-y', at: 1 } }, 'released'], [{ reentitled: { at: 1 } }, 'booked']
  ]) {
    await withPlan(plan, async () => {
      const id = await paidPerson('ub2@example.com', '9833300009');
      await play(10);
      await store.update('pay:' + id, change);
      assert.deepStrictEqual(await play(5000), [[60, 'stopped:' + why]]);
      assert.strictEqual(fuSends.length, 0);
    });
  }
});

test('Follow-ups: the fee of before 26 Dec always gets the built-in emails and no WhatsApp', async () => {
  await withPlan({ unbooked: trk([em('pick', 5), wa('w', 60)]) }, async () => {
    const id = await paidPerson('old1@example.com', '9833300010', DAY1, { amount: 35282 });
    await play(5000);
    assert.deepStrictEqual(mailsTo('old1@example.com').map(e => e.subject)[0], 'Got your fee. Next: pick a time');
    assert.strictEqual(mailsTo('old1@example.com').length, 2);
    assert.strictEqual(fuSends.length, 0);
    assert.strictEqual(await store.get('unbookedseq:' + id), null);
  });
});

test('Follow-ups: one track set, the other never: each on its own', async () => {
  await withPlan({ unpaid: null, unbooked: trk([wa('w', 6)]) }, async () => {
    await unpaidPerson('tr1@example.com', '9833300011');
    await paidPerson('tr2@example.com', '9833300012');
    await play(5000);
    assert.strictEqual(mailsTo('tr1@example.com').length, 4);
    assert.strictEqual(mailsTo('tr2@example.com').length, 0);
    assert.deepStrictEqual(fuSends.map(s => s.lead.email), ['tr2@example.com']);
  });
});

test('Follow-ups: WhatsApp only with the step 1 tick on record; without it the emails still go', async () => {
  await withPlan({ unpaid: trk([wa('w', 5), em('e', 10)]), unbooked: trk([wa('w', 6)]) }, async () => {
    await unpaidPerson('ct1@example.com', '9833300013', DAY1, { noTick: true });
    await paidPerson('ct2@example.com', '9833300014', DAY1, { consentAt: '' });
    await play(100);
    assert.strictEqual(fuSends.length, 0);
    assert.strictEqual(mailsTo('ct1@example.com').length, 1);
  });
});

test('Follow-ups: the inbox does not answer: tried again after 2, 10, 30 and 120 minutes with the same key, checked again each time; then skipped with one alert, and the next message goes', async () => {
  const plan = { unpaid: trk([wa('w', 10), em('e', 400)]) };
  await withPlan(plan, async () => {
    fuAnswer = async () => ({ http: 503, ok: false, code: 'try-again' });
    await unpaidPerson('rt1@example.com', '9833300015');
    const log = await play(1000);
    assert.deepStrictEqual(log.map(x => x[1]), ['retry-queued', 'retry-queued', 'retry-queued', 'retry-queued', 'next:e', 'sent']);
    assert.strictEqual(new Set(fuSends.map(s => s.key)).size, 1);
    assert.strictEqual(fuSends.length, 5);
    assert.strictEqual(sent.filter(e => e.subject === 'A follow-up message could not be sent').length, 1);
    assert.strictEqual(mailsTo('rt1@example.com').length, 1);
  });
  // the answer was lost, then "already": it counts as sent, once
  await withPlan(plan, async () => {
    let n = 0;
    fuAnswer = async () => { if (!n++) throw new TypeError('fetch failed'); return { ok: true, status: 'skipped', reason: 'already' }; };
    const id = await unpaidPerson('rt2@example.com', '9833300016');
    await play(1000);
    assert.strictEqual((await store.get('unpaidseq:' + id)).done.w, 'sent');
    assert.deepStrictEqual(fuSends.map(s => s.started_at), [plus(0), plus(0)]);
    assert.strictEqual(mailsTo('rt2@example.com').length, 1, 'the next message goes');
    assert.ok(!sent.some(e => /could not be sent/.test(e.subject)));
  });
  // paid between two tries: never sent
  await withPlan(plan, async () => {
    fuAnswer = async () => ({ http: 503, ok: false });
    const id = await unpaidPerson('rt3@example.com', '9833300017');
    await play(10);
    await store.update('pay:' + id, { status: 'paid' });
    assert.deepStrictEqual((await play(1000)).map(x => x[1]), ['stopped:paid']);
    assert.strictEqual(fuSends.length, 1);
  });
  // a wrong signature is the same each time: no retry
  await withPlan(plan, async () => {
    fuAnswer = async () => ({ http: 401, ok: false });
    await unpaidPerson('rt4@example.com', '9833300018');
    await play(1000);
    assert.strictEqual(fuSends.length, 1);
    assert.strictEqual(mailsTo('rt4@example.com').length, 1);
  });
});

test('Follow-ups: what the inbox skipped: "off" and the like go on; "opted_out": no WhatsApp, the emails go on (STOP during the sequence comes by /api/follow-ups/stop); "replied" as the plan says', async () => {
  for (const [reason, over, end] of [['off', {}, 1], ['no_template', {}, 1], ['no_number', {}, 1], ['opted_out', {}, 1], ['replied', {}, 0], ['replied', { stopOnReply: false }, 1]]) {
    await withPlan({ unpaid: trk([wa('w', 10), em('e', 20)], over) }, async () => {
      fuAnswer = async () => ({ ok: true, status: 'skipped', reason });
      await unpaidPerson('sk1@example.com', '9833300019');
      await play(1000);
      assert.strictEqual(fuSends.length, 1);
      assert.strictEqual(mailsTo('sk1@example.com').length, end, reason);
    });
  }
});

test('Follow-ups: /api/follow-ups/stop: signed; any shape of the number; both tracks; known or not; "replied" as the plan says; a new form in the next week gets emails only', async () => {
  const plan = (over) => ({ unpaid: trk([em('e', 30), wa('w', 40)], over), unbooked: trk([em('e', 30), wa('w', 40)], over) });
  await withPlan(plan(), async () => {
    assert.deepStrictEqual([(await stopIt('+919833300020', {}, 'other')).status, (await stopIt('+919833300020', {}, null)).status], [401, 401]);
    delete process.env.SITE_SHARED_SECRET;
    assert.strictEqual((await stopIt('+919833300020')).status, 503);
    process.env.SITE_SHARED_SECRET = 'inboxsec';
    assert.deepStrictEqual((await stopIt('')).body, { ok: true, matched: false });
    // not known yet by number, stopped all the same
    await unpaidPerson('st1@example.com', '098333 00020');
    await paidPerson('st2@example.com', '9833300021');
    await atTime(plus(10), async () => {
      assert.deepStrictEqual((await stopIt('+919833300020')).body, { ok: true, matched: false });
      await stopIt('+91 98333 00021', { reason: 'replied' });
    });
    assert.deepStrictEqual((await play(1000)).map(x => x[1]).sort(), ['stopped:replied', 'stopped:stop']);
    assert.strictEqual(mailsTo('st1@example.com').length + mailsTo('st2@example.com').length + fuSends.length, 0);
    // three days later they fill the form again: emails, no WhatsApp
    const again = plus(3 * 1440);
    await unpaidPerson('st1@example.com', '9833300020', again);
    await play(1000, again);
    assert.strictEqual(mailsTo('st1@example.com').length, 1);
    assert.strictEqual(fuSends.length, 0);
    // after the week the inbox is asked; it still says "opted_out": WhatsApp is off, the emails go
    fuAnswer = async () => ({ ok: true, status: 'skipped', reason: 'opted_out' });
    const later = plus(12 * 1440);
    const id = await unpaidPerson('st1@example.com', '9833300020', later);
    await play(1000, later);
    assert.strictEqual(fuSends.length, 1);
    assert.strictEqual((await store.get('unpaidseq:' + id)).stopped, undefined);
    assert.deepStrictEqual((await stopIt('+919833300020')).body, { ok: true, matched: true });
  });
  // the plan goes on after a WhatsApp reply; STOP still ends it, also when "replied" comes after it
  await withPlan(plan({ stopOnReply: false }), async () => {
    await unpaidPerson('st3@example.com', '9833300022');
    await atTime(plus(10), () => stopIt('+919833300022', { reason: 'replied' }));
    await play(35);
    assert.strictEqual(mailsTo('st3@example.com').length, 1);
    await atTime(plus(36), async () => { await stopIt('+919833300022'); await stopIt('+919833300022', { reason: 'replied' }); });
    assert.deepStrictEqual((await play(1000)).map(x => x[1]), ['stopped:stop']);
  });
  // "replied" from before this sequence, told to us late: ignored. STOP from before it: no WhatsApp
  for (const [reason, whatsapps] of [['replied', 1], ['stop', 0]]) {
    await withPlan(plan(), async () => {
      await unpaidPerson('st6@example.com', '9833300043');
      await atTime(plus(10), () => stopIt('+919833300043', { reason, sent_at: plus(-30) }));
      await play(1000);
      assert.deepStrictEqual([mailsTo('st6@example.com').length, fuSends.length], [1, whatsapps], reason);
    });
  }
  // the built-in emails stop too
  await withPlan(null, async () => {
    const a = await unpaidPerson('st4@example.com', '9833300023');
    await paidPerson('st5@example.com', '9833300024');
    await atTime(plus(1), async () => { await stopIt('+919833300023'); await stopIt('+919833300024'); });
    await play(5000);
    assert.strictEqual(mailsTo('st4@example.com').length + mailsTo('st5@example.com').length, 0);
    assert.strictEqual((await store.get('unpaidseq:' + a)).stopped, 'stop');
    assert.match(sent.find(e => e.subject === 'Paid but didn’t pick a time').text, /They wrote on WhatsApp, so no email went to them\./);
    assert.ok(!sent.some(e => /could not be sent/.test(e.subject)));
  });
});

test('Follow-ups: a reply or a bounce under any of the plan\'s emails stops both channels and is noted', async () => {
  await withPlan({ unpaid: trk([em('a', 10), em('b', 20), wa('w', 30)], { stopOnReply: false }) }, async (v) => {
    const id = await unpaidPerson('rp1@example.com', '9833300025');
    await play(20);
    const rec = await store.get('unpaidseq:' + id);
    assert.notStrictEqual(rec.sent['p:a'].threadId, rec.sent['p:b'].threadId, 'two subjects, two threads');
    threads[rec.sent['p:b'].threadId].push('m9999');
    assert.deepStrictEqual((await play(1000)).map(x => x[1]), ['stopped:replied']);
    assert.strictEqual(fuSends.length, 0);
    assert.deepStrictEqual(v.notes, ['Replied to the unpaid follow-up: the messages stopped. Read their reply.']);
    assert.deepStrictEqual(await play(5000), []);
    assert.deepStrictEqual([v.pending, v.over], [[], []], 'they replied: no "Payment pending"');
  });
});

test('Shubhang\'s reminders never hold a customer\'s message back: the store fails for all their keys, Odoo is down: the same emails and WhatsApp messages go', async () => {
  const real = store.set, get = store.get;
  const bad = (key) => /^(followphone|followthread|followwrote|odoowait|unbookedsent)/.test(key);
  for (const plan of [null, { unpaid: trk([em('a', 10), wa('b', 20)]), unbooked: trk([em('x', 10), wa('y', 20)]) }]) {
    await withPlan(plan, async () => {
      const odl = require(path.join(tmp, 'lib', 'odooleads.js'));
      odl.stillWaiting = odl.followUpsOver = odl.replyToThem = async () => { throw new Error('Odoo is down'); };
      store.set = async (key, ...a) => { if (bad(key)) throw new Error('store'); return real(key, ...a); };
      store.get = async (key) => { if (bad(key)) throw new Error('store'); return get(key); };
      try {
        await unpaidPerson('dn1@example.com', '9833300061');
        await paidPerson('dn2@example.com', '9833300062');
        await play(4000);
      } finally { store.set = real; store.get = get; }
      assert.deepStrictEqual([mailsTo('dn1@example.com').length, mailsTo('dn2@example.com').length, fuSends.length], plan ? [1, 1, 2] : [4, 2, 0]);
    });
  }
});

test('Replies by email are found in Gmail every 15 minutes, also after the last follow-up and for the built-in emails; each message is looked at once; WhatsApp too', async () => {
  for (const plan of [null, { unpaid: trk([em('a', 10)]), unbooked: trk([em('x', 10)]) }]) {
    await withPlan(plan, async (v) => {
      await unpaidPerson('gm1@example.com', '9833300051');
      await paidPerson('gm2@example.com', '9833300052');
      await play(4000);
      assert.strictEqual(v.over.length, 2);
      const late = plus(4100);
      await atTime(late, async () => {
        inboxList = [{ id: 'm1', threadId: 'another' }];
        assert.strictEqual(await fu.readInbox(), 0);
        for (const [i, to] of ['gm1@example.com', 'gm2@example.com'].entries()) {
          const t = mailsTo(to)[0].threadId;
          threads[t].push('m777' + i);
          inboxList.unshift({ id: 'm777' + i, threadId: t });
        }
        assert.strictEqual(await fu.readInbox(), 2);
        assert.strictEqual(await fu.readInbox(), 0, 'seen');
      });
      await play(4200);
      assert.deepStrictEqual(v.replies.sort(), [['gm1@example.com', 'by email'], ['gm2@example.com', 'by email']]);
      inboxList = null;
      await assert.rejects(fu.readInbox());
      inboxList = [];
    });
  }
  // any WhatsApp message in the middle: the reminder; the built-in emails go on, as before; none after the last one
  await withPlan(null, async (v) => {
    await unpaidPerson('gm3@example.com', '9833300053');
    await paidPerson('gm4@example.com', '9833300054');
    await play(20);
    await atTime(plus(30), async () => { await fu.wrote({ phone: '+919833300053', sent_at: plus(30) }); await fu.wrote({ phone: '+919833300054', sent_at: plus(30) }); });
    await play(4000);
    assert.deepStrictEqual(v.replies.sort(), [['gm3@example.com', 'on WhatsApp'], ['gm4@example.com', 'on WhatsApp']]);
    assert.deepStrictEqual([v.over, v.pending, v.still], [[], [], []]);
    assert.deepStrictEqual([mailsTo('gm3@example.com').length, mailsTo('gm4@example.com').length], [4, 2]);
  });
});

test('Reminders after the follow-ups, when something fails: an email or the queue at the last one, the store after the 5-minute email, Cal.com, a "wrote" at the STOP address', async () => {
  const at = (min, fn) => atTime(plus(min), fn);
  // the queue is down just after the last email; Gmail stops half way at an earlier one: one reminder in both cases
  await withPlan(null, async (v) => {
    const id = await unpaidPerson('ff1@example.com', '9833300071');
    await play(47 * 60);
    await at(48 * 60 + 15, async () => {
      publishDown = true;
      try { await assert.rejects(unpaidJs.run(id, 4)); } finally { publishDown = false; }
      assert.strictEqual(await unpaidJs.run(id, 4), 'sent');
    });
    await play(9000);
    assert.deepStrictEqual([mailsTo('ff1@example.com').length, v.over.map(x => x[0])], [4, ['ff1@example.com']]);
  });
  await withPlan(null, async (v) => {
    const id = await unpaidPerson('ff2@example.com', '9833300072');
    await play(20);
    await store.set(`unpaidsend:${id}:2`, 1); // claimed, never sent
    await play(9000);
    assert.deepStrictEqual([mailsTo('ff2@example.com').length, v.over.map(x => x[0]), v.still.length], [1, ['ff2@example.com'], 1]);
  });
  // the store fails once right after the 5-minute email: the 24-hour one still goes, and Shubhang gets his email
  await withPlan(null, async () => {
    const id = await paidPerson('ff3@example.com', '9833300073');
    const get = store.get;
    let failed = 0;
    store.get = async (k) => { if (k === 'pay:' + id && mailsTo('ff3@example.com').length && !failed++) throw new Error('store'); return get(k); };
    try { await play(20); } finally { store.get = get; }
    await play(4000);
    assert.strictEqual(mailsTo('ff3@example.com').length, 2);
    assert.ok(sent.some(e => e.subject === 'Paid but didn’t pick a time'));
  });
  // an older inbox sends "wrote" to /stop: the emails go on, and he gets "Reply to them"
  await withPlan(null, async (v) => {
    const id = await unpaidPerson('ff4@example.com', '9833300074');
    await play(20);
    await at(30, () => stopIt('+919833300074', { reason: 'wrote', sent_at: plus(30) }));
    await play(9000);
    assert.strictEqual((await store.get('unpaidseq:' + id)).stopped, undefined);
    assert.deepStrictEqual([mailsTo('ff4@example.com').length, v.replies, v.over], [4, [['ff4@example.com', 'on WhatsApp']], []]);
  });
  // Cal.com gives no answer when they write, and there is an old "booked" mark: asked again an hour later
  await withPlan(null, async (v) => {
    await unpaidPerson('ff7@example.com', '9833300077');
    await play(20);
    await store.set('booked:ff7@example.com', 1);
    await at(30, async () => { calUpcomingDown = true; await fu.wrote({ phone: '+919833300077', sent_at: plus(30) }); });
    await play(40);
    assert.deepStrictEqual(v.replies, []);
    calUpcomingDown = false;
    await play(100);
    assert.deepStrictEqual(v.replies, [['ff7@example.com', 'on WhatsApp']]);
  });
  // ... no answer from it for 12 hours, and they said STOP: still no reminder
  await withPlan(null, async (v) => {
    await unpaidPerson('ff9@example.com', '9833300079');
    await play(20);
    await store.set('booked:ff9@example.com', 1);
    calUpcomingDown = true;
    await at(30, () => stopIt('+919833300079', { sent_at: plus(30) }));
    try { await play(9000); } finally { calUpcomingDown = false; }
    assert.deepStrictEqual([v.over, v.pending, v.replies, v.cleared.map(x => x[1])], [[], [], [], ['all']]);
  });
  // the queue never answers: the first email still goes. It answers "no" for a while: the reminder still comes
  await withPlan(null, async (v) => {
    const id = await unpaidPerson('ff10@example.com', '9833300080');
    const sched = require(path.join(tmp, 'lib', 'scheduler.js'));
    const real = sched.schedule;
    sched.schedule = () => new Promise(() => {});
    try {
      await at(15, async () => { unpaidJs.run(id, 1); for (let i = 0; i < 200 && !mailsTo('ff10@example.com').length; i++) await new Promise(r => setImmediate(r)); });
    } finally { sched.schedule = real; }
    assert.strictEqual(mailsTo('ff10@example.com').length, 1);
    await play(9000);
    assert.deepStrictEqual(v.over.map(x => x[0]), ['ff10@example.com']);
  });
  // in the middle of a plan when this change went live (no number saved): a message after the last one still counts
  await withPlan({ unpaid: trk([em('a', 10), em('b', 600)]) }, async (v) => {
    await unpaidPerson('ff8@example.com', '9833300078');
    await play(20);
    await store.del('followphone:' + require(path.join(tmp, 'lib', 'cal.js')).normPhone('9833300078'));
    await play(1000);
    await at(1100, () => fu.wrote({ phone: '+919833300078', sent_at: plus(1100) }));
    await play(1200);
    assert.deepStrictEqual([v.over.length, v.replies], [1, [['ff8@example.com', 'on WhatsApp']]]);
  });
  // day 9 after the form: a reply still makes the reminder. The 5-minute email went, then the plan is switched off
  await withPlan(null, async (v) => {
    await unpaidPerson('ff5@example.com', '9833300075');
    await paidPerson('ff6@example.com', '9833300076');
    await play(20);
    fuPlan = { unbooked: trk([em('x', 5)], { on: false }) };
    await play(9 * 1440);
    assert.deepStrictEqual(v.over.map(x => x[0]).sort(), ['ff5@example.com', 'ff6@example.com']);
    await at(9 * 1440 + 10, () => fu.wrote({ phone: '+919833300075', sent_at: plus(9 * 1440 + 10) }));
    await play(9 * 1440 + 20);
    assert.deepStrictEqual(v.replies, [['ff5@example.com', 'on WhatsApp']]);
  });
});

test('Reminders: someone who paid answers the unpaid emails, or fills the form again: "Reply to them" once, never "no reply"', async () => {
  const pays = async (id, email, phone) => {
    const key = require(path.join(tmp, 'lib', 'cal.js')).normPhone(phone);
    await store.set('paidemail:' + email, { id }); await store.set('paidphone:' + key, { id });
  };
  // paid, no time, then the form again: a WhatsApp message counts for the payment
  await withPlan(null, async (v) => {
    const id = await paidPerson('pp1@example.com', '9833300081');
    await play(20);
    await pays(id, 'pp1@example.com', '9833300081');
    await unpaidPerson('pp1@example.com', '9833300081', plus(30));
    await atTime(plus(35), () => fu.wrote({ phone: '+919833300081', sent_at: plus(35) }));
    await play(37);
    assert.deepStrictEqual(v.replies, [['pp1@example.com', 'on WhatsApp']]);
    await play(9000);
    assert.deepStrictEqual([v.replies.length, v.over], [1, []]);
  });
  // an answer to the unpaid email after paying; one from before it does not count again
  await withPlan(null, async (v) => {
    const a = await unpaidPerson('pp2@example.com', '9833300082');
    await play(20);
    const id = await paidPerson('pp2@example.com', '9833300082', plus(30));
    await pays(id, 'pp2@example.com', '9833300082');
    const th = mailsTo('pp2@example.com')[0].threadId;
    await atTime(plus(50), async () => {
      threads[th].push('m88801');
      mailAt.m88801 = plus(50);
      await fu.heard('unpaid', a);
      await fu.heard('unpaid', a);
      await store.set(`payrec:${id}:2`, 1);
      assert.strictEqual(await fu.remindAtOnce(id), false, 'they answered: no "didn\'t book" when they leave the page');
      await store.del(`payrec:${id}:2`);
    });
    assert.deepStrictEqual(v.replies, [['pp2@example.com', 'by email']]);
    await play(9000);
    assert.deepStrictEqual([v.replies.length, v.over], [1, []]);
  });
  // answered, then paid, then we read the inbox: "Reply to them"; and "didn't book" at the end, as nobody wrote since
  await withPlan(null, async (v) => {
    const a = await unpaidPerson('pp3@example.com', '9833300083');
    await play(20);
    threads[mailsTo('pp3@example.com')[0].threadId].push('m88802');
    mailAt.m88802 = plus(30);
    const id = await paidPerson('pp3@example.com', '9833300083', plus(35));
    await pays(id, 'pp3@example.com', '9833300083');
    await atTime(plus(40), () => fu.heard('unpaid', a));
    assert.deepStrictEqual(v.replies, [['pp3@example.com', 'by email']]);
    await play(9000);
    assert.deepStrictEqual([v.replies.length, v.over.map(x => x[1])], [1, ['unbooked']]);
  });
  // a reply by email ended the emails: the 8 am check looks at them again; a WhatsApp message in the middle: not yet
  await withPlan(null, async () => {
    await unpaidPerson('pp4@example.com', '9833300084');
    await unpaidPerson('pp5@example.com', '9833300085');
    await play(20);
    threads[mailsTo('pp4@example.com')[0].threadId].push('m88803');
    await atTime(plus(30), () => fu.wrote({ phone: '+919833300085', sent_at: plus(30) }));
    await play(600);
    await atTime(plus(600), async () => {
      assert.strictEqual(await store.get('odoowait:pp4@example.com'), null);
      assert.ok(await store.get('odoowait:pp5@example.com'));
    });
  });
});

test('Follow-ups: a plan set half way: it goes on after the last built-in email, never the same twice, never all the missed ones at once', async () => {
  await withPlan(null, async (v) => {
    await unpaidPerson('hw1@example.com', '9833300026');
    await paidPerson('hw2@example.com', '9833300027');
    await play(20); // email 1 of each went
    fuPlan = { unpaid: trk([em('a', 15), em('b', 60), wa('w1', 70), em('c', 480), wa('w2', 90), em('d', 1455)], { minGapMinutes: 240 }), unbooked: trk([em('x', 5), wa('y', 2000)]) };
    await play(5000);
    const m = mailsTo('hw1@example.com');
    assert.deepStrictEqual(m.map(e => e.subject), ['One step left: book your call', 'About c', 'About d']);
    assert.deepStrictEqual(fuSends.map(s => s.step), ['w2', 'y']);
    assert.strictEqual(mailsTo('hw2@example.com').length, 1);
    assert.deepStrictEqual([v.pending.length, v.over.map(x => x[0]).sort()], [0, ['hw1@example.com', 'hw2@example.com']]);
    assert.strictEqual(m.length + mailsTo('hw2@example.com').length, 4);
  });
  // one that is due at once: its job can't come before its token is saved
  await withPlan({ unpaid: trk([em('a', 15)]) }, async () => {
    const at = Date.now();
    await fu.start('unpaid', 'visit-late', await fu.trackPlan('unpaid'), { lead: { name: 'A', email: 'hw0@example.com', phone: '9833300042' }, startedAt: at - 20 * 60000, tz: '' });
    assert.ok(published.at(-1).notBefore * 1000 >= at + 5000);
  });
  // set back to "never changed" while someone is on the plan: they stay on it; a new person gets the built-in emails
  await withPlan({ unpaid: trk([em('a', 15), em('b', 100)]), unbooked: trk([em('x', 3), em('y', 100)]) }, async () => {
    await unpaidPerson('hw3@example.com', '9833300028');
    await paidPerson('hw4@example.com', '9833300029');
    await play(4);
    fuPlan = null;
    await play(5000);
    assert.deepStrictEqual(mailsTo('hw3@example.com').map(e => e.subject), ['About a', 'About b']);
    assert.deepStrictEqual(mailsTo('hw4@example.com').map(e => e.subject), ['About x', 'About y']);
    const day3 = plus(3 * 1440);
    await unpaidPerson('hw5@example.com', '9833300030', day3);
    await play(20, day3);
    assert.deepStrictEqual(mailsTo('hw5@example.com').map(e => e.subject), ['One step left: book your call']);
  });
});

test('Follow-ups: a change of the plan counts from the next message on; the inbox down: the plan it gave last, never the built-in emails', async () => {
  await withPlan({ unpaid: trk([em('a', 10), em('b', 100), em('c', 200), em('d', 300)]) }, async () => {
    await unpaidPerson('ch1@example.com', '9833300031');
    await play(10);
    fuPlan = { unpaid: trk([em('a', 10), em('new', 50), em('b', 100, { subject: 'Changed' }), em('c', 200, { on: false }), em('d', 260)]) };
    await play(100);
    fuPlanStatus = 503;
    await play(5000);
    assert.deepStrictEqual(mailsTo('ch1@example.com').map(e => e.subject), ['About a', 'Changed', 'About d']);
    const day2 = plus(1440);
    await unpaidPerson('ch2@example.com', '9833300032', day2);
    await play(1000, day2);
    assert.deepStrictEqual(mailsTo('ch2@example.com').map(e => e.subject), ['About a', 'About new', 'Changed', 'About d']);
  });
  // the track switched off: nothing goes, and it can be switched on again for the messages still to come
  await withPlan({ unpaid: trk([em('a', 10), em('b', 100)], { on: false }) }, async (v) => {
    await unpaidPerson('ch3@example.com', '9833300033');
    await play(50);
    fuPlan.unpaid.on = true;
    await play(5000);
    assert.deepStrictEqual(mailsTo('ch3@example.com').map(e => e.subject), ['About b']);
    assert.deepStrictEqual([v.pending.length, v.over.length], [0, 1], 'on again before the 24 hours: after the last one');
  });
});

test('Follow-ups: the same job twice, at once or later, sends once; a crash after sending never sends again; Gmail refusing is tried again', async () => {
  await withPlan({ unpaid: trk([em('a', 10), wa('w', 11)]) }, async () => {
    const id = await unpaidPerson('dd1@example.com', '9833300034');
    const job = (await jobsOf('followup'))[0];
    await atTime(plus(10.1), async () => {
      const r = await Promise.allSettled([tasksLib.runJob(job), tasksLib.runJob(job)]);
      assert.deepStrictEqual(r.map(x => x.status).sort(), ['fulfilled', 'rejected'], 'the second comes back later');
      assert.strictEqual(await tasksLib.runJob(job), 'old-job');
    });
    assert.strictEqual(mailsTo('dd1@example.com').length, 1);
    await play(1000);
    assert.strictEqual(fuSends.length, 1);
    assert.strictEqual((await store.get('unpaidseq:' + id)).token, 'end');
  });
  await withPlan({ unpaid: trk([em('a', 10), em('b', 20)]) }, async () => {
    await unpaidPerson('dd2@example.com', '9833300035');
    const job = (await jobsOf('followup'))[0];
    await atTime(plus(10.1), async () => {
      publishDown = true;
      await assert.rejects(tasksLib.runJob(job));
      publishDown = false;
      assert.match(await tasksLib.runJob(job), /^next:b$/);
    });
    published.filter(p => p.jobId === job.jobId).forEach(p => { p.ran = true; });
    await play(1000);
    assert.deepStrictEqual(mailsTo('dd2@example.com').map(e => e.subject), ['About a', 'About b']);
  });
  await withPlan({ unpaid: trk([em('a', 10)]) }, async () => {
    gmailFailures = 1; gmailFailStatus = 403;
    await unpaidPerson('dd3@example.com', '9833300036');
    assert.deepStrictEqual((await play(1000)).map(x => x[1]), ['retry-queued', 'sent']);
    assert.strictEqual(mailsTo('dd3@example.com').length, 1);
  });
});

test('Follow-ups: one sequence per person, the daily limit, and a broken part of the plan', async () => {
  const plan = { unpaid: trk([em('a', 10), wa('w', 20)]) };
  await withPlan(plan, async (v) => {
    await unpaidPerson('one1@example.com', '9833300037');
    await play(10);
    await unpaidPerson('other@example.com', '+91 98333 00037', plus(12));
    await play(5000);
    assert.strictEqual(mailsTo('one1@example.com').length, 1);
    assert.strictEqual(mailsTo('other@example.com').length, 0);
    assert.strictEqual(fuSends.length, 1);
    assert.deepStrictEqual([v.pending.length, v.over.length], [0, 1]);
  });
  await withPlan(plan, async (v) => {
    process.env.NUDGE_DAILY_LIMIT = '1';
    await unpaidPerson('lim1@example.com', '9833300038');
    await unpaidPerson('lim2@example.com', '9833300039', plus(1));
    await play(5000);
    assert.strictEqual(mailsTo('lim2@example.com').length + fuSends.filter(s => s.lead.email === 'lim2@example.com').length, 0);
    assert.deepStrictEqual([v.pending.map(x => x[0]), v.over.map(x => x[0])], [['lim2@example.com'], ['lim1@example.com']], 'he is still told to WhatsApp both');
    assert.ok(sent.some(e => e.subject === 'Unpaid follow-up: daily limit reached'));
  });
  await withPlan({ unpaid: trk([em('a', 10), em('a', 20), em('BAD ID', 30), em('no-text', 40, { text: '' }), wa('no-tpl', 50, { template: '' }), em('z', 0), wa('ok', 60)]) }, async () => {
    await unpaidPerson('br1@example.com', '9833300040');
    await play(1000);
    assert.strictEqual(mailsTo('br1@example.com').length, 1);
    assert.deepStrictEqual(fuSends.map(s => s.step), ['ok']);
    assert.strictEqual(sent.filter(e => e.subject === 'A follow-up message can’t be used').length, 1);
  });
});

test('Follow-ups plan: a corrected email counts before the first message only, as for the built-in emails', async () => {
  await withPlan({ unpaid: trk([em('a', 15), em('b', 60)], { sendFrom: '00:00', sendTo: '00:00' }), unbooked: null }, async () => {
    const b = step1({ email: 'plantypo@exmaple.com', whatsapp_number: '9833300049' });
    const again = async (email) => { await payOrder(Object.assign({}, b, { email })); await lafter._idle(); };
    await again(b.email);
    await again('planfixed@example.com');
    const [job] = await jobsOf('followup');
    await atTime(new Date(job.notBefore * 1000 + 1000).toISOString(), async () => assert.strictEqual(await tasksLib.runJob(job), 'sent'));
    await again('planlater@example.com');
    assert.strictEqual((await store.get('unpaidseq:' + b.lead_event_id)).lead.email, 'planfixed@example.com');
    assert.deepStrictEqual(['plantypo@exmaple.com', 'planfixed@example.com', 'planlater@example.com'].map(e => mailsTo(e).length), [0, 1, 0]);
  });
});

test('Follow-ups through the site: step 1 starts it, paying ends it and starts the other, booking ends that; "already paid" is not sent on top of it', async () => {
  await withPlan({ unpaid: trk([em('a', 15), wa('w', 60)], { sendFrom: '00:00', sendTo: '00:00' }), unbooked: trk([em('p', 5, { anyHour: true }), wa('q', 60, { anyHour: true })]) }, async () => {
    const b = step1({ email: 'site1@example.com', whatsapp_number: '9833300041' });
    await rawPost('/api/lead', b);
    await lafter._idle();
    assert.strictEqual((await jobsOf('followup')).length, 1);
    assert.strictEqual((await jobsOf('unpaid')).length, 0);
    await payNow(b);
    await lafter._idle();
    const jobs = await jobsOf('followup');
    assert.deepStrictEqual(jobs.map(j => j.payload.track), ['unpaid', 'unbooked']);
    const due = (i) => new Date(jobs[i].notBefore * 1000 + 1000).toISOString();
    await atTime(due(1), async () => assert.strictEqual(await tasksLib.runJob(jobs[1]), 'sent'));
    await atTime(due(0), async () => assert.strictEqual(await tasksLib.runJob(jobs[0]), 'stopped:paid'));
    assert.deepStrictEqual(mailsTo('site1@example.com').map(e => e.subject), ['About p']);
    const again = await payOrder(step1({ email: 'site1@example.com', whatsapp_number: '9833300041' }));
    assert.strictEqual(again.body.code, 'already-paid');
    assert.strictEqual(mailsTo('site1@example.com').length, 1);
    await rawPost('/api/submit-lead', slotFor({ lead_event_id: b.lead_event_id }));
    await lafter._idle();
    // The second visit was saved too (/api/pay/order saves the lead): its unpaid follow-ups stop, because this person paid
    const later = (await jobsOf('followup')).slice(2);
    assert.deepStrictEqual(later.map(j => j.payload.track).sort(), ['unbooked', 'unpaid']);
    for (const j of later) await atTime(new Date(j.notBefore * 1000 + 1000).toISOString(), async () => assert.strictEqual(await tasksLib.runJob(j), j.payload.track === 'unpaid' ? 'stopped:paid' : 'stopped:booked'));
    assert.strictEqual(mailsTo('site1@example.com').length, 1);
    assert.strictEqual(fuSends.length, 0);
  });
});

