const express = require('express');
const logsafe = require('./lib/logsafe');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const lcfg = require('./lib/config');
const ltime = require('./lib/time');
const lstore = require('./lib/store');
const lleads = require('./lib/leads');
const lwebhook = require('./lib/webhook');
const lscheduler = require('./lib/scheduler');
const ltasks = require('./lib/tasks');
const lafter = require('./lib/after');
const lalerts = require('./lib/alerts');
const lmeta = require('./lib/meta');
const lcal = require('./lib/cal');
const lbookingmeta = require('./lib/bookingmeta');
const lbookingcode = require('./lib/bookingcode');
const ltrackingtest = require('./lib/trackingtest');
const lodooleads = require('./lib/odooleads');
const lodoosignals = require('./lib/odoosignals');
const lemailcheck = require('./lib/emailcheck');
const lpayments = require('./lib/payments');
const ltestbookings = require('./lib/testbookings');

// Load environment variables from .env if present
const envPath = path.join(__dirname, '.env');
if (fs.existsSync(envPath)) {
  const envLines = fs.readFileSync(envPath, 'utf8').split('\n');
  envLines.forEach(line => {
    const trimmed = line.trim();
    if (trimmed && !trimmed.startsWith('#') && trimmed.includes('=')) {
      const parts = trimmed.split('=');
      const key = parts[0].trim();
      const val = parts.slice(1).join('=').trim();
      if (key && val) {
        process.env[key] = val;
      }
    }
  });
}

const app = express();
const PORT = process.env.PORT || 3000;

// Middleware
// Keep the raw body: the Cal.com webhook's signature and the queue's signature are made over it
app.use(express.json({ verify: (req, res, buf) => { req.rawBody = buf.toString('utf8'); } }));
app.use(express.urlencoded({ extended: true }));
app.use((req, res, next) => {
  if (/^\/(tracking-test|open-times)(\.html)?$/.test(req.path)) res.setHeader('X-Robots-Tag', 'noindex');
  next();
});
// One plain log line per /api request: the endpoint, the status, the result or error code, the timing.
// Never a name, email, number or query string. (Meta's fbtrace_id is on the Meta helper's own line.)
app.use('/api', (req, res, next) => {
  const started = Date.now();
  let code = '';
  const json = res.json.bind(res);
  res.json = (body) => {
    if (body && typeof body === 'object') code = body.code || body.result || body.status || (body.ok === true || body.success === true ? 'ok' : '');
    return json(body);
  };
  res.on('finish', () => {
    console.log(`🧾 [API] ${req.method} ${req.baseUrl}${req.path} status=${res.statusCode} result=${String(code || '-').slice(0, 40)} ms=${Date.now() - started}`);
  });
  next();
});
app.use(express.static(path.join(__dirname, 'public')));

// Clean Single-Page Routes (Legacy routes redirect to /)
app.get('/', (req, res) => {
  res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
  res.setHeader('Pragma', 'no-cache');
  res.setHeader('Expires', '0');
  res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

// The same landing page with the booked leads' video (Shubhang, 29 Dec); app.js picks the video by the address
app.get('/booked', (req, res) => {
  res.setHeader('X-Robots-Tag', 'noindex');
  res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
  res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

app.get('/privacy-policy', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'privacy-policy.html'));
});

app.get('/terms-and-conditions', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'terms-and-conditions.html'));
});

app.get('/refund-policy', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'refund-policy.html'));
});

app.get('/cookie-policy', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'cookie-policy.html'));
});

app.get('/disclaimer', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'disclaimer.html'));
});

app.get('/support', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'support.html'));
});

app.get('/data-deletion', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'data-deletion.html'));
});

app.get('/fit-and-book', (req, res) => {
  res.redirect('/');
});

// The private test page: no link to it anywhere, noindex, not listed in robots.txt. Its endpoint checks a password every time.
app.get('/tracking-test', (req, res) => {
  res.setHeader('X-Robots-Tag', 'noindex');
  res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
  res.sendFile(path.join(__dirname, 'public', 'tracking-test.html'));
});

app.post('/api/tracking-test', async (req, res) => {
  if (!lleads.originAllowed(req)) return res.status(403).json({ ok: false, code: 'origin' });
  try {
    const out = await ltrackingtest.handle(req);
    res.status(out.status).json(out.body);
  } catch (err) {
    console.error('⚠️ [/api/tracking-test]:', logsafe.safe(err.message));
    res.status(500).json({ ok: false });
  }
});

// Shubhang's private "Open times" page (Notion, 26 Nov): read-only, the same open times as the booking form, in IST.
// No link to it anywhere, noindex, not in robots.txt; no Pixel or Clarity on it.
app.get('/open-times', (req, res) => {
  res.setHeader('X-Robots-Tag', 'noindex');
  res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
  res.sendFile(path.join(__dirname, 'public', 'open-times.html'));
});

// The page that opens right after a successful booking (also the pre-call page when opened directly)
app.get('/thank-you', (req, res) => {
  res.setHeader('X-Robots-Tag', 'noindex');
  res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
  res.sendFile(path.join(__dirname, 'public', 'thank-you.html'));
});

// Function to dynamically reload latest .env config per request
function getLatestConfig() {
  const envPath = path.join(__dirname, '.env');
  if (fs.existsSync(envPath)) {
    const envLines = fs.readFileSync(envPath, 'utf8').split('\n');
    envLines.forEach(line => {
      const trimmed = line.trim();
      if (trimmed && !trimmed.startsWith('#') && trimmed.includes('=')) {
        const parts = trimmed.split('=');
        const key = parts[0].trim();
        const val = parts.slice(1).join('=').trim();
        if (key && val) {
          process.env[key] = val;
        }
      }
    });
  }
  let waNum = (process.env.WHATSAPP_NUMBER || '919731173205').replace(/[^\d]/g, '');
  if (waNum.length === 10) {
    waNum = '91' + waNum;
  }

  return {
    WHATSAPP_NUMBER: waNum,
    DEMO_WHATSAPP_NUMBER: (process.env.DEMO_WHATSAPP_NUMBER || '').replace(/[^\d]/g, ''),
    CAL_API_KEY: process.env.CAL_API_KEY || ''
  };
}

// Config endpoint for client runtime variables.
// The Pixel ID is the live one on production and the Sandbox one on previews (never a fallback to the live one).
// No Cal.com booking link: bookings come only through our form.
app.get('/api/config', async (req, res) => {
  const config = getLatestConfig();
  // No Cal.com booking page (Fee flow 06 point 7): rescheduling uses our own picker, and nobody books around the payment
  res.json({
    metaPixelId: lcfg.pixelId(),
    pixelKind: lcfg.isProduction() ? 'live' : 'sandbox',
    feeValue: require('./lib/razorpay').feePaise() / 100, // Fee flow 08 point 6: the browser's InitiateCheckout/Purchase value
    clarityId: lcfg.clarityId(),
    newTracking: lcfg.newTracking(),
    whatsappNumber: config.WHATSAPP_NUMBER,
    demoWhatsappNumber: config.DEMO_WHATSAPP_NUMBER,
    salesVideoUrl: lcfg.salesVideo().url,
    salesVideoPoster: lcfg.salesVideo().poster,
    salesVideoCaptions: lcfg.salesVideo().captions,
    bookedVideoUrl: lcfg.BOOKED_VIDEO.url,
    bookedVideoPoster: lcfg.BOOKED_VIDEO.poster,
    bookedVideoCaptions: lcfg.BOOKED_VIDEO.captions
  });
});

// ---------------------------------------------------------------------------
// Automatic emails (Thank-you Page Brief v1, parts 7 and 8)
// ---------------------------------------------------------------------------

