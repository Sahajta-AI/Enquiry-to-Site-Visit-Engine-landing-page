// Fee flow 12: the unpaid follow-up. Step 1 is done (name, email, WhatsApp) but no payment 15 minutes later: four
// emails at +15 min, +8 h, +24 h and +48 h, each with the person's own pay link /?u={code}. Emails 2 to 4 are replies
// under email 1. When the last one went and nobody answered, Shubhang gets an Odoo reminder "Payment pending: WhatsApp them"
// with a ready message, due the next day (lib/followups.js finish).
// Every send first checks (at send time, never only when it was queued) and stops for good when:
//   paid (any visit of this person), booked, an unused payment, a reply (any reply, STOP included), a bounce.
// One sequence per person (email OR WhatsApp number): a new step-1 submit restarts nothing. Night sends wait until
// 8 am IST. A daily limit (NUDGE_DAILY_LIMIT) stops new sequences and alerts once. NUDGES_ENABLED switches it on; it also
// stays off while Shubhang's email copy is incomplete (emails.UNPAID_COPY_COMPLETE).
const crypto = require('crypto');
const cfg = require('./config');
const store = require('./store');
const t = require('./time');
const gmail = require('./gmail');
const emails = require('./emails');
const alerts = require('./alerts');
const scheduler = require('./scheduler');
const logsafe = require('./logsafe');

const DAY = 86400;
const HOUR_MS = 3600 * 1000;
const norm = (e) => String(e || '').trim().toLowerCase();
const seqKey = (id) => 'unpaidseq:' + id;
const codeRegex = /^[A-Za-z0-9_-]{16,64}$/;
const { isTestEmail } = require('./testbookings');
const payments = () => require('./payments');
const cal = () => require('./cal');
const followups = () => require('./followups');

// When each email is due, from the moment step 1 was saved (minutes; NUDGE_TEST_WAITS shortens them on previews)
function delays() {
  const w = cfg.nudgeTestWaits();
  if (w) return [w.first, w.first + w.second, w.first + 2 * w.second, w.first + 3 * w.second];
  return [15 * 60 * 1000, (15 / 60 + 8) * HOUR_MS, (15 / 60 + 24) * HOUR_MS, (15 / 60 + 48) * HOUR_MS];
}
// No email goes at night: held to 8 am IST, email 1 too (Fee flow 12, 4 Dec night).
// Fee flow 12 (5 Dec, point 1): at least 4 hours after the email before it (prevAt: when that one went, or was due).
// Without it, a form sent between about 8:45 pm and 11:45 pm IST got emails 1 and 2 together at 8 am.
const MIN_GAP_MS = 4 * HOUR_MS;
function dueAt(n, startedAt, prevAt) {
  if (cfg.nudgeTestWaits()) return startedAt + delays()[n - 1];
  let due = startedAt + delays()[n - 1];
  if (n > 1) due = Math.max(due, (prevAt || dueAt(n - 1, startedAt)) + MIN_GAP_MS);
  return t.holdToMorning(new Date(due), 'Asia/Kolkata').getTime();
}

// An email that fails for good ends the built-in emails: Shubhang still gets his reminder, a day after the last one was due
const lastLook = (startedAt) => dueAt(4, startedAt) + 24 * HOUR_MS;

function enabled() { return cfg.nudgesEnabled() && emails.UNPAID_COPY_COMPLETE; }

// Step 1 again with corrected details, before anything was sent: the emails go to the corrected ones, at the same times
const correct = (leadEventId, lead) => store.update(seqKey(leadEventId), (rec) => (rec.stopped || rec.begun || Object.keys(rec.sent).length ? null
  : { lead: { name: lead.name, email: lead.email, phone: lead.whatsapp_number } }));

