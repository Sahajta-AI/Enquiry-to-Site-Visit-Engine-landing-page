/**
 * /thank-you: the page after a booking, and the pre-call page when opened without one.
 * Booking details come from the browser's session memory (key "sv_booked"), never from the address.
 * This page never fires "Schedule", so a reload or a direct visit sends nothing.
 */
(function () {
  'use strict';

  var MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
  var DAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];

  var settings = {
    whatsappNumber: '919731173205',
    demoWhatsappNumber: '',
    calBookingPage: '' // e.g. "shubhang-sethi/enquiry-to-site-visit-engine": the reschedule pop-up needs it
  };

  function $(id) { return document.getElementById(id); }

  // ---------- Booking details ----------
  function readBooking() {
    var raw = null;
    try { raw = sessionStorage.getItem('sv_booked'); } catch (e) { return null; }
    if (!raw) return null;
    try {
      var b = JSON.parse(raw);
      if (!b || !/^\d{4}-\d{2}-\d{2}$/.test(b.slotDate || '')) return null;
      if (!/^\s*\d{1,2}:\d{2}\s*(AM|PM)\s*$/i.test(b.slotTime || '')) return null;
      return b;
    } catch (e) { return null; }
  }

  // "09:00 AM" -> "9:00 am"
  function formatTime(slotTime) {
    var m = String(slotTime).match(/(\d{1,2}):(\d{2})\s*(AM|PM)/i);
    return parseInt(m[1], 10) + ':' + m[2] + ' ' + m[3].toLowerCase();
  }

  // The date is already in the booking's own zone, so read it as a plain calendar date
  function dateParts(slotDate) {
    var p = slotDate.split('-').map(Number);
    var d = new Date(Date.UTC(p[0], p[1] - 1, p[2]));
    return { weekday: DAYS[d.getUTCDay()], day: p[2], month: MONTHS[p[1] - 1] };
  }

  function zoneLabel(tz) {
    if (!tz || tz === 'Asia/Kolkata' || tz === 'Asia/Calcutta') return 'IST';
    var city = String(tz).split('/').pop().replace(/_/g, ' ');
    return city + ' time';
  }

  function isIndia(tz) {
    return !tz || tz === 'Asia/Kolkata' || tz === 'Asia/Calcutta';
  }

  // ---------- Page state ----------
  var booking = readBooking();
  var confirmMessage = 'YES';

  function setText(id, text) { var el = $(id); if (el) el.textContent = text; }
  function show(el, on) { if (el) el.hidden = !on; }

  function renderTop() {
    if (booking) {
      var dp = dateParts(booking.slotDate);
      var time = formatTime(booking.slotTime);
      var zone = zoneLabel(booking.timezone);
      var dayText = dp.weekday + ', ' + dp.day + ' ' + dp.month;
      var when = dayText + ' at ' + time + ' ' + zone;
      var first = (booking.firstName || '').trim();

      var h1 = $('ty-h1');
      h1.textContent = '';
      h1.appendChild(document.createTextNode('You’re booked'));
      if (first) {
        h1.appendChild(document.createTextNode(', '));
        var nameSpan = document.createElement('span');
        nameSpan.setAttribute('data-clarity-mask', 'true');
        nameSpan.textContent = first;
        h1.appendChild(nameSpan);
      }
      h1.appendChild(document.createTextNode('.'));

      // The date shows once, in the card ("Scheduled for" and the time in bold); no grey line under the heading

      show($('ty-tick'), true);
      renderFinalStep();
      show($('ty-card-label'), true);
      setText('ty-card-time', when);
      show($('ty-card-time'), true);
      show($('ty-card-lead'), false);
      show($('ty-invite'), true);

      // Shown only with a live booking's link; after a move with no new uid it's hidden (never the cancelled one's link)
      var reschedOk = !!(booking.rescheduleUrl && /^https:\/\//.test(booking.rescheduleUrl));
      if (reschedOk) $('ty-resched-link').setAttribute('href', booking.rescheduleUrl);
      else $('ty-resched-link').setAttribute('href', '#');
      show($('ty-resched'), reschedOk);

      var shortDay = dp.weekday.slice(0, 3) + ' ' + dp.day + ' ' + dp.month.slice(0, 3);
      confirmMessage = 'YES, confirming my Lead Conversion Clarity Call on ' + shortDay + ' at ' + time +
        (isIndia(booking.timezone) ? '' : ' ' + zone) + '.' + (first ? ' ' + first : '');
      // The booking code as its own last line (Pranamya's WhatsApp flow matches the confirm to its booking by it;
      // the start of the message stays exactly as it was: his system recognises the confirm by it)
      if (/^[ABCDEFGHJKMNPQRSTUVWXYZ23456789]{5}$/.test(booking.bookingCode || '')) confirmMessage += '\nRef ' + booking.bookingCode;
      document.title = 'Your Lead Conversion Clarity Call | Sahajta AI';
    } else {
      // Pre-call page
      show($('ty-oncall'), true);
      confirmMessage = 'YES';
    }
  }

  // ---------- Confirm button: WhatsApp only (the text/SMS option was removed, Shubhang 11 Nov) ----------
  function wireButtons() {
    var wa = $('btn-wa');
    var after = $('ty-after-tap');
    var number = String(settings.whatsappNumber).replace(/\D/g, '') || '919731173205';

    wa.setAttribute('href', 'https://wa.me/' + number + '?text=' + encodeURIComponent(confirmMessage));

    // A web page can't see whether the message was sent. So: "WhatsApp is open…" right after the tap, and once they
    // come back to this page (or a phone reloads it on the way back), "Sent it? You're all set." (Shubhang, 18 Nov)
    var OPEN_LINE = 'WhatsApp is open. Send the message there to confirm.';
    var BACK_LINE = 'Sent it? You’re all set.';
    var tapped = false, wentAway = false;
    var remembered = false;
    try { remembered = sessionStorage.getItem('sv_wa_tapped') === '1'; } catch (e) {}
    if (remembered) { after.textContent = BACK_LINE; show(after, true); }

    wa.addEventListener('click', function () {
      track('ConfirmWhatsApp');
      tapped = true; wentAway = false;
      try { sessionStorage.setItem('sv_wa_tapped', '1'); } catch (e) {}
      after.textContent = OPEN_LINE;
      show(after, true);
    });

    var cameBack = function () {
      if (!tapped || !wentAway) return;
      after.textContent = BACK_LINE;
    };
    document.addEventListener('visibilitychange', function () {
      if (!tapped) return;
      if (document.visibilityState === 'hidden') wentAway = true;
      else cameBack();
    });
    // Laptops: WhatsApp Web opens in another tab or window; this one loses focus without being hidden
    window.addEventListener('blur', function () { if (tapped) wentAway = true; });
    window.addEventListener('focus', cameBack);
    window.addEventListener('pageshow', function (e) { if (e.persisted && tapped) { wentAway = true; cameBack(); } });
  }

  // ---------- Part 9: new events (only fire when NEW_TRACKING is on; sv-core.js checks) ----------
  function track(name, params) {
    try { if (window.SVTrack) window.SVTrack.newEvent(name, params || {}); } catch (e) {}
  }

  // ---------- Settings-driven parts ----------
  function applySettings() {
    var demo = String(settings.demoWhatsappNumber || '').replace(/\D/g, '');
    if (demo) {
      $('btn-demo').setAttribute('href', 'https://wa.me/' + demo + '?text=' + encodeURIComponent('Hi'));
      $('btn-demo').addEventListener('click', function () { track('DemoTap'); });
      show($('live-demo'), true);
    }
  }

  // The new time from Cal.com, in the booking's own zone: "2026-11-21" and "10:30 AM", as the page keeps them
  function slotInZone(iso, tz) {
    var parts = {};
    new Intl.DateTimeFormat('en-US', { timeZone: tz || 'Asia/Kolkata', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: true })
      .formatToParts(new Date(iso)).forEach(function (x) { parts[x.type] = x.value; });
    return { slotDate: parts.year + '-' + parts.month + '-' + parts.day, slotTime: parts.hour + ':' + parts.minute + ' ' + String(parts.dayPeriod || '').toUpperCase() };
  }

  function onRescheduled(data) {
    var start = data && (data.startTime || (data.booking && data.booking.startTime));
    var uid = data && (data.uid || (data.booking && data.booking.uid));
    if (!booking || !start) return;
    var slot = slotInZone(start, booking.timezone);
    booking.slotDate = slot.slotDate;
    booking.slotTime = slot.slotTime;
    if (uid) booking.rescheduleUrl = 'https://cal.com/reschedule/' + encodeURIComponent(uid);
    // No new uid: the old link points at the cancelled booking, so drop it (the new invite email has the right one)
    else if (data && data.fromPicker) booking.rescheduleUrl = null;
    try { sessionStorage.setItem('sv_booked', JSON.stringify(booking)); } catch (e) {}
    renderTop();
    wireButtonLinksOnly();
  }

  // ---------- Reschedule: our own time picker in a pop-up (the booking form's design), Cal.com moves the booking ----------
  // Fee flow 17 (Shubhang, 7 Dec): the same 7-day picker as step 2 (a row of the next 7 days, then that day's times),
  // no month calendar.
  var RS = { selected: null, time: null, cache: {}, busy: false, error: '', fallback: false, opener: null };
  var MONTH_NAMES = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
  var DAY_SHORT = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
  var RS_DAYS = 7;
  var pad2 = function (n) { return (n < 10 ? '0' : '') + n; };
  var esc = function (v) { return String(v).replace(/[&<>"]/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]; }); };

  function rsUid() {
    var m = String((booking && booking.rescheduleUrl) || '').match(/^https:\/\/cal\.com\/reschedule\/([^/?#]+)/);
    return m ? decodeURIComponent(m[1]) : '';
  }

  function rsWhen(slotDate, slotTime) {
    var dp = dateParts(slotDate);
    return dp.weekday.slice(0, 3) + ', ' + dp.day + ' ' + dp.month.slice(0, 3) + ' at ' + formatTime(slotTime) + ' ' + zoneLabel(booking.timezone);
  }

  // Today in the booking's own zone, then the next 6 days: "2026-12-07" ... (the times are in that zone too)
  function rsWeek() {
    var parts = {};
    var fmt;
    try { fmt = new Intl.DateTimeFormat('en-US', { timeZone: booking.timezone || 'Asia/Kolkata', year: 'numeric', month: '2-digit', day: '2-digit' }); }
    catch (e) { fmt = new Intl.DateTimeFormat('en-US', { timeZone: 'Asia/Kolkata', year: 'numeric', month: '2-digit', day: '2-digit' }); }
    fmt.formatToParts(new Date()).forEach(function (x) { parts[x.type] = x.value; });
    var y = Number(parts.year), m = Number(parts.month) - 1, d = Number(parts.day);
    var out = [];
    for (var i = 0; i < RS_DAYS; i++) {
      var dt = new Date(Date.UTC(y, m, d + i));
      out.push({ key: dt.getUTCFullYear() + '-' + pad2(dt.getUTCMonth() + 1) + '-' + pad2(dt.getUTCDate()), wd: dt.getUTCDay(), day: dt.getUTCDate(), month: dt.getUTCMonth(), y: dt.getUTCFullYear() });
    }
    return out;
  }

  // Open times for the picker, like the booking form (Shubhang, 27 Nov): loaded again after 2 minutes, and on every
  // draw only the times that can still be booked (a time earlier than now + Cal.com's notice has gone since loading;
  // the server's clock is used). The current time is not offered as a "new" time.
  var RS_MAX_AGE = 2 * 60 * 1000;
  function rsMonth(year, month) {
    var key = year + '-' + pad2(month + 1);
    var hit = RS.cache[key];
    if (hit && Date.now() - hit.fetchedAt < RS_MAX_AGE) return Promise.resolve(hit);
    var asked = Date.now();
    return fetch('/api/available-slots?month=' + key + '&timeZone=' + encodeURIComponent(booking.timezone || 'Asia/Kolkata'))
      .then(function (r) { if (!r.ok) throw new Error('slots'); return r.json(); })
      .then(function (d) {
        if (!d || !d.availableDates) throw new Error('slots');
        d.fetchedAt = Date.now();
        d.clockOffset = isFinite(d.serverNow) ? d.serverNow - Math.round((asked + Date.now()) / 2) : 0;
        RS.cache[key] = d;
        return d;
      });
  }

  // The 7 days may cross into next month: both months' open times are loaded and joined
  function rsWeekData(week) {
    var months = [];
    week.forEach(function (w) { var k = w.y * 12 + w.month; if (months.indexOf(k) < 0) months.push(k); });
    return Promise.all(months.map(function (k) { return rsMonth(Math.floor(k / 12), k % 12).then(rsLive); })).then(function (list) {
      var keys = week.map(function (w) { return w.key; });
      var data = { availableDates: [], slotsByDate: {} };
      list.forEach(function (one) {
        one.availableDates.forEach(function (day) {
          if (keys.indexOf(day) < 0) return;
          data.availableDates.push(day);
          data.slotsByDate[day] = one.slotsByDate[day];
        });
      });
      return data;
    });
  }

  function rsLive(d) {
    var cutoff = isFinite(d.noticeMinutes) && d.startsByDate ? Date.now() + (d.clockOffset || 0) + d.noticeMinutes * 60000 : -Infinity;
    var data = { availableDates: [], slotsByDate: {} };
    (d.availableDates || []).forEach(function (day) {
      var starts = (d.startsByDate && d.startsByDate[day]) || [];
      var times = ((d.slotsByDate && d.slotsByDate[day]) || []).filter(function (tm, i) {
        if (day === booking.slotDate && tm === booking.slotTime) return false;
        var at = new Date(starts[i]).getTime();
        return !isFinite(at) || at >= cutoff;
      });
      if (times.length) { data.availableDates.push(day); data.slotsByDate[day] = times; }
    });
    return data;
  }

  // No times or a failure is never only a message: the WhatsApp button too (Fee flow 17, point 10)
  function rsWhatsApp() {
    var wa = String(settings.whatsappNumber || '').replace(/\D/g, '') || '919731173205';
    return '<a class="btn-primary cal-wa" href="https://wa.me/' + wa + '" target="_blank" rel="noopener">Message us on WhatsApp</a>';
  }

  function rsRender() {
    var box = $('rs-picker');
    box.innerHTML = '<p class="cal-status">Finding open times…</p>';
    var week = rsWeek();
    rsWeekData(week).then(function (data) {
      var days = data.availableDates;
      if (!RS.selected || days.indexOf(RS.selected) < 0) RS.selected = days[0] || null;
      var times = RS.selected ? data.slotsByDate[RS.selected] : [];
      if (!RS.time || times.indexOf(RS.time) < 0) RS.time = times[0] || null;

      var cells = week.map(function (w) {
        var label = '<span class="week-day-name">' + DAY_SHORT[w.wd] + '</span><span class="week-day-num">' + w.day + '</span>';
        if (days.indexOf(w.key) < 0) return '<div class="week-day disabled" aria-disabled="true">' + label + '</div>';
        var on = w.key === RS.selected;
        return '<button type="button" class="week-day available' + (on ? ' selected' : '') + '" data-date="' + w.key + '" aria-pressed="' + on + '" aria-label="' + DAY_SHORT[w.wd] + ' ' + w.day + ' ' + MONTH_NAMES[w.month] + '">' + label + '</button>';
      });

      var slotBtn = function (tm) {
        var on = tm === RS.time;
        return '<button type="button" class="time-slot-btn' + (on ? ' selected' : '') + '" data-time="' + esc(tm) + '" aria-pressed="' + on + '">' + esc(tm) + '</button>';
      };
      var am = times.filter(function (tm) { return /\bam$/i.test(tm.trim()); });
      var pm = times.filter(function (tm) { return am.indexOf(tm) < 0; });
      var slots = times.length
        ? (am.length ? '<div class="time-section-label">Morning</div><div class="time-slots-grid">' + am.map(slotBtn).join('') + '</div>' : '') +
          (pm.length ? '<div class="time-section-label">Afternoon and evening</div><div class="time-slots-grid">' + pm.map(slotBtn).join('') + '</div>' : '')
        : '<div class="cal-status"><p>No open times in the next 7 days. Message us and we’ll find a time with you.</p>' + rsWhatsApp() + '</div>';

      var picked = RS.selected && RS.time ? rsWhen(RS.selected, RS.time) : '';
      box.innerHTML =
        (RS.error ? '<p class="cal-error" role="alert">' + esc(RS.error) +
          (RS.fallback ? ' <a class="rs-fallback" href="' + esc(booking.rescheduleUrl) + '">Use the other reschedule page</a>' : '') + '</p>' : '') +
        '<div class="month-calendar-wrapper week-picker">' +
          '<div class="week-days" role="group" aria-label="The next 7 days">' + cells.join('') + '</div>' +
          '<div class="time-slots-container">' + slots + '</div>' +
          '<div class="slot-summary-box"><div class="selected-slot-badge">' + esc(picked) + '</div>' +
            '<button type="button" class="btn-primary" id="rs-confirm"' + (picked && !RS.busy ? '' : ' disabled') + '>' + (RS.busy ? 'Moving your call…' : 'Move my call to this time') + '</button></div>' +
        '</div>';

      Array.prototype.forEach.call(box.querySelectorAll('.week-day.available'), function (b) {
        b.addEventListener('click', function () { RS.selected = b.getAttribute('data-date'); RS.time = null; RS.error = ''; rsRender(); });
      });
      Array.prototype.forEach.call(box.querySelectorAll('.time-slot-btn'), function (b) {
        b.addEventListener('click', function () { RS.time = b.getAttribute('data-time'); RS.error = ''; rsRender(); });
      });
      $('rs-confirm').addEventListener('click', rsConfirm);
    }).catch(function () {
      box.innerHTML = '<div class="cal-status"><p>We couldn’t load open times. Please check your connection and try again.</p>' +
        '<button type="button" class="cal-retry" id="rs-retry">Try again</button><br>' +
        '<a class="rs-fallback" href="' + esc(booking.rescheduleUrl) + '">Or use the other reschedule page</a><br>' + rsWhatsApp() + '</div>';
      $('rs-retry').addEventListener('click', rsRender);
    });
  }

  function rsConfirm() {
    if (RS.busy || !RS.selected || !RS.time) return;
    RS.busy = true; RS.error = ''; RS.fallback = false; rsRender();
    $('rs-close').disabled = true;
    var from = rsWhen(booking.slotDate, booking.slotTime);
    fetch('/api/reschedule', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ uid: rsUid(), slotDate: RS.selected, slotTime: RS.time, timezone: booking.timezone || 'Asia/Kolkata' })
    }).then(function (r) { return r.json().then(function (d) { return { ok: r.ok, d: d || {} }; }); })
      .then(function (res) {
        RS.busy = false;
        $('rs-close').disabled = false;
        if (!res.ok || !res.d.ok) {
          // Cal.com's own page is the fallback whenever ours can't move the call (a taken time just needs another pick)
          // The move limit (Fee flow 13) is final here: no Cal.com fallback link, they write to us instead
          RS.fallback = res.d.code !== 'taken' && res.d.code !== 'limit';
          RS.error = res.d.code === 'taken' ? 'That time was just taken. Please pick another time.'
            : res.d.code === 'limit' ? 'You’ve already moved this call ' + (res.d.limit === 1 ? 'once' : (res.d.limit || 2) + ' times') + '. To change it again, please write to hello@sahajta.com.'
            : res.d.code === 'not-booked' ? 'This booking can no longer be moved here. Please use the link in your email.'
            : res.d.code === 'past' ? 'This call’s time has already passed, so it can’t be moved here.'
            : res.d.code === 'too-many' ? 'Too many tries. Please wait a few minutes, or use the link below.'
            : 'We couldn’t move your call. Please try again.';
          RS.cache = {}; // fresh times after a refusal
          rsRender();
          return;
        }
        track('Rescheduled');
        onRescheduled({ startTime: res.d.start, uid: res.d.uid, fromPicker: true });
        var to = rsWhen(booking.slotDate, booking.slotTime);
        $('rs-current').textContent = '';
        $('rs-tz').textContent = '';
        $('rs-title').hidden = true;
        $('rs-picker').innerHTML = '<div class="rs-done"><p class="rs-done-title">Your call is moved.</p>' +
          '<p>From <s>' + esc(from) + '</s><br>to <strong>' + esc(to) + '</strong>.<br>We’re emailing you the new invite.</p>' +
          '<button type="button" class="btn-primary" id="rs-done-close">Done</button></div>';
        $('rs-done-close').addEventListener('click', rsClose);
      })
      .catch(function () { RS.busy = false; $('rs-close').disabled = false; RS.fallback = true; RS.error = 'We couldn’t move your call. Please check your connection and try again.'; rsRender(); });
  }

  function rsOpen(opener) {
    RS.opener = opener || null;
    $('rs-title').hidden = false;
    RS.selected = null; RS.time = null; RS.error = ''; RS.fallback = false; RS.cache = {};
    $('rs-tz').textContent = isIndia(booking.timezone) ? 'Times are in India time (IST).' : 'Times are in your time zone (' + zoneLabel(booking.timezone).replace(/ time$/, '') + ').';
    $('rs-current').innerHTML = 'Currently booked for <strong>' + esc(rsWhen(booking.slotDate, booking.slotTime)) + '</strong>';
    var modal = $('rs-modal');
    modal.hidden = false;
    // next frame, so the fade-in runs
    requestAnimationFrame(function () { modal.classList.add('active'); });
    document.body.classList.add('modal-open');
    rsRender();
    setTimeout(function () { var c = $('rs-close'); if (c) c.focus(); }, 50);
  }

  function rsClose() {
    var modal = $('rs-modal');
    modal.classList.remove('active');
    document.body.classList.remove('modal-open');
    setTimeout(function () { modal.hidden = true; }, 250);
    if (RS.opener && RS.opener.focus) RS.opener.focus();
  }

  function wireReschedule() {
    var link = $('ty-resched-link');
    var modal = $('rs-modal');
    if (!link || !modal) return;
    link.addEventListener('click', function (e) {
      if (!booking || !rsUid()) return; // no booking id: the link opens Cal.com as before
      e.preventDefault();
      track('RescheduleOpen');
      rsOpen(link);
    });
    $('rs-close').addEventListener('click', function () { if (!RS.busy) rsClose(); }); // never while a move is running
    modal.addEventListener('click', function (e) { if (e.target === modal && !RS.busy) rsClose(); });
    document.addEventListener('keydown', function (e) { if (e.key === 'Escape' && !modal.hidden && !RS.busy) rsClose(); });
  }

  // ---------- Fee flow 05 (Shubhang, 5 Dec): step 3 on the thank-you page ----------
  // Not filled yet: a highlighted box at the very top ("One last step to finish your booking"); its button opens the
  // form here. Once saved: "✓ Details received." The emailed link (/thank-you?d=code) opens the page with the form open.
  function saveBooking() { try { sessionStorage.setItem('sv_booked', JSON.stringify(booking)); } catch (e) {} }
  function openDetailsForm() {
    var box = $('ty-final-form');
    if (!box || !box.hidden) return;
    if (!window.SVDetails) { // the form's file did not load: once more with a reload, then WhatsApp
      try {
        if (!sessionStorage.getItem('sv_form_reload')) {
          sessionStorage.setItem('sv_form_reload', '1');
          sessionStorage.setItem('sv_open_details', '1');
          location.reload();
          return;
        }
      } catch (e) {}
      box.innerHTML = '<div class="cal-status">' + rsWhatsApp() + '</div>';
    }
    show($('ty-final-btn'), false);
    show(box, true);
    if (!window.SVDetails) return;
    window.SVDetails.mount(box, {
      booking: function () { return { details_code: booking.detailsCode }; },
      name: (booking.firstName || '').trim(),
      when: function () { return rsWhen(booking.slotDate, booking.slotTime); },
      onSaved: function (data) {
        booking.needsDetails = false;
        booking.detailsDone = true; // point 12 (6 Dec): "✓ Details received." stays after a reload
        saveBooking();
        // "One last step" is over: only the form's last screen stays in the box
        Array.prototype.forEach.call(document.querySelectorAll('.ty-final-title, .ty-final-line'), function (el) { show(el, false); });
        // The browser's CompanyFormDone, same ID as the server's (a test booking never reaches the live Pixel)
        if (data && data.eventId && window.SVTrack) {
          window.SVTrack.config().then(function (c) {
            if (data.test && c && c.pixelKind === 'live') return;
            window.SVTrack.newEvent('CompanyFormDone', {}, true, data.eventId);
          }).catch(function () {});
        }
      },
      onDone: function () {
        show($('ty-final-ask'), false);
        show($('ty-final-done'), true);
      }
      // No onGiveUp. Point 8 (6 Dec): after a second failed save the form and the typed answers stay, with the message
    });
    $('ty-final').scrollIntoView({ block: 'start' });
  }
  function renderFinalStep() {
    var final = $('ty-final');
    if (!final || !booking || !/^[A-Za-z0-9_-]{16,64}$/.test(booking.detailsCode || '')) return;
    if (!booking.needsDetails && booking.detailsDone) { // point 12 (6 Dec): saved here before a reload
      show(final, true);
      show($('ty-final-ask'), false);
      show($('ty-final-done'), true);
      return;
    }
    if (booking.needsDetails) {
      show(final, true);
      $('ty-final-btn').onclick = openDetailsForm;
      var open = false;
      try { open = sessionStorage.getItem('sv_open_details') === '1'; sessionStorage.removeItem('sv_open_details'); } catch (e) {}
      if (open) setTimeout(openDetailsForm, 0);
    }
  }

  // The emailed link (or a link from the landing page): the booking comes from the server, then the page opens again
  // with it and the form open. A link for a booking already filled in, cancelled or over: the normal page.
  var detailsCode = '';
  try { detailsCode = sessionStorage.getItem('sv_details') || ''; sessionStorage.removeItem('sv_details'); } catch (e) {}
  if (/^[A-Za-z0-9_-]{16,64}$/.test(detailsCode)) {
    fetch('/api/details/resume', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ code: detailsCode }) })
      .then(function (r) { return r.json().catch(function () { return { ok: false, state: r.status >= 500 ? 'error' : 'invalid' }; }); })
      .then(function (d) {
        // Point 4 (6 Dec): a link for a cancelled or past call (or one that isn't valid) says why, in one line.
        // Point 10: the server sends the slot only while the call is on
        if (d && d.state === 'error') { try { sessionStorage.setItem('sv_details', detailsCode); } catch (e) {} } // a reload tries again
        if (d && d.pickLink) { window.location.replace(d.pickLink); return; } // their call was moved: pick the new time
        if (!d || !d.ok || !d.active || !d.slotDate) { finalNote((d && d.state) || 'invalid'); return; }
        var kept = readBooking();
        var b = (kept && kept.detailsCode === detailsCode) ? kept : {
          firstName: d.firstName || '', slotDate: d.slotDate, slotTime: d.slotTime, timezone: d.timezone,
          rescheduleUrl: d.rescheduleUrl || '', bookingCode: d.bookingCode || '', detailsCode: detailsCode
        };
        b.needsDetails = !d.done;
        if (d.done) b.detailsDone = true; // point 4: already saved: "✓ Details received."
        try {
          sessionStorage.setItem('sv_booked', JSON.stringify(b));
          if (!d.done) sessionStorage.setItem('sv_open_details', '1');
        } catch (e) {}
        window.location.replace('/thank-you');
      })
      .catch(function () { finalNote('offline'); });
  }

  // Point 4 (6 Dec): why the details link didn't open the form, in the box at the very top
  function finalNote(state) {
    var text = {
      cancelled: 'This link no longer works because your call was cancelled.',
      past: 'This link no longer works because your call has already taken place.',
      refunded: 'This link no longer works because the payment was refunded.',
      error: 'We couldn’t open your link just now. Please try again in a minute.',
      'cancel-pending': 'Your call was cancelled, and we’re checking it now. If we cancelled it, you won’t pay again: please come back in a few minutes to pick a new time.',
      offline: 'We couldn’t open this link. Please check your connection and open it again.'
    }[state] || 'This link has expired or isn’t valid.';
    var final = $('ty-final');
    if (!final) return;
    show($('ty-final-ask'), false);
    show($('ty-final-done'), false);
    var p = $('ty-final-note');
    if (!p) { p = document.createElement('p'); p.id = 'ty-final-note'; p.className = 'ty-final-line'; p.setAttribute('role', 'status'); final.appendChild(p); }
    p.textContent = text;
    show(final, true);
  }

  // ---------- Go ----------
  renderTop();
  wireButtons();
  wireReschedule();

  fetch('/api/config')
    .then(function (r) { return r.json(); })
    .then(function (data) {
      if (!data) return;
      ['whatsappNumber', 'demoWhatsappNumber', 'calBookingPage'].forEach(function (k) {
        if (typeof data[k] === 'string') settings[k] = data[k];
      });
      wireButtonLinksOnly();
      applySettings();
    })
    .catch(function () {});

  // Settings arrived after the first paint: refresh only the links that depend on the number
  function wireButtonLinksOnly() {
    var number = String(settings.whatsappNumber).replace(/\D/g, '') || '919731173205';
    $('btn-wa').setAttribute('href', 'https://wa.me/' + number + '?text=' + encodeURIComponent(confirmMessage));
  }
})();