// What follows a saved step 1, after the reply: Lead to Meta, the unpaid follow-up, Odoo. From /api/lead and
// /api/pay/order, in any order or both at once: each part happens once for the same details.
function afterLead(out) {
  const work = [];
  if (out.leadEvent) work.push(lafter.after(async () => {
    const l = out.odooLead;
    const once = `leadevent:${l.leadEventId}:${lmeta.sha256([l.name, l.company, l.email, l.phone].join('|'))}`;
    if (!(await lstore.set(once, 1, { nx: true, ttl: 30 * 86400 }).catch(() => true))) return;
    const r = await lmeta.send(out.leadEvent);
    if (!r.ok) await lstore.del(once); // not sent: their next tap sends it, as before
  }));
  // Fee flow 12: no payment 15 minutes after step 1 -> the unpaid follow-up (checked again at every send)
  // A possible bot (Fee flow 05 point 11) is saved, but gets no unpaid follow-up emails (a bot fills in strangers' emails)
  // Fee flow 12 (6 Dec): over the step-1 IP limit -> saved like anyone, but no unpaid follow-up emails
  if (out.odooLead && !out.odooLead.possibleBot && !out.odooLead.ipLimited) work.push(lafter.after(() => require('./lib/unpaid').arm(out.odooLead.leadEventId, { name: out.odooLead.name, email: out.odooLead.email, whatsapp_number: out.odooLead.phone })
    .catch(err => console.error('⚠️ [Unpaid follow-up not armed]:', logsafe.safe(err.message)))));
  if (out.odooLead) {
    work.push(lafter.after(() => lodooleads.onLead(out.odooLead)));
    work.push(lafter.after(() => lodoosignals.checkHealth()));
  }
  return Promise.all(work);
}

// The checked details of this visit, kept for 24 hours (Backend and Tracking Brief, 5.3): the "Didn't book" email and the
// nudges start only from this record. Replies at once, then sends Lead to Meta from the server.
app.post('/api/lead', async (req, res) => {
  if (!lleads.originAllowed(req)) return res.status(403).json({ ok: false, code: 'origin' });
  let out;
  try {
    out = await lleads.saveLead(req.body || {}, req);
  } catch (err) {
    console.error('⚠️ [/api/lead]:', logsafe.safe(err.message));
    out = { status: 503, body: { ok: false, code: 'store' } };
  }
  res.status(out.status).json(out.body);
  afterLead(out);
});

// The page was left at the time step without booking ("didnt_book"), or no times showed ("no_times")
app.post('/api/lead-signal', async (req, res) => {
  if (!lleads.originAllowed(req)) return res.status(403).json({ ok: false });
  const b = req.body || {};
  try {
    const result = await lleads.handleSignal({ kind: b.kind, leadEventId: b.lead_event_id, resumeCode: b.resume_code, payCode: b.pay_code });
    return res.status(200).json({ ok: true, result });
  } catch (err) {
    console.error('⚠️ [/api/lead-signal]:', logsafe.safe(err.message));
    return res.status(200).json({ ok: false });
  }
});

// Opens a nudge's link: only the first name goes back, never the email, number or answers
app.post('/api/resume', async (req, res) => {
  if (!lleads.originAllowed(req)) return res.status(403).json({ ok: false });
  try {
    const n = await lleads.lookupResume(req.body && req.body.code);
    if (!n) return res.status(200).json({ ok: false });
    return res.status(200).json({ ok: true, firstName: ltasks.firstNameOf(n.lead.name) });
  } catch (err) {
    return res.status(200).json({ ok: false });
  }
});

// Reschedule with our own time picker on the thank-you page. The booking's uid (in its reschedule link) is what
// lets someone move it, exactly as Cal.com's own reschedule link works. Checks: our event, still booked, in the
// future, and a new time within the same window as booking (Cal.com checks the time is free).
app.post('/api/reschedule', async (req, res) => {
  if (!lleads.originAllowed(req)) return res.status(403).json({ ok: false, code: 'origin' });
  // A light limit: 20 tries per address every 10 minutes (kept in the store, so every copy of the function shares it)
  const tries = await lstore.incr('resched-ip:' + (lmeta.clientIp(req) || 'unknown'), 10 * 60).catch(() => 1);
  if (tries > 20) return res.status(429).json({ ok: false, code: 'too-many' });
  const b = req.body || {};
  const uid = String(b.uid || '');
  const tz = ltime.isValidTimeZone(b.timezone) ? b.timezone : 'Asia/Kolkata';
  // Only real times: hour 1 to 12, minutes 00 to 59
  const m = String(b.slotTime || '').match(/^\s*(0?[1-9]|1[0-2]):([0-5]\d)\s*(AM|PM)\s*$/i);
  if (!/^[A-Za-z0-9_-]{6,64}$/.test(uid) || !/^\d{4}-\d{2}-\d{2}$/.test(String(b.slotDate || '')) || !m) {
    return res.status(400).json({ ok: false, code: 'invalid' });
  }
  if (!lcal.configured()) return res.status(503).json({ ok: false, code: 'unavailable' });
  let hours = parseInt(m[1], 10) % 12;
  if (m[3].toUpperCase() === 'PM') hours += 12;
  const start = ltime.zonedTimeToUtc(b.slotDate, hours, parseInt(m[2], 10), tz);
  if (start.getTime() <= Date.now() || start.getTime() > Date.now() + 8 * 86400000) {
    return res.status(400).json({ ok: false, code: 'time' });
  }
  try {
    const cur = await lcal.bookingForMove(uid);
    if (!cur || cur.eventTypeId !== lcfg.eventTypeId()) return res.status(404).json({ ok: false, code: 'not-found' });
    if (cur.status !== 'accepted') return res.status(409).json({ ok: false, code: 'not-booked' });
    // A call that already started (or happened) can't be moved
    if (!cur.start || new Date(cur.start).getTime() <= Date.now()) return res.status(409).json({ ok: false, code: 'past' });
    if (new Date(cur.start).getTime() === start.getTime()) return res.status(400).json({ ok: false, code: 'same-time' });
    // Fee flow 13: a paid booking can be moved a set number of times (counted on our server)
    // The move is reserved before Cal.com is asked: two quick moves can never both pass the limit (Fee flow 13)
    const allowed = await lpayments.reserveMove(cur.metadata, uid);
    if (!allowed.ok) return res.status(409).json({ ok: false, code: 'limit', limit: allowed.limit });
    // Fee flow 13 (6 Dec, point 3): Cal.com didn't answer (it may have moved it): the slot is kept and checked again in
    // 5 minutes, never given back on the spot (a move that went through would be free). Awaited.
    let out;
    try {
      out = await lcal.rescheduleBooking(uid, start.toISOString());
    } catch (err) {
      await lpayments.unsureMove(allowed).catch(() => {});
      throw err;
    }
    // Fee flow 17 (6 Dec): a Cal.com 5xx is no answer, not a refusal (it may have moved it): like a timeout
    if (!out.ok && out.status >= 500) {
      await lpayments.unsureMove(allowed).catch(() => {});
      console.warn('⚠️ [/api/reschedule]: Cal.com answered', out.status, '(treated like no answer)');
      return res.status(502).json({ ok: false, code: 'failed' });
    }
    if (!out.ok) {
      await lpayments.releaseMove(allowed);
      // "Taken" only when the time really is no longer open; any other refusal gets the Cal.com link
      const open = out.status === 400 || out.status === 409 ? await lcal.isSlotOpen(start.getTime()).catch(() => null) : null;
      if (open === false) return res.status(409).json({ ok: false, code: 'taken' });
      console.warn('⚠️ [/api/reschedule]: Cal.com refused the move, status', out.status);
      return res.status(502).json({ ok: false, code: 'failed' });
    }
    // Cal.com gave no new uid: look the new booking up (the old uid now points at a cancelled booking)
    const newUid = out.uid || await lcal.findMovedUid(uid, start.getTime()).catch(() => '');
    await lpayments.recordOurMove(allowed, newUid, out.start).catch(err => console.warn('⚠️ [/api/reschedule record]:', logsafe.safe(err.message)));
    res.json({ ok: true, uid: newUid || null, start: out.start });
  } catch (err) {
    console.error('❌ [/api/reschedule]:', logsafe.safe(err.message));
    res.status(502).json({ ok: false, code: 'failed' });
  }
});

