// Settings for the automatic emails (Thank-you Page Brief v1, parts 1 and 8).
// Everything is read from environment variables at call time, so nothing here needs a restart.

const PRODUCTION_URL = 'https://warmchain.sahajta.com';

function isProduction() {
  const env = process.env.VERCEL_ENV || (process.env.NODE_ENV === 'production' ? 'production' : 'development');
  return env === 'production';
}

// Preview and production records live side by side in one store: a key prefix keeps them apart
function keyPrefix() {
  return isProduction() ? 'prod:' : 'pre:';
}

// This site's own address: SITE_URL on production, the preview's own address on a preview
function siteUrl() {
  const set = (process.env.SITE_URL || '').trim().replace(/\/+$/, '');
  if (set) return set;
  if (!isProduction()) {
    const host = process.env.VERCEL_BRANCH_URL || process.env.VERCEL_URL;
    if (host) return 'https://' + host;
    return 'http://localhost:' + (process.env.PORT || 3000);
  }
  return PRODUCTION_URL;
}

function senderEmail() {
  return (process.env.GMAIL_SENDER || 'shubhang@sahajta.com').trim();
}

const SENDER_NAME = 'Shubhang Sethi';

// The short briefing video (95 seconds) on /thank-you (Briefing Video v4, hosted with the site). The env values override it;
// BRIEFING_VIDEO_URL=none hides the video (the page then shows only the homework, and the email's item 1 changes).
function briefingVideo() {
  const raw = (process.env.BRIEFING_VIDEO_URL || '').trim();
  if (raw.toLowerCase() === 'none') return { url: '', poster: '', captions: '' };
  return {
    url: raw || '/videos/briefing-v6-540.mp4',
    poster: (process.env.BRIEFING_VIDEO_POSTER || '').trim() || (raw ? '' : '/videos/briefing-v6-poster.jpg'),
    captions: (process.env.BRIEFING_VIDEO_CAPTIONS || '').trim() || (raw ? '' : '/videos/briefing-v6.vtt')
  };
}

// The landing page's sales video (Build Brief 5.2). The video itself lives on a video service (SALES_VIDEO_URL,
// an MP4 or a Mux .m3u8 address); the poster and captions are small and ship with the site unless set here.
// With SALES_VIDEO_URL unset the Mux stream below plays (so production shows the video even without the value);
// "none" hides it.
// Fee flow 14 (6 Dec): Uday VSL - Documentary Edit v5 (7:49), Mux environment "Warm Chain System" (1080p, plus quality;
// 1080p / 720p / 480p / 270p, picked for each viewer's internet). Captions: /videos/sales-v5.vtt
const SALES_VIDEO_DEFAULT = 'https://stream.mux.com/vuRYxYkcYYauuKlZl3dDXPpLW0201mTDiOpV7feTrZUaY.m3u8';
function salesVideo() {
  const raw = (process.env.SALES_VIDEO_URL || '').trim();
  return {
    url: raw.toLowerCase() === 'none' ? '' : (raw || SALES_VIDEO_DEFAULT),
    poster: (process.env.SALES_VIDEO_POSTER || '').trim() || '/videos/sales-poster-start.webp',
    captions: (process.env.SALES_VIDEO_CAPTIONS || '').trim() || '/videos/sales-v5.vtt'
  };
}

function eventTypeId() {
  const n = parseInt(process.env.CAL_EVENT_TYPE_ID || '6659881', 10);
  return Number.isFinite(n) ? n : 6659881;
}

function backupAlertTo() {
  return (process.env.ALERT_EMAIL_TO || 'shubhangsethi@gmail.com').trim();
}

function nudgesEnabled() {
  return ['1', 'true', 'yes', 'on'].includes(String(process.env.NUDGES_ENABLED || '').toLowerCase());
}

// The Odoo changes of 21 Nov (Notion "Odoo 0" to "Odoo 15"): Contacts, the Warm-Chain System tag and title, revenue,
// the new notes and reminders. Off unless ODOO_V2 is exactly on (1 / true / yes / on), on previews and local copies
// too: they write to the same real Odoo. With it off, every Odoo step works exactly as before.
function odooV2() {
  return ['1', 'true', 'yes', 'on'].includes(String(process.env.ODOO_V2 || '').trim().toLowerCase());
}

