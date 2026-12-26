// The words of the automatic emails (Thank-you Page Brief v1, part 8). Use the words exactly.
const t = require('./time');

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

// Fee flow 12: the booking email's "not a free consultation" line (Shubhang's full copy, 3 Dec)
const FREE_CONSULTATION_LINE = 'Just so you know, this call isn’t a free consultation. The setup and the work start once we start working together.';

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
    // Fee flow 12 (added line 1 of 2): only for a paid booking
    ...(c.paid ? [c.oldFee ? 'We’ve received your application fee. If we work together, it comes off your first bill.' : 'We’ve received your ₹299 (incl. GST) application fee. If we work together, the ₹299 comes off your first bill.', ''] : []),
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
    // Fee flow 12 (added line 2 of 2)
    ...(c.paid && FREE_CONSULTATION_LINE ? [FREE_CONSULTATION_LINE, ''] : []),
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
// Fee flow 12: step 1's details and the payment's status (the old Q1/Q2 lines are retired)
function leaveEmail(kind, lead, nudgeLine, payStatus) {
  const subject = kind === 'no_times' ? `No times shown: ${lead.name}` : `Didn’t book: ${lead.name}`;
  const lines = [
    `Name: ${lead.name}`,
    `Email: ${lead.email}`,
    `WhatsApp: ${lead.whatsapp_number}`,
    `Application fee: ${payStatus === 'paid' ? 'paid, no time picked yet' : payStatus === 'unpaid' ? 'not paid' : 'not known'}`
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

// Fee flow 07: paid but didn't pick a time. 5 minutes after the payment, then 24 hours later (its own email, own subject).
// Shubhang's final copy (Fee flow 07 card, 1 Dec), word for word; only the fee is written "₹299 (incl. GST)"
// (Shubhang, 26 Dec). oldFee (here and below): they paid ₹352.82 before 26 Dec, so the email names no amount. Nothing is held until they pick a time, so no "slot" line. A blank first name reads "there".
function payRecoveryEmail(c) {
  const text = [
    `Hi ${c.first || 'there'}, this is Shubhang from Sahajta AI.`,
    '',
    c.oldFee ? 'I got your application fee. Thank you.' : 'I got your ₹299 (incl. GST) fee. Thank you.',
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
  return { subject: `Got your ${c.oldFee ? 'fee' : '₹299 (incl. GST)'}. Next: pick a time`, text, htmlText: text.replace(c.link, () => link('Pick your time', c.link)), boldLines: [] };
}

function payReminderEmail(c) {
  const text = [
    `Hi ${c.first || 'there'}, Shubhang here.`,
    '',
    c.oldFee ? 'Thanks again for paying the application fee.' : 'Thanks again for paying the ₹299 (incl. GST) fee.',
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
  return { subject: 'Your call still needs a time', text, htmlText: text.replace(c.link, () => link('Pick your time', c.link)), boldLines: [] };
}

// Fee flow 05 point 5: "Complete your details" (step 3 still empty after booking): email 1 and a reminder before the
// call. Shubhang's copy below (his words; the link shows as "Complete your details" in the HTML).
// Shubhang's copy, word for word (Fee flow 05 card, 4 Dec night). {when}: "Saturday, 5 December at 11:00 am IST".
const DETAILS_BODY = [
  'Hi {first},',
  '',
  'Your call is booked for {when}.',
  '',
  'Before we talk, I need a few details about your company.',
  'It takes about a minute.',
  '',
  '{link}',
  '',
  'With these, I can come ready for your project.',
  'Then we use the full 45 minutes on you.',
  '',
  'Talk soon,',
  'Shubhang'
];
const DETAILS_COPY = {
  1: { subject: 'One small step before our call', lines: DETAILS_BODY },
  2: { subject: 'Your details are still missing', lines: DETAILS_BODY }
};
function detailsEmail(n, c) {
  const t = DETAILS_COPY && DETAILS_COPY[n];
  if (!t || !c.when) return null;
  const fill = (x) => String(x).replace(/\{first\}/g, c.first || 'there').replace(/\{when\}/g, c.when).replace(/\{link\}/g, c.link);
  const text = t.lines.map(fill).join('\n');
  return { subject: fill(t.subject), text, htmlText: text.replace(c.link, () => link('Complete your details', c.link)), boldLines: [] };
}

// The GST invoice email Odoo sends with the PDF (Fee flow 11; Shubhang's copy, 3 Dec). Passed to Odoo's own "Send"
// step for this invoice only: Odoo's invoice template is not changed.
function invoiceEmail(c) {
  const lines = [
    `Hi ${c.first || 'there'},`,
    `Your GST invoice for the ${CALL} application fee is attached.`,
    c.oldFee ? 'If we work together, it comes off your first bill.' : 'If we work together, this ₹299 comes off your first bill.',
    'Shubhang'
  ];
  return { subject: `Your GST invoice for the ${c.oldFee ? '' : '₹299 (incl. GST) '}application fee`, html: lines.map(l => `<p>${esc(l)}</p>`).join('') };
}

// ---------- Fee flow 12: the unpaid follow-up (step 1 done, no payment): +15 min, +8 h, +24 h, +48 h ----------
// Shubhang's final copy, word for word (full text 3 Dec; the fee written "₹299 (incl. GST)", 26 Dec).
// A line marked CUT would keep the emails off (UNPAID_COPY_COMPLETE); none is left.
const CUT = '⟦CUT⟧';
const UNPAID_SUBJECT = 'One step left: book your call';
function unpaidEmail(n, c) {
  const first = c.first || 'there';
  const bodies = {
    1: [
      `Hi ${first}, it’s Shubhang from Sahajta AI.`, '',
      `You started booking your ${CALL}, but didn’t finish.`, '',
      'It takes a minute. Pay the ₹299 (incl. GST) application fee and pick your time here:', c.link, '',
      'If we work together, the ₹299 comes off your first bill.', '',
      'On the call, we’ll:', '1. Map your lead journey', '2. Find where leads go cold', '3. Build a plan to fix it', '',
      'If something went wrong with the payment, just reply here.', '',
      'Shubhang', '',
      'Not interested? Reply STOP.'
    ],
    2: [
      `Hi ${first},`, '', 'Quick one.', '',
      'Every lead that waits is ad money you’ve already spent. On the call, we’ll find where yours go cold, and how to fix it.', '',
      'Book here:', c.link, '',
      'Not the right time? Just reply and tell me. No problem at all.', '',
      'Shubhang'
    ],
    3: [
      `Hi ${first},`, '', 'Shubhang again. Your call isn’t booked yet.', '',
      'I take a limited number of calls each week, and they go to developers who want this running soon.', '',
      'If that’s you, book here:', c.link, '',
      'If not, reply STOP and I won’t write again.', '',
      'Shubhang'
    ],
    4: [
      `Hi ${first},`, '', 'Last note from me on this.', '',
      'If fixing where your paid leads go cold is on your list this month, here’s the link:', c.link, '',
      'If not, no problem at all. Reply STOP and I’ll stop here.', '',
      'Shubhang'
    ]
  };
  const text = bodies[n].join('\n');
  return { subject: n === 1 ? UNPAID_SUBJECT : 'Re: ' + UNPAID_SUBJECT, text, htmlText: text.replace(c.link, () => link('Book your call', c.link)), boldLines: [] };
}
const UNPAID_COPY_COMPLETE = [1, 2, 3, 4].every(n => !unpaidEmail(n, { link: 'x' }).text.includes(CUT));

module.exports = { detailsEmail,
  CALL, MEET_FALLBACK, confirmMessage, whatsappLink, bookingEmail, secondEmail, movedEmail, nudge1Email, nudge2Email, payRecoveryEmail, payReminderEmail, invoiceEmail, unpaidEmail, UNPAID_COPY_COMPLETE, CUT, FREE_CONSULTATION_LINE,
  leaveEmail, NUDGE_STARTED_LINE, NUDGE_NONE_LINE, toHtml, esc
};