// Cal.com's webhook (set on the Lead Conversion Clarity Call event only): Booking Created, Rescheduled and Cancelled
app.post('/api/cal-webhook', async (req, res) => {
  const secret = process.env.CAL_WEBHOOK_SECRET;
  if (!secret) return res.status(503).json({ ok: false, error: 'CAL_WEBHOOK_SECRET is not set' });
  if (!lwebhook.verifySignature(req.rawBody || '', req.headers['x-cal-signature-256'], secret)) {
    return res.status(401).json({ ok: false });
  }
  // Reply first, then the booking email, then Odoo. Each step is on its own: an email failure never skips Odoo,
  // and an Odoo problem never touches the booking or its email.
  let out;
  try {
    out = await lwebhook.accept(req.body);
  } catch (err) {
    console.error('❌ [/api/cal-webhook record]:', logsafe.safe(err.message));
    out = { status: 200, result: 'record-failed' }; // Odoo still gets the booking below
  }
  res.status(out.status).json({ ok: true, result: out.result });
  lafter.after(async () => {
    if (out.uid) {
      try { await lwebhook.sendFirst(out.uid); } catch (err) { console.error('❌ [/api/cal-webhook email]:', logsafe.safe(err.message)); }
    }
    if (out.movedUid) {
      try { await lwebhook.queueMoved(out.movedUid, out.dueAt); } catch (err) { console.error('❌ [/api/cal-webhook moved email]:', logsafe.safe(err.message)); }
    }
    // Fee flow 17 (7 Dec, point 15): the payment step first (a host cancel re-opens the booking, a move is counted), so a
    // slow Odoo can never use up the time it needs. Then Odoo.
    await lpayments.onCalWebhook(req.body); // an unpaid booking is flagged; a paid call we cancel can book again (never throws)
    try { await lodooleads.onWebhook(req.body); } catch (err) { console.error('❌ [/api/cal-webhook Odoo]:', logsafe.safe(err.message)); }
  });
});

// The delayed job calls this when something is due (second email, nudges, retries, the 10-minute check)
app.post('/api/jobs/run', async (req, res) => {
  if (!lscheduler.verifyQStash(req.rawBody || '', req.headers['upstash-signature'])) return res.status(401).json({ ok: false });
  try {
    const job = await lstore.get('job:' + (req.body && req.body.jobId));
    const result = await ltasks.runJob(job);
    return res.status(200).json({ ok: true, result });
  } catch (err) {
    console.error('❌ [/api/jobs/run]:', logsafe.safe(err.message));
    return res.status(500).json({ ok: false }); // the queue tries again
  }
});

// The signal job (Odoo Brief, part 6): Vercel Cron calls this with Authorization: Bearer {CRON_SECRET}
app.get('/api/cron/odoo-signals', async (req, res) => {
  if (!lscheduler.verifyCron(req)) return res.status(401).json({ ok: false });
  try {
    const out = await lodoosignals.run({ tests: false });
    return res.status(200).json({ ok: out.ok, result: out.result });
  } catch (err) {
    console.error('❌ [/api/cron/odoo-signals]:', logsafe.safe(err.message));
    return res.status(500).json({ ok: false });
  }
});

// "Odoo 12", daily at 8 am IST (vercel.json): every Warm-Chain lead keeps a next step. Does nothing while ODOO_V2 is off.
app.get('/api/cron/odoo-daily', async (req, res) => {
  if (!lscheduler.verifyCron(req)) return res.status(401).json({ ok: false });
  // Fee flow 17 (6 Dec): each step has its own try, so one that throws never skips the others (the invoice check first)
  const invoices = await require('./lib/odooinvoice').sweep().catch(err => { console.error('⚠️ [Invoice check]:', logsafe.safe(err.message)); return 'failed'; });
  // Fee flow 06: missed calls marked "No-show" in Odoo can book once more with their payment
  const noShows = await lpayments.checkNoShows().catch(err => { console.error('⚠️ [No-show check]:', logsafe.safe(err.message)); return 'failed'; });
  let out = { ok: false, result: 'failed' };
  try { out = await lodoosignals.dailySafetyNet({ tests: false }); } catch (err) { console.error('❌ [/api/cron/odoo-daily]:', logsafe.safe(err.message)); }
  return res.status(200).json({ ok: out.ok, result: out.result, noShows, invoices });
});

// Used only if the scheduler is switched to Vercel Cron (SCHEDULER=cron): runs whatever is due
app.get('/api/jobs/tick', async (req, res) => {
  if (!lscheduler.verifyCron(req)) return res.status(401).json({ ok: false });
  const ran = [];
  try {
    const due = await lstore.zdueBefore('jobs', Date.now());
    for (const id of due) {
      await lstore.zrem('jobs', id);
      ran.push(await ltasks.runJob(await lstore.get('job:' + id)));
    }
    return res.status(200).json({ ok: true, ran });
  } catch (err) {
    console.error('❌ [/api/jobs/tick]:', logsafe.safe(err.message));
    return res.status(500).json({ ok: false });
  }
});

