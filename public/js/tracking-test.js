/**
 * The private tracking test page (Backend and Tracking Brief, part 11).
 * The password goes in a header on every request. Nothing from this page ever goes to the live Pixel
 * except one custom event, TrackingCheck, from the "Live Pixel: final check" mode.
 */
(function () {
  'use strict';

  var $ = function (id) { return document.getElementById(id); };
  var password = '';
  var info = null;
  var liveMode = /[?&]live=1\b/.test(window.location.search);
  var pixelLoaded = false;
  var pixelId = '';
  var logLines = [];

  function uuid() {
    try { if (crypto.randomUUID) return crypto.randomUUID(); } catch (e) {}
    return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, function (c) { var r = Math.random() * 16 | 0; return (c === 'x' ? r : (r & 3 | 8)).toString(16); });
  }

  function log(line) {
    var t = new Date().toLocaleTimeString('en-GB');
    logLines.push(t + '  ' + line);
    $('log').textContent = logLines.join('\n');
    $('log').scrollTop = $('log').scrollHeight;
  }

  async function api(body) {
    var res = await fetch('/api/tracking-test', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-test-password': password },
      body: JSON.stringify(body)
    });
    var data = await res.json().catch(function () { return {}; });
    return { status: res.status, data: data };
  }

  // ---------- The Pixel on this page: the Sandbox, or (live mode) the live one ----------
  function loadPixel(id) {
    if (!id) return;
    !function (f, b, e, v, n, t, s) {
      if (f.fbq) return; n = f.fbq = function () { n.callMethod ? n.callMethod.apply(n, arguments) : n.queue.push(arguments); };
      if (!f._fbq) f._fbq = n; n.push = n; n.loaded = !0; n.version = '2.0'; n.queue = []; t = b.createElement(e); t.async = !0;
      t.src = v; s = b.getElementsByTagName(e)[0]; s.parentNode.insertBefore(t, s);
    }(window, document, 'script', 'https://connect.facebook.net/en_US/fbevents.js');
    window.fbq('set', 'autoConfig', false, id);
    window.fbq('init', id);
    pixelId = id;
  }

  // The script file loads only if nothing (an ad blocker) stopped it
  function pixelScriptLoaded() {
    return !!(window.fbq && window.fbq.loaded === true && document.querySelector('script[src*="fbevents.js"]') && typeof window.fbq.callMethod !== 'undefined');
  }

  function browserSend(kind, name, params, eventId) {
    if (!window.fbq) return 'not sent (Pixel blocked)';
    try {
      var opts = eventId ? { eventID: eventId } : undefined;
      if (kind === 'custom') window.fbq('trackCustom', name, params || {}, opts);
      else window.fbq('track', name, params || {}, opts);
      return 'sent';
    } catch (e) { return 'not sent (' + e.message + ')'; }
  }

  function keysText(k) {
    if (!k) return '-';
    return Object.keys(k).map(function (n) { return n + ': ' + (k[n] ? 'yes' : 'no'); }).join(', ');
  }

  async function serverSend(event, eventId, target) {
    var r = await api({ action: 'send', event: event, eventId: eventId, target: target, pageUrl: window.location.href.split('#')[0] });
    var d = r.data || {};
    if (r.status !== 200 || d.ok === false) {
      return 'error: ' + (d.error || ('HTTP ' + r.status)) + (d.fbtraceId ? ' (fbtrace_id ' + d.fbtraceId + ')' : '');
    }
    return 'received ' + d.eventsReceived + ', fbtrace_id ' + d.fbtraceId + (d.skipped ? ' (' + d.skipped + ')' : '') + '\n      match keys sent: ' + keysText(d.matchKeys);
  }

  function logEvent(event, eventId, target, browser, server) {
    log(event + '  id ' + eventId + '  target ' + target + '\n    browser: ' + browser + '\n    server:  ' + server);
  }

  // ---------- One event ----------
  var BROWSER_ONLY = {
    PageView: ['standard', {}],
    VSLStart: ['custom', {}],
    VSLProgress: ['custom', { percent: 25 }],
    TestimonialPlay: ['custom', { name: 'Test' }],
    BookMyCallClick: ['custom', { location: 'hero' }],
    PopupOpen: ['custom', {}],
    CalendarView: ['custom', {}],
    FollowUpPayClick: ['custom', {}],
    FollowUpSlotClick: ['custom', {}]
  };
  // Browser + server with one event ID: [standard or custom, params, the ID's ending]
  var BOTH = {
    Lead: ['standard', { content_name: 'Step 1: details' }, ''],
    InitiateCheckout: ['standard', { value: 352.82, currency: 'INR' }, '-checkout'],
    PaymentFailed: ['custom', {}, '-fail-1'],
    Purchase: ['standard', { value: 352.82, currency: 'INR', content_name: 'Application fee' }, '-pay'],
    Schedule: ['standard', { content_name: 'Clarity Call booked' }, ''],
    CompanyFormDone: ['custom', {}, '-company']
  };

  async function sendBoth(name, base) {
    var target = 'Sandbox (' + pixelId + ')';
    var d = BOTH[name];
    var id = base + d[2];
    var br = browserSend(d[0], name, d[1], id);
    logEvent(name, id, target, br, await serverSend(name, id, 'sandbox'));
  }

  async function runEvent(name) {
    var id = uuid();
    var target = 'Sandbox (' + pixelId + ')';
    if (BROWSER_ONLY[name]) {
      var b = browserSend(BROWSER_ONLY[name][0], name, BROWSER_ONLY[name][1], name === 'PageView' ? undefined : id);
      logEvent(name, name === 'PageView' ? '-' : id, target, b, 'not sent (browser only)');
    } else if (BOTH[name]) {
      await sendBoth(name, id);
    } else if (name === 'QualifiedAfterCall' || name === 'DealClosed') {
      var suffix = name === 'DealClosed' ? '-won' : '-qualified';
      logEvent(name, id + suffix, target, 'not sent (server only)', await serverSend(name, id, 'sandbox'));
    }
  }

  async function journey() {
    log('--- Full journey (dummy lead: Test Lead) ---');
    await runEvent('PageView');
    var leadId = uuid();
    for (var i = 0; i < 4; i++) await sendBoth(['Lead', 'InitiateCheckout', 'Purchase', 'CompanyFormDone'][i], leadId);
    await sendBoth('Schedule', uuid());
    log('--- End of journey ---');
  }

  async function liveCheck() {
    var id = uuid();
    var br = browserSend('custom', 'TrackingCheck', { content_name: 'Tracking check' }, id);
    var sv = await serverSend('TrackingCheck', id, 'live');
    logEvent('TrackingCheck', id, 'LIVE (' + pixelId + ')', br, sv);
  }

  // ---------- The top of the page ----------
  function yn(v) { return v ? 'yes' : 'no'; }

  function renderStatus() {
    var t = liveMode ? info.live : info.sandbox;
    $('status').innerHTML = '';
    [
      ['Pixel ID in use', (liveMode ? 'LIVE ' : 'Sandbox ') + (pixelId || '(none set)')],
      ['Pixel script loaded (if not, an ad blocker is likely)', yn(pixelScriptLoaded())],
      ['Graph API version', info.graphVersion],
      ['Access token set', yn(t.tokenSet)],
      ['Test code set', yn(t.testCodeSet)],
      ['NEW_TRACKING', info.newTracking ? 'on' : 'off']
    ].forEach(function (row) {
      var tr = document.createElement('tr');
      row.forEach(function (cell) { var td = document.createElement('td'); td.textContent = cell; tr.appendChild(td); });
      $('status').appendChild(tr);
    });
  }

  async function unlock() {
    password = $('pw').value;
    $('lock-msg').textContent = 'Checking…';
    var r = await api({ action: 'info' });
    if (r.status !== 200 || !r.data.ok) {
      $('lock-msg').textContent = r.status === 503 ? 'The test page is not set up yet (no password on the server).' : 'Wrong password.';
      password = '';
      return;
    }
    info = r.data;
    showOdooLast(info.odooLastGoodRun);
    $('lock').hidden = true;
    $('app').hidden = false;

    if (liveMode && !info.production) { liveMode = false; log('The live check works on production only. Showing the Sandbox.'); }
    pixelId = '';
    loadPixel((liveMode ? info.live : info.sandbox).pixelId);
    $('live-banner').hidden = !liveMode;
    $('sandbox-panel').hidden = liveMode;
    $('live-panel').hidden = !liveMode;
    $('to-live').hidden = liveMode || !info.production;
    $('to-sandbox').hidden = !liveMode;
    setTimeout(renderStatus, 800); // give the Pixel script a moment, so "loaded" is true
    renderStatus();
  }

  $('unlock').addEventListener('click', unlock);
  $('pw').addEventListener('keydown', function (e) { if (e.key === 'Enter') unlock(); });
  $('events').addEventListener('click', function (e) { var n = e.target.getAttribute('data-ev'); if (n) runEvent(n); });
  $('new-events').addEventListener('click', function (e) { var n = e.target.getAttribute('data-ev'); if (n) runEvent(n); });
  $('odoo-events').addEventListener('click', function (e) { var n = e.target.getAttribute('data-ev'); if (n) runEvent(n); });
  $('odoo-check').addEventListener('click', async function () {
    log('--- Check Odoo now (tests: only "[TEST] " leads, Sandbox) ---');
    var r = await api({ action: 'odoo-check' });
    var d = r.data || {};
    (d.log || []).forEach(function (l) { log('  ' + l); });
    log('Result: ' + (d.result || ('HTTP ' + r.status)));
    showOdooLast(d.lastGoodRun);
  });
  function showOdooLast(at) {
    $('odoo-last').textContent = 'Signal job, last good run: ' + (at ? new Date(at).toLocaleString('en-GB') : 'none yet');
  }
  $('journey').addEventListener('click', journey);
  $('live-send').addEventListener('click', liveCheck);
  $('to-live').addEventListener('click', function () { window.location.href = '/tracking-test?live=1'; });
  $('to-sandbox').addEventListener('click', function () { window.location.href = '/tracking-test'; });
  $('clear').addEventListener('click', function () { logLines = []; $('log').textContent = ''; });
  $('copy').addEventListener('click', function () {
    var text = logLines.join('\n');
    if (navigator.clipboard) navigator.clipboard.writeText(text).catch(function () {});
  });
})();