// Called after /api/lead saved step 1: queue the +15-minute check (once per visit)
async function arm(leadEventId, lead) {
  await correct(leadEventId, lead);
  if (!cfg.nudgesEnabled()) return 'off';
  const now = Date.now();
  // Shubhang's own plan from Claude (lib/followups.js); null = the emails below
  const tr = await followups().trackPlan('unpaid').catch(() => null);
  if (tr) {
    if (await store.get(seqKey(leadEventId))) return 'already';
    // "Payment pending: WhatsApp them" comes after the last follow-up; from here when they are off or over the daily limit
    await scheduler.schedule('unpaid-reminder', { key: leadEventId }, dueAt(3, now));
    await followups().hold(lead.email, dueAt(3, now));
    return followups().start('unpaid', leadEventId, tr, { lead: { name: lead.name, email: lead.email, phone: lead.whatsapp_number }, startedAt: now, code: await newCode(leadEventId) });
  }
  if (!(await store.set(seqKey(leadEventId), { leadEventId, lead: { name: lead.name, email: lead.email, phone: lead.whatsapp_number }, startedAt: now, sent: {} }, { nx: true, ttl: 40 * DAY }))) return 'already';
  await scheduler.schedule('unpaid', { key: leadEventId, n: 1 }, dueAt(1, now));
  await followups().follow('unpaid', leadEventId, { email: lead.email, phone: lead.whatsapp_number }, dueAt(1, now), now);
  await scheduler.schedule('unpaid-reminder', { key: leadEventId }, lastLook(now))
    .catch(err => console.error('⚠️ [Payment pending reminder not queued]:', logsafe.safe(err.message)));
  return 'armed';
}

// The person's own pay link: 128 bits, holds no name, email or number
async function newCode(leadEventId) {
  const code = crypto.randomBytes(16).toString('base64url');
  await store.set('followup:' + code, { id: leadEventId }, { ttl: 30 * DAY });
  return code;
}
const personKeys = (rec) => ['unpaidperson:' + norm(rec.lead.email)].concat(cal().normPhone(rec.lead.phone) ? ['unpaidperson:' + cal().normPhone(rec.lead.phone)] : []);
async function holdPerson(leadEventId, rec, ttl) {
  for (const k of personKeys(rec)) await store.set(k, { id: leadEventId }, { ttl });
}

// Why this person must get no more: 'paid' | 'booked' | 'replied' | 'bounced' | null
// keepOnReply: a plan that goes on after a reply on WhatsApp (never after STOP)
async function stopReason(rec, { keepOnReply } = {}) {
  const p = payments();
  const r = await p.root(rec.leadEventId).catch(() => null);
  if (r && r.rec.status === 'paid') return 'paid';
  // Fee flow 12 (6 Dec, point 5): refunded on this visit: never "you haven't paid"
  if (r && r.rec.status === 'refunded') return 'refunded';
  // Fee flow 07 (Shubhang, 6 Dec, point 1): an order that Razorpay captured but whose webhook never came: Razorpay is
  // asked before any "you haven't paid" email (syncOrder counts it through markPaid: Purchase, emails, Odoo once)
  if (r && r.rec.orderId && (r.rec.status === 'created' || r.rec.status === 'failed')) {
    if (await p.syncOrder(r.id, r.rec, { force: true }).catch(() => '') === 'paid') return 'paid';
  }
  // Fee flow 12 (4 Dec night): an unused payment or a real upcoming call stops it; an old "paid once" or "booked once"
  // mark (90 / 30 days) no longer does, so someone back with no call and no payment gets the follow-up
  if (await p.entitlementFor(rec.lead.email, rec.lead.phone).catch(() => null)) return 'paid';
  // Point 5 (6 Dec): paid in another visit and used for a call that is still on, or refunded there (payused:)
  for (const k of ['payused:' + norm(rec.lead.email)].concat(cal().normPhone(rec.lead.phone) && !isTestEmail(rec.lead.email) ? ['payusedphone:' + cal().normPhone(rec.lead.phone)] : [])) {
    const u = await store.get(k).catch(() => null);
    const ur = u && u.id ? await p.root(u.id).catch(() => null) : null;
    if (!ur) continue;
    if (ur.rec.status === 'refunded') return 'refunded';
    if (ur.rec.status === 'paid' && (!ur.rec.booking || ['active', 'cancel-pending'].includes(p.bookingState(ur.rec)))) return 'paid';
  }
  if (await store.get('bounced:' + norm(rec.lead.email)).catch(() => null)) return 'bounced';
  if (cal().configured()) {
    // Fee flow 12 (5 Dec, point 2): the lookup never throws, so "no answer" is read from what it checked. Cal.com gave
    // no answer (either search failed or was too slow): the "booked" mark is the best we know, rather than emailing
    // someone with a call "you haven't paid"
    const c = await cal().bookingCheck(rec.lead.email, rec.lead.phone, NaN, { maxWaitMs: 4000 }).catch(() => null);
    if (c && c.dup) return 'booked';
    const answered = !!c && c.checked.email && (c.checked.phone || !cal().normPhone(rec.lead.phone));
    // Point 3 (6 Dec): only for now: this send is skipped and tried again later, never saved as "stopped"
    if (!answered && await store.get('booked:' + norm(rec.lead.email))) return 'booked-unsure';
  } else if (await store.get('booked:' + norm(rec.lead.email))) return 'booked';
  return heard(rec, keepOnReply);
}