// Dynamic available slots endpoint (Supports date=YYYY-MM-DD or month=YYYY-MM)
app.get('/api/available-slots', async (req, res) => {
  const dateStr = req.query.date;
  const monthStr = req.query.month; // e.g. "2026-08"
  const userTimeZone = req.query.timeZone || 'Asia/Kolkata';
  // A bad time zone (a bot, or a broken link) is the caller's mistake, not Cal.com failing: refuse it, and no alert
  if (!isValidTimeZone(userTimeZone)) return res.status(400).json({ ok: false, error: 'bad-timezone' });
  if (monthStr && !/^\d{4}-(0[1-9]|1[0-2])$/.test(monthStr)) return res.status(400).json({ ok: false, error: 'bad-month' });
  if (dateStr && !/^\d{4}-\d{2}-\d{2}$/.test(dateStr)) return res.status(400).json({ ok: false, error: 'bad-date' });

  const config = getLatestConfig();
  const calApiKey = config.CAL_API_KEY || process.env.CAL_API_KEY || '';
  let slotsFailed = !calApiKey; // no key means nobody can book either

  if (calApiKey && monthStr) {
    try {
      const parts = monthStr.split('-');
      const year = parseInt(parts[0], 10);
      const month = parseInt(parts[1], 10); // 1-indexed
      const lastDay = new Date(year, month, 0).getDate();
      const startTime = `${monthStr}-01T00:00:00.000Z`;
      const endTime = `${monthStr}-${String(lastDay).padStart(2, '0')}T23:59:59.000Z`;

      const calRes = await lcal.fetchSlots(startTime, endTime, { timeZone: userTimeZone, apiKey: calApiKey }); // Fee flow 17 point 9

      if (!calRes.ok) slotsFailed = true;
      if (calRes.ok) {
        const data = { data: { slots: calRes.slots } };
        const slotsByDate = {};
        const startsByDate = {}; // the exact moment of each time, same order: the form hides times that have gone
        const availableDates = [];

        if (data && data.data && data.data.slots) {
          for (const dateKey in data.data.slots) {
            const list = data.data.slots[dateKey];
            if (Array.isArray(list) && list.length > 0) {
              const formattedTimes = [];
              const starts = [];
              list.forEach(slot => {
                const dt = new Date(slot.time || slot.startTime);
                const timeFormatted = dt.toLocaleTimeString('en-US', {
                  hour: '2-digit',
                  minute: '2-digit',
                  timeZone: userTimeZone
                });
                if (!formattedTimes.includes(timeFormatted)) { formattedTimes.push(timeFormatted); starts.push(dt.toISOString()); }
              });
              if (formattedTimes.length > 0) {
                slotsByDate[dateKey] = formattedTimes;
                startsByDate[dateKey] = starts;
                availableDates.push(dateKey);
              }
            }
          }
        }
        // Cal.com's booking notice (minutes; null if not known): a time earlier than now + notice can't be booked
        const noticeMinutes = await lcal.noticeMinutes({ maxWaitMs: 1000 }).catch(() => null);
        return res.json({ month: monthStr, slotsByDate, startsByDate, availableDates, noticeMinutes, serverNow: Date.now() });
      }
    } catch (err) {
      console.warn('Cal API month slots error:', logsafe.safe(err.message));
      slotsFailed = true;
    }
  }

  if (calApiKey && dateStr) {
    try {
      const startTime = `${dateStr}T00:00:00.000Z`;
      const endTime = `${dateStr}T23:59:59.000Z`;
      const calRes = await lcal.fetchSlots(startTime, endTime, { timeZone: userTimeZone, apiKey: calApiKey }); // Fee flow 17 point 9
      if (!calRes.ok) slotsFailed = true;
      if (calRes.ok) {
        const data = { data: { slots: calRes.slots } };
        const slotsList = [];
        if (data && data.data && data.data.slots) {
          for (const k in data.data.slots) {
            data.data.slots[k].forEach(slot => {
              const dt = new Date(slot.time || slot.startTime);
              const timeFormatted = dt.toLocaleTimeString('en-US', {
                hour: '2-digit',
                minute: '2-digit',
                timeZone: userTimeZone
              });
              if (!slotsList.includes(timeFormatted)) slotsList.push(timeFormatted);
            });
          }
        }
        return res.json({ date: dateStr, slots: slotsList });
      }
    } catch (err) {
      console.warn('Cal API slot fetch error:', logsafe.safe(err.message));
      slotsFailed = true;
    }
  }

  // Cal.com failed (or no key): say so, so the form shows "We couldn't load open times" with "Try again",
  // never "No open times" (which also sent Shubhang a false "No times shown" email)
  if (slotsFailed) res.status(503).json({ ok: false, error: 'slots-unavailable' });
  else res.json({ date: dateStr, slots: [], slotsByDate: {}, availableDates: [] });
  if (slotsFailed) {
    // Open times failing to load means nobody can book: also by the backup alert path, at most one every 30 minutes
    lafter.after(() => lalerts.rateLimited('slots-fail', 30 * 60, 'Open times are not loading',
      'The open times failed to load from Cal.com, so nobody can book right now. Please check the Cal.com key and the event.', { backup: true }));
  }
});

// Cal.com refused because the email can't take mail (Notion "Check your email shows only for Cal.com's real email
// refusal", 26 Nov). Its exact wording isn't public, so: the reason names the email AND a delivery problem, and is not one
// of Cal.com's other refusals that also mention the email (the 1-booking limit, "at least one contact method").
// Anything else gets the normal "pick a time again"; the alert always carries Cal.com's own reason.
function isEmailRefusal(reason) {
  const r = String(reason || '');
  if (!/e-?mail/i.test(r)) return false;
  if (/active bookings|booker_limit|contact method|already/i.test(r)) return false;
  return /deliver|receiv|domain|invalid|not valid|valid e-?mail|does ?n[o']t exist|not exist|\bmx\b|bounce|undeliverable/i.test(r);
}

// Turns a wall-clock date and time in a named time zone into the real moment (UTC).
// The picker shows times in the visitor's zone, so the booking has to be made in that same zone.
function isValidTimeZone(tz) {
  if (!tz || typeof tz !== 'string') return false;
  try { new Intl.DateTimeFormat('en-US', { timeZone: tz }); return true; } catch (e) { return false; }
}

function zonedTimeToUtc(dateStr, hours, minutes, tz) {
  const [y, m, d] = dateStr.split('-').map(Number);
  const wallAsUtc = Date.UTC(y, m - 1, d, hours, minutes, 0);
  const offsetAt = (ms) => {
    const parts = new Intl.DateTimeFormat('en-US', {
      timeZone: tz, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit', second: '2-digit'
    }).formatToParts(new Date(ms)).reduce((o, p) => { o[p.type] = p.value; return o; }, {});
    const asUtc = Date.UTC(+parts.year, +parts.month - 1, +parts.day, +parts.hour, +parts.minute, +parts.second);
    return asUtc - ms;
  };
  let guess = wallAsUtc - offsetAt(wallAsUtc);
  guess = wallAsUtc - offsetAt(guess);
  return new Date(guess);
}

// +91 98765 43210 for an Indian number, an international number as the form sent it
function formatNotesPhone(raw) {
  const v = String(raw || '').trim();
  const digits = v.replace(/\D/g, '');
  if (!v.startsWith('+') && digits.length === 10) return `+91 ${digits.slice(0, 5)} ${digits.slice(5)}`;
  return v;
}

// API Route: Submit Lead Intake & Dispatch Email
// Backend and Tracking Brief: checks (7.1, 7.2), Schedule and QualifiedBooking from the server (5.3, 5.5),
// the source data on the booking (6), the test flag (7.3) and the alerts (7.4). Reply first, then the rest (part 4).
const BOOKING_ERROR = 'The booking could not be made. Please pick a time again.';

// ---------------------------------------------------------------------------
// The ₹299 application fee (Fee flow 05 to 07). The server alone decides that someone paid.
// ---------------------------------------------------------------------------

// Step 1's "Pay ₹299 and pick a time": a Razorpay order (or straight to step 2 for an unused payment)
app.post('/api/pay/order', async (req, res) => {
  if (!lleads.originAllowed(req)) return res.status(403).json({ ok: false, code: 'origin' });
  const body = req.body || {};
  const orderAt = Date.now();
  let out;
  try {
    out = await lpayments.createOrder(body, req);
  } catch (err) {
    console.error('❌ [/api/pay/order]:', logsafe.safe(err.message));
    out = { status: 503, body: { ok: false, code: 'unavailable' } };
  }
  res.status(out.status).json(out.body);
  // The page doesn't wait for /api/lead, and leaving for Razorpay can kill it: the lead is saved here if it isn't yet,
  // whatever the answer was. A follow_code's details are already saved.
  if (out.status !== 400 && !body.follow_code) lafter.after(async () => afterLead(await lleads.saveLead(body, req, orderAt)));
});

// Checkout said it went through: check the signature and ask Razorpay
app.post('/api/pay/verify', async (req, res) => {
  if (!lleads.originAllowed(req)) return res.status(403).json({ ok: false, code: 'origin' });
  try {
    const out = await lpayments.verify(req.body || {});
    res.status(out.status).json(out.body);
  } catch (err) {
    console.error('❌ [/api/pay/verify]:', logsafe.safe(err.message));
    res.status(200).json({ ok: true, status: 'pending' }); // the page keeps asking /api/pay/status
  }
});

// Checkout said it failed, or it was closed (PaymentFailed's number comes from here)
app.post('/api/pay/failed', async (req, res) => {
  if (!lleads.originAllowed(req)) return res.status(403).json({ ok: false });
  try {
    const out = await lpayments.reportFailure(req.body || {});
    res.status(out.status).json(out.body);
  } catch (err) {
    console.error('❌ [/api/pay/failed]:', logsafe.safe(err.message));
    res.status(200).json({ ok: false });
  }
});

// created | pending | paid | failed | refunded | none, and whether the payment has booked
app.get('/api/pay/status', async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  try {
    res.json(await lpayments.status(req.query || {}));
  } catch (err) {
    console.error('❌ [/api/pay/status]:', logsafe.safe(err.message));
    res.status(503).json({ ok: false });
  }
});

