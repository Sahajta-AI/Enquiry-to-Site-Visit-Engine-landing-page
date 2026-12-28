// The follow-ups Shubhang sets from Claude (28 Dec): emails and WhatsApp messages to people who filled step 1 and did not
// pay ("unpaid"), or paid and did not pick a time ("unbooked"). The WhatsApp inbox keeps the plan and sends the WhatsApp
// messages; this site decides who gets what, when, and who gets no more.
// A track he never changed has no plan (null): lib/unpaid.js and payments.runRecovery run as before, with no WhatsApp.
// One queued job at a time per person and track. Each one reads the plan again, checks again that the person hasn't paid,
// booked, replied or said STOP, sends one message and queues the next.
const crypto = require('crypto');
const cfg = require('./config');
const store = require('./store');
const t = require('./time');
const gmail = require('./gmail');
const emails = require('./emails');
const alerts = require('./alerts');
const scheduler = require('./scheduler');
const logsafe = require('./logsafe');

const INBOX_URL = 'https://sahajta-whatsapp-inbox.vercel.app/api/follow-ups';
const MIN = 60 * 1000;
const DAY = 86400;
const KEEP = 40 * DAY;                 // a sequence can last 30 days, plus nights and retries
const LONGEST_WAIT = 6 * DAY * 1000;   // a queued job lives 8 days: a longer wait is cut in parts
const RETRY_MINUTES = [2, 10, 30, 120];
const SEQ = { unpaid: 'unpaidseq:', unbooked: 'unbookedseq:' };
const LABEL = { unpaid: 'Book your call', unbooked: 'Pick your time' };
const unpaid = () => require('./unpaid');
const payments = () => require('./payments');
const normPhone = (p) => require('./cal').normPhone(p);
const firstName = (name) => String(name || '').trim().split(/\s+/)[0];

// ---------- the plan ----------
const hhmm = (v) => { const m = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(String(v)); return m ? +m[1] * 60 + +m[2] : null; };
const said = (v) => typeof v === 'string' && !!v.trim();

// What we can use of a track, in the order it goes out; null: it isn't one
function cleanTrack(raw) {
  const from = hhmm(raw.sendFrom), to = hhmm(raw.sendTo);
  if (!Array.isArray(raw.steps) || from === null || to === null) return null;
  const ids = new Set();
  const steps = raw.steps.filter(s => s && /^[a-z0-9_-]{1,30}$/.test(s.id) && !ids.has(s.id) && ids.add(s.id)
    && Number.isInteger(s.afterMinutes) && s.afterMinutes >= 1 && s.afterMinutes <= 43200
    && (s.channel === 'email' ? said(s.subject) && said(s.text) : s.channel === 'whatsapp' && said(s.template))).slice(0, 12)
    .map(s => Object.assign({ id: s.id, on: s.on === true, anyHour: s.anyHour === true, channel: s.channel, afterMinutes: s.afterMinutes }, s.channel === 'email' ? { subject: s.subject, text: s.text } : {}))
    .sort((a, b) => a.afterMinutes - b.afterMinutes);
  return { on: raw.on === true, from, to, gap: Math.max(0, Number(raw.minGapMinutes) || 0), stopOnReply: raw.stopOnReply !== false, steps, dropped: raw.steps.length - steps.length };
}

async function ask(body) {
  const raw = JSON.stringify(body);
  try {
    const res = await fetch(INBOX_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-sahajta-signature': crypto.createHmac('sha256', process.env.SITE_SHARED_SECRET).update(raw).digest('hex') },
      body: raw,
      signal: AbortSignal.timeout(8000)
    });
    return { status: res.status, body: (await res.json().catch(() => null)) || {} };
  } catch (err) { return { status: 0, body: {}, error: err.message }; }
}

