// The Odoo reminders this site makes (Shubhang, 30 Dec): what each one says, when it is due, and if it is on. He changes
// them from Claude: the WhatsApp inbox sends the change to POST /api/reminders. The code keeps when each one is made;
// lib/odooleads.js upsertReminder makes and moves them.
const store = require('./store');
const odoo = require('./odoo');
const logsafe = require('./logsafe');

// { set: { id: what he changed }, own: [the ones he added], titles: { id: { starts, list: every title it ever had } },
//   history: [{ at, by, what, set, own }], newest first }
const KEY = 'odoo:reminders';
const HISTORY = 10;
const CALL = 'the day of the call';
const LINK = '{link}'; // the WhatsApp link with the ready message

// What can start one of his own. link: {link} works in its note
const EVENTS = {
  not_paid: { starts: '24 hours after step 1, if they still did not pay, reply or say STOP', from: 'that day', link: true },
  paid_no_time: { starts: '24 hours after paying, if they still did not pick a time, reply or say STOP', from: 'that day', link: true },
  follow_ups_finished: { starts: 'No follow-up is left, and they did not pay (or paid and did not pick a time), reply or say STOP', from: 'that day', link: true },
  replied: { starts: 'They reply on WhatsApp or by email, and did not pay yet, or paid and did not pick a time', from: 'that day' },
  call_booked: { starts: 'A call is booked', from: 'the day they book' },
  call_moved: { starts: 'A call is moved to a new time', from: 'the day they move it' },
  call_cancelled: { starts: 'A call is cancelled', from: 'the day it is cancelled (after 7 pm: the next day)' },
  call_over: { starts: 'The call is over. It is made when the call is booked, and follows a moved call', from: CALL }
};
const inEvent = (event, x) => Object.assign({ event }, EVENTS[event], x);
const today = (starts, x) => Object.assign({ starts, from: 'that day', days: 0, note: '' }, x);

// title: also the name the code uses for it. sms: its switch for leads who are not on WhatsApp ("SMS/Call: ...").
// note: as shown to him; the code may write a closer one, until he sets his own
const BUILT_IN = [
  inEvent('call_over', { id: 'evening-before', starts: 'A call is booked. It follows a moved call', title: 'WhatsApp: personal message (evening before the call)', days: -1, on: false, sms: true, note: 'Send around 7–8 pm. Confirm the time and share the Meet link.' }),
  inEvent('call_over', { id: 'call-day', starts: 'A call is booked. It follows a moved call', title: 'WhatsApp: call-day reminder', days: 0, on: false, sms: true, note: 'Send in the morning. Remind them of today\'s call time.' }),
  inEvent('call_over', { id: 'after-call', starts: 'A call is booked. It follows a moved call', title: 'After the call: update the stage', days: 0, note: 'Held: Qualified, or Lost (Junk). Missed: back to Replied. Never rebooks: Lost (No-show).' }),
  { id: 'payment-pending', starts: EVENTS.follow_ups_finished.starts + ' (did not pay). If the follow-ups are off or the daily limit is reached: 24 hours after step 1, due that day', from: 'that day', link: true, title: 'Payment pending: WhatsApp them', days: 1, note: `The follow-ups are finished: not paid, no reply. WhatsApp them (message ready): ${LINK}` },
  { id: 'did-not-book', starts: EVENTS.follow_ups_finished.starts + ' (paid, no time). If the follow-ups are off: when they leave the page, due that day', from: 'that day', link: true, title: 'WhatsApp: follow up (didn\'t book)', days: 1, note: `They paid, but no time picked and no reply after the follow-ups. WhatsApp them (message ready): ${LINK}` },
  today(EVENTS.replied.starts, { id: 'reply', title: 'Reply to them', note: 'They replied to the follow-ups. Read it on WhatsApp or in the email.' }),
  today('A call is cancelled', { id: 'rebook', from: EVENTS.call_cancelled.from, title: 'WhatsApp: get the call rebooked', note: 'They cancelled the call. WhatsApp them to book a new time.' }),
  today('8 am: an open lead has no reminder, and no follow-up is still to come', { id: 'next-step', title: 'Next step: plan what\'s next for this lead' }),
  today('One of our emails bounced', { id: 'bounced', title: 'WhatsApp: email bounced, ask for the right email' }),
  today('They fill the form again and a call is already booked', { id: 'form-again', title: 'Check why they filled the form again' }),
  today('A lost lead fills the form again', { id: 'came-back', title: 'Came back: read the history first' }),
  today('A past client fills the form', { id: 'past-client', title: 'Past client is back: check what they need' }),
  today('The page could not show the open times', { id: 'open-times', title: 'WhatsApp: share open times (the booking form didn\'t load)' }),
  today('Old emails only: they replied, and there is no answer from us after 1 day', { id: 'reply-email', title: 'Reply to their email' }),
  today('The lead reaches Proposal Sent', { id: 'proposal', title: 'Update Expected Revenue and MRR to the proposal amount' })
].map(x => Object.assign({ on: true }, x));

