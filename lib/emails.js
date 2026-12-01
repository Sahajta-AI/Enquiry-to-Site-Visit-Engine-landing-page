// The words of the automatic emails (Thank-you Page Brief v1, part 8). Use the words exactly.
const t = require('./time');
const qualify = require('./qualify');

const CALL = 'Lead Conversion Clarity Call';

// Message the page's confirm buttons type, also used in the email's WhatsApp link (part 4 and part 6)
function confirmMessage(first, d, tz) {
  return `YES, confirming my ${CALL} on ${d.dayShort} at ${d.time}${t.isIndia(tz) ? '' : ' ' + d.zone}.${first ? ' ' + first : ''}`;
}

function whatsappLink(number, message) {
  const n = String(number || '919731173205').replace(/\D/g, '');
  return `https://wa.me/${n}?text=${encodeURIComponent(message)}`;
}

// A short link for the HTML copy only: [[label|url]]
function link(label, url) {
  return `[[${label}|${url}]]`;
}

const MEET_FALLBACK = 'The Google Meet link is in your calendar invite.';

// 8.1 The booking email
function bookingEmail(c) {
  const when = `${c.d.time} ${c.d.zone}`;
  const first = c.videoSet
    ? `1. Watch the short video: ${c.preCallLink}`
    : `1. See what to expect: ${c.preCallLink}`;
  const meet = c.meetLink || MEET_FALLBACK;
  const text = [
    `Hi ${c.first}, it’s Shubhang from Sahajta AI. Thanks for booking your ${CALL}.`,
    '',
    `It’s scheduled for ${c.d.dayLong}, at ${when} (45 minutes), on Google Meet:`,
    meet,
    '',
    'On this call, we’ll do three things:',
    '',
    '1. Map your lead journey',
    '   How leads come in today, and what happens between “new lead” and “site visit”.',
    '',
    '2. Find where leads go cold',
    '   Whether it’s late replies, too few follow-ups, no-shows or the handover: where your leads are slipping away.',
    '',
    '3. Build a plan to fix it',
    '   A clear path to close those gaps, so more of the leads you’ve already paid for turn into site visits.',
    '',
    'Before we meet:',
    first,
    `2. Confirm your spot on WhatsApp, if you haven’t already: ${c.waLink}`,
    c.rel === 'today'
      ? '3. If you can, keep last month’s ad spend, leads and site visits handy.' // a same-day call: no time to prepare
      : '3. Have three numbers from last month ready: your ad spend, how many leads you got, and how many became site visits.',
    '',
    'If you need to move the time, please reschedule before the call here:',
    c.reschedLink,
    '',
    c.rel === 'today' ? 'See you today,' : c.rel === 'tomorrow' ? 'See you tomorrow,' : `See you on ${c.d.weekday},`,
    'Shubhang'
  ].join('\n');
  // The HTML copy shows short link text; the plain-text copy keeps the full links
  const htmlText = text
    .replace(meet + '\n', () => (c.meetLink ? link('Join on Google Meet', c.meetLink) : meet) + '\n')
    .replace(first, () => '1. ' + link(c.videoSet ? 'Watch the short video' : 'See what to expect', c.preCallLink))
    .replace(`: ${c.waLink}`, () => ': ' + link('Confirm on WhatsApp', c.waLink))
    .replace('please reschedule before the call here:\n' + c.reschedLink, () => 'please reschedule before the call: ' + link('Reschedule here', c.reschedLink));
  return {
    subject: `Your ${CALL} is scheduled for ${c.d.dayShort}, ${when}`,
    text,
    htmlText,
    boldLines: ['1. Map your lead journey', '2. Find where leads go cold', '3. Build a plan to fix it']
  };
}

// 8.2 The second email, a reply under the first
function secondEmail(c) {
  const when = `${c.d.time} ${c.d.zone}`;
  const meetLine = c.meetLink ? `Here’s the Google Meet link: ${c.meetLink}` : MEET_FALLBACK;
  const text = [
    `Hi ${c.first},`,
    '',
    `Shubhang here. I’ll be on the call with you myself, on ${c.d.dayLong}, at ${when}. Looking forward to it.`,
    '',
    meetLine,
    '',
    'If you have any questions before then, just reply here.',
    '',
    'See you then,',
    'Shubhang'
  ].join('\n');
  const htmlText = c.meetLink ? text.replace(meetLine, () => 'Here’s the Google Meet link: ' + link('Join on Google Meet', c.meetLink)) : text;
  return { subject: 'Re: ' + c.firstSubject, text, htmlText, boldLines: [] };
}

// A moved call (Booking Rescheduled): one email from Shubhang with the new time
function movedEmail(c) {
  const when = `${c.d.time} ${c.d.zone}`;
  const meetLine = c.meetLink ? `Here’s the Google Meet link: ${c.meetLink}` : MEET_FALLBACK;
  const text = [
    `Hi ${c.first},`,
    '',
    `Shubhang here. Your call is now rescheduled to ${c.d.dayLong}, at ${when}. I’ll be on the call with you myself. Looking forward to it.`,
    '',
    meetLine,
    '',
    'If you have any questions before then, just reply here.',
    '',
    'See you then,',
    'Shubhang'
  ].join('\n');
  const htmlText = c.meetLink ? text.replace(meetLine, () => 'Here’s the Google Meet link: ' + link('Join on Google Meet', c.meetLink)) : text;
  return { subject: `Your call is moved to ${c.d.dayShort} at ${when}`, text, htmlText, boldLines: [] };
}

