// Pure pieces: times, email words, signatures. Run with: npm test
const test = require('node:test');
const assert = require('node:assert');
const crypto = require('crypto');

const t = require('../lib/time');
const emails = require('../lib/emails');
const scheduler = require('../lib/scheduler');
const webhook = require('../lib/webhook');
const gmail = require('../lib/gmail');

test('times are written one way: "12:25 pm", IST, or the city and "time"', () => {
  const d = new Date('2026-11-11T10:35:00.000Z');
  assert.deepStrictEqual(t.describe(d, 'Asia/Kolkata'), {
    weekday: 'Wednesday', dayLong: 'Wednesday, 11 November', dayShort: 'Wed 11 Nov', time: '4:05 pm', zone: 'IST'
  });
  const dubai = t.describe(new Date('2026-11-11T08:25:00.000Z'), 'Asia/Dubai');
  assert.strictEqual(dubai.time, '12:25 pm');
  assert.strictEqual(dubai.zone, 'Dubai time');
  assert.strictEqual(t.describe(d, 'America/New_York').zone, 'New York time');
  assert.strictEqual(t.describe(new Date('2026-11-11T18:30:00.000Z'), 'Asia/Calcutta').time, '12:00 am');
  assert.strictEqual(t.describe(new Date('2026-11-11T06:30:00.000Z'), 'Asia/Kolkata').time, '12:00 pm');
});

test('due between 9 pm and 8 am in the lead\'s zone: held until 8 am there', () => {
  // 9:30 pm IST on Wed 11 Nov -> 8:00 am IST Thu 12 Nov
  const nine30pm = new Date('2026-11-11T16:00:00.000Z');
  assert.strictEqual(t.holdToMorning(nine30pm, 'Asia/Kolkata').toISOString(), '2026-11-12T02:30:00.000Z');
  // 3 am IST Thu -> 8 am IST the same day
  const threeAm = new Date('2026-11-11T21:30:00.000Z');
  assert.strictEqual(t.holdToMorning(threeAm, 'Asia/Kolkata').toISOString(), '2026-11-12T02:30:00.000Z');
  // 2 pm IST: unchanged
  const twoPm = new Date('2026-11-11T08:30:00.000Z');
  assert.strictEqual(t.holdToMorning(twoPm, 'Asia/Kolkata').getTime(), twoPm.getTime());
  // exactly 8 am and 8:59 pm: unchanged; 9:00 pm: held
  assert.strictEqual(t.holdToMorning(new Date('2026-11-11T02:30:00.000Z'), 'Asia/Kolkata').getTime(), new Date('2026-11-11T02:30:00.000Z').getTime());
  assert.strictEqual(t.holdToMorning(new Date('2026-11-11T15:29:00.000Z'), 'Asia/Kolkata').getTime(), new Date('2026-11-11T15:29:00.000Z').getTime());
  assert.strictEqual(t.holdToMorning(new Date('2026-11-11T15:30:00.000Z'), 'Asia/Kolkata').toISOString(), '2026-11-12T02:30:00.000Z');
  // Dubai: 10 pm there
  assert.strictEqual(t.holdToMorning(new Date('2026-11-11T18:00:00.000Z'), 'Asia/Dubai').toISOString(), '2026-11-12T04:00:00.000Z');
});

test('left at 10 pm Monday: first nudge 8 am Tuesday, second about 10 am Wednesday', () => {
  const leftMonday10pm = new Date('2026-11-09T16:30:00.000Z'); // Mon 9 Nov, 10:00 pm IST
  const firstDue = t.holdToMorning(new Date(leftMonday10pm.getTime() + 3600 * 1000), 'Asia/Kolkata');
  assert.strictEqual(t.describe(firstDue, 'Asia/Kolkata').dayShort + ' ' + t.describe(firstDue, 'Asia/Kolkata').time, 'Tue 10 Nov 8:00 am');
  const second = t.nextDayTenAm(firstDue, 'Asia/Kolkata');
  assert.strictEqual(t.describe(second, 'Asia/Kolkata').dayShort + ' ' + t.describe(second, 'Asia/Kolkata').time, 'Wed 11 Nov 10:00 am');
});

test('IST day for the daily limit', () => {
  assert.strictEqual(t.istDay(new Date('2026-11-11T19:00:00.000Z')), '2026-11-12'); // 12:30 am IST next day
  assert.strictEqual(t.istDay(new Date('2026-11-11T10:00:00.000Z')), '2026-11-11');
});

const base = {
  first: 'Asha', d: t.describe(new Date('2026-11-11T10:35:00.000Z'), 'Asia/Kolkata'),
  meetLink: 'https://meet.google.com/abc-defg-hij', reschedLink: 'https://cal.com/reschedule/bk-1',
  waLink: 'https://wa.me/919731173205?text=YES%2C%20x'
};