// now: each track as the inbox last said (null = never changed: the built-in emails). last: the last one that was set,
// for people already on it. No answer (a 503 too): what it said before.
async function getPlan() {
  if (!process.env.SITE_SHARED_SECRET) return { now: {}, last: {} };
  const kept = (await store.get('followplan')) || { now: {}, last: {} };
  const r = await ask({ action: 'plan' });
  if (r.status !== 200 || r.body.ok !== true || r.body.plan === undefined) return kept;
  const next = { now: {}, last: {} };
  let bad = false;
  for (const track of Object.keys(SEQ)) {
    const raw = r.body.plan && r.body.plan[track];
    const tr = raw ? cleanTrack(raw) : null;
    if (raw && (!tr || tr.dropped)) bad = true;
    next.now[track] = raw ? tr || kept.now[track] || null : null;
    next.last[track] = next.now[track] || kept.last[track] || null;
  }
  if (bad) {
    await alerts.rateLimited('followplan', 86400, 'A follow-up message can’t be used',
      'A part of the follow-up plan is not complete, so the website skips it. Please check the follow-ups in Claude.\n\n(At most one of these a day.)', { backup: false }).catch(() => {});
  }
  if (JSON.stringify(next) !== JSON.stringify(kept)) await store.set('followplan', next);
  return next;
}

// The track as it is set now, or null for the built-in emails. payRec: someone who paid the fee before 26 Dec always gets
// the built-in emails (the plan's name ₹299)
async function trackPlan(track, payRec) {
  if (payRec && require('./razorpay').isOldFee(payRec)) return null;
  return (await getPlan()).now[track] || null;
}

// ---------- STOP and replies on WhatsApp ----------
// POST /api/follow-ups/stop. Kept by number, also for someone we don't know yet
async function stop(body) {
  const phone = normPhone(body.phone);
  if (!phone) return { ok: true, matched: false };
  const at = Math.min(Date.parse(body.sent_at) || Date.now(), Date.now()); // the inbox may send it again later
  const key = (body.reason === 'replied' ? 'followreplied:' : 'followstop:') + phone;
  const was = await store.get(key);
  await store.set(key, { at: Math.max(at, (was && was.at) || 0) }, { ttl: 60 * DAY });
  for (const k of ['unpaidperson:', 'paidphone:', 'payusedphone:']) if (await store.get(k + phone)) return { ok: true, matched: true };
  return { ok: true, matched: false };
}
// Since this sequence started: 'stop' | 'replied' | null
async function told(phone, startedAt) {
  const p = normPhone(phone);
  for (const [key, why] of p ? [['followstop:', 'stop'], ['followreplied:', 'replied']] : []) {
    const m = await store.get(key + p);
    if (m && m.at >= startedAt) return why;
  }
  return null;
}

// Why this person gets no more, or null
async function stopReason(track, id, rec, tr) {
  if (track === 'unpaid') return unpaid().stopReason(rec, { keepOnReply: !tr.stopOnReply });
  const pay = await payments().getPay(id);
  if (!pay || pay.status !== 'paid') return pay && pay.status === 'refunded' ? 'refunded' : 'not-paid';
  if (pay.booking || pay.reentitled) return 'booked';
  if (pay.released) return 'released'; // Shubhang moved their call: they have the link on WhatsApp
  if (await store.get('bounced:' + String(rec.lead.email).trim().toLowerCase())) return 'bounced';
  return unpaid().heard(rec, !tr.stopOnReply);
}

// ---------- when ----------
// Outside the hours of the track -> its next start. The same start and end = any hour
function inHours(ms, tr, tz) {
  if (tr.from === tr.to) return ms;
  const p = t.zoneParts(new Date(ms), tz);
  const m = p.hour * 60 + p.minute;
  if (tr.from < tr.to ? m >= tr.from && m < tr.to : m >= tr.from || m < tr.to) return ms;
  const day = new Date(Date.UTC(p.year, p.month - 1, p.day + (m < tr.from ? 0 : 1))).toISOString().slice(0, 10);
  return t.zonedTimeToUtc(day, Math.floor(tr.from / 60), tr.from % 60, tz).getTime();
}
// Someone who has not paid is never written to at night (9 pm to 8 am), as with the built-in emails
function sendAt(track, rec, tr, s, now) {
  const due = rec.startedAt + s.afterMinutes * MIN;
  if (!tr.on || !s.on) return due;
  const at = Math.max(due, now, (rec.last[s.channel] || 0) + tr.gap * MIN);
  if (s.anyHour) return at;
  if (track !== 'unpaid') return inHours(at, tr, rec.tz);
  const morning = (ms) => t.holdToMorning(new Date(ms), rec.tz).getTime();
  const day = morning(inHours(at, tr, rec.tz));
  const good = inHours(day, tr, rec.tz);
  return morning(good) === good ? good : morning(at); // hours that are all at night can't be kept: 8 am
}