// Razorpay's redirect mode (Facebook/Instagram's in-app browser): a cross-site form POST, so no Origin check
app.post('/api/pay/callback', async (req, res) => {
  let to = lcfg.siteUrl() + '/';
  try { to = await lpayments.callback(req.body || {}); } catch (err) { console.error('❌ [/api/pay/callback]:', logsafe.safe(err.message)); }
  res.redirect(302, to);
});

// The "Pick your time" link (/?p=code): only the first name goes back
app.post('/api/pay/resume', async (req, res) => {
  if (!lleads.originAllowed(req)) return res.status(403).json({ ok: false });
  try {
    const r = await lpayments.lookupPayCode(req.body && req.body.code);
    // Fee flow 05 (6 Dec, point 4): a link that no longer works says why ('booked' | 'cancelled' | 'past' | 'refunded' | 'invalid')
    if (!r || r.error) return res.json({ ok: false, reason: (r && r.error) || 'invalid' });
    res.json(Object.assign({ ok: true, firstName: r.firstName }, r.step ? { step: r.step, detailsCode: r.detailsCode } : {}));
  } catch (err) {
    // Fee flow 17 (6 Dec): our own error is never "this link has expired": the page says try again (the link is kept)
    console.error('⚠️ [/api/pay/resume]:', logsafe.safe(err.message));
    res.status(503).json({ ok: false, reason: 'error' });
  }
});

// "Complete your details" (/?d=code, Fee flow 05 point 5): the first name and whether step 3 is done; nothing else
app.post('/api/details/resume', async (req, res) => {
  if (!lleads.originAllowed(req)) return res.status(403).json({ ok: false });
  try {
    const r = await lpayments.lookupDetailsCode(req.body && req.body.code);
    // Point 10 (6 Dec): the slot and the reschedule link only while the call is on; point 4: otherwise why (state)
    res.json(r ? Object.assign({ ok: true, firstName: r.firstName, done: r.done, active: r.active, state: r.state }, r.active ? (r.slot || {}) : {}, r.state === 'released' ? { pickLink: await lpayments.freshPickLink(r.id) } : {}) : { ok: false, state: 'invalid' });
  } catch (err) {
    console.error('⚠️ [/api/details/resume]:', logsafe.safe(err.message));
    res.status(503).json({ ok: false, state: 'error' }); // Fee flow 17: "try again", never "expired"
  }
});

// Step 3 couldn't be saved twice (Fee flow 05, 5 Dec): Shubhang gets the details and the typed answers
app.post('/api/step3-failed', async (req, res) => {
  if (!lleads.originAllowed(req)) return res.status(403).json({ ok: false });
  try { res.json({ ok: true, result: await lpayments.step3Failed(req.body || {}, req) }); } catch (err) { res.json({ ok: false }); }
});

// An unpaid follow-up's link (/?u=code), or the visit id this browser kept: this reply has the first name and
// the visit to pay for, never by email or number. The saved email and number go to the page only with the order
// (/api/pay/order), for Razorpay's window.
app.post('/api/pay/followup', async (req, res) => {
  if (!lleads.originAllowed(req)) return res.status(403).json({ ok: false });
  const b = req.body || {};
  try {
    if (!b.code) { // a light limit; high, because many buyers on a mobile network share one address
      const ip = lmeta.clientIp(req);
      if (ip && await lstore.incr('savedlead-ip:' + ip, 10 * 60).catch(() => 1) > 200) return res.status(429).json({ ok: false, code: 'too-many' });
    }
    const f = b.code ? await require('./lib/unpaid').lookup(b.code) : await lpayments.unpaidLead(b.lead_event_id);
    res.json(f ? { ok: true, firstName: f.firstName, lead_event_id: f.id } : { ok: false });
  } catch (err) {
    res.json({ ok: false });
  }
});

// Step 3: company details, after the booking (skipping it keeps the booking)
app.post('/api/company-details', async (req, res) => {
  if (!lleads.originAllowed(req)) return res.status(403).json({ ok: false, code: 'origin' });
  try {
    const out = await lpayments.saveCompany(req.body || {}, req);
    res.status(out.status).json(out.body);
  } catch (err) {
    console.error('❌ [/api/company-details]:', logsafe.safe(err.message));
    res.status(503).json({ ok: false, code: 'store' });
  }
});

// Step 3 half filled: the answers so far, saved as the person goes (the pop-up and the thank-you page)
app.post('/api/company-partial', async (req, res) => {
  if (!lleads.originAllowed(req)) return res.status(403).json({ ok: false, code: 'origin' });
  try {
    const out = await lpayments.savePartial(req.body || {}, req);
    res.status(out.status).json(out.body);
  } catch (err) {
    console.error('❌ [/api/company-partial]:', logsafe.safe(err.message));
    res.status(503).json({ ok: false, code: 'store' });
  }
});

// The WhatsApp inbox sends back what they answered there. A server, not a browser: signed with SITE_SHARED_SECRET over
// the raw body (x-sahajta-signature), so no Origin check
app.post('/api/whatsapp-answers', async (req, res) => {
  const secret = process.env.SITE_SHARED_SECRET;
  if (!secret) return res.status(503).json({ ok: false, error: 'SITE_SHARED_SECRET is not set' });
  if (!lwebhook.verifySignature(req.rawBody || '', req.headers['x-sahajta-signature'], secret)) return res.status(401).json({ ok: false });
  try {
    res.json(await lpayments.saveWhatsapp(req.body || {}));
  } catch (err) {
    console.error('❌ [/api/whatsapp-answers]:', logsafe.safe(err.message));
    res.status(503).json({ ok: false, code: 'store' }); // the inbox sends it again
  }
});

// STOP, or any reply, on WhatsApp: that person's follow-up emails and WhatsApp messages stop (signed like the route above)
app.post('/api/follow-ups/stop', async (req, res) => {
  const secret = process.env.SITE_SHARED_SECRET;
  if (!secret) return res.status(503).json({ ok: false, error: 'SITE_SHARED_SECRET is not set' });
  if (!lwebhook.verifySignature(req.rawBody || '', req.headers['x-sahajta-signature'], secret)) return res.status(401).json({ ok: false });
  try {
    res.json(await require('./lib/followups').stop(req.body || {}));
  } catch (err) {
    console.error('❌ [/api/follow-ups/stop]:', logsafe.safe(err.message));
    res.status(503).json({ ok: false, code: 'try-again' });
  }
});

// They wrote on WhatsApp (signed like the route above): stops nothing, only makes Shubhang's "Reply to them" reminder.
// Its own route: a site without it answers 404, and never takes it for a STOP
app.post('/api/follow-ups/wrote', async (req, res) => {
  const secret = process.env.SITE_SHARED_SECRET;
  if (!secret) return res.status(503).json({ ok: false, error: 'SITE_SHARED_SECRET is not set' });
  if (!lwebhook.verifySignature(req.rawBody || '', req.headers['x-sahajta-signature'], secret)) return res.status(401).json({ ok: false });
  try {
    res.json(await require('./lib/followups').wrote(req.body || {}));
  } catch (err) {
    console.error('❌ [/api/follow-ups/wrote]:', logsafe.safe(err.message));
    res.status(503).json({ ok: false, code: 'try-again' });
  }
});