// The built-in emails are all under email 1; a plan's emails (p:) may each have their own thread
const threadsOf = (rec) => new Set(Object.entries(rec.sent).filter(([k, x]) => x.threadId && (k === '1' || k.startsWith('p:'))).map(([, x]) => x.threadId));

// What they answered since this started: 'stop' | 'replied' (on WhatsApp, or under our emails) | 'bounced' | null.
// A reply by email always stops, whatever a plan says: we may only read who wrote (Gmail's "metadata" permission), so
// STOP can't be told from another reply
async function heard(rec, keepOnReply) {
  const told = await followups().told(rec.lead.phone, rec.startedAt);
  if (told && !(told === 'replied' && keepOnReply)) return told;
  const ours = Object.values(rec.sent).map(x => x.gmailId).filter(Boolean);
  for (const id of threadsOf(rec)) {
    const msgs = await gmail.threadMessages(id);
    if (msgs.some(m => gmail.isBounce(m))) return 'bounced';
    if (msgs.some(m => !ours.includes(m.id))) return 'replied';
  }
  return null;
}

// Fee flow 17 (Shubhang, 6 Dec): the "Cal.com didn't answer" re-check is held to the morning (no night checks, no night
// email) and capped: after UNSURE_TRIES checks with no answer, that email is skipped (the "booked" mark is the best we
// know: never "you haven't paid" to someone who may have a call)
const UNSURE_TRIES = 12;
async function unsureLater(leadEventId, kind, payload, which) {
  const n = await store.incr(`unpaidunsure:${leadEventId}:${which}`, 8 * DAY).catch(() => UNSURE_TRIES);
  if (n >= UNSURE_TRIES) return 'skipped:cal-no-answer-' + n;
  await scheduler.schedule(kind, payload, t.holdToMorning(new Date(Date.now() + 60 * 60 * 1000), 'Asia/Kolkata').getTime());
  return 'later:cal-no-answer';
}

