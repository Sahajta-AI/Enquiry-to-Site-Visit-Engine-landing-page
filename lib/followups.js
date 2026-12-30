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
const LONGEST_WAIT = DAY * 1000;       // a longer wait is cut in parts, so a change of the plan counts within a day
const RETRY_MINUTES = [2, 10, 30, 120];
const SEQ = { unpaid: 'unpaidseq:', unbooked: 'unbookedseq:' };
const WHAT = { unpaid: 'unpaid follow-up', unbooked: '"Pick your time" follow-up' };
const LABEL = { unpaid: 'Book your call', unbooked: 'Pick your time' };
const unpaid = () => require('./unpaid');
const payments = () => require('./payments');
const normPhone = (p) => require('./cal').normPhone(p);
const { firstName } = emails;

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
  if (body.reason === 'wrote') return wrote(body); // never a STOP, also when it comes to the wrong address
  const phone = normPhone(body.phone);
  if (!phone) return { ok: true, matched: false };
  const at = Math.min(Date.parse(body.sent_at) || Date.now(), Date.now()); // the inbox may send it again later
  const key = (body.reason === 'replied' ? 'followreplied:' : 'followstop:') + phone;
  const was = await store.get(key);
  await store.set(key, { at: Math.max(at, (was && was.at) || 0) }, { ttl: 60 * DAY });
  const seq = await store.get('followphone:' + phone);
  if (seq) await heardLater(seq.track, seq.id);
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

// Any WhatsApp message from them (POST /api/follow-ups/wrote). It stops nothing: it is only for Shubhang's reminders
async function wrote(body) {
  const phone = normPhone(body.phone);
  if (!phone) return { ok: true, matched: false };
  const at = Math.min(Date.parse(body.sent_at) || Date.now(), Date.now());
  const was = await store.get('followwrote:' + phone);
  await store.set('followwrote:' + phone, { at: Math.max(at, (was && was.at) || 0) }, { ttl: 60 * DAY });
  const seq = await store.get('followphone:' + phone);
  if (seq) await heardLater(seq.track, seq.id);
  return { ok: true, matched: !!seq };
}
// The time of their last WhatsApp message since then, or 0
async function wroteAt(phone, since) {
  const p = normPhone(phone);
  const at = p ? Math.max(...(await Promise.all(['followwrote:', 'followreplied:'].map(k => store.get(k + p)))).map(m => (m && m.at) || 0)) : 0;
  return at >= since ? at : 0;
}
// STOP or any WhatsApp message since then: no reminder that says nobody answered
const answered = async (phone, since) => !!(await told(phone, since) || await wroteAt(phone, since));

// Why this person gets no more, or null
async function stopReason(track, id, rec, tr) {
  if (track === 'unpaid') return unpaid().stopReason(rec, { keepOnReply: !tr.stopOnReply });
  const pay = await payments().getPay(id);
  if (!pay || pay.status !== 'paid') return pay && pay.status === 'refunded' ? 'refunded' : 'not-paid';
  if (pay.booking || pay.reentitled) return 'booked';
  if (pay.released) return 'released'; // Shubhang moved their call: they have the link on WhatsApp
  if (await payments().olderTest(id, pay)) return 'another-sequence';
  if (await store.get('bounced:' + String(rec.lead.email).trim().toLowerCase())) return 'bounced';
  return unpaid().heard(rec, !tr.stopOnReply);
}

// ---------- what Shubhang sees in Odoo (30 Dec) ----------
// He gets a reminder only when no follow-up is left and nobody answered, or when they replied. Each step is its own job,
// so the queue brings it again when Odoo or Cal.com does not answer.
const overKey = (track, id) => `followover:${track}:${id}`;
const norm = (e) => String(e || '').trim().toLowerCase();
const personOf = (rec) => ({ email: rec.lead.email, phone: rec.lead.phone, test: cfg.isTest(rec.lead.email) });
const odooleads = () => require('./odooleads');
const soon = () => Date.now() + 5000;