test('booking email: subject and key lines are the brief\'s words', () => {
  const e = emails.bookingEmail(base);
  assert.strictEqual(e.subject, 'Your Lead Conversion Clarity Call is scheduled for Wed 11 Nov, 4:05 pm IST');
  assert.match(e.text, /^Hi Asha, it’s Shubhang from Sahajta AI\. Thanks for booking your Lead Conversion Clarity Call\./);
  assert.match(e.text, /It’s scheduled for Wednesday, 11 November, at 4:05 pm IST \(45 minutes\), on Google Meet:\nhttps:\/\/meet\.google\.com\/abc-defg-hij/);
  assert.match(e.text, /If you need to move the time, please reschedule before the call here:\nhttps:\/\/cal\.com\/reschedule\/bk-1/);
  assert.match(e.text, /See you on Wednesday,\nShubhang$/);
  assert.ok(!/confirmed|strategy call|free call|consultation/i.test(e.text));
});

test('booking email: "Before we meet" has only the WhatsApp line, whatever the day of the call; no Meet link: the fallback line', () => {
  for (const rel of ['today', 'tomorrow', 'later']) {
    const { text } = emails.bookingEmail(Object.assign({}, base, { rel }));
    assert.ok(text.includes('Before we meet:\nConfirm your spot on WhatsApp, if you haven’t already: https://wa.me/919731173205?text=YES%2C%20x\n\nIf you need to move the time'));
    assert.ok(!/video|See what to expect|three numbers|ad spend/i.test(text));
  }
  const e = emails.bookingEmail(Object.assign({}, base, { meetLink: '' }));
  assert.match(e.text, /on Google Meet:\nThe Google Meet link is in your calendar invite\./);
});