// ---------- the sequence ----------
// What is next: the message we waited for (also when its time was changed), or one from the same time on. One added
// before that is not sent late
function nextStep(rec, tr) {
  return tr.steps.find(s => !rec.done[s.id] && (s.id === rec.next.id || s.afterMinutes >= rec.next.min));
}
const save = async (track, id, rec, patch) => { Object.assign(rec, patch); await store.update(SEQ[track] + id, patch); };
const passed = (rec, s, how) => ({ done: Object.assign({}, rec.done, { [s.id]: how }), next: { id: '', min: s.afterMinutes }, tries: 0 });

async function queue(track, id, rec, s, at) {
  const token = crypto.randomBytes(6).toString('hex');
  // Not sooner than 5 seconds: the job must find its token saved below
  at = Math.max(Math.min(at, Date.now() + LONGEST_WAIT), Date.now() + 5000);
  // One sequence per person, 7 days as before, and as long as this one still waits for its next message
  if (track === 'unpaid' && rec.begun) await unpaid().holdPerson(id, rec, Math.max(7 * DAY - (Date.now() - rec.startedAt) / 1000, (at - Date.now()) / 1000 + DAY));
  await scheduler.schedule('followup', { key: id, track, token }, at);
  await save(track, id, rec, { token, next: { id: s.id, min: s.afterMinutes } }); // from here an older or doubled job does nothing
  return 'next:' + s.id;
}

// seq: { lead, startedAt, tz, code } and, for someone who already got built-in emails: { sent, begun, min, lastEmail }
async function start(track, id, tr, seq) {
  const had = await store.get(SEQ[track] + id);
  if (had && had.plan && had.token !== '') return 'already';
  const rec = {
    leadEventId: id, plan: true, lead: seq.lead, startedAt: seq.startedAt, tz: seq.tz || 'Asia/Kolkata', sent: seq.sent || {}, begun: !!seq.begun, code: seq.code || '',
    done: {}, last: seq.lastEmail ? { email: seq.lastEmail } : {}, next: { id: '', min: seq.min || 0 }, token: '', tries: 0
  };
  // Changed to a plan half way: of the messages whose time has passed, only the latest of each kind, never all at once
  const late = tr.steps.filter(s => s.on && s.afterMinutes >= rec.next.min && rec.startedAt + s.afterMinutes * MIN < Date.now());
  for (const s of late) if (late.some(o => o.channel === s.channel && o.afterMinutes > s.afterMinutes)) rec.done[s.id] = 'late';
  await store.set(SEQ[track] + id, rec, { ttl: KEEP });
  const s = nextStep(rec, tr);
  if (!s) { await save(track, id, rec, { token: 'end' }); return 'nothing-to-send'; }
  await queue(track, id, rec, s, sendAt(track, rec, tr, s, Date.now()));
  return 'armed';
}

async function run(track, id, token) {
  if (!SEQ[track]) return 'unknown-track';
  const lock = `followlock:${track}:${id}`;
  // The same job delivered twice at once: the queue brings this one again later, and by then it is an old one
  if (!(await store.set(lock, 1, { nx: true, ttl: 90 }))) throw new Error('this follow-up is being worked on');
  try { return await work(track, id, token); } finally { await store.del(lock).catch(() => {}); }
}