// The Backend and Tracking Brief's switch (its part 12). It holds back the server's sends to the live Pixel,
// the source data on bookings, the new browser events and Clarity until the new policy pages are live.
// "on" / "off" (or 1 / 0) wins. Empty: on for previews and local copies, off on production.
function newTracking() {
  const v = String(process.env.NEW_TRACKING || '').trim().toLowerCase();
  if (['1', 'true', 'yes', 'on'].includes(v)) return true;
  if (['0', 'false', 'no', 'off'].includes(v)) return false;
  return !isProduction();
}

// Fee flow 12 (4 Dec night): 200 a day by default. It is only a bot guard: with ads running, real step-1-without-paying
// leads stay well under it, and Gmail (Workspace) sends up to 2,000 a day.
function nudgeDailyLimit() {
  const n = parseInt(process.env.NUDGE_DAILY_LIMIT || '200', 10);
  return Number.isFinite(n) && n > 0 ? n : 200;
}

// Previews only: "2,5" = first nudge 2 minutes after they leave, second 5 minutes after the first
function nudgeTestWaits() {
  if (isProduction()) return null;
  const raw = (process.env.NUDGE_TEST_WAITS || '').trim();
  if (!raw) return null;
  const parts = raw.split(',').map(s => parseFloat(s));
  if (parts.length !== 2 || parts.some(p => !Number.isFinite(p) || p <= 0)) return null;
  return { first: parts[0] * 60 * 1000, second: parts[1] * 60 * 1000 };
}

function resumeCodeTtlMs() {
  const min = parseFloat(process.env.RESUME_CODE_TTL_MINUTES || '');
  if (!isProduction() && Number.isFinite(min) && min > 0) return min * 60 * 1000;
  return 30 * 24 * 60 * 60 * 1000;
}

// ---- Meta (Backend and Tracking Brief, parts 5 and 13) ----
const clean = (v) => String(v || '').trim();

// Production uses the live Pixel; previews and local copies use the Sandbox Pixel. Never a fallback to the live one.
function pixelId() {
  return isProduction() ? clean(process.env.META_PIXEL_ID) : clean(process.env.META_SANDBOX_PIXEL_ID);
}

// target: 'live' or 'sandbox'
function metaTarget(target) {
  if (target === 'live') {
    return { pixelId: clean(process.env.META_PIXEL_ID), token: clean(process.env.META_CAPI_TOKEN), testCode: clean(process.env.META_TEST_EVENT_CODE) };
  }
  return { pixelId: clean(process.env.META_SANDBOX_PIXEL_ID), token: clean(process.env.META_SANDBOX_CAPI_TOKEN), testCode: clean(process.env.META_SANDBOX_TEST_EVENT_CODE) };
}

// Set in one place: Meta's latest stable Graph version
function graphVersion() {
  return clean(process.env.META_GRAPH_VERSION) || 'v26.0';
}

function clarityId() { return clean(process.env.CLARITY_PROJECT_ID); }

function testEmails() {
  return clean(process.env.TEST_EMAILS).split(',').map(e => e.trim().toLowerCase()).filter(Boolean);
}

// A booking is a test when its email is in TEST_EMAILS, or when it is made on any preview or local copy
function isTest(email) {
  return !isProduction() || testEmails().includes(String(email || '').trim().toLowerCase());
}

function testPagePassword() { return clean(process.env.TEST_PAGE_PASSWORD); }

// Where failure alerts go (shubhang@sahajta.com unless a check says otherwise)
function alertEmail() { return clean(process.env.ALERT_EMAIL) || senderEmail(); }

function schedulerMode() {
  return String(process.env.SCHEDULER || 'qstash').toLowerCase() === 'cron' ? 'cron' : 'qstash';
}

module.exports = {
  isProduction, keyPrefix, siteUrl, briefingVideo, salesVideo, senderEmail, SENDER_NAME, eventTypeId, backupAlertTo,
  nudgesEnabled, newTracking, odooV2, pixelId, metaTarget, graphVersion, clarityId, testEmails, isTest, testPagePassword, alertEmail, nudgeDailyLimit, nudgeTestWaits, resumeCodeTtlMs, schedulerMode
};