// The 8 am check adds no "Next step" to this lead until then, and a day more. It never makes an earlier hold shorter
async function holdNow(email, untilMs) {
  const key = 'odoowait:' + norm(email);
  const was = await store.get(key);
  if (!was || !(was.until >= untilMs)) await store.set(key, { until: untilMs }, { ttl: Math.max(60, (untilMs - Date.now()) / 1000) + DAY });
}
// These three are only for Shubhang's reminders: when one fails, the person's own messages still go
const quietly = (fn) => (...a) => fn(...a).catch(err => console.warn('⚠️ [Reminder after the follow-ups]:', logsafe.safe(err.message)));
const hold = quietly(holdNow);
// A follow-up starts for this person: their answer on WhatsApp is found by number, one by email by its thread
const follow = quietly(followNow);
async function followNow(track, id, lead, untilMs, since) {
  await remember(track, id, { lead, sent: {} });
  await hold(lead.email, untilMs);
  if (await answered(lead.phone, since)) await heardLater(track, id); // they wrote before this started
}
// Again with each message, so it also counts for someone who was in the middle when this came (30 Dec)
const remember = quietly(async (track, id, rec) => {
  const phone = normPhone(rec.lead.phone);
  if (phone) await store.set('followphone:' + phone, { track, id }, { ttl: KEEP });
  for (const threadId of unpaid().threadsOf(rec)) await watchThread(track, id, threadId);
});
const watchThread = quietly(async (track, id, threadId) => threadId && store.set('followthread:' + threadId, { track, id }, { ttl: KEEP }));

// The person's sequence, on a plan or on the built-in emails
async function seqOf(track, id) {
  const rec = await store.get(SEQ[track] + id);
  if (track === 'unpaid') return rec;
  const pay = await payments().getPay(id);
  if (!pay) return rec;
  return Object.assign({ leadEventId: id, startedAt: pay.paidAt }, rec, { lead: { name: pay.name, email: pay.email, phone: pay.phone }, sent: Object.assign({}, await store.get('unbookedsent:' + id), rec && rec.sent) });
}
const whyNot = async (track, id, rec) => await stopReason(track, id, rec, { stopOnReply: true })
  || (await wroteAt(rec.lead.phone, rec.startedAt) || await store.get(`followmail:${track}:${id}`) ? 'replied' : null);
// Cal.com gave no answer: asked again every hour, 12 times. After that a reminder too many is better than none
async function whyNotSure(track, id, rec, job) {
  const why = await whyNot(track, id, rec);
  if (why !== 'booked-unsure') return why;
  if ((await store.incr(`unpaidunsure:${id}:${job}`, 8 * DAY)) < 12) {
    await scheduler.schedule('followup-' + job, { key: id, track }, Date.now() + 60 * MIN);
    return why;
  }
  return await unpaid().heard(rec) || ((await answers(rec)).length ? 'replied' : null);
}
// Paid or booked by now? Asked again just before the reminder is made, so one is never left on a lead who just did
async function settled(track, id, rec) {
  const pay = await payments().getPay(id);
  if (track === 'unbooked') return !pay || pay.status !== 'paid' || !!pay.booking || !!pay.released;
  return !!(pay && pay.status === 'paid') || !!(await payments().entitlementFor(rec.lead.email, rec.lead.phone));
}
const going = (tr) => tr.on && tr.steps.some(s => s.on);

// The link with the ready WhatsApp message
const waLink = (track, id, rec) => (track === 'unpaid' ? unpaid().waLink(rec) : payments().pickTimeWa(id));

