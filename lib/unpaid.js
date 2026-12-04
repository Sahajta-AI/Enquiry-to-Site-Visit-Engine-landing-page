// Fee flow 12: the unpaid follow-up. Step 1 is done (name, email, WhatsApp) but no payment 15 minutes later: four
// emails at +15 min, +8 h, +24 h and +48 h, each with the person's own pay link /?u={code}. Emails 2 to 4 are replies
// under email 1. At +24 h Shubhang also gets an Odoo reminder "Payment pending: WhatsApp them" with a ready message.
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
const payments = () => require('./payments');
const cal = () => require('./cal');

// When each email is due, from the moment step 1 was saved (minutes; NUDGE_TEST_WAITS shortens them on previews)
function delays() {
  const w = cfg.nudgeTestWaits();
  if (w) return [w.first, w.first + w.second, w.first + 2 * w.second, w.first + 3 * w.second];
  return [15 * 60 * 1000, (15 / 60 + 8) * HOUR_MS, (15 / 60 + 24) * HOUR_MS, (15 / 60 + 48) * HOUR_MS];
}
// No email goes at night: held to 8 am IST, email 1 too (Fee flow 12, 4 Dec night)
function dueAt(n, startedAt) {
  const due = new Date(startedAt + delays()[n - 1]);
  return cfg.nudgeTestWaits() ? due.getTime() : t.holdToMorning(due, 'Asia/Kolkata').getTime();
}

function enabled() { return cfg.nudgesEnabled() && emails.UNPAID_COPY_COMPLETE; }

// Called after /api/lead saved step 1: queue the +15-minute check (once per visit)
async function arm(leadEventId, lead) {
  if (!cfg.nudgesEnabled()) return 'off';
  if (!(await store.set(seqKey(leadEventId), { leadEventId, lead: { name: lead.name, email: lead.email, phone: lead.whatsapp_number }, startedAt: Date.now(), sent: {} }, { nx: true, ttl: 8 * DAY }))) return 'already';
  await scheduler.schedule('unpaid', { key: leadEventId, n: 1 }, dueAt(1, Date.now()));
  return 'armed';
}

// Why this person must get no more: 'paid' | 'booked' | 'replied' | 'bounced' | null
async function stopReason(rec) {
  const p = payments();
  const r = await p.root(rec.leadEventId).catch(() => null);
  if (r && r.rec.status === 'paid') return 'paid';
  // Fee flow 12 (4 Dec night): an unused payment or a real upcoming call stops it; an old "paid once" or "booked once"
  // mark (90 / 30 days) no longer does, so someone back with no call and no payment gets the follow-up
  if (await p.entitlementFor(rec.lead.email, rec.lead.phone).catch(() => null)) return 'paid';
  if (await store.get('bounced:' + norm(rec.lead.email)).catch(() => null)) return 'bounced';
  if (cal().configured()) {
    let dup = null;
    try { dup = await cal().upcomingForPerson(rec.lead.email, rec.lead.phone, { maxWaitMs: 4000 }); } catch (e) {
      // Cal.com didn't answer: the "booked" mark is the best we know, rather than emailing someone with a call
      if (await store.get('booked:' + norm(rec.lead.email))) return 'booked';
    }
    if (dup) return 'booked';
  } else if (await store.get('booked:' + norm(rec.lead.email))) return 'booked';
  if (rec.sent[1] && rec.sent[1].threadId) {
    const ours = Object.values(rec.sent).map(x => x.gmailId).filter(Boolean);
    const msgs = await gmail.threadMessages(rec.sent[1].threadId);
    if (msgs.some(m => gmail.isBounce(m))) return 'bounced';
    if (msgs.some(m => !ours.includes(m.id))) return 'replied';
  }
  return null;
}