// Shubhang reads and changes the Odoo reminders in Claude (from the WhatsApp inbox, signed like the route above)
app.post('/api/reminders', async (req, res) => {
  const secret = process.env.SITE_SHARED_SECRET;
  if (!secret) return res.status(503).json({ ok: false, error: 'SITE_SHARED_SECRET is not set' });
  if (!lwebhook.verifySignature(req.rawBody || '', req.headers['x-sahajta-signature'], secret)) return res.status(401).json({ ok: false });
  try {
    const out = await require('./lib/reminders').update(req.body || {});
    res.status(out.status).json(out.body);
  } catch (err) {
    console.error('❌ [/api/reminders]:', logsafe.safe(err.message));
    res.status(503).json({ ok: false, code: 'try-again' });
  }
});

// Shubhang moves a call (from the WhatsApp inbox, signed like the route above): the call is taken off his calendar and the
// answer has the link to pick a new time with the same payment
app.post('/api/bookings/release', async (req, res) => {
  const secret = process.env.SITE_SHARED_SECRET;
  if (!secret) return res.status(503).json({ ok: false, error: 'SITE_SHARED_SECRET is not set' });
  if (!lwebhook.verifySignature(req.rawBody || '', req.headers['x-sahajta-signature'], secret)) return res.status(401).json({ ok: false });
  const out = await lpayments.releaseCall(req.body || {});
  res.status(out.status).json(out.body);
});

// Razorpay's webhook (Fee flow 07): payment.captured, payment.failed, order.paid, refund.processed
app.post('/api/razorpay-webhook', async (req, res) => {
  const out = await lpayments.webhook(req.rawBody || '', req.headers, req.body).catch(err => {
    console.error('❌ [/api/razorpay-webhook]:', logsafe.safe(err.message));
    return { status: 500, result: 'error' };
  });
  res.status(out.status).json({ ok: out.status === 200, result: out.result });
});

// The email check before the open times show (lib/emailcheck.js). It never blocks on its own failure: any error
// answers ok, so the page goes on as before.
app.post('/api/check-email', async (req, res) => {
  if (!lleads.originAllowed(req)) return res.status(403).json({ ok: true, reason: 'unsure', suggestion: '' });
  try {
    return res.status(200).json(await lemailcheck.check(String((req.body && req.body.email) || '').slice(0, 200)));
  } catch (err) {
    console.warn('⚠️ [/api/check-email]:', logsafe.safe(err.message));
    return res.status(200).json({ ok: true, reason: 'unsure', suggestion: '' });
  }
});