// The queued job for email n. Throws only when the queue should try again (Gmail or the store failed before sending).
async function run(leadEventId, n) {
  const rec = await store.get(seqKey(leadEventId));
  if (!rec) return 'no-record';
  if (rec.stopped) return 'stopped:' + rec.stopped;
  if (rec.plan) return 'on-the-plan';
  if (rec.sent[n]) {
    if (n === 4) await followups().finish('unpaid', leadEventId); // it went, and the step after it failed
    return 'sent';
  }
  const tr = cfg.nudgesEnabled() ? await followups().trackPlan('unpaid') : null;
  if (tr) return takeOver(leadEventId, rec, tr);
  if (!enabled()) return cfg.nudgesEnabled() ? 'skipped:copy-incomplete' : 'off';

  const why = await stopReason(rec);
  // Point 3 (6 Dec): Cal.com gave no answer and an old "booked" mark exists: this email waits an hour, then is checked again
  if (why === 'booked-unsure') return unsureLater(leadEventId, 'unpaid', { key: leadEventId, n }, 'u' + n);
  if (why) {
    await store.update(seqKey(leadEventId), { stopped: why });
    if (why === 'bounced') await require('./tasks').onBounceUnpaid(rec.lead).catch(() => {});
    if (why === 'replied' || why === 'stop') await followups().heardLater('unpaid', leadEventId).catch(err => console.error('⚠️ [Reply reminder not queued]:', logsafe.safe(err.message)));
    if (why === 'replied') await require('./odooleads').notePerson({ email: rec.lead.email, phone: rec.lead.phone, test: cfg.isTest(rec.lead.email) }, 'Replied to the unpaid follow-up: the emails stopped. Read their reply.').catch(() => {});
    return 'stopped:' + why;
  }

  if (n === 1) {
    const no = await begin(leadEventId, rec);
    if (no) return no;
  }

  // Fee flow 12 (6 Dec, small): claimed with an nx key first, so a double delivery of this job can't send it twice
  const claim = `unpaidsend:${leadEventId}:${n}`;
  if (!(await store.set(claim, 1, { nx: true, ttl: 8 * DAY }))) return 'duplicate';
  // Claimed before Gmail sends, so a retry never sends it twice (a claim with no "sent" means: maybe sent, stop)
  if (rec.sending && rec.sending[n]) { await store.update(seqKey(leadEventId), { stopped: 'unsure' }); return 'stopped:unsure'; }
  await store.update(seqKey(leadEventId), { sending: Object.assign({}, rec.sending, { [n]: Date.now() }) });
  const tpl = emails.unpaidEmail(n, { first: emails.firstName(rec.lead.name), link: `${cfg.siteUrl()}/?u=${rec.code}` });
  let sent;
  try {
    sent = await gmail.send({
      to: rec.lead.email, subject: tpl.subject, text: tpl.text, html: emails.toHtml(tpl.htmlText || tpl.text, tpl.boldLines),
      inReplyTo: n > 1 && rec.sent[1] ? rec.sent[1].messageId : undefined, threadId: n > 1 && rec.sent[1] ? rec.sent[1].threadId : undefined
    });
  } catch (err) {
    if (err.refused) await store.update(seqKey(leadEventId), { sending: Object.assign({}, rec.sending, { [n]: null }) }).catch(() => {});
    if (err.refused) await store.del(claim).catch(() => {}); // surely not sent: the queue's retry may send it
    throw err;
  }
  const sentRec = { at: Date.now(), gmailId: sent.id, threadId: sent.threadId, messageId: sent.messageId };
  const fresh = await store.get(seqKey(leadEventId));
  await store.update(seqKey(leadEventId), { sent: Object.assign({}, fresh.sent, { [n]: sentRec }) });
  console.log(`📧 [Unpaid follow-up ${n}]: sent`);

  if (n < 4) {
    const next = dueAt(n + 1, rec.startedAt, sentRec.at);
    await scheduler.schedule('unpaid', { key: leadEventId, n: n + 1 }, next);
    await followups().hold(rec.lead.email, lastLook(rec.startedAt));
  } else await followups().finish('unpaid', leadEventId);
  await followups().remember('unpaid', leadEventId, { lead: rec.lead, sent: Object.assign({}, fresh.sent, { [n]: sentRec }) });
  if (n === 3) await stillUnpaid(leadEventId, rec).catch(err => console.warn('⚠️ [Odoo, 24 hours not paid]:', logsafe.safe(err.message)));
  return 'sent';
}

// Before the first message: may this sequence start? '' or why not
async function begin(leadEventId, rec) {
  // One sequence per person (email OR WhatsApp number), for 7 days; a tester's newest visit has the email (startOver)
  for (const k of personKeys(rec).slice(0, isTestEmail(rec.lead.email) ? 1 : undefined)) {
    const owner = await store.get(k);
    if (owner && owner.id !== leadEventId) { await store.update(seqKey(leadEventId), { stopped: 'another-sequence' }); return 'skipped:another-sequence'; }
  }
  await holdPerson(leadEventId, rec, 7 * DAY);
  // The daily limit (ad traffic: Shubhang can raise NUDGE_DAILY_LIMIT); over it: no sequence, one alert a day
  const day = t.istDay();
  const over = (await store.incr('unpaidday:' + day, 2 * DAY)) > cfg.nudgeDailyLimit();
  rec.code = rec.code || await newCode(leadEventId);
  await store.update(seqKey(leadEventId), Object.assign({ code: rec.code }, over ? { stopped: 'daily-limit' } : {}));
  if (!over) return '';
  // No messages today, but Shubhang still gets "Payment pending: WhatsApp them" at +24 h (Fee flow 12, 4 Dec night). On a
  // plan it is queued from the start
  if (!rec.plan) {
    await followups().hold(rec.lead.email, dueAt(3, rec.startedAt));
    await scheduler.schedule('unpaid-reminder', { key: leadEventId }, dueAt(3, rec.startedAt))
      .catch(err => console.error('⚠️ [Payment pending reminder not queued]:', logsafe.safe(err.message)));
  }
  await alerts.send('Unpaid follow-up: daily limit reached',
    `${cfg.nudgeDailyLimit()} unpaid follow-up sequences have started today, so no more start today. Raise NUDGE_DAILY_LIMIT if this is real ad traffic; if not, it may be a bot.`, 'unpaidlimit:' + day).catch(() => {});
  return 'skipped:daily-limit';
}