test('booking email HTML: only the three headings in bold, short link text; the plain copy keeps the full links', () => {
  const e = emails.bookingEmail(base);
  const html = emails.toHtml(e.htmlText, e.boldLines);
  assert.strictEqual((html.match(/<b>/g) || []).length, 3);
  assert.match(html, /<b>1\. Map your lead journey<\/b>/);
  assert.match(html, /<a href="https:\/\/meet\.google\.com\/abc-defg-hij">Join on Google Meet<\/a>/);
  assert.match(html, /if you haven’t already: <a href="https:\/\/wa\.me\/919731173205\?text=YES%2C%20x">Confirm on WhatsApp<\/a>/);
  assert.match(html, /please reschedule before the call: <a href="https:\/\/cal\.com\/reschedule\/bk-1">Reschedule here<\/a>/);
  assert.ok(!/>https?:\/\//.test(html)); // no long link shown as text
  assert.ok(!/<img|<table|style=/.test(html));
  assert.ok(e.text.includes('https://wa.me/919731173205?text=YES%2C%20x'));
  const noMeet = emails.toHtml(emails.bookingEmail(Object.assign({}, base, { meetLink: '' })).htmlText, []);
  assert.match(noMeet, /The Google Meet link is in your calendar invite\./);
});

test('second email HTML: Meet link shown as "Join on Google Meet"', () => {
  const e = emails.secondEmail(Object.assign({}, base, { firstSubject: 'x' }));
  assert.match(emails.toHtml(e.htmlText, []), /Here’s the Google Meet link: <a href="https:\/\/meet\.google\.com\/abc-defg-hij">Join on Google Meet<\/a>/);
  assert.ok(e.text.includes('https://meet.google.com/abc-defg-hij'));
});

test('confirm message matches the page: zone added only outside India', () => {
  const ist = emails.confirmMessage('Asha', base.d, 'Asia/Kolkata');
  assert.strictEqual(ist, 'YES, confirming my Lead Conversion Clarity Call on Wed 11 Nov at 4:05 pm. Asha');
  const dubai = t.describe(new Date('2026-11-11T09:35:00.000Z'), 'Asia/Dubai');
  assert.strictEqual(emails.confirmMessage('Asha', dubai, 'Asia/Dubai'), 'YES, confirming my Lead Conversion Clarity Call on Wed 11 Nov at 1:35 pm Dubai time. Asha');
});

test('second email and nudges: subjects and sign-offs', () => {
  const s = emails.secondEmail({ first: 'Asha', d: base.d, meetLink: 'https://meet.google.com/x', firstSubject: 'S1' });
  assert.strictEqual(s.subject, 'Re: S1');
  assert.match(s.text, /Shubhang here\. I’ll be on the call with you myself, on Wednesday, 11 November, at 4:05 pm IST\. Looking forward to it\./);
  assert.match(s.text, /Here’s the Google Meet link: https:\/\/meet\.google\.com\/x/);
  const n1 = emails.nudge1Email({ first: 'Asha', link: 'https://x.test/?r=abc' });
  assert.strictEqual(n1.subject, 'One step left: pick a time for your call');
  assert.match(n1.text, /It takes 30 seconds\. Pick yours here:\nhttps:\/\/x\.test\/\?r=abc/);
  const n2 = emails.nudge2Email({ first: 'Asha', link: 'https://x.test/?r=abc' });
  assert.strictEqual(n2.subject, 'Re: One step left: pick a time for your call');
  assert.match(n2.text, /Every lead that waits is ad money you’ve already spent\./);
});

test('email to Shubhang about someone who did not book', () => {
  const lead = { name: 'Asha Rao', company: 'Skyline', email: 'a@b.co', whatsapp_number: '9876543210', q1_situation: 'Q1', q2_urgency: 'Q2' };
  const a = emails.leaveEmail('didnt_book', lead, emails.NUDGE_STARTED_LINE);
  assert.strictEqual(a.subject, 'Didn’t book: Asha Rao');
  assert.ok(a.text.endsWith('They get our two nudge emails unless they book or reply.'));
  const b = emails.leaveEmail('no_times', lead, emails.NUDGE_NONE_LINE);
  assert.strictEqual(b.subject, 'No times shown: Asha Rao');
  assert.ok(b.text.endsWith('No nudge emails for them: WhatsApp them yourself.'));
});

test('Cal.com webhook signature: right secret passes, wrong one does not', () => {
  const raw = '{"triggerEvent":"BOOKING_CREATED"}';
  const sig = crypto.createHmac('sha256', 's3cret').update(raw).digest('hex');
  assert.ok(webhook.verifySignature(raw, sig, 's3cret'));
  assert.ok(!webhook.verifySignature(raw, sig, 'other'));
  assert.ok(!webhook.verifySignature(raw + ' ', sig, 's3cret'));
  assert.ok(!webhook.verifySignature(raw, '', 's3cret'));
});

function qstashJwt(key, rawBody, over) {
  const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
  const now = Math.floor(Date.now() / 1000);
  const claims = Object.assign({
    iss: 'Upstash', sub: 'https://x.test/api/jobs/run', exp: now + 300, nbf: now - 1, iat: now, jti: 'j1',
    body: crypto.createHash('sha256').update(rawBody).digest('base64url')
  }, over || {});
  const data = b64({ alg: 'HS256', typ: 'JWT' }) + '.' + b64(claims);
  return data + '.' + crypto.createHmac('sha256', key).update(data).digest('base64url');
}

test('only the queue may start a job: QStash signature is checked', () => {
  process.env.QSTASH_CURRENT_SIGNING_KEY = 'cur';
  process.env.QSTASH_NEXT_SIGNING_KEY = 'next';
  const body = '{"jobId":"abc"}';
  assert.ok(scheduler.verifyQStash(body, qstashJwt('cur', body)));
  assert.ok(scheduler.verifyQStash(body, qstashJwt('next', body)));
  assert.ok(!scheduler.verifyQStash(body, qstashJwt('wrong', body)));
  assert.ok(!scheduler.verifyQStash('{"jobId":"zzz"}', qstashJwt('cur', body)));          // body changed
  assert.ok(!scheduler.verifyQStash(body, qstashJwt('cur', body, { exp: 1 })));           // expired
  assert.ok(!scheduler.verifyQStash(body, qstashJwt('cur', body, { sub: 'https://x.test/api/other' })));
  assert.ok(!scheduler.verifyQStash(body, ''));
});

test('Gmail MIME: reply headers, HTML with a plain copy, non-ASCII safe', () => {
  process.env.GMAIL_SENDER = 'shubhang@sahajta.com';
  const raw = gmail.buildMime({ to: 'a@b.co', subject: 'Re: One step left', text: 'Hi’ there', html: '<div>Hi’ there</div>', inReplyTo: '<m1@mail.gmail.com>' });
  assert.match(raw, /^From: Shubhang Sethi <shubhang@sahajta\.com>/);
  assert.match(raw, /In-Reply-To: <m1@mail\.gmail\.com>\r\nReferences: <m1@mail\.gmail\.com>/);
  assert.match(raw, /multipart\/alternative/);
  assert.match(raw, /text\/plain; charset="UTF-8"/);
  assert.match(raw, /text\/html; charset="UTF-8"/);
});

const metaLib = require('../lib/meta');
const bookingmeta = require('../lib/bookingmeta');

test('5.3 hashing: email, phone, names exactly as the brief says', () => {
  const sha = (v) => require('crypto').createHash('sha256').update(v).digest('hex');
  assert.strictEqual(metaLib.hashEmail('  Rohan@Example.COM '), sha('rohan@example.com'));
  assert.strictEqual(metaLib.hashPhone('9876543210'), sha('919876543210'));          // 91 and the 10 digits
  assert.strictEqual(metaLib.hashPhone('+971 50 123 4567'), sha('971501234567'));
  assert.strictEqual(metaLib.hashPhone('+9710501234567'), sha('971501234567'));       // no 0 right after the country code
  assert.strictEqual(metaLib.hashPhone('+44 07700 900123'), sha('447700900123'));
  assert.strictEqual(metaLib.hashPhone('+1 415 555 0100'), sha('14155550100'));
  assert.strictEqual(metaLib.hashPhone(''), undefined);
  assert.deepStrictEqual(metaLib.nameParts('Rohan  Mehta-Rao'), { fn: 'rohan', ln: 'mehtarao' });
  assert.deepStrictEqual(metaLib.nameParts('Priya'), { fn: 'priya', ln: '' });
  assert.deepStrictEqual(metaLib.nameParts("D'Souza Ann"), { fn: 'dsouza', ln: 'ann' });
});

test('5.3 fbc: the cookie wins; otherwise fb.1.{first_seen ms}.{fbclid} with fbclid exactly as received', () => {
  assert.strictEqual(metaLib.buildFbc('fb.1.1.COOKIE', { fbclid: 'x' }), 'fb.1.1.COOKIE');
  const ms = Date.parse('2026-11-05T10:00:00.000Z');
  assert.strictEqual(metaLib.buildFbc('', { fbclid: 'AbC_xYz', first_seen: '2026-11-05T10:00:00.000Z' }), `fb.1.${ms}.AbC_xYz`);
  assert.strictEqual(metaLib.buildFbc('', {}), undefined);
});

test('6.2 Cal.com metadata limits: at most 50 keys, keys up to 40 characters, values up to 500', () => {
  const big = {};
  for (let i = 0; i < 60; i++) big['k' + i] = 'v';
  big['x'.repeat(41)] = 'too long a key';
  big.long = 'y'.repeat(900);
  const out = bookingmeta.limit(big);
  assert.ok(Object.keys(out).length <= 50);
  assert.ok(!('x'.repeat(41) in out));
  assert.strictEqual(out.long, undefined === out.long ? undefined : 'y'.repeat(500));
});

test('sales video: no address plays the Mux stream, "none" hides it; poster and captions ship with the site', () => {
  const lcfg = require(require('path').join(__dirname, '..', 'lib', 'config'));
  const keep = process.env.SALES_VIDEO_URL;
  try {
    delete process.env.SALES_VIDEO_URL;
    const v = lcfg.salesVideo();
    assert.match(v.url, /^https:\/\/stream\.mux\.com\/[A-Za-z0-9]+\.m3u8$/);
    assert.strictEqual(v.poster, '/videos/sales-v6-poster.webp');
    assert.strictEqual(v.captions, '/videos/sales-v6.vtt');
    process.env.SALES_VIDEO_URL = 'none';
    assert.strictEqual(lcfg.salesVideo().url, '');
    process.env.SALES_VIDEO_URL = 'https://video.example.test/sales.mp4';
    assert.strictEqual(lcfg.salesVideo().url, 'https://video.example.test/sales.mp4');
  } finally { if (keep === undefined) delete process.env.SALES_VIDEO_URL; else process.env.SALES_VIDEO_URL = keep; }
});

test('/booked: its own video or none, never the main one; once the address is set, its poster and captions are on the site', () => {
  const root = require('path').join(__dirname, '..');
  const lcfg = require(root + '/lib/config');
  const { url, poster, captions } = lcfg.BOOKED_VIDEO;
  assert.ok(url === '' || /^https:\/\/stream\.mux\.com\/[A-Za-z0-9]+\.m3u8$/.test(url));
  assert.notStrictEqual(url, lcfg.salesVideo().url);
  if (url) [poster, captions].forEach(f => assert.ok(require('fs').existsSync(root + '/public' + f), f + ' is missing'));
  assert.ok(require('fs').readFileSync(root + '/public/index.html', 'utf8').includes(`.poster = '${poster}'`), 'index.html has the same poster');
});

test('Fee flow 12: the "Didn\'t book" email has step 1\'s details and the payment\'s status (no Q1/Q2 lines)', () => {
  const lead = { name: 'Asha Rao', email: 'a@x.com', whatsapp_number: '9876543210' };
  const e = emails.leaveEmail('didnt_book', lead, '', 'paid');
  assert.strictEqual(e.text, 'Name: Asha Rao\nEmail: a@x.com\nWhatsApp: 9876543210\nApplication fee: paid, no time picked yet');
  assert.match(emails.leaveEmail('no_times', lead, '', 'unpaid').text, /Application fee: not paid$/);
});

test('Fee flow 05 + 10: the pop-up no longer asks the 2 questions, and lib/qualify.js is retired', () => {
  const html = require('fs').readFileSync(require('path').join(__dirname, '..', 'public', 'index.html'), 'utf8');
  assert.strictEqual([...html.matchAll(/class="option-label-text"/g)].length, 0);
  assert.match(html, /Step 1 of 3/);
  assert.ok(!require('fs').existsSync(require('path').join(__dirname, '..', 'lib', 'qualify.js')));
});
test('nudge-link booking: each saved ad-source detail this visit lacks is reused, one by one; this visit\'s own details win', () => {
  const prev = process.env.NEW_TRACKING;
  process.env.NEW_TRACKING = 'on';
  try {
    const nudgeRec = { lead: { sv_attrib: { utm_source: 'facebook', utm_campaign: 'saved-campaign', fbclid: 'SAVED', landing_url: 'https://warmchain.sahajta.com/?fbclid=SAVED' }, fbp: 'fb.1.1.saved', fbc: 'fb.1.1.SAVED' } };
    // this visit only has its own utm_campaign: the rest comes from the saved visit
    const md = bookingmeta.buildBookingMetadata({
      body: { sv_attrib: { utm_campaign: 'new-campaign' } }, req: { headers: {} }, nudgeRec, test: true, qualified: true, leadEventId: 'e1', scheduleId: 's1'
    });
    assert.strictEqual(md.utm_campaign, 'new-campaign', 'this visit wins');
    assert.strictEqual(md.utm_source, 'facebook', 'reused from the saved visit');
    assert.strictEqual(md.fbclid, 'SAVED');
    assert.strictEqual(md.landing_url, 'https://warmchain.sahajta.com/?fbclid=SAVED');
    assert.strictEqual(md.fbp, 'fb.1.1.saved');
    assert.strictEqual(md.fbc, 'fb.1.1.SAVED');
    assert.strictEqual(md.nudge, 'yes');
  } finally {
    if (prev === undefined) delete process.env.NEW_TRACKING; else process.env.NEW_TRACKING = prev;
  }
});

test('logs: emails, phone numbers and quoted values are masked; alert subjects lose the person', () => {
  const logsafe = require('../lib/logsafe');
  const s = logsafe.safe(`Odoo crm.lead/create: invalid value 'Asha Rao' for asha.rao+1@example.co.in, phone +91 98765 43210`);
  assert.ok(!/asha|Rao|example|98765/i.test(s), s);
  assert.match(s, /\[email\]/);
  assert.match(s, /\[number\]/);
  assert.strictEqual(logsafe.subjectOnly('Meet link missing: Asha Rao'), 'Meet link missing');
  assert.strictEqual(logsafe.subjectOnly('Didn’t book: Asha Rao, Rao Estates'), 'Didn’t book');
  assert.strictEqual(logsafe.safe('Cal.com booking lookup failed: 500'), 'Cal.com booking lookup failed: 500');
  assert.strictEqual(logsafe.maskCode('Ab3dEf9hIj2kLm5nOp7qRs'), 'Ab3d…');
  assert.strictEqual(logsafe.maskCode(''), '-');
});

test('reschedule pop-up: the booking page path comes from CAL_BOOKING_PAGE (a full cal.com address works too)', async () => {
  const cal = require('../lib/cal');
  const prev = process.env.CAL_BOOKING_PAGE;
  try {
    process.env.CAL_BOOKING_PAGE = 'https://cal.com/shubhang-sethi/enquiry-to-site-visit-engine/';
    assert.strictEqual(await cal.bookingPagePath(), 'shubhang-sethi/enquiry-to-site-visit-engine');
  } finally {
    if (prev === undefined) delete process.env.CAL_BOOKING_PAGE; else process.env.CAL_BOOKING_PAGE = prev;
  }
});

test('27 Nov /api/config never waits long for Cal.com: a slow Cal.com -> \'\' after maxWaitMs; once known, the path comes at once', async () => {
  const cal = require('../lib/cal');
  const saved = { page: process.env.CAL_BOOKING_PAGE, key: process.env.CAL_API_KEY, fetch: global.fetch };
  let calls = 0, slow = true;
  try {
    delete process.env.CAL_BOOKING_PAGE;
    process.env.CAL_API_KEY = process.env.CAL_API_KEY || 'test-key';
    global.fetch = async (url) => {
      if (!String(url).includes('/v2/event-types/')) return saved.fetch(url);
      calls++;
      if (slow) await new Promise(r => setTimeout(r, 400));
      return { ok: true, json: async () => ({ data: { bookingUrl: 'https://cal.com/shubhang-sethi/enquiry-to-site-visit-engine' } }) };
    };
    const t0 = Date.now();
    assert.strictEqual(await cal.bookingPagePath({ maxWaitMs: 100 }), '');
    assert.ok(Date.now() - t0 < 300, 'did not wait for Cal.com');
    await new Promise(r => setTimeout(r, 450)); // the lookup finishes in the background
    slow = false;
    const t1 = Date.now();
    assert.strictEqual(await cal.bookingPagePath({ maxWaitMs: 100 }), 'shubhang-sethi/enquiry-to-site-visit-engine');
    assert.ok(Date.now() - t1 < 50, 'saved: at once');
    assert.strictEqual(calls, 1, 'no second lookup while the saved one is fresh');
  } finally {
    global.fetch = saved.fetch;
    if (saved.page === undefined) delete process.env.CAL_BOOKING_PAGE; else process.env.CAL_BOOKING_PAGE = saved.page;
    if (saved.key === undefined) delete process.env.CAL_API_KEY; else process.env.CAL_API_KEY = saved.key;
  }
});

test('store counter: on Upstash the count and its expiry are set in one step (an address can never stay blocked)', async () => {
  const store = require('../lib/store');
  const saved = { url: process.env.UPSTASH_REDIS_REST_URL, token: process.env.UPSTASH_REDIS_REST_TOKEN, fetch: global.fetch };
  const calls = [];
  process.env.UPSTASH_REDIS_REST_URL = 'https://store.example.test';
  process.env.UPSTASH_REDIS_REST_TOKEN = 'tok';
  global.fetch = async (url, opts) => { calls.push(JSON.parse(opts.body)); return new Response(JSON.stringify({ result: 3 }), { status: 200 }); };
  try {
    assert.strictEqual(await store.incr('resched-ip:1.2.3.4', 600), 3);
    assert.strictEqual(calls.length, 1, 'one call, not INCR then EXPIRE');
    const [cmd, script, numKeys, key, ttl] = calls[0];
    assert.strictEqual(cmd, 'EVAL');
    assert.match(script, /INCR/);
    assert.match(script, /TTL/);
    assert.match(script, /EXPIRE/);
    assert.strictEqual(numKeys, '1');
    assert.match(key, /resched-ip:1\.2\.3\.4$/);
    assert.strictEqual(ttl, '600');
  } finally {
    global.fetch = saved.fetch;
    if (saved.url === undefined) delete process.env.UPSTASH_REDIS_REST_URL; else process.env.UPSTASH_REDIS_REST_URL = saved.url;
    if (saved.token === undefined) delete process.env.UPSTASH_REDIS_REST_TOKEN; else process.env.UPSTASH_REDIS_REST_TOKEN = saved.token;
  }
});

test('store update: on Upstash a record that changed in between is read again, so neither write is lost', async () => {
  const store = require('../lib/store');
  const saved = { url: process.env.UPSTASH_REDIS_REST_URL, token: process.env.UPSTASH_REDIS_REST_TOKEN, fetch: global.fetch };
  process.env.UPSTASH_REDIS_REST_URL = 'https://store.example.test';
  process.env.UPSTASH_REDIS_REST_TOKEN = 'tok';
  let value = '{"a":1}';
  const evals = [];
  global.fetch = async (url, opts) => {
    const c = JSON.parse(opts.body);
    let result = value;
    if (c[0] === 'EVAL') {
      evals.push(c);
      if (evals.length === 1) value = '{"a":1,"other":true}'; // another request wrote first
      result = c[4] === value ? 1 : 0;
      if (result) value = c[5];
    }
    return new Response(JSON.stringify({ result }), { status: 200 });
  };
  try {
    assert.deepStrictEqual(await store.update('pay:x', { b: 2 }), { a: 1, other: true, b: 2 });
    assert.strictEqual(value, '{"a":1,"other":true,"b":2}');
    assert.strictEqual(evals.length, 2);
    assert.match(evals[0][1], /KEEPTTL/);
    assert.deepStrictEqual(await store.update('pay:x', () => null), JSON.parse(value), 'nothing to write');
    assert.strictEqual(evals.length, 2);
    // The script itself fails: the plain write, with the expiry kept (a payment must still be written)
    const plain = [];
    global.fetch = async (url, opts) => {
      const c = JSON.parse(opts.body);
      if (c[0] === 'EVAL') return new Response(JSON.stringify({ error: 'ERR script' }), { status: 400 });
      if (c[0] === 'SET') plain.push(c);
      return new Response(JSON.stringify({ result: c[0] === 'SET' ? 'OK' : value }), { status: 200 });
    };
    assert.strictEqual((await store.update('pay:x', { c: 3 })).c, 3);
    assert.strictEqual(plain.length, 1);
    assert.strictEqual(JSON.parse(plain[0][2]).c, 3);
    assert.ok(plain[0].includes('KEEPTTL'));
  } finally {
    global.fetch = saved.fetch;
    if (saved.url === undefined) delete process.env.UPSTASH_REDIS_REST_URL; else process.env.UPSTASH_REDIS_REST_URL = saved.url;
    if (saved.token === undefined) delete process.env.UPSTASH_REDIS_REST_TOKEN; else process.env.UPSTASH_REDIS_REST_TOKEN = saved.token;
  }
});

// ---------- Short booking notice (Notion "Open Sundays… notice safe to change", 26 Nov, parts 3, 5 and 7) ----------
test('notice grid: for a notice of 3, 5, 16 and 24 h, booked in the morning, afternoon, at 8:59 pm and 9:05 pm, in India, Dubai and the US: the second email is never after the call, never within 90 minutes of it, never in the lead\'s night unless it goes at once in Indian day hours, and skipped only for a close call', () => {
  const { secondPlan } = require('../lib/tasks');
  const H = 3600000;
  const zones = ['Asia/Kolkata', 'Asia/Dubai', 'America/New_York'];
  const bookedAt = [[10, 0], [15, 0], [20, 59], [21, 5]]; // local time in the lead's zone
  let checked = 0;
  for (const tz of zones) for (const [hh, mm] of bookedAt) for (const notice of [3, 5, 16, 24]) for (const extra of [0, 0.5, 2, 9]) {
    const sentAt = t.zonedTimeToUtc('2026-12-02', hh, mm, tz).getTime();
    const start = sentAt + (notice + extra) * H;
    const p = secondPlan(sentAt, start, tz);
    const label = `${tz} booked ${hh}:${mm} notice ${notice}h +${extra}h`;
    checked++;
    if (p.skip) {
      // skipped only when the latest sensible time (call - 90 min) is under an hour after booking, or at night with no room
      const roomy = start - 90 * 60000 >= sentAt + H;
      if (p.skip === 'call-soon') assert.ok(!roomy || start - sentAt < 2 * H, label);
      else assert.strictEqual(p.skip, 'night', label);
      continue;
    }
    assert.ok(p.dueAt >= sentAt, label + ': not before the booking email');
    assert.ok(p.dueAt <= start - 90 * 60000, label + ': at least 90 minutes before the call');
    assert.ok(p.dueAt <= sentAt + 5 * H || t.zoneParts(new Date(sentAt + 5 * H), tz).hour >= 21 || t.zoneParts(new Date(sentAt + 5 * H), tz).hour < 8, label + ': never later than 5 h, unless held for the night');
    const h = t.zoneParts(new Date(p.dueAt), tz).hour;
    if (p.now) {
      const ist = t.zoneParts(new Date(sentAt), 'Asia/Kolkata').hour;
      assert.ok(ist >= 8 && ist < 21, label + ': "at once" only in Indian day hours');
    } else {
      assert.ok(h >= 8 && h < 21, label + ': not in the lead\'s night (' + h + ')');
    }
  }
  assert.strictEqual(checked, 3 * 4 * 4 * 4);
});

test('notice grid: exact cases', () => {
  const { secondPlan } = require('../lib/tasks');
  const at = (d, hh, mm) => t.zonedTimeToUtc(d, hh, mm, 'Asia/Kolkata').getTime();
  const ist = (ms) => { const d = t.describe(new Date(ms), 'Asia/Kolkata'); return `${d.dayShort} ${d.time}`; };
  // 16 h notice (today): booked 10 am, call next day 4 pm -> 5 hours later, 3 pm
  assert.strictEqual(ist(secondPlan(at('2026-12-02', 10, 0), at('2026-12-03', 16, 0), 'Asia/Kolkata').dueAt), 'Wed 2 Dec 3:00 pm');
  // 5 h notice: booked 10 am, call 3:30 pm same day -> call - 90 min = 2 pm (earlier than 3 pm)
  assert.strictEqual(ist(secondPlan(at('2026-12-02', 10, 0), at('2026-12-02', 15, 30), 'Asia/Kolkata').dueAt), 'Wed 2 Dec 2:00 pm');
  // 3 h notice: booked 10 am, call 1 pm -> call - 90 min is 11:30, only 1.5 h after: sent then
  assert.strictEqual(ist(secondPlan(at('2026-12-02', 10, 0), at('2026-12-02', 13, 0), 'Asia/Kolkata').dueAt), 'Wed 2 Dec 11:30 am');
  // call 2 h 20 min away: call - 90 min is 50 min after booking -> skipped
  assert.deepStrictEqual(secondPlan(at('2026-12-02', 10, 0), at('2026-12-02', 12, 20), 'Asia/Kolkata'), { skip: 'call-soon' });
  // call 1 h 50 min away -> skipped
  assert.deepStrictEqual(secondPlan(at('2026-12-02', 10, 0), at('2026-12-02', 11, 50), 'Asia/Kolkata'), { skip: 'call-soon' });
  // booked 4 pm for 6 pm the next day: 9 pm is night -> 8 am
  assert.strictEqual(ist(secondPlan(at('2026-12-02', 16, 0), at('2026-12-03', 18, 0), 'Asia/Kolkata').dueAt), 'Thu 3 Dec 8:00 am');
  // booked 7 pm for 9 am the next day: 8 am is later than 7:30 am (call - 90 min), 7 pm is Indian day -> at once
  const p = secondPlan(at('2026-12-02', 19, 0), at('2026-12-03', 9, 0), 'Asia/Kolkata');
  assert.deepStrictEqual(p, { dueAt: at('2026-12-02', 19, 0), now: true });
  // booked 9:05 pm for 9 am the next day: same, but it's night in India -> skipped
  assert.deepStrictEqual(secondPlan(at('2026-12-02', 21, 5), at('2026-12-03', 9, 0), 'Asia/Kolkata'), { skip: 'night' });
});

test('same-day call words: the booking email says "See you today / tomorrow / on Thursday" by the lead\'s own date', () => {
  const now = new Date('2026-12-02T06:00:00.000Z'); // Wed 2 Dec, 11:30 am IST; 10 am Dubai; 1 am New York
  assert.strictEqual(t.relativeDay(new Date('2026-12-02T12:00:00.000Z'), now, 'Asia/Kolkata'), 'today');
  assert.strictEqual(t.relativeDay(new Date('2026-12-03T05:00:00.000Z'), now, 'Asia/Kolkata'), 'tomorrow');
  assert.strictEqual(t.relativeDay(new Date('2026-12-03T20:00:00.000Z'), now, 'Asia/Kolkata'), ''); // Fri 4 Dec in India
  // New York: it is still Wed 2 Dec there too, and 11 pm Wed 2 Dec NY is "today"; 2 am Thu NY is "tomorrow"
  assert.strictEqual(t.relativeDay(new Date('2026-12-03T04:00:00.000Z'), now, 'America/New_York'), 'today');
  assert.strictEqual(t.relativeDay(new Date('2026-12-03T07:00:00.000Z'), now, 'America/New_York'), 'tomorrow');
  const base = { first: 'Asha', d: t.describe(new Date('2026-12-02T12:00:00.000Z'), 'Asia/Kolkata'), meetLink: 'https://meet.google.com/x', reschedLink: 'https://cal.com/reschedule/u', waLink: 'https://wa.me/1' };
  const today = emails.bookingEmail(Object.assign({ rel: 'today' }, base)).text;
  assert.match(today, /\nSee you today,\nShubhang$/);
  assert.match(emails.bookingEmail(Object.assign({ rel: 'tomorrow' }, base)).text, /\nSee you tomorrow,\nShubhang$/);
  const later = emails.bookingEmail(Object.assign({ rel: '' }, base)).text;
  assert.match(later, /\nSee you on Wednesday,\nShubhang$/);
});

test('Step 3 State box (21 Dec): the browser\'s state list and cities are the server\'s; the box is filled from a known city, keeps a hand pick, is empty for "Delhi NCR", and hides for a GSTIN that names a state', () => {
  const browser = require('../public/js/gst-states.js');
  const server = require('../lib/gststates');
  assert.deepStrictEqual(browser.BY_CODE, server.BY_CODE, 'public/js/gst-states.js must match lib/gststates.js');
  assert.deepStrictEqual(browser.CITY, server.CITY, 'public/js/gst-states.js must match lib/gststates.js');
  assert.strictEqual(browser.STATES.length, Object.keys(server.BY_CODE).length);
  for (const n of browser.STATES) assert.strictEqual(server.stateName(n), n, 'every choice is accepted by the server: ' + n);
  const box = browser.stateBox;
  assert.deepStrictEqual(box('  bengaluru ', '', ''), { show: true, value: 'Karnataka' }, 'from the city, spaces and case ignored');
  assert.deepStrictEqual(box('Delhi NCR', '', ''), { show: true, value: '' }, 'not guessed: they must pick');
  assert.deepStrictEqual(box('Gurgaon', '', ''), { show: true, value: 'Haryana' });
  assert.deepStrictEqual(box('Pune', '', 'Karnataka'), { show: true, value: 'Karnataka' }, 'a hand pick wins over a later city');
  assert.deepStrictEqual(box('Pune', '27AAPFU0939F1ZV', 'Karnataka'), { show: false, value: '' }, 'a GSTIN gives the state');
  assert.deepStrictEqual(box('Pune', '97AAPFU0939F1ZO', ''), { show: true, value: 'Maharashtra' }, 'a GSTIN code that names no state: the box stays');
});

test('first name in the emails: a leading title is skipped, as in the WhatsApp inbox', () => {
  // The thank-you page's own copy in public/js/app.js follows the same rule (Shubhang, 31 Dec)
  const src = require('fs').readFileSync(require('path').join(__dirname, '..', 'public', 'js', 'app.js'), 'utf8').match(/function firstNameOf\(name\) \{[\s\S]*?\n  \}/);
  assert.ok(src, 'firstNameOf is in app.js');
  const page = new Function(src[0] + '; return firstNameOf;')();
  for (const n of ['Dr Shekhar', 'dr. Shekhar Rao', 'Dr.Shekhar', 'Prof. Dr. Shekhar Rao', '  Er  Shekhar ', 'Drishti Rao', 'Camila', 'Dr', 'Mr & Mrs Rao', 'Dr डॉली', 'Émile Roy', 'Dr Émile', '', undefined]) assert.strictEqual(page(n), emails.firstName(n), 'page and emails agree: ' + n);
  for (const n of ['Dr Shekhar', 'dr. Shekhar Rao', 'Dr.Shekhar', 'Prof. Dr. Shekhar Rao', 'CA Shekhar', '  Er  Shekhar ', 'Mrs Shekhar', 'Adv. Shekhar']) assert.strictEqual(emails.firstName(n), 'Shekhar', n);
  for (const [n, want] of [['Drishti Rao', 'Drishti'], ['Camila', 'Camila'], ['Dr', 'Dr'], ['Mr & Mrs Rao', 'Mr'], ['Dr डॉली', 'डॉली'], ['', ''], [undefined, '']]) assert.strictEqual(emails.firstName(n), want, String(n));
});
