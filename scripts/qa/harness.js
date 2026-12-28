// Row 17 QA harness: the site from a copy WITHOUT .env; every outside service faked and recorded.
// Razorpay (orders, payments: captured / failed / pending), Cal.com (slots, bookings, upcoming, reschedule), Meta CAPI,
// Gmail (sent mail recorded). /__fake/* lets the browser script drive and read it.
const fs = require('fs'); const os = require('os'); const path = require('path'); const crypto = require('crypto');
const root = process.argv[2];
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sahajta-qa2-'));
fs.cpSync(path.join(root, 'lib'), path.join(tmp, 'lib'), { recursive: true });
fs.cpSync(path.join(root, 'public'), path.join(tmp, 'public'), { recursive: true });
fs.copyFileSync(path.join(root, 'server.js'), path.join(tmp, 'server.js'));
fs.symlinkSync(path.join(root, 'node_modules'), path.join(tmp, 'node_modules'));
Object.assign(process.env, {
  NODE_ENV: 'development', SITE_URL: 'http://localhost:3456', CAL_API_KEY: 'cal_fake', CAL_EVENT_TYPE_ID: '7785231',
  RAZORPAY_KEY_ID: 'rzp_test_fake', RAZORPAY_KEY_SECRET: 'fakesecret', RAZORPAY_WEBHOOK_SECRET: 'whfake', SCHEDULER: 'cron',
  META_SANDBOX_PIXEL_ID: '1', META_SANDBOX_CAPI_TOKEN: 't', NUDGES_ENABLED: '1', NEW_TRACKING: 'on',
  GOOGLE_CLIENT_ID: 'g', GOOGLE_CLIENT_SECRET: 'g', GOOGLE_REFRESH_TOKEN: 'g', CRON_SECRET: 'qa-cron', CAL_WEBHOOK_SECRET: 'calwh', SITE_SHARED_SECRET: 'inboxfake'
});
const S = { orders: {}, payments: {}, bookings: [], meta: [], mail: [], inbox: [], taken: new Set(), upcoming: {}, n: 0, who: {}, calDown: new Set() };
const J = (o, s) => new Response(JSON.stringify(o), { status: s || 200, headers: { 'content-type': 'application/json' } });
const realFetch = global.fetch;
const slotTimes = () => {
  const out = {};
  if (S.noTimes) return out; // Fee flow 05 (6 Dec, point 2): the next 7 days full
  for (let d = 1; d <= 6; d++) {
    const k = new Date(Date.now() + d * 86400000).toISOString().slice(0, 10);
    out[k] = ['05:30', '06:30', '09:30'].map(h => ({ time: `${k}T${h}:00.000Z` })).filter(s => !S.taken.has(s.time));
  }
  return out;
};
const calBooking = (b) => ({ uid: b.uid, start: b.start, startTime: b.start, status: b.status || 'accepted', eventTypeId: 7785231,
  attendees: [{ name: b.name, email: b.email, timeZone: 'Asia/Kolkata' }], metadata: b.metadata || {}, bookingFieldsResponses: {},
  cancelledByEmail: (S.who[b.uid] || ''), hosts: [{ email: 'host@sahajta.com' }] });