// No follow-up is left: once per sequence
async function finish(track, id) {
  if (!(await store.set(overKey(track, id), 1, { nx: true, ttl: KEEP }))) return 'already';
  try { await scheduler.schedule('followup-over', { key: id, track }, soon()); } catch (err) { await store.del(overKey(track, id)).catch(() => {}); throw err; }
  return 'over';
}
async function over(track, id) {
  const rec = await seqOf(track, id);
  if (!rec) return 'no-record';
  const why = await whyNotSure(track, id, rec, 'over');
  if (why === 'booked-unsure') return why;
  if (why) return heard(track, id, rec, why);
  let made = true;
  await odooleads().followUpsOver(personOf(rec), track, await waLink(track, id, rec), async () => (made = !(await settled(track, id, rec))));
  if (made) await store.del('odoowait:' + norm(rec.lead.email));
  return 'reminder';
}

const heardLater = (track, id) => scheduler.schedule('followup-heard', { key: id, track }, soon());
// They wrote, or we stopped: is there something for Shubhang to do?
async function heard(track, id, was, reason) {
  const rec = was || await seqOf(track, id);
  if (!rec) return 'no-record';
  const why = reason || await whyNotSure(track, id, rec, 'heard');
  const p = personOf(rec);
  // They paid since (also in another visit) and picked no time yet: their answer now belongs to that payment
  const paid = track === 'unpaid' && why === 'paid' ? await payments().entitlementFor(p.email, p.phone) : null;
  if (paid) {
    await replied(p, await mailAnswers(rec, 0));
    if ((await mailAnswers(rec, paid.rec.paidAt)).length) await store.set('followmail:unbooked:' + paid.id, 1, { ttl: KEEP });
    return heard('unbooked', paid.id);
  }
  if (why === 'stop') {
    await odooleads().noFollowUpReminders(p);
    await store.set('odoowait:' + norm(p.email), { until: Date.now() + 60 * DAY * 1000 }, { ttl: 60 * DAY }); // no "Next step" either; booking ends it
  } else if (why === 'bounced') {
    await require('./tasks').onBounceUnpaid(rec.lead, WHAT[track]);
    await odooleads().noFollowUpReminders(p, true);
  } else if (why === 'replied') {
    const list = await answers(rec);
    await replied(p, list);
    if (list.some(a => a.how === 'by email')) await store.set(`followmail:${track}:${id}`, 1, { ttl: KEEP });
  }
  // Nothing more goes to them: the 8 am check looks at this lead again
  if ((why === 'replied' || why === 'bounced') && (rec.stopped || rec.token === 'end' || await store.get(overKey(track, id)))) await store.del('odoowait:' + norm(p.email));
  return 'heard:' + why;
}
// Once for each message, also when the person is in two sequences
async function replied(p, list) {
  const marks = [];
  for (const a of list) if (await store.set('followanswer:' + a.mark, 1, { nx: true, ttl: 60 * DAY })) marks.push(a);
  if (!marks.length) return;
  try { await odooleads().replyToThem(p, [...new Set(marks.map(a => a.how))].join(' and ')); } catch (err) {
    for (const a of marks) await store.del('followanswer:' + a.mark).catch(() => {});
    throw err;
  }
}
// Their last answer in each place, if nobody from us wrote after it in that email thread. Each one makes one reminder
async function answers(rec) {
  const at = await wroteAt(rec.lead.phone, rec.startedAt);
  return (at ? [{ how: 'on WhatsApp', mark: `w${normPhone(rec.lead.phone)}:${at}` }] : []).concat(await mailAnswers(rec, 0));
}
async function mailAnswers(rec, since) {
  const out = [];
  const ours = Object.values(rec.sent).map(x => x.gmailId);
  for (const threadId of unpaid().threadsOf(rec)) {
    const last = (await gmail.threadMessages(threadId)).filter(m => !ours.includes(m.id) && !gmail.isBounce(m)).pop();
    if (last && last.at >= since && !last.from.toLowerCase().includes(cfg.senderEmail().toLowerCase())) out.push({ how: 'by email', mark: 'e' + last.id });
  }
  return out;
}