const uniq = (list) => [...new Set(list)];
const isSms = (title) => odoo.baseTitle(title) !== title;

function build(saved) {
  const s = Object.assign({ set: {}, own: [], titles: {} }, saved);
  const items = BUILT_IN.map(b => Object.assign({}, b, { key: b.title, hisNote: null }, s.set[b.id], s.set[b.id] && s.set[b.id].note != null ? { hisNote: s.set[b.id].note } : {}))
    .concat(s.own.map(o => inEvent(o.event, Object.assign({ key: o.id, own: true, hisNote: o.note }, o))));
  // Every title a reminder has or ever had: an old one still open on a lead is found, moved and removed too
  const titlesOf = (x) => uniq([x.title].concat(x.own ? [] : [x.key], (s.titles[x.id] || { list: [] }).list));
  const byTitle = (title) => items.find(x => x.key === title) || items.find(x => titlesOf(x).includes(odoo.baseTitle(title)) || titlesOf(x).includes(title));
  return {
    items, titlesOf,
    get: byTitle,
    // Is the reminder with this title on? A "SMS/Call: " one can have its own switch
    on: (title) => { const x = byTitle(title); return !x || (isSms(title) && x.sms !== undefined ? x.sms : x.on); },
    expand: (titles) => uniq(titles.flatMap(v => { const x = byTitle(v); return x ? [v].concat(titlesOf(x)) : [v]; })),
    all: odoo.withTwins(odoo.OUR_REMINDERS.concat(items.map(x => x.title), Object.values(s.titles).flatMap(x => x.list))),
    // Every title of the ones he added for these events, also of one he has removed since
    ownTitles: (events) => uniq(s.own.filter(x => events.includes(x.event)).map(x => x.title).concat(Object.entries(s.titles).filter(([id, x]) => id.startsWith('own-') && events.includes(x.event)).flatMap(([, x]) => x.list)))
  };
}

// The store does not answer: the reminders as they were built
async function catalog() {
  return build(await store.get(KEY).catch(err => { console.warn('⚠️ [Odoo reminders]:', logsafe.safe(err.message)); return null; }));
}

const no = (error) => ({ status: 400, body: { ok: false, error } });
const view = (x) => Object.assign({ id: x.id, title: x.title, on: x.on }, x.sms === undefined ? {} : { onNotOnWhatsapp: x.sms },
  { starts: x.starts, due: x.days ? `${Math.abs(x.days)} day${Math.abs(x.days) === 1 ? '' : 's'} ${x.days < 0 ? 'before' : 'after'} ${x.from}` : x.from, days: x.days, note: x.note || '' }, x.own ? { yours: true, event: x.event } : {});
function shown(saved) {
  return {
    ok: true, reminders: build(saved).items.map(view), canStart: Object.fromEntries(Object.entries(EVENTS).map(([k, v]) => [k, v.starts])),
    versions: ((saved && saved.history) || []).map((h, i) => ({ version: i + 1, until: new Date(h.at).toISOString(), changedBy: h.by, change: h.what }))
  };
}

// What is wrong with a reminder as it would be, or ''
function wrong(x, cat) {
  if (typeof x.title !== 'string' || !x.title.trim() || x.title.length > 100 || /[\r\n]/.test(x.title)) return 'title: 1 to 100 letters, on one line';
  if (x.title.startsWith('SMS/Call: ')) return 'title: "SMS/Call: " is only for the copies the website makes for leads who are not on WhatsApp';
  if (x.sms !== undefined && !x.title.startsWith('WhatsApp: ')) return 'title: this one must start with "WhatsApp: ". Leads who are not on WhatsApp get it as "SMS/Call: ..."';
  const other = cat.items.find(o => o.id !== x.id && cat.titlesOf(o).includes(x.title));
  if (other) return `title: "${x.title}" is, or was, the title of "${other.id}"`;
  if (!cat.items.some(o => o.id === x.id && cat.titlesOf(o).includes(x.title)) && cat.all.includes(x.title)) return `title: "${x.title}" was used before by another reminder`;
  if (x.note != null && (typeof x.note !== 'string' || x.note.length > 1000)) return 'note: at most 1000 letters';
  const holes = String(x.note || '').match(/\{[^{}]*\}/g) || [];
  if (holes.some(h => h !== LINK || !x.link)) return `note: ${x.link ? 'only {link} can be used (the WhatsApp link with the ready message)' : 'no { } words here'}`;
  const low = x.from === CALL ? -30 : 0;
  if (!Number.isInteger(x.days) || x.days < low || x.days > 60) return `days: a whole number from ${low} to 60`;
  if (typeof x.on !== 'boolean' || (x.sms !== undefined && typeof x.sms !== 'boolean')) return 'on: true or false';
  return '';
}