async function work(track, id, token) {
  const rec = await store.get(SEQ[track] + id);
  if (!rec || !rec.plan) return 'no-record';
  if (rec.stopped) return 'stopped:' + rec.stopped;
  if (rec.token !== token) return 'old-job';
  if (track === 'unpaid' && !cfg.nudgesEnabled()) return 'off';
  const plan = await getPlan();
  const tr = plan.now[track] || plan.last[track];
  if (!tr) return 'no-plan';

  for (let sent = false; ;) {
    const s = nextStep(rec, tr);
    if (!s) { await save(track, id, rec, { token: 'end' }); return sent ? 'sent' : 'done'; }
    const now = Date.now();
    const at = sendAt(track, rec, tr, s, now);
    // After a message the next one is its own job, also when it is due now: one job never takes long
    if (sent || at > now) { const q = await queue(track, id, rec, s, Math.max(at, now)); return sent ? 'sent' : q; }
    if (!tr.on || !s.on) { await save(track, id, rec, passed(rec, s, 'off')); continue; }

    const why = await stopReason(track, id, rec, tr);
    // Cal.com gave no answer: looked at again every hour, 12 times, as in lib/unpaid.js
    if (why === 'booked-unsure' && (await store.incr(`unpaidunsure:${id}:f${s.id}`, 8 * DAY)) < 12) return queue(track, id, rec, s, now + 60 * MIN);
    if (why) return ended(track, id, rec, why);
    if (track === 'unpaid' && !rec.begun) {
      const no = await unpaid().begin(id, rec);
      if (no) return no;
      await save(track, id, rec, { begun: true });
    }

    const r = s.channel === 'email' ? await sendEmail(track, id, rec, s) : await sendWhatsapp(track, id, rec, s, tr);
    if (r.stop) return ended(track, id, rec, r.stop);
    if (r.retry && rec.tries < RETRY_MINUTES.length) {
      const wait = RETRY_MINUTES[rec.tries];
      await queue(track, id, rec, s, now + wait * MIN);
      await save(track, id, rec, { tries: rec.tries + 1 });
      return 'retry-queued';
    }
    if (!r.how) {
      await alerts.rateLimited('followup-' + s.channel, 86400, 'A follow-up message could not be sent',
        `The ${s.channel === 'email' ? 'email' : 'WhatsApp message'} "${s.id}" to ${rec.lead.name || 'a lead'} could not be sent and is skipped. The next ones still go.\n\nThe answer was: ${logsafe.safe(r.error || 'none')}${r.status === 401 ? '\nPlease check that SITE_SHARED_SECRET is the same on both Vercel projects.' : ''}\n\nEmail: ${rec.lead.email}\nWhatsApp: ${rec.lead.phone}\n\n(At most one of these a day.)`,
        { backup: false }).catch(() => {});
    }
    sent = r.how === 'sent' || r.how === 'maybe-sent';
    await save(track, id, rec, Object.assign(passed(rec, s, r.how || 'failed'),
      sent ? { last: Object.assign({}, rec.last, { [s.channel]: Date.now() }) } : {}, r.mail ? { sent: Object.assign({}, rec.sent, r.mail) } : {}));
  }
}

async function ended(track, id, rec, why) {
  await save(track, id, rec, { stopped: why });
  const what = track === 'unpaid' ? 'unpaid follow-up' : '"Pick your time" follow-up';
  if (why === 'bounced') await require('./tasks').onBounceUnpaid(rec.lead, what).catch(() => {});
  if (why === 'replied') await require('./odooleads').notePerson({ email: rec.lead.email, phone: rec.lead.phone, test: cfg.isTest(rec.lead.email) }, `Replied to the ${what}: the messages stopped. Read their reply.`).catch(() => {});
  return 'stopped:' + why;
}

// The person's own link, good for 30 days from each message
async function linkOf(track, id, rec) {
  if (track === 'unbooked') return payments().freshPickLink(id);
  await store.set('followup:' + rec.code, { id }, { ttl: 30 * DAY });
  return `${cfg.siteUrl()}/?u=${rec.code}`;
}

const subjectOf = (s) => String(s || '').replace(/^(\s*re:\s*)+/i, '').trim().toLowerCase();