// 8.3 The first nudge
function nudge1Email(c) {
  const text = [
    `Hi ${c.first}, it’s Shubhang from Sahajta AI.`,
    '',
    `You started booking your ${CALL}, but didn’t pick a time.`,
    '',
    'It takes 30 seconds. Pick yours here:',
    c.link,
    '',
    'On the call, we’ll:',
    '1. Map your lead journey',
    '2. Find where leads go cold',
    '3. Build a plan to fix it',
    '',
    'If none of the times work for you, just reply with one that does.',
    '',
    'Shubhang'
  ].join('\n');
  return { subject: 'One step left: pick a time for your call', text, boldLines: [] };
}

// 8.3 The second nudge, a reply under the first
function nudge2Email(c) {
  const text = [
    `Hi ${c.first},`,
    '',
    'Quick one.',
    '',
    'Every lead that waits is ad money you’ve already spent. On the call, we’ll find where yours go cold, and how to fix it.',
    '',
    'Pick a time here:',
    c.link,
    '',
    'Not the right time? Just reply and tell me. No problem at all.',
    '',
    'Shubhang'
  ].join('\n');
  return { subject: 'Re: One step left: pick a time for your call', text, boldLines: [] };
}

// The email to Shubhang about someone who didn't book (part 7)
function leaveEmail(kind, lead, nudgeLine) {
  const subject = kind === 'no_times'
    ? `No times shown: ${lead.name}, ${lead.company}`
    : `Didn’t book: ${lead.name}, ${lead.company}`;
  const lines = [
    `Name: ${lead.name}`,
    `Company: ${lead.company}`,
    `Email: ${lead.email}`,
    `WhatsApp: ${lead.whatsapp_number}`,
    // The words they picked on screen, not the saved values
    `What’s happening right now: ${lead.q1_situation ? qualify.shownAnswer(lead.q1_situation) : 'N/A'}`,
    `When they’d want it running: ${lead.q2_urgency ? qualify.shownAnswer(lead.q2_urgency) : 'N/A'}`
  ];
  if (nudgeLine) lines.push('', nudgeLine);
  return { subject, text: lines.join('\n'), boldLines: [] };
}

const NUDGE_STARTED_LINE = 'They get our two nudge emails unless they book or reply.';
const NUDGE_NONE_LINE = 'No nudge emails for them: WhatsApp them yourself.';

// ---- HTML copy: no design, no images; only the named lines in bold; the WhatsApp link shown short ----
function esc(s) {
  return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

function toHtml(text, boldLines) {
  const bold = new Set(boldLines || []);
  const body = text.split('\n').map(line => {
    const named = [];
    let h = esc(line.replace(/\[\[([^|\]]+)\|([^\]\s]+)\]\]/g, (m, label, url) => {
      named.push(`<a href="${esc(url)}">${esc(label)}</a>`);
      return `\u0000${named.length - 1}\u0000`;
    }));
    h = h.replace(/https?:\/\/[^\s<]+/g, (u) => {
      const shown = /^https:\/\/wa\.me\/(\d+)/.test(u) ? 'wa.me/' + u.match(/^https:\/\/wa\.me\/(\d+)/)[1] : u;
      return `<a href="${u}">${shown}</a>`;
    });
    h = h.replace(/\u0000(\d+)\u0000/g, (m, i) => named[+i]);
    h = h.replace(/^( +)/, (m) => '&nbsp;'.repeat(m.length));
    if (bold.has(line)) h = `<b>${h}</b>`;
    return h;
  }).join('<br>\n');
  return `<div>${body}</div>`;
}

// Fee flow 07: paid ₹299 but didn't pick a time. 30 minutes after the payment, then 24 hours later.
// Shubhang's words exactly (Notion comment, 1 Dec). A blank first name reads "there".
function payRecoveryEmail(c) {
  const text = [
    `Hi ${c.first || 'there'}, this is Shubhang from Sahajta AI.`,
    '',
    'I got your ₹299 fee. Thank you.',
    '',
    'Your call is not booked yet. Please pick a time here:',
    c.link,
    '',
    'It takes about a minute.',
    '',
    'On the call, we will:',
    '1. See how your leads come in',
    '2. Find where they go cold',
    '3. Make a plan to fix it',
    '',
    'Link not working? Or no time suits you? Just reply with a time. I will book it or send you the closest one.',
    '',
    'Talk soon,',
    'Shubhang'
  ].join('\n');
  return { subject: 'Got your ₹299. Next: pick a time', text, boldLines: [] };
}

function payReminderEmail(c) {
  const text = [
    `Hi ${c.first || 'there'}, Shubhang here.`,
    '',
    'Thanks again for paying the ₹299 fee.',
    '',
    'Your call is not booked yet. Please pick a time here:',
    c.link,
    '',
    'It takes about a minute.',
    '',
    'On the call, we will find where your leads go cold. Then we will plan how to fix it.',
    '',
    'Link not working? Or no time suits you? Just reply with a time. I will book it or send you the closest one.',
    '',
    'Talk soon,',
    'Shubhang'
  ].join('\n');
  return { subject: 'Your call still needs a time', text, boldLines: [] };
}

module.exports = {
  CALL, MEET_FALLBACK, confirmMessage, whatsappLink, bookingEmail, secondEmail, movedEmail, nudge1Email, nudge2Email, payRecoveryEmail, payReminderEmail,
  leaveEmail, NUDGE_STARTED_LINE, NUDGE_NONE_LINE, toHtml, esc
};