// Shubhang set a plan while this person was getting the emails above: the plan goes on after the last one they got
async function takeOver(leadEventId, rec, tr) {
  const had = Object.assign({}, rec.sending, rec.sent); // "sending" with no "sent": maybe sent
  const n = Math.max(0, ...Object.keys(had).filter(k => had[k]).map(Number));
  if (n < 3) await scheduler.schedule('unpaid-reminder', { key: leadEventId }, dueAt(3, rec.startedAt));
  return 'plan:' + await followups().start('unpaid', leadEventId, tr, {
    lead: rec.lead, startedAt: rec.startedAt, sent: rec.sent, begun: n > 0, code: rec.code || await newCode(leadEventId),
    min: n ? Math.round(delays()[n - 1] / 60000) + 1 : 0, lastEmail: n ? had[n].at || had[n] : 0
  });
}

async function stillUnpaid(leadEventId, rec) {
  if (await followups().answered(rec.lead.phone, rec.startedAt)) return;
  const once = 'unpaidstill:' + leadEventId;
  if (!(await store.set(once, 1, { nx: true, ttl: 40 * DAY }))) return;
  try { await require('./odooleads').stillWaiting(followups().personOf(rec), 'not_paid', waLink(rec)); } catch (err) { await store.del(once).catch(() => {}); throw err; }
}

// 24 hours after step 1, for a sequence on a plan or one the daily limit stopped, only if they still haven't paid or
// booked. "Payment pending" from here only when no follow-ups go (Shubhang, 30 Dec): else it comes after the last one
async function runReminderOnly(leadEventId) {
  const rec = await store.get(seqKey(leadEventId));
  if (!rec || !rec.code) return 'no-record';
  if (rec.stopped && rec.stopped !== 'daily-limit' && rec.stopped !== 'unsure') return 'skipped:' + rec.stopped; // unsure: maybe sent
  const why = await stopReason(rec);
  if (why === 'booked-unsure') return unsureLater(leadEventId, 'unpaid-reminder', { key: leadEventId }, 'r');
  if (why) return 'skipped:' + why;
  if (await followups().answered(rec.lead.phone, rec.startedAt)) return 'skipped:replied'; // he has "Reply to them"
  await stillUnpaid(leadEventId, rec);
  if (!rec.plan && rec.stopped !== 'daily-limit') return followups().finish('unpaid', leadEventId); // the built-in emails
  if (rec.stopped !== 'daily-limit') {
    const plan = await followups().getPlan();
    const tr = plan.now.unpaid || plan.last.unpaid;
    if (tr && followups().going(tr) && rec.token !== 'end') return 'follow-ups-going';
  }
  if (!(await store.set(followups().overKey('unpaid', leadEventId), 1, { nx: true, ttl: 40 * DAY }))) return 'already';
  try { await paymentPendingReminder(rec); } catch (err) { await store.del(followups().overKey('unpaid', leadEventId)).catch(() => {}); throw err; }
  return 'reminder';
}

// WhatsApp with a message ready to send
function waLink(rec) {
  const first = emails.firstName(rec.lead.name) || 'there';
  const msg = `Hi ${first}, it’s Shubhang from Sahajta AI. You started booking your Lead Conversion Clarity Call but the ₹299 (incl. GST) payment didn’t go through. Here’s your link to finish it: ${cfg.siteUrl()}/?u=${rec.code}`;
  return emails.whatsappLink(cal().normPhone(rec.lead.phone) || rec.lead.phone, msg);
}
// "Payment pending: WhatsApp them" in Odoo, due today
const paymentPendingReminder = (rec) => require('./odooleads').paymentPendingReminder(followups().personOf(rec), waLink(rec));

// /?u={code}: the first name only, and only while unpaid
async function lookup(code) {
  if (!codeRegex.test(String(code || ''))) return null;
  const c = await store.get('followup:' + code);
  if (!c || !c.id) return null;
  const rec = await store.get(seqKey(c.id));
  if (!rec) return null;
  if (await stopReason(Object.assign({}, rec, { sent: {} })).catch(() => null) === 'paid') return null;
  return { id: c.id, rec, firstName: emails.firstName(rec.lead.name) };
}

module.exports = { waLink, threadsOf, begin, holdPerson, heard, runReminderOnly, arm, run, lookup, stopReason, enabled, dueAt, delays };