async function sendEmail(track, id, rec, s) {
  if (!gmail.isConfigured()) return { error: 'Gmail is not configured' };
  // "Already paid" sent them the same link in the last hour (payments.emailPickLink): the first email is not sent on top
  if (track === 'unbooked' && !Object.keys(rec.sent).length && await store.get('picklinksent:' + id)) return { how: 'same-link-just-sent' };
  const link = await linkOf(track, id, rec);
  const fill = (v) => v.replace(/\{(first_name|link)\}/g, (m, k) => (k === 'link' ? link : firstName(rec.lead.name) || 'there'));
  const lines = s.text.replace(/\r\n?/g, '\n').split('\n');
  const html = lines.map(l => (l.trim() === '{link}' ? `[[${LABEL[track]}|${link}]]` : fill(l))).join('\n');
  const subject = fill(s.subject).replace(/\s+/g, ' ').trim();
  // The same subject as an earlier one ("Re: ..." or not): a reply under it, as the built-in emails are
  const first = Object.entries(rec.sent).map(([k, m]) => Object.assign({ subject: k === '1' ? emails.unpaidEmail(1, { link }).subject : '' }, m))
    .find(m => m.threadId && subjectOf(m.subject) === subjectOf(subject));
  const claim = `followsend:${track}:${id}:${s.id}`;
  if (!(await store.set(claim, 1, { nx: true, ttl: KEEP }))) return { how: 'maybe-sent' }; // we stopped half way before: never twice
  let mail;
  try {
    mail = await gmail.send({
      to: rec.lead.email, subject, text: lines.map(fill).join('\n'), html: emails.toHtml(html, []),
      inReplyTo: first ? first.messageId : undefined, threadId: first ? first.threadId : undefined
    });
  } catch (err) {
    console.error('❌ [Follow-up email]:', logsafe.safe(err.message));
    if (!err.refused) return { how: 'maybe-sent' };
    await store.del(claim).catch(() => {}); // surely not sent
    return { retry: true, error: err.message };
  }
  if (track === 'unbooked' && s.text.includes('{link}')) await store.set('picklinksent:' + id, 1, { ttl: 3600 }).catch(() => {});
  console.log(`📧 [Follow-up ${track} ${s.id}]: sent`);
  return { how: 'sent', mail: { ['p:' + s.id]: { at: Date.now(), gmailId: mail.id, threadId: mail.threadId, messageId: mail.messageId, subject } } };
}

async function sendWhatsapp(track, id, rec, s, tr) {
  const phone = normPhone(rec.lead.phone);
  if (!phone) return { how: 'no_number' };
  // Only to someone whose step 1 tick is on record: no order is made without it (payments.startOrder). /api/lead saves a
  // consent time for everyone, so that one proves nothing
  const pay = await payments().root(id);
  if (!pay || !pay.rec.consentAt) return { how: 'no-consent' };
  // STOP in the week before they filled the form again: emails only
  const old = await store.get('followstop:' + phone);
  if (old && rec.startedAt - old.at <= 7 * DAY * 1000) return { how: 'opted_out' };
  const r = await ask(Object.assign({
    action: 'send', track, step: s.id, key: `${track}:${id}:${s.id}`,
    lead: { first_name: firstName(rec.lead.name), name: rec.lead.name, email: rec.lead.email, phone: '+' + phone },
    link: await linkOf(track, id, rec),
    started_at: new Date(rec.startedAt).toISOString() // the inbox counts only what they wrote after this as a reply
  }, cfg.isTest(rec.lead.email) ? { test: true } : {}));
  const answer = r.status === 200 && r.body.ok === true ? (r.body.status === 'skipped' ? r.body.reason || 'skipped' : r.body.status) : '';
  if (answer === 'sent' || answer === 'already') return { how: 'sent' }; // already: this key was used before, also when nobody knows if it arrived. Never again
  // STOP whose message to us was lost: everything stops. One from before this sequence: only WhatsApp is off
  if (answer === 'opted_out') return old ? { how: answer } : { stop: 'stop' };
  if (answer === 'replied') return tr.stopOnReply ? { stop: 'replied' } : { how: answer };
  if (answer) return { how: String(answer) };
  const error = r.error || `${r.status}: ${r.body.code || r.body.error || 'no reason given'}`;
  console.warn('⚠️ [Follow-up WhatsApp]:', logsafe.safe(error));
  // No answer, a 5xx, a 429 or one we can't read: later (the key makes it safe). Anything else is the same each time
  return { retry: r.status < 400 || r.status >= 500 || r.status === 429, status: r.status, error };
}

module.exports = { getPlan, trackPlan, stop, told, start, run };