global.fetch = async (url, opts) => {
  url = String(url); opts = opts || {};
  if (url.startsWith('http://127.0.0.1') || url.startsWith('http://localhost')) return realFetch(url, opts);
  if (url === 'https://api.razorpay.com/v1/orders') { const b = JSON.parse(opts.body); const o = Object.assign({ id: 'order_Q' + (++S.n), status: 'created' }, b); S.orders[o.id] = o; return J(o); }
  let m = url.match(/razorpay\.com\/v1\/payments\/([^/]+)$/); if (m) return S.payments[m[1]] ? J(S.payments[m[1]]) : J({}, 400);
  m = url.match(/razorpay\.com\/v1\/orders\/([^/]+)\/payments$/); if (m) return J({ items: Object.values(S.payments).filter(p => p.order_id === m[1]) });
  if (url.startsWith('https://api.cal.com/v2/slots?')) return J({ data: Object.fromEntries(Object.entries(slotTimes()).map(([d, l]) => [d, l.map(x => ({ start: x.time }))])) });
  if (/api\.cal\.com\/v2\/event-types\//.test(url)) return J({ data: { minimumBookingNotice: 120, bookingUrl: 'https://cal.com/x/test' } });
  if (url === 'https://api.cal.com/v2/bookings' && opts.method === 'POST') {
    const b = JSON.parse(opts.body);
    if (S.takeNext) { S.takeNext = false; S.taken.add(new Date(b.start).toISOString()); }
    if (S.taken.has(new Date(b.start).toISOString())) return J({ error: { message: 'no available users found' } }, 400);
    const rec = { uid: 'bk-qa-' + (S.bookings.length + 1), start: b.start, name: b.attendee.name, email: b.attendee.email, metadata: b.metadata };
    S.bookings.push(rec);
    return J({ data: { uid: rec.uid, start: rec.start, meetingUrl: 'https://meet.google.com/qa' } });
  }
  m = url.match(/api\.cal\.com\/v2\/bookings\/([^/?]+)\/reschedule$/);
  if (m) { const b = S.bookings.find(x => x.uid === m[1]); const nb = Object.assign({}, b, { uid: b.uid + '-m', start: JSON.parse(opts.body).start }); b.status = 'cancelled'; S.bookings.push(nb); return J({ data: { uid: nb.uid, start: nb.start } }); }
  m = url.match(/api\.cal\.com\/v2\/bookings\/([^/?]+)\/cancel$/);
  if (m) { const b = S.bookings.find(x => x.uid === m[1]); if (!b) return J({}, 404); b.status = 'cancelled'; return J({ data: calBooking(b) }); }
  m = url.match(/api\.cal\.com\/v2\/bookings\/([^/?]+)$/);
  if (m && S.calDown.has(m[1])) return J({ error: 'down' }, 503); // Fee flow 05 (6 Dec): Cal.com not answering who cancelled
  if (m) { const b = S.bookings.find(x => x.uid === m[1]); return b ? J({ data: calBooking(b) }) : J({}, 404); }
  if (url.startsWith('https://api.cal.com/v2/bookings?')) {
    const q = new URL(url).searchParams; const email = (q.get('attendeeEmail') || '').toLowerCase();
    const list = S.bookings.filter(b => b.status !== 'cancelled' && (!email || b.email.toLowerCase() === email));
    for (const [e, start] of Object.entries(S.upcoming)) if (!email || e === email) list.push({ uid: 'bk-up-' + e, start, name: 'Up', email: e });
    return J({ data: list.map(calBooking) });
  }
  if (url === 'https://sahajta-whatsapp-inbox.vercel.app/api/follow-ups') return J({ ok: true, plan: null }); // never changed: the built-in emails
  if (url.startsWith('https://sahajta-whatsapp-inbox.vercel.app/')) { S.inbox.push(Object.assign({ signed: opts.headers['x-sahajta-signature'] === crypto.createHmac('sha256', 'inboxfake').update(opts.body).digest('hex') }, JSON.parse(opts.body))); return J({ ok: true }); }
  if (url.startsWith('https://graph.facebook.com/')) { const b = JSON.parse(opts.body); S.meta.push({ name: b.data[0].event_name, id: b.data[0].event_id, value: (b.data[0].custom_data || {}).value }); return J({ events_received: 1 }); }
  if (url.startsWith('https://oauth2.googleapis.com/token')) return J({ access_token: 't', expires_in: 3600 });
  if (url.includes('gmail.googleapis.com') && url.endsWith('/messages/send')) {
    const raw = Buffer.from(JSON.parse(opts.body).raw, 'base64url').toString('utf8');
    const h = (k) => ((raw.match(new RegExp('^' + k + ': (.*)$', 'mi')) || [])[1] || '').trim();
    const subj = h('Subject'); const dec = /=\?UTF-8\?B\?(.*?)\?=/i.exec(subj);
    // the body parts are base64: decode them to find a link with a code (/?p= "Pick your time", /?d= "Complete your details")
    const body = raw + raw.split(/\r?\n\r?\n/).map(part => { try { return Buffer.from(part.replace(/\s+/g, ''), 'base64').toString('utf8'); } catch (e) { return ''; } }).join('\n');
    const link = (body.match(/\/\?[pd]=[A-Za-z0-9_-]{16,64}/) || [''])[0];
    const id = 'gm' + (++S.n); S.mail.push({ id, to: h('To'), subject: dec ? Buffer.from(dec[1], 'base64').toString('utf8') : subj, link });
    return J({ id, threadId: JSON.parse(opts.body).threadId || 'th' + id });
  }
  if (url.includes('gmail.googleapis.com') && /\/messages\/[^/]+\?format=metadata/.test(url)) return J({ payload: { headers: [{ name: 'Message-ID', value: '<x@qa>' }] } });
  if (url.includes('gmail.googleapis.com') && url.includes('/threads/')) return J({ messages: [] });
  console.log('[fake] unmocked', url.slice(0, 90));
  return J({ error: 'fake' }, 500);
};
const app = require(path.join(tmp, 'server.js'));
const store = require(path.join(tmp, 'lib', 'store.js'));
const tasks = require(path.join(tmp, 'lib', 'tasks.js'));
// Every QA page comes from 127.0.0.1: the per-address order and step-1 limits (20 in 10 minutes, unit-tested) would stop the later
// journeys, so it is not counted here
const realIncr = store.incr;
let leadLimitOn = false; // Fee flow 12 (6 Dec): one journey turns the step-1 limit on to test it in the browser
store.incr = (k, ...rest) => (/^payorder-ip:/.test(String(k)) || (/^lead-ip:/.test(String(k)) && !leadLimitOn)) ? Promise.resolve(1) : realIncr.call(store, k, ...rest);
app.get('/__fake/pay', (req, res) => {
  const o = S.orders[req.query.order]; if (!o) return res.status(404).json({});
  const id = 'pay_Q' + (++S.n) + 'abcdef';
  const status = { fail: 'failed', pending: 'authorized' }[req.query.mode] || 'captured';
  S.payments[id] = { id, order_id: o.id, status, amount: o.amount, currency: 'INR', method: 'upi', email: o.notes.email };
  res.json({ razorpay_payment_id: id, razorpay_order_id: o.id, razorpay_signature: crypto.createHmac('sha256', 'fakesecret').update(o.id + '|' + id).digest('hex') });
});
app.get('/__fake/capture', (req, res) => { Object.values(S.payments).filter(p => p.order_id === req.query.order).forEach(p => { p.status = 'captured'; }); res.json({ ok: true }); });
app.get('/__fake/take', (req, res) => { S.taken.add(new Date(req.query.start).toISOString()); res.json({ ok: true }); });
app.get('/__fake/leadlimit', (req, res) => { leadLimitOn = req.query.on === '1'; res.json({ ok: true }); });
app.get('/__fake/lead', async (req, res) => res.json({ lead: await store.get('lead:' + req.query.id), unpaid: await store.get('unpaidseq:' + req.query.id) }));
app.get('/__fake/nudges', (req, res) => { process.env.NUDGES_ENABLED = req.query.on === '1' ? '1' : '0'; res.json({ ok: true }); });
app.get('/__fake/caldown', (req, res) => { if (req.query.on === '1') S.calDown.add(req.query.uid); else S.calDown.delete(req.query.uid); res.json({ ok: true }); });
app.get('/__fake/calwho', (req, res) => { S.who[req.query.uid] = String(req.query.cancelled || ''); res.json({ ok: true }); });
app.get('/__fake/notimes', (req, res) => { S.noTimes = req.query.on === '1'; res.json({ ok: true }); });
app.get('/__fake/takeNext', (req, res) => { S.takeNext = true; res.json({ ok: true }); });
app.get('/__fake/upcoming', (req, res) => { S.upcoming[String(req.query.email).toLowerCase()] = new Date(Date.now() + 2 * 86400000).toISOString(); res.json({ ok: true }); });
// Runs every queued job now, whatever its time (the 30-minute recovery email, the unpaid sequence...)
app.get('/__fake/tick', async (req, res) => {
  const ran = [];
  for (let round = 0; round < 6; round++) {
    const due = await store.zdueBefore('jobs', Date.now() + 10 * 86400000);
    if (!due.length) break;
    for (const id of due) { await store.zrem('jobs', id); ran.push(await tasks.runJob(await store.get('job:' + id)).catch(e => 'error:' + e.message)); }
  }
  res.json({ ran });
});
app.get('/__fake/state', (req, res) => res.json({ orders: Object.keys(S.orders).length, payments: Object.values(S.payments).map(p => [p.status, p.amount]), bookings: S.bookings, meta: S.meta, mail: S.mail, inbox: S.inbox }));
app.listen(3456, () => console.log('[fake] listening on 3456'));
