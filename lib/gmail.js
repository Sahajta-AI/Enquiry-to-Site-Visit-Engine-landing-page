// Gmail API on Shubhang's mailbox (not SMTP, not a bulk-mail service): the emails sit in his Sent folder,
// replies reach him, and the second email can go under the first. Scopes needed: gmail.send and gmail.metadata.
const cfg = require('./config');
const logsafe = require('./logsafe');

const API = 'https://gmail.googleapis.com/gmail/v1/users/me';
let tokenCache = { value: null, exp: 0 };

function isConfigured() {
  return !!(process.env.GOOGLE_CLIENT_ID && process.env.GOOGLE_CLIENT_SECRET && process.env.GOOGLE_REFRESH_TOKEN);
}

// Gmail answered with an error, so the email clearly did not go. A timeout or network error is NOT marked:
// Gmail may have sent it and only the answer was lost. Neither is a 5xx (500, 503...) from the Gmail API: a server
// error can come after the email went, so it's treated like a timeout. A 4xx (bad request, sign-in, rate limit) is.
// The sign-in step is always "refused": it comes before the email, so nothing can have gone yet.
function refused(err, status) {
  err.refused = true;
  err.status = status;
  return err;
}

function apiError(err, status) {
  err.status = status;
  if (status >= 400 && status < 500) err.refused = true;
  return err;
}

async function accessToken() {
  if (tokenCache.value && tokenCache.exp > Date.now() + 60000) return tokenCache.value;
  const res = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    signal: AbortSignal.timeout(8000), // every outside call times out after 8 seconds (Backend Brief, part 4)
    body: new URLSearchParams({
      client_id: process.env.GOOGLE_CLIENT_ID,
      client_secret: process.env.GOOGLE_CLIENT_SECRET,
      refresh_token: process.env.GOOGLE_REFRESH_TOKEN,
      grant_type: 'refresh_token'
    })
  });
  const json = await res.json().catch(() => ({}));
  if (!res.ok || !json.access_token) throw refused(new Error('Gmail sign-in failed: ' + (json.error_description || json.error || res.status)), res.status);
  tokenCache = { value: json.access_token, exp: Date.now() + (json.expires_in || 3600) * 1000 };
  return tokenCache.value;
}

async function api(path, options) {
  const token = await accessToken();
  const res = await fetch(API + path, Object.assign({ signal: AbortSignal.timeout(8000) }, options, {
    headers: Object.assign({ Authorization: `Bearer ${token}` }, (options && options.headers) || {})
  }));
  const json = await res.json().catch(() => ({}));
  if (!res.ok) throw apiError(new Error('Gmail API ' + res.status + ': ' + ((json.error && json.error.message) || 'error')), res.status);
  return json;
}

const b64 = (s) => Buffer.from(s, 'utf8').toString('base64').replace(/(.{76})/g, '$1\r\n');
const b64url = (s) => Buffer.from(s, 'utf8').toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const encodeHeader = (s) => (/^[\x20-\x7e]*$/.test(s) ? s : `=?UTF-8?B?${Buffer.from(s, 'utf8').toString('base64')}?=`);

// HTML with a plain-text copy; In-Reply-To and References put a reply under an earlier email
function buildMime({ to, subject, text, html, inReplyTo }) {
  const boundary = 'sahajta_' + Math.random().toString(36).slice(2) + Date.now().toString(36);
  const headers = [
    `From: ${encodeHeader(cfg.SENDER_NAME)} <${cfg.senderEmail()}>`,
    `To: ${to}`,
    `Subject: ${encodeHeader(subject)}`,
    'MIME-Version: 1.0',
    `Date: ${new Date().toUTCString()}`
  ];
  if (inReplyTo) {
    headers.push(`In-Reply-To: ${inReplyTo}`);
    headers.push(`References: ${inReplyTo}`);
  }
  headers.push(`Content-Type: multipart/alternative; boundary="${boundary}"`);
  const body = [
    `--${boundary}`,
    'Content-Type: text/plain; charset="UTF-8"',
    'Content-Transfer-Encoding: base64',
    '',
    b64(text),
    `--${boundary}`,
    'Content-Type: text/html; charset="UTF-8"',
    'Content-Transfer-Encoding: base64',
    '',
    b64(html),
    `--${boundary}--`,
    ''
  ];
  return headers.join('\r\n') + '\r\n\r\n' + body.join('\r\n');
}

function headerValue(message, name) {
  const list = (message.payload && message.payload.headers) || [];
  const h = list.find(x => String(x.name).toLowerCase() === name.toLowerCase());
  return h ? h.value : null;
}

// Sends the email, then reads its Message-ID back (a reply under it needs that)
async function send({ to, subject, text, html, inReplyTo, threadId }) {
  const raw = b64url(buildMime({ to, subject, text, html, inReplyTo }));
  const body = { raw };
  if (threadId) body.threadId = threadId;
  const sent = await api('/messages/send', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body)
  });
  let messageId = null;
  try {
    const meta = await api(`/messages/${sent.id}?format=metadata&metadataHeaders=Message-ID`);
    messageId = headerValue(meta, 'Message-ID');
  } catch (e) {
    console.warn('⚠️ [Gmail]: sent, but could not read the Message-ID back:', logsafe.safe(e.message));
  }
  return { id: sent.id, threadId: sent.threadId, messageId };
}

// The ids of every message in the thread, so we can see whether anyone wrote since our email
async function threadMessageIds(threadId) {
  const t = await api(`/threads/${encodeURIComponent(threadId)}?format=metadata&metadataHeaders=From`);
  return (t.messages || []).map(m => m.id);
}

// The messages in the thread with who sent each one, its subject and type (a reply, Shubhang's answer, or a bounce)
async function threadMessages(threadId) {
  const t = await api(`/threads/${encodeURIComponent(threadId)}?format=metadata&metadataHeaders=From&metadataHeaders=Subject&metadataHeaders=Content-Type`);
  return (t.messages || []).map(m => ({
    id: m.id, from: String(headerValue(m, 'From') || ''), subject: String(headerValue(m, 'Subject') || ''), contentType: String(headerValue(m, 'Content-Type') || ''), at: Number(m.internalDate) || 0
  }));
}

// The newest messages in the inbox: [{ id, threadId }]
async function inboxMessages() {
  return (await api('/messages?labelIds=INBOX&maxResults=50')).messages || [];
}

// A delivery failure from Gmail ("Mail Delivery Subsystem", "Delivery Status Notification (Failure)"), never a reply.
// A "(Delay)" notice is only a delay: Gmail sends a Failure later if it gives up.
function isBounce(m) {
  const from = String((m && m.from) || ''), subject = String((m && m.subject) || ''), ct = String((m && m.contentType) || '');
  if (/\((delay|success|relay)\)|delayed/i.test(subject)) return false;
  return /mailer-daemon@|postmaster@/i.test(from) || (/multipart\/report/i.test(ct) && /delivery-status/i.test(ct));
}

module.exports = { isConfigured, send, threadMessageIds, threadMessages, inboxMessages, isBounce, buildMime, headerValue };