const FIELDS = { on: 'on', onNotOnWhatsapp: 'sms', title: 'title', note: 'note', days: 'days' };
// body: { action: 'show' } | { action: 'change', change: [{ id, on, onNotOnWhatsapp, title, note, days }], add: { event, title, note, days }, remove: id }
//   | { action: 'restore', version: 1.. or 'built_in' } | { action: 'test', id, lead }
async function update(body) {
  const b = body || {};
  if (b.action !== 'change' && b.action !== 'restore') return work(b);
  // One change at a time, so none is lost
  if (!(await store.set(KEY + ':lock', 1, { nx: true, ttl: 30 }))) return { status: 409, body: { ok: false, error: 'Another change is being saved. Try again in a moment' } };
  try { return await work(b); } finally { await store.del(KEY + ':lock').catch(() => {}); }
}
async function work(b) {
  const saved = Object.assign({ set: {}, own: [], titles: {}, history: [] }, await store.get(KEY));
  if (!b.action || b.action === 'show') return { status: 200, body: shown(saved) };
  if (b.action === 'test') return require('./odooleads').testReminder(b);
  const next = JSON.parse(JSON.stringify(saved));
  const what = [];

  if (b.action === 'restore') {
    const old = b.version === 'built_in' ? { set: {}, own: [] } : saved.history[Number(b.version) - 1];
    if (!old) return no(`There is no version ${b.version}`);
    Object.assign(next, { set: old.set, own: old.own });
    what.push(b.version === 'built_in' ? 'back to the built-in ones' : 'back to version ' + b.version);
  } else if (b.action === 'change') {
    for (const c of [].concat(b.change || [])) {
      const x = c && build(next).items.find(i => i.id === c.id);
      if (!x) return no(`There is no reminder "${c && c.id}"`);
      const bad = Object.keys(c).filter(k => k !== 'id' && !FIELDS[k]);
      if (bad.length || ('onNotOnWhatsapp' in c && x.sms === undefined)) return no(`"${x.id}" has no setting "${bad[0] || 'onNotOnWhatsapp'}"`);
      const patch = Object.fromEntries(Object.entries(c).filter(([k]) => k !== 'id').map(([k, v]) => [FIELDS[k], typeof v === 'string' ? v.trim() : v]));
      const err = wrong(Object.assign({}, x, patch), build(next));
      if (err) return no(`"${x.id}": ${err}`);
      if (x.own) Object.assign(next.own.find(o => o.id === x.id), patch);
      else {
        next.set[x.id] = Object.assign({}, next.set[x.id], patch);
        if (next.set[x.id].note === null) delete next.set[x.id].note; // back to the built-in note
      }
      what.push(`${x.id}: ${Object.keys(c).filter(k => k !== 'id').join(', ')}`);
    }
    if (b.add) {
      if (!EVENTS[b.add.event]) return no('event: one of ' + Object.keys(EVENTS).join(', '));
      if (next.own.length >= 20) return no('At most 20 of your own');
      let n = 1;
      while (next.titles['own-' + n]) n++; // a number is never used again: its old titles belong to it
      const x = { id: 'own-' + n, event: b.add.event, title: String(b.add.title || '').trim(), note: String(b.add.note || '').trim(), days: b.add.days === undefined ? 0 : b.add.days, on: b.add.on !== false };
      const err = wrong(inEvent(x.event, x), build(next));
      if (err) return no(err);
      next.own.push(x);
      what.push('added ' + x.id);
    }
    if (b.remove) {
      if (!next.own.some(o => o.id === b.remove)) return no('Only one you added can be removed. Switch a built-in one off instead');
      next.own = next.own.filter(o => o.id !== b.remove);
      what.push('removed ' + b.remove);
    }
    if (!what.length) return no('Nothing to change');
  } else return no('Unknown action');

  for (const x of build(next).items) next.titles[x.id] = { event: x.event || '', list: uniq(((next.titles[x.id] || {}).list || []).concat(x.title)) };
  next.history = [{ at: Date.now(), by: String(b.by || '').slice(0, 100), what: what.join('; '), set: saved.set, own: saved.own }].concat(saved.history).slice(0, HISTORY);
  await store.set(KEY, next);
  return { status: 200, body: shown(next) };
}

module.exports = { catalog, update, LINK };