// Every 15 minutes: new mail in a follow-up's thread, also after the last follow-up
async function readInbox() {
  if (!gmail.isConfigured()) return 'off';
  const list = await gmail.inboxMessages();
  const seen = await store.get('followinbox') || [];
  const threads = new Set(list.filter(m => !seen.includes(m.id)).map(m => m.threadId));
  let n = 0;
  for (const threadId of threads) {
    const seq = await store.get('followthread:' + threadId);
    if (seq) { await heardLater(seq.track, seq.id); n++; }
  }
  await store.set('followinbox', list.map(m => m.id));
  return n;
}

// "Paid and left without a time": is the reminder due at once, as before the follow-ups? Yes when they are off or over
async function remindAtOnce(visitId) {
  const r = await payments().root(visitId);
  if (!r) return true;
  if (await answered(r.rec.phone, r.rec.paidAt) || await store.get('followmail:unbooked:' + r.id)) return false;
  if (await store.get(overKey('unbooked', r.id))) return true;
  const tr = await trackPlan('unbooked', r.rec);
  if (!tr) return !gmail.isConfigured() || !!(await store.get(`payrec:${r.id}:2`)); // the last built-in email went
  const seq = await store.get(SEQ.unbooked + r.id);
  return !going(tr) || !!(seq && seq.token === 'end');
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
  if (!(await store.get(overKey(track, id)).catch(() => null))) await hold(rec.lead.email, at);
  await remember(track, id, rec);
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
  // Off: the reminder comes as before the follow-ups (when they leave the page, or 24 hours after step 1). Switched off
  // after the first built-in email: it still waits for noneLeft below
  if (track === 'unbooked' && !seq.min && !going(tr)) await store.set(overKey(track, id), 1, { nx: true, ttl: KEEP });
  await follow(track, id, rec.lead, Date.now(), rec.startedAt);
  const s = nextStep(rec, tr);
  if (!s) { await noneLeft(track, id, rec, tr); await save(track, id, rec, { token: 'end' }); return 'nothing-to-send'; }
  await queue(track, id, rec, s, sendAt(track, rec, tr, s, Date.now()));
  return 'armed';
}

// Nothing more will go (what is left is switched off): Shubhang's turn. With all of it off, not before the 24 hours
// (unpaid.runReminderOnly)
async function noneLeft(track, id, rec, tr) {
  if (tr.on && tr.steps.some(s => s.on && !rec.done[s.id] && (s.id === rec.next.id || s.afterMinutes >= rec.next.min))) return;
  if (track === 'unpaid' && !going(tr) && Date.now() < unpaid().dueAt(3, rec.startedAt)) return;
  await finish(track, id);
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
    await noneLeft(track, id, rec, tr);
    const s = nextStep(rec, tr);
    if (!s) { await save(track, id, rec, { token: 'end' }); await remember(track, id, rec); return sent ? 'sent' : 'done'; }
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
  const what = WHAT[track];
  if (why === 'bounced') await require('./tasks').onBounceUnpaid(rec.lead, what).catch(() => {});
  if (why === 'replied' || why === 'stop') await heardLater(track, id).catch(err => console.error('⚠️ [Reply reminder not queued]:', logsafe.safe(err.message)));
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
  await watchThread(track, id, mail.threadId);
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
  // opted_out: a STOP from before this sequence (one during it comes to stop() above and ends everything): no WhatsApp,
  // the emails go on
  if (answer === 'replied') return tr.stopOnReply ? { stop: 'replied' } : { how: answer };
  if (answer) return { how: String(answer) };
  const error = r.error || `${r.status}: ${r.body.code || r.body.error || 'no reason given'}`;
  console.warn('⚠️ [Follow-up WhatsApp]:', logsafe.safe(error));
  // No answer, a 5xx, a 429 or one we can't read: later (the key makes it safe). Anything else is the same each time
  return { retry: r.status < 400 || r.status >= 500 || r.status === 429, status: r.status, error };
}

module.exports = { getPlan, trackPlan, stop, wrote, answered, told, start, run, going, hold, follow, remember, watchThread, finish, over, overKey, heard, heardLater, readInbox, remindAtOnce, waLink, seqOf, personOf };