app.post('/api/submit-lead', async (req, res) => {
  if (!lleads.originAllowed(req)) return res.status(403).json({ success: false, ok: false, code: 'origin' });
  const config = getLatestConfig();
  const fail = (status, code, msg) => res.status(status).json({ success: false, ok: false, code, error: msg || BOOKING_ERROR });

  // A booking from a nudge's link: the browser sends only resume_code and the time. The details come from the store.
  // (Fee flow 06 point 8: only with an unused payment, checked below.)
  const resumeCode = typeof req.body.resume_code === 'string' ? req.body.resume_code : '';
  let nudgeRec = null;
  if (resumeCode) {
    const expired = () => fail(400, 'invalid', 'This link has expired. Please start again.');
    if (!/^[A-Za-z0-9_-]{16,64}$/.test(resumeCode)) return expired();
    const n = await lstore.get('nudge:' + resumeCode);
    if (!n) return expired();
    if (n.used) {
      // A retry with the same code for the same time gets that booking back
      const b = n.bookingResult;
      if (b && b.slotDate === req.body.slotDate && b.slotTime === req.body.slotTime) {
        return res.status(200).json({ success: true, ok: true, test: !!b.test, whatsappNumber: config.WHATSAPP_NUMBER, rescheduleUrl: b.rescheduleUrl || null, lead: { name: n.lead.name } });
      }
      return expired();
    }
    if (Date.now() - n.createdAt > lcfg.resumeCodeTtlMs()) return expired();
    nudgeRec = n;
    req.body = Object.assign({}, req.body, {
      name: n.lead.name, company: n.lead.company, email: n.lead.email, whatsapp_number: n.lead.whatsapp_number,
      q1_situation: n.lead.q1_situation, q2_urgency: n.lead.q2_urgency,
      timezone: ltime.isValidTimeZone(req.body.timezone) ? req.body.timezone : n.lead.timezone
    });
  }

  // Fee flow 06 point 5: a booking needs a payment that is paid and not used yet, found by this visit's
  // lead_event_id (or the "Pick your time" link's code). The name, email and number come from the payment's record,
  // never from this request. Checked before anything else touches Cal.com.
  const payCode = typeof req.body.pay_code === 'string' ? req.body.pay_code : '';
  const paid = await lpayments.paidFor({ leadEventId: nudgeRec ? nudgeRec.leadEventId : req.body.lead_event_id, payCode }).catch(() => ({ error: 'not-paid' }));
  if (paid.error === 'used') {
    const b = paid.rec.booking || {};
    // A retry for the same time gets that booking back; any other time: one call per payment
    if (b.slotDate === req.body.slotDate && b.slotTime === req.body.slotTime) {
      return res.status(200).json({ success: true, ok: true, test: !!paid.rec.test, whatsappNumber: config.WHATSAPP_NUMBER, rescheduleUrl: b.rescheduleUrl || null, bookingCode: b.bookingCode || '', detailsCode: paid.rec.company ? '' : (paid.rec.detailsCode || ''), step3Done: !!paid.rec.company, newTime: lpayments.isNewTime(paid.rec), lead: { name: paid.rec.name } });
    }
    // Fee flow 05 (6 Dec, point 11): the booking's reply was lost and another time was picked. The asker owns this payment
    // (its visit id or its link's code): that booking (its own time) and its details code come back, so step 3 opens
    let own = null;
    if (lpayments.bookingState(paid.rec) === 'active' && !paid.rec.company && paid.rec.detailsCode) {
      const d = await lpayments.lookupDetailsCode(paid.rec.detailsCode).catch(() => null);
      // the booking's own time (from its start, in the payer's zone), also for one linked from Cal.com's webhook
      if (d && d.active && d.slot) own = Object.assign({}, d.slot, { detailsCode: paid.rec.detailsCode, test: !!paid.rec.test, name: paid.rec.name, newTime: lpayments.isNewTime(paid.rec) });
    }
    return res.status(409).json(Object.assign({ success: false, ok: false, code: 'already-booked', error: 'You already have a call booked. The details are in your email.', existing: null, whatsappNumber: config.WHATSAPP_NUMBER }, own ? { booking: own } : {}));
  }
  if (paid.error) return fail(402, 'not-paid', 'Please pay the application fee first.');
  const payId = paid.id;
  const payRec = paid.rec;
  const newTime = lpayments.isNewTime(payRec);
  req.body = Object.assign({}, req.body, {
    name: payRec.name, email: payRec.email, whatsapp_number: payRec.phone,
    // the pop-up has no questions any more; a nudge's link still carries the old visit's answers
    company: (nudgeRec && nudgeRec.lead.company) || '', q1_situation: (nudgeRec && nudgeRec.lead.q1_situation) || '', q2_urgency: (nudgeRec && nudgeRec.lead.q2_urgency) || '',
    timezone: ltime.isValidTimeZone(req.body.timezone) ? req.body.timezone : payRec.timezone
  });
  // Two tabs booking with one payment at once: one goes ahead. Released when the reply goes, unless the payment was used.
  if (!(await lpayments.claimBooking(payId).catch(() => true))) return fail(409, 'busy', BOOKING_ERROR);
  let payUsed = false;
  let detailsCode = '';
  let step3Done = false; // answered for an earlier booking of this payment: never asked again
  res.once('finish', () => { if (!payUsed) lpayments.releaseBooking(payId); });

  const {
    q1_situation, q2_urgency, name, company, email, whatsapp_number, bookedSlot, timezone, slotDate, slotTime
  } = req.body;
  const pickedTime = `${slotDate || '?'} ${slotTime || '?'}`;
  const detailsText = `Name: ${name}\nCompany: ${company}\nEmail: ${email}\nWhatsApp: ${whatsapp_number}\nTime they picked: ${pickedTime}`;

  // 7.1 and 7.2: the details were checked, and the bot checks run, when the order was made; a payment proves a person

  // 7.1 The time: in the future, and no more than 8 days ahead (Cal.com applies its own notice and window)
  const bookingZone = ltime.isValidTimeZone(timezone) ? timezone : 'Asia/Kolkata';
  const timeMatch = String(slotTime || '').match(/(\d+):(\d+)\s*(AM|PM)/i);
  let startDt = null;
  if (timeMatch && /^\d{4}-\d{2}-\d{2}$/.test(String(slotDate || ''))) {
    let hours = parseInt(timeMatch[1], 10);
    const minutes = parseInt(timeMatch[2], 10);
    const ampm = timeMatch[3].toUpperCase();
    if (ampm === 'PM' && hours < 12) hours += 12;
    if (ampm === 'AM' && hours === 12) hours = 0;
    startDt = ltime.zonedTimeToUtc(slotDate, hours, minutes, bookingZone);
  }
  if (!startDt || startDt.getTime() <= Date.now() || startDt.getTime() > Date.now() + 8 * 86400000) {
    return fail(400, 'invalid', 'That time is no longer available. Please pick a time again.');
  }

  const calApiKey = config.CAL_API_KEY || process.env.CAL_API_KEY || '';
  const test = lcfg.isTest(email);
  const scheduleId = /^[0-9a-f-]{36}$/i.test(String(req.body.schedule_event_id || '')) ? req.body.schedule_event_id : crypto.randomUUID();
  const leadEventId = nudgeRec ? nudgeRec.leadEventId : (payCode ? payId : String(req.body.lead_event_id || ''));
  const savedLead = (nudgeRec && nudgeRec.lead) || {};
  // From a nudge's link, each saved ad detail this visit lacks is reused, one by one; this visit's own details win
  // (the same merge as the booking metadata, lib/bookingmeta.js)
  // Fee flow 08 point 3: a booking with a payment uses the paying visit's ad source (paid in Instagram's browser, booked
  // the next day from the email in Chrome): the pay record's keys win, this request only fills what it lacks
  const payAd = (paid && paid.rec) || {};
  const attrib = Object.assign({}, lleads.cleanAttrib(savedLead.sv_attrib), lleads.cleanAttrib(req.body.sv_attrib), payAd.attrib ? lleads.cleanAttrib(payAd.attrib) : {});
  const fbp = payAd.fbp || req.body.fbp || lleads.cookieFrom(req, '_fbp') || savedLead.fbp || '';
  const fbc = lmeta.buildFbc(payAd.fbc || req.body.fbc || lleads.cookieFrom(req, '_fbc') || savedLead.fbc || '', attrib);
  const pageUrl = String(payAd.pageUrl || req.body.page_url || '').slice(0, 500);

  let calAccepted = false;
  let rescheduleUrl = null;
  // The booking code for Pranamya's WhatsApp flow (Cal.com metadata booking_code + "Ref …" in the confirm message)
  let bookingCode = lbookingcode.newCode();
  let bookingUid = null;
  let googleMeetUrl = null;
  let timedOut = false;

  // No Cal.com key means nothing can be booked: never let that look like a booking (Backend Brief, part 4)
  if (!calApiKey) {
    console.error('⚠️ [Cal.com booking error]: CAL_API_KEY is not set');
    lafter.after(() => lalerts.send('A booking could not be made',
      `The Cal.com key is missing on this server, so no booking can be made. Please reach out to this person.\n\n${detailsText}`,
      `refused:${String(email).toLowerCase()}:${pickedTime}`, { backup: false }));
    return fail(503, 'booking');
  }

  // No email domain check here: after paying the email can't be changed on the page (Cal.com's own refusal is alerted below)

  let calRefusal = '';
  // They already have an upcoming call: no new booking, no email, no reminders; they see their call instead.
  // dup: { uid, start, by: 'email' | 'phone' } or null when only Cal.com knows (its own 1-booking limit)
  const alreadyBooked = async (dup) => {
    let when = '';
    if (dup && dup.start) {
      const d = ltime.describe(new Date(dup.start), bookingZone);
      when = `${d.dayShort} at ${d.time} ${d.zone}`;
    }
    // Never the time or the reschedule link on the page (Shubhang's review, 27 Nov): anyone can type someone's email,
    // and the link moves or cancels the call. The booker has both in their booking email.
    console.log(`📅 [Booking]: already has an upcoming call (matched by ${dup ? dup.by : 'Cal.com limit'}), no new booking`);
    if (leadEventId) { try { await lleads.markBooked(leadEventId, email); } catch (e) { /* only stops nudges */ } }
    if (nudgeRec) await lstore.update('nudge:' + resumeCode, { booked: true }).catch(() => {});
    lafter.after(() => lalerts.send('Tried to book again',
      `${name || 'Someone'} tried to book another call but already has one${when ? ` on ${when}` : ''} (${!dup || dup.limit ? 'Cal.com’s 1-booking limit' : 'same ' + dup.by}). No new booking was made.\n\n${detailsText}`,
      `dup:${String(email).toLowerCase()}:${pickedTime}`, { backup: false }));
    return res.status(409).json({
      success: false, ok: false, code: 'already-booked',
      error: dup && dup.by === 'email' ? 'You already have a call booked. The details are in your email.' : 'You already have a call booked with us.',
      existing: null,
      whatsappNumber: config.WHATSAPP_NUMBER
    });
  };
  {
    // One look at Cal.com before booking (Shubhang's review, 27 Nov: it was up to 3 lookups one after another), at most 4 s:
    // - a retry after a timeout, same email and same time, must not book twice: reply with the booking that exists;
    // - one upcoming call per person (Notion, 27 Nov): the same email or the same WhatsApp number already has an
    //   upcoming call -> no new booking, no email, no reminders.
    // The email and phone searches answer on their own (a failed phone search keeps the email result). If Cal.com
    // can't be checked in time, they book as normal: this check never blocks on its own failure.
    let existing = null;
    let check = null;
    await ltestbookings.cancelEarlier(leadEventId, email);
    try { check = await lcal.bookingCheck(email, whatsapp_number, startDt.getTime(), { maxWaitMs: 4000 }); } catch (e) { /* book as normal */ }
    if (check && check.errors.length) console.warn('⚠️ [Upcoming call check]:', logsafe.safe(check.errors.join('; ')));
    if (check) existing = check.existing;
    if (!existing && check && check.dup) return alreadyBooked(check.dup);

    if (existing) {
      calAccepted = true;
      bookingUid = existing.uid;
      // A retry: the booking that exists keeps its own code (none on an older booking: no "Ref" line)
      bookingCode = lbookingcode.isCode(existing.bookingCode) ? existing.bookingCode : '';
      rescheduleUrl = bookingUid ? `https://cal.com/reschedule/${encodeURIComponent(bookingUid)}` : null;
    } else {
      try {
        // Booking notes: four labelled lines, so Cal.com's invite shows them clearly. A test starts with "TEST BOOKING".
        // Fee flow 10: the notes carry the WhatsApp number only (the company and the rest come after the booking, step 3,
        // into Odoo; the paid flag is in the hidden metadata)
        const notes = [
          ...(test ? ['TEST BOOKING'] : []),
          `WhatsApp: ${formatNotesPhone(whatsapp_number)}`
        ].join('\n');

        const calRes = await fetch('https://api.cal.com/v2/bookings', {
          method: 'POST',
          headers: {
            'Authorization': `Bearer ${calApiKey}`,
            'Content-Type': 'application/json',
            // Fee flow 17 (7 Dec, point 9): pinned like the other Cal.com calls (2024-08-13: attendee + bookingFieldsResponses)
            'cal-api-version': '2024-08-13',
            'User-Agent': 'Sahajta-AI-Server/1.0 (Node.js)'
          },
          signal: AbortSignal.timeout(8000),
          body: JSON.stringify({
            start: startDt.toISOString(),
            eventTypeId: lcfg.eventTypeId(),
            attendee: { name, email, timeZone: bookingZone, language: 'en' },
            // Hidden: the source data and flags (never in the notes, which the lead sees)
            metadata: lbookingmeta.buildBookingMetadata({ body: req.body, req, nudgeRec, test, leadEventId, scheduleId, bookingCode, paid: true, payRec: paid && paid.rec }),
            bookingFieldsResponses: { notes }
          })
        });

        if (calRes.ok) {
          calAccepted = true;
          const calData = await calRes.json().catch(() => ({}));
          googleMeetUrl = [calData.data?.meetingUrl, calData.data?.videoCallUrl, calData.data?.location].find(u => /^https?:\/\//.test(String(u || ""))) || null;
          bookingUid = calData.data?.uid || null;
          rescheduleUrl = bookingUid ? `https://cal.com/reschedule/${encodeURIComponent(bookingUid)}` : null;
          console.log(`✅ [Cal.com booking]: created, uid ${logsafe.maskCode(bookingUid)}`);
        } else {
          // Cal.com's own reason, for the log (masked) and the alert
          const errText = await calRes.text().catch(() => '');
          let reason = '';
          try {
            const j = JSON.parse(errText);
            const e = j && j.error;
            reason = (typeof e === 'string' ? e : e && (e.message || (e.details && JSON.stringify(e.details)))) || (j && j.message) || '';
          } catch (e) { reason = errText; }
          calRefusal = `status ${calRes.status}${reason ? ': ' + String(reason).replace(/\s+/g, ' ').slice(0, 300) : ''}`;
          console.warn('⚠️ [Cal.com booking refused]:', logsafe.safe(calRefusal));
        }
      } catch (calErr) {
        timedOut = calErr.name === 'TimeoutError';
        console.error('⚠️ [Cal.com booking error]:', timedOut ? 'timed out after 8 seconds' : logsafe.safe(calErr.message));
      }
    }

    // A booking that Cal.com refused or that timed out is a failed booking: tell the page, send nothing, create nothing.
    // One alert per person (per email and time picked), never merged.
    if (!calAccepted) {
      // Refused by Cal.com's own "1 upcoming booking per person" limit (its reason names the email, so it is
      // checked before the email refusal): they see their call, never "check your email"
      if (!timedOut && /booker_limit|active bookings|maximum number of (active )?bookings/i.test(calRefusal)) {
        return alreadyBooked({ by: 'email', limit: true }); // Cal.com's limit is per email; no extra lookup (no details are shown)
      }
      // The time is no longer open (someone took it, or it is now inside Cal.com's booking notice): the page loads
      // fresh times and says "That time was just taken. Please pick another." Not a failure: no alert.
      if (!timedOut && calRefusal) {
        const open = await lcal.isSlotOpen(startDt.getTime(), 3000).catch(() => null); // at most 3 s
        if (open === false) {
          console.log('📅 [Booking]: the picked time is no longer open, asked to pick another');
          return res.status(409).json({ success: false, ok: false, code: 'taken', error: 'That time was just taken. Please pick another.' });
        }
      }
      // Refused because of the email (Cal.com's deliverability check): the page asks them to fix it, time kept
      // They have paid: the page keeps them on step 2 to try again, and Shubhang is told (Fee flow 06 edge cases)
      const emailRefused = !timedOut && isEmailRefusal(calRefusal);
      lafter.after(() => lalerts.send('A paid booking could not be made',
        `Cal.com ${timedOut ? 'did not answer in time' : 'refused'} a booking from someone who has PAID the fee.${calRefusal ? ` Cal.com said: ${calRefusal}.` : ''}` +
        (emailRefused ? ' Cal.com refused their email: please WhatsApp them to get a working email and book them by hand.' : ' They can try again; if they don’t, WhatsApp them.') +
        `\n\n${detailsText}`,
        `refused:${String(email).toLowerCase()}:${pickedTime}`, { backup: false }));
      return fail(502, 'booking');
    }
  }

  // The payment is used by this booking (a retry for the same time gets it back; any other booking needs a new payment)
  try {
    const usedRec = await lpayments.useForBooking(payId, { uid: bookingUid, slotDate, slotTime, rescheduleUrl, bookingCode, start: startDt.toISOString() });
    detailsCode = (usedRec && usedRec.detailsCode) || '';
    step3Done = !!(usedRec && usedRec.company);
    payUsed = true;
  } catch (useErr) {
    console.error('⚠️ [Payment not marked used]:', logsafe.safe(useErr.message));
    lafter.after(() => lalerts.send('A payment was not marked as used',
      `A paid booking was made, but its payment could not be marked as used, so it could book a second call. Please check.\n\n${detailsText}`,
      'payuse:' + payId, { backup: false }));
  }

  // Nobody who booked gets a "Didn't book" email or a nudge; a used code stays used
  try {
    if (nudgeRec) {
      await lstore.update('nudge:' + resumeCode, {
        used: true, booked: true,
        bookingResult: { slotDate, slotTime, rescheduleUrl, test }
      });
    }
    await lleads.markBooked(leadEventId, email);
  } catch (markErr) {
    console.error('⚠️ [Mark booked error]:', logsafe.safe(markErr.message));
  }

  // Reply first. Everything else (the CRM, Meta) happens after the reply. No team email: the lead details are in Odoo.
  res.status(200).json({
    success: true, ok: true, test,
    message: 'Lead captured successfully.',
    whatsappNumber: config.WHATSAPP_NUMBER,
    rescheduleUrl,
    bookingCode,
    detailsCode, // Fee flow 05 point 5: the "Complete your details" link on the thank-you page
    step3Done,
    newTime, // a moved call's new time: the page sends no second Schedule either
    lead: { name, company, email, bookedSlot: bookedSlot || 'Pending calendar confirmation' }
  });

  lafter.after(async () => {
    console.log('📥 [Lead captured]: booking made' + (test ? ' (test)' : ''));
    const tasks = [];

    // The CRM (Odoo) is handled by the Odoo Brief's code: the lead at /api/lead, the booking through the Cal.com webhook

    // Meta, from the server: Schedule with the browser's shared event ID (Fee flow 08: QualifiedBooking is gone)
    if (!newTime) tasks.push((async () => {
      const common = {
        req, person: { name, email, phone: whatsapp_number }, sourceUrl: pageUrl, fbp, fbc, test
      };
      await lmeta.send(Object.assign({ eventName: 'Schedule', eventId: scheduleId, customName: 'Clarity Call booked' }, common));
    })().catch(err => console.error('⚠️ [Meta send error]:', logsafe.safe(err.message))));

    await Promise.allSettled(tasks);
  });
});

// Start Server (local only; on Vercel, api/index.js imports the app instead)
if (require.main === module) {
  app.listen(PORT, () => {
    console.log(`🚀 Sahajta AI Enquiry-to-Site-Visit Engine running at http://localhost:${PORT}`);
    console.log(`  [✓] Landing Page: http://localhost:${PORT}/`);
  });
}

module.exports = app;
module.exports._isEmailRefusal = isEmailRefusal; // tests