// The queued job for email n. Throws only when the queue should try again (Gmail or the store failed before sending).
async function run(leadEventId, n) {
  const rec = await store.get(seqKey(leadEventId));
  if (!rec) return 'no-record';
  if (rec.stopped) return 'stopped:' + rec.stopped;
  if (rec.sent[n]) return 'sent';
  if (!enabled()) return cfg.nudgesEnabled() ? 'skipped:copy-incomplete' : 'off';

  const why = await stopReason(rec);
  if (why) {
    await store.update(seqKey(leadEventId), { stopped: why });
    if (why === 'bounced') await require('./tasks').onBounceUnpaid(rec.lead).catch(() => {});
    if (why === 'replied') await require('./odooleads').notePerson({ email: rec.lead.email, phone: rec.lead.phone, test: cfg.isTest(rec.lead.email) }, 'Replied to the unpaid follow-up: the emails stopped. Read their reply.').catch(() => {});
    return 'stopped:' + why;
  }

  if (n === 1) {
    // One sequence per person (email OR WhatsApp number), for 7 days
    const keys = ['unpaidperson:' + norm(rec.lead.email)].concat(cal().normPhone(rec.lead.phone) ? ['unpaidperson:' + cal().normPhone(rec.lead.phone)] : []);
    for (const k of keys) {
      const owner = await store.get(k);
      if (owner && owner.id !== leadEventId) { await store.update(seqKey(leadEventId), { stopped: 'another-sequence' }); return 'skipped:another-sequence'; }
    }
    for (const k of keys) await store.set(k, { id: leadEventId }, { ttl: 7 * DAY });
    // The daily limit (ad traffic: Shubhang can raise NUDGE_DAILY_LIMIT); over it: no sequence, one alert a day
    const day = t.istDay();
    if ((await store.incr('unpaidday:' + day, 2 * DAY)) > cfg.nudgeDailyLimit()) {
      // No emails today, but Shubhang still gets "Payment pending: WhatsApp them" at +24 h (Fee flow 12, 4 Dec night)
      const code = crypto.randomBytes(16).toString('base64url');
      await store.set('followup:' + code, { id: leadEventId }, { ttl: 30 * DAY });
      await store.update(seqKey(leadEventId), { stopped: 'daily-limit', code });
      await scheduler.schedule('unpaid-reminder', { key: leadEventId }, dueAt(3, rec.startedAt))
        .catch(err => console.error('⚠️ [Payment pending reminder not queued]:', logsafe.safe(err.message)));
      await alerts.send('Unpaid follow-up: daily limit reached',
        `${cfg.nudgeDailyLimit()} unpaid follow-up sequences have started today, so no more start today. Raise NUDGE_DAILY_LIMIT if this is real ad traffic; if not, it may be a bot.`, 'unpaidlimit:' + day).catch(() => {});
      return 'skipped:daily-limit';
    }
    const code = crypto.randomBytes(16).toString('base64url'); // 128 bits, holds no name, email or number
    await store.set('followup:' + code, { id: leadEventId }, { ttl: 30 * DAY });
    await store.update(seqKey(leadEventId), { code });
    rec.code = code;
  }

  // Claimed before Gmail sends, so a retry never sends it twice (a claim with no "sent" means: maybe sent, stop)
  if (rec.sending && rec.sending[n]) { await store.update(seqKey(leadEventId), { stopped: 'unsure' }); return 'stopped:unsure'; }
  await store.update(seqKey(leadEventId), { sending: Object.assign({}, rec.sending, { [n]: Date.now() }) });
  const tpl = emails.unpaidEmail(n, { first: String(rec.lead.name || '').trim().split(/\s+/)[0], link: `${cfg.siteUrl()}/?u=${rec.code}` });
  let sent;
  try {
    sent = await gmail.send({
      to: rec.lead.email, subject: tpl.subject, text: tpl.text, html: emails.toHtml(tpl.htmlText || tpl.text, tpl.boldLines),
      inReplyTo: n > 1 && rec.sent[1] ? rec.sent[1].messageId : undefined, threadId: n > 1 && rec.sent[1] ? rec.sent[1].threadId : undefined
    });
  } catch (err) {
    if (err.refused) await store.update(seqKey(leadEventId), { sending: Object.assign({}, rec.sending, { [n]: null }) }).catch(() => {});
    throw err;
  }
  const sentRec = { at: Date.now(), gmailId: sent.id, threadId: sent.threadId, messageId: sent.messageId };
  const fresh = await store.get(seqKey(leadEventId));
  await store.update(seqKey(leadEventId), { sent: Object.assign({}, fresh.sent, { [n]: sentRec }) });
  console.log(`📧 [Unpaid follow-up ${n}]: sent`);

  if (n === 3) await paymentPendingReminder(rec).catch(err => console.warn('⚠️ [Payment pending reminder]:', logsafe.safe(err.message)));
  if (n < 4) await scheduler.schedule('unpaid', { key: leadEventId, n: n + 1 }, dueAt(n + 1, rec.startedAt));
  return 'sent';
}

// The reminder alone, for a sequence the daily limit stopped: only if they still haven't paid or booked
async function runReminderOnly(leadEventId) {
  const rec = await store.get(seqKey(leadEventId));
  if (!rec || !rec.code) return 'no-record';
  const why = await stopReason(Object.assign({}, rec, { sent: {} }));
  if (why) return 'skipped:' + why;
  await paymentPendingReminder(rec);
  return 'reminder';
}

// +24 h: "Payment pending: WhatsApp them" in Odoo, due today, with a message ready to send
async function paymentPendingReminder(rec) {
  const first = String(rec.lead.name || '').trim().split(/\s+/)[0] || 'there';
  const msg = `Hi ${first}, it’s Shubhang from Sahajta AI. You started booking your Lead Conversion Clarity Call but the ₹299 + GST payment didn’t go through. Here’s your link to finish it: ${cfg.siteUrl()}/?u=${rec.code}`;
  const wa = emails.whatsappLink(cal().normPhone(rec.lead.phone) || rec.lead.phone, msg);
  return require('./odooleads').paymentPendingReminder({ email: rec.lead.email, phone: rec.lead.phone, test: cfg.isTest(rec.lead.email) }, wa);
}

// /?u={code}: the first name only, and only while unpaid
async function lookup(code) {
  if (!codeRegex.test(String(code || ''))) return null;
  const c = await store.get('followup:' + code);
  if (!c || !c.id) return null;
  const rec = await store.get(seqKey(c.id));
  if (!rec) return null;
  if (await stopReason(Object.assign({}, rec, { sent: {} })).catch(() => null) === 'paid') return null;
  return { id: c.id, rec, firstName: String(rec.lead.name || '').trim().split(/\s+/)[0] };
}

module.exports = { runReminderOnly, arm, run, lookup, stopReason, enabled, dueAt, delays };
