/**
 * Step 3, the form after paying and picking a time (new since 28 Dec): one form for the pop-up (app.js) and the
 * thank-you page (thank-you.js). Two screens, "Your company" and "Your leads", then "You are all set".
 * lib/payments.js validateCompany is the server's copy of the checks.
 * window.SVDetails.mount(container, {
 *   booking(): which booking it is for, as the server wants it, like { details_code }
 *   name, when(): their first name and the call's time, for the last screen ('' = left out); when() is read at the end, as
 *     the call can be moved while the form is open
 *   onSaved(data): at once when the server has saved it; onDone(): after the last screen was shown for a moment
 *   onGiveUp(answers): the second failed save, instead of the message here (optional)
 * })
 */
(function () {
  'use strict';

  var SOURCES = ['Meta ads', 'Google ads', '99acres', 'MagicBricks', 'Housing', 'Website', 'Referrals', 'Other'];
  var CRMS = ['LeadRat', 'LeadSquared', 'Sell.do', 'Zoho', 'HubSpot', 'Salesforce', 'Odoo', 'Kylas', 'Freshsales', 'Sheet or Excel', 'No CRM', 'Other'];
  var LOGOS = {
    'LeadRat': 'leadrat.webp', 'LeadSquared': 'leadsquared.svg', 'Sell.do': 'selldo.webp', 'Zoho': 'zoho.webp', 'HubSpot': 'hubspot.svg',
    'Salesforce': 'salesforce.svg', 'Odoo': 'odoo.svg', 'Kylas': 'kylas.webp', 'Freshsales': 'freshsales.webp', 'Sheet or Excel': 'sheets.png'
  };
  var FINISH_MS = 1600; // how long "You are all set" stays
  var DRAFT = 'sv_form'; // what they typed, for a reload in this tab
  var GSTIN_CHARS = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ';

  function gstinOk(v) {
    if (!v) return true;
    if (!/^\d{2}[A-Z]{5}\d{4}[A-Z][1-9A-Z]Z[0-9A-Z]$/.test(v) || +v.slice(0, 2) < 1) return false;
    var sum = 0;
    for (var i = 0; i < 14; i++) { var p = GSTIN_CHARS.indexOf(v[i]) * (i % 2 === 0 ? 1 : 2); sum += Math.floor(p / 36) + (p % 36); }
    return GSTIN_CHARS[(36 - (sum % 36)) % 36] === v[14];
  }

  var NO_LEADS = 'Please enter a number. If you get none, type 0.';
  function leadsOk(v) { return /^\d{1,7}$/.test(v); }
  // "1,500" and "1,00,000" lose their commas. "500, 600", "500 600" and "500,600" can be two numbers: they stay, and get the message
  function leadsClean(v) { return /^\s*\d{1,2}(,\d\d)*,\d{3}\s*$/.test(v) ? v.replace(/[,\s]/g, '') : v; }

  var TICK = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M5 12.5l4.5 4.5L19 7.5" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round" stroke-linejoin="round"/></svg>';

  // The star stays on the same line as the last word
  function label(text) {
    var cut = text.lastIndexOf(' ') + 1;
    return text.slice(0, cut) + '<span class="nowrap">' + text.slice(cut) + ' <span class="req" aria-hidden="true">★</span></span>';
  }
  function box(id, text, attrs, error, cls) {
    return '<div class="form-group ' + (cls || '') + '"' + (cls ? ' hidden' : '') + '><label class="form-label" for="td-' + id + '">' + label(text) + '</label>' +
      '<input type="text" id="td-' + id + '" class="form-input" aria-required="true" ' + attrs + '>' +
      '<span class="error-msg" id="td-' + id + '-err">' + error + '</span></div>';
  }
  function group(name, text, values, error, tiles) {
    return '<fieldset class="choice-group" data-for="' + name + '"><legend class="form-label">' + label(text) + '</legend>' +
      '<div class="' + (tiles ? 'sf-tiles' : 'choice-row') + '">' + values.map(function (v) {
        return '<button type="button" class="choice-chip" data-group="' + name + '" data-value="' + v + '" aria-pressed="false">' +
          (LOGOS[v] && tiles ? '<img src="/images/crm/' + LOGOS[v] + '" alt="" width="36" height="24" decoding="async">' : '') + '<span>' + v.replace('dS', 'd<wbr>S') + '</span></button>';
      }).join('') + '</div><span class="error-msg" id="td-' + name + '-err">' + error + '</span></fieldset>';
  }

  var FORM =
    '<div class="sf">' +
      '<div class="sf-top"><div class="sf-bar" aria-hidden="true"><div class="sf-fill"></div></div></div>' +
      '<ol class="sf-steps">' + ['Paid', 'Booked', 'Company', 'Leads'].map(function (t, i) {
        return '<li><span class="sf-dot" aria-hidden="true"><b>' + (i + 1) + '</b>' + TICK + '</span>' + t + '<span class="sf-sr"></span></li>';
      }).join('') + '</ol>' +
      '<p class="sf-line" role="status" aria-live="polite"><span></span></p>' +
      '<form class="td-form" novalidate>' +
        '<div class="sf-screen" data-screen="1">' +
          '<h3 class="wizard-question-title" tabindex="-1">Your company</h3>' +
          box('company', 'Company name', 'placeholder="Sunrise Homes" maxlength="100" autocomplete="organization" enterkeyhint="next"', 'Please enter your company name.') +
          group('business', 'What do you do?', ['Builder or developer', 'Broker', 'Other'], 'Please pick one.') +
          box('business-other', 'Type what you do', 'maxlength="60" enterkeyhint="next"', 'Please type what you do.', 'sf-other') +
          box('city', 'City', 'placeholder="Pune" maxlength="60" autocomplete="address-level2" enterkeyhint="next"', 'Please enter your city.') +
          '<div class="form-group td-state-group" hidden><label class="form-label" for="td-state">' + label('Business state') + '</label>' +
            '<select id="td-state" class="form-input" aria-required="true" aria-describedby="td-state-hint" autocomplete="address-level1"><option value="">Choose a state</option></select>' +
            '<span class="field-hint" id="td-state-hint">Where your business is registered. It goes on your GST invoice.</span>' +
            '<span class="error-msg" id="td-state-err">Please choose the state where your business is registered.</span></div>' +
          box('leads', 'How many leads do you get in a month?', 'placeholder="500" inputmode="numeric" pattern="[0-9]*" autocomplete="off" enterkeyhint="done"', NO_LEADS) +
          '<button type="button" class="link-btn sf-add-gstin"><span>+ Add GSTIN for a GST invoice</span> <span class="label-optional">(optional)</span></button>' +
          '<div class="form-group sf-gstin" hidden><label class="form-label" for="td-gstin">GSTIN <span class="label-optional">(optional)</span></label>' +
            '<input type="text" id="td-gstin" class="form-input" placeholder="29ABCDE1234F1Z5" maxlength="15" autocapitalize="characters" autocomplete="off" spellcheck="false" enterkeyhint="done" aria-describedby="td-gstin-hint">' +
            '<span class="field-hint" id="td-gstin-hint">Add it to get a GST invoice in your company’s name.</span>' +
            '<span class="error-msg" id="td-gstin-err">Please check your GSTIN. It has 15 characters, like 29ABSCS8297F1ZB.</span></div>' +
          '<div class="wizard-footer td-footer"><button type="submit" class="btn-primary td-next">Next</button></div>' +
        '</div>' +
        '<div class="sf-screen" data-screen="2" hidden>' +
          '<h3 class="wizard-question-title" tabindex="-1">Your leads</h3>' +
          group('lead_sources', 'Where do your leads come from? Tick all', SOURCES, 'Please tick at least one.') +
          box('lead_sources-other', 'Type where else they come from', 'maxlength="60" enterkeyhint="next"', 'Please type where they come from.', 'sf-other') +
          group('crm', 'Which CRM do you use?', CRMS, 'Please pick one.', true) +
          box('crm-other', 'Type the name of your CRM', 'maxlength="60" enterkeyhint="next"', 'Please type the name of your CRM.', 'sf-other') +
          group('first_call', 'When you get a new lead, how long does your team take to call or message them?', ['Under 5 min', '5 min to 1 hour', '1 hour to 1 day', 'Over 1 day'], 'Please pick one.') +
          '<p class="pay-error td-error" role="alert" hidden></p>' +
          '<div class="wizard-footer td-footer"><button type="button" class="btn-back td-back">Back</button><button type="submit" class="btn-primary td-submit">Finish booking</button></div>' +
        '</div>' +
      '</form>' +
      '<div class="sf-finish" hidden>' +
        '<div class="sf-win" aria-hidden="true"><i></i><i></i><span>' + TICK + '</span>' +
          Array.apply(null, Array(12)).map(function (_, i) {
            var a = i * Math.PI / 6, far = i % 2 ? 92 : 118;
            return '<em style="--x:' + Math.round(Math.cos(a) * far) + 'px;--y:' + Math.round(Math.sin(a) * far) + 'px"></em>';
          }).join('') + '</div>' +
        '<h3 class="sf-win-title" tabindex="-1" data-clarity-mask="true"></h3><p class="sf-win-when" data-clarity-mask="true"></p>' +
      '</div>' +
    '</div>';

  function mount(container, opts) {
    container.innerHTML = FORM;
    var root = container.querySelector('.sf');
    var form = root.querySelector('form');
    var all = function (sel, el) { return Array.prototype.slice.call((el || root).querySelectorAll(sel)); };
    var q = function (id) { return root.querySelector('#td-' + id); };
    var company = q('company'), city = q('city'), leads = q('leads'), gstin = q('gstin');
    var addGstin = root.querySelector('.sf-add-gstin'), gstinGroup = root.querySelector('.sf-gstin');
    var screens = all('.sf-screen');
    // The State box (Shubhang, 21 Dec): filled from a city we know, a hand pick is kept, hidden while a whole GSTIN gives
    // the state. No /js/gst-states.js: no box (the server uses the city as before).
    var G = window.SVGst;
    var stateGroup = root.querySelector('.td-state-group');
    var state = G ? q('state') : null;
    var statePicked = '';
    var errorBox = root.querySelector('.td-error');
    var btn = root.querySelector('.td-submit');
    var line = root.querySelector('.sf-line span');
    var fill = root.querySelector('.sf-fill');
    var picked = { business: [], lead_sources: [], crm: [], first_call: [] };
    var screen = 1;
    var failures = 0;
    var saving = false;
    var calm = !!(window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches);

    // What they chose, with the words typed under Other in its place ('' while that box is empty)
    function chosen(g) {
      return picked[g].map(function (v) { return v === 'Other' ? q(g + '-other').value.trim() : v; }).filter(Boolean).join(', ');
    }
    function answers() {
      return {
        company: company.value.trim(), business: chosen('business'), city: city.value.trim(), state: state && !stateGroup.hidden ? state.value : '',
        gstin: gstin.value.trim(), leads: leads.value.trim(), lead_sources: chosen('lead_sources'), crm: chosen('crm'), first_call: chosen('first_call')
      };
    }

    // Every check of a screen, top to bottom: [the block that turns red, what gets the focus, is it fine, its question]
    function checks(n) {
      var out = [];
      var text = function (el, ok, question) { var b = el.closest('.form-group'); if (!b.hidden) out.push([b, el, ok, question]); };
      var taps = function (g) {
        var b = root.querySelector('[data-for="' + g + '"]');
        out.push([b, b.querySelector('.choice-chip'), picked[g].length > 0, g]);
        var other = q(g + '-other');
        if (other) text(other, !!other.value.trim(), g);
      };
      if (n === 1) {
        text(company, !!company.value.trim(), 'company');
        taps('business');
        text(city, !!city.value.trim(), 'city');
        if (state) text(state, !!state.value, 'city');
        q('leads-err').textContent = leads.value.trim() ? 'Please type digits only, like 500.' : NO_LEADS;
        text(leads, leadsOk(leads.value.trim()), 'leads');
        text(gstin, gstinOk(gstin.value.trim())); // optional, no question of its own: never in the count, only "Next" shows a wrong one
      } else {
        ['lead_sources', 'crm', 'first_call'].forEach(taps);
      }
      return out;
    }
    // How many questions of a screen are done: every check of a question must be fine (the GSTIN has no question)
    function done(n) {
      var ok = {};
      checks(n).forEach(function (c) { if (c[3]) ok[c[3]] = ok[c[3]] !== false && c[2]; });
      return Object.keys(ok).filter(function (k) { return ok[k]; }).length;
    }
    function mark(c) {
      c[0].classList.toggle('has-error', !c[2]);
      if (c[1].classList.contains('form-input')) c[1].setAttribute('aria-invalid', String(!c[2]));
      // A screen reader reads the error with the box that has the focus, and only while it shows
      c[1].setAttribute('aria-describedby', all(c[2] ? '.field-hint' : '.field-hint, .error-msg', c[0]).map(function (el) { return el.id; }).join(' '));
    }
    // Everything on the screen is fine; else the errors show and the first one is brought to them
    function screenOk(n) {
      var list = checks(n);
      list.forEach(mark);
      var bad = list.filter(function (c) { return !c[2]; })[0];
      if (!bad) return true;
      bad[1].focus({ preventScroll: true });
      bad[0].scrollIntoView({ block: 'center', behavior: calm ? 'auto' : 'smooth' });
      return false;
    }

    // Starts an animation again (off, a layout read, on)
    function replay(el, cls) { el.classList.remove(cls); void el.offsetWidth; el.classList.add(cls); }
    function say(text) { if (line.textContent !== text) { line.textContent = text; replay(line, 'is-new'); } }
    function steps(done) {
      all('.sf-steps li').forEach(function (li, i) {
        li.classList.toggle('is-done', i < done);
        li.classList.toggle('is-now', i === done);
        if (i === done) li.setAttribute('aria-current', 'step'); else li.removeAttribute('aria-current');
        li.querySelector('.sf-sr').textContent = i < done ? ' (done)' : '';
      });
    }
    var shown = 0;
    function bar(percent) {
      if (percent > shown) replay(fill, 'is-moving');
      shown = percent;
      fill.style.transform = 'translateX(' + (percent - 100) + '%)';
    }
    // After every answer: the bar, the line under it, and errors that are now put right
    function progress() {
      var one = done(1), two = done(2);
      bar(50 + (one + two) * 6.5); // the last bit is for "Finish booking"
      say(screen === 1
        ? ['Your time is booked. You are halfway there', '1 of 4 answers done. 3 to go', '2 of 4 answers done. 2 to go', '3 of 4 answers done. Just 1 more', 'All 4 done. Tap Next'][one]
        : ['Company done. Just 3 quick questions left', '1 of 3 done. 2 to go', '2 of 3 done. Just 1 to go', 'All 3 done. Tap Finish booking'][two]);
      checks(screen).forEach(function (c) { if (c[2] && c[0].classList.contains('has-error')) mark(c); });
    }

    function showPicked(g) {
      all('.choice-chip[data-group="' + g + '"]').forEach(function (c) { c.setAttribute('aria-pressed', String(picked[g].indexOf(c.getAttribute('data-value')) >= 0)); });
      var other = q(g + '-other');
      if (other) other.closest('.form-group').hidden = picked[g].indexOf('Other') < 0;
    }
    function tap(chip) {
      var g = chip.getAttribute('data-group'), v = chip.getAttribute('data-value');
      var on = picked[g].indexOf(v) < 0;
      if (g === 'lead_sources') {
        // Kept in the order of the list, so the same ticks are always the same answer
        picked[g] = SOURCES.filter(function (s) { return s === v ? on : picked[g].indexOf(s) >= 0; });
      } else picked[g] = on ? [v] : [];
      showPicked(g);
      if (on && v === 'Other') q(g + '-other').focus();
    }

    function openGstin(focus) {
      addGstin.hidden = true;
      gstinGroup.hidden = false;
      if (focus) gstin.focus();
    }
    function syncState() {
      if (!state) return;
      var g = gstin.value.trim();
      var v = G.stateBox(city.value, gstinOk(g) ? g : '', statePicked);
      stateGroup.hidden = !v.show || !city.value.trim(); // only when needed (Shubhang, 28 Dec): not before the city
      state.value = v.value;
    }

    // The second tap of a double tap lands on whatever the new screen has there: taps in the first 400 ms after a change
    // of screen do nothing. The keyboard's Enter and Space (detail 0) still work. abs: a browser with another clock for
    // its events must never block every tap
    var changedAt = performance.now();
    ['mousedown', 'click'].forEach(function (type) {
      document.addEventListener(type, function (e) {
        if (e.detail && Math.abs(e.timeStamp - changedAt) < 400) { e.preventDefault(); e.stopImmediatePropagation(); }
      }, true);
    });

    // back: slides in from the left
    function goTo(n, back) {
      changedAt = performance.now();
      screen = n;
      screens.forEach(function (s, i) { s.hidden = i !== n - 1; s.classList.toggle('is-back', !!back); });
      steps(n + 1);
      progress();
      root.scrollIntoView({ block: 'start' });
      screens[n - 1].querySelector('h3').focus({ preventScroll: true });
    }

    // What they typed stays for a reload in this tab, and from the pop-up to the thank-you page after a failed save
    var bookingId = JSON.stringify(opts.booking());
    var partialSaved = {};
    function keepDraft() {
      if (saving) return;
      var typed = {};
      all('input').forEach(function (el) { typed[el.id] = el.value; });
      try { sessionStorage.setItem(DRAFT, JSON.stringify({ id: bookingId, screen: screen, typed: typed, picked: picked, state: statePicked, sent: partialSaved })); } catch (e) {}
    }
    function readDraft() {
      try {
        var d = JSON.parse(sessionStorage.getItem(DRAFT) || 'null');
        if (!d || d.id !== bookingId) return;
        all('input').forEach(function (el) { el.value = d.typed[el.id] || ''; });
        Object.keys(picked).forEach(function (g) { picked[g] = d.picked[g] || []; showPicked(g); });
        statePicked = d.state || '';
        partialSaved = d.sent || {};
        if (gstin.value) openGstin();
        if (d.screen === 2) screen = 2;
      } catch (e) {}
    }

    // Half filled: the answers so far are saved quietly (after a tap, after leaving a box, when the page closes), so
    // someone who never presses "Finish booking" isn't asked the same on WhatsApp. An emptied box is sent once, as empty.
    // One at a time, so an older one never arrives last: meanwhile only the newest waits. Leaving the page never waits.
    var quietRunning = false, quietNext = null;
    function savePartial(e) {
      if (saving) return;
      var a = answers();
      if (!gstinOk(a.gstin)) a.gstin = '';
      if (!leadsOk(a.leads)) a.leads = '';
      var leaving = e.type === 'pagehide' || e.type === 'visibilitychange';
      quietNext = leaving ? null : a;
      if (leaving || !quietRunning) sendPartial(a, leaving);
    }
    function sendPartial(a, leaving) {
      quietNext = null;
      var keys = Object.keys(a).filter(function (k) { return a[k] || partialSaved[k]; });
      if (!keys.some(function (k) { return a[k] !== partialSaved[k]; })) return;
      partialSaved = a;
      keepDraft();
      var body = Object.assign({}, opts.booking());
      keys.forEach(function (k) { body[k] = a[k]; });
      try { if (leaving && navigator.sendBeacon && navigator.sendBeacon('/api/company-partial', new Blob([JSON.stringify(body)], { type: 'application/json' }))) return; } catch (e) {}
      quietRunning = true;
      post('/api/company-partial', body, true).then(function () {
        quietRunning = false;
        if (quietNext && !saving) sendPartial(quietNext);
      });
    }

    // POST and read the JSON reply, null on no reply. Fee flow 05 (Shubhang, 6 Dec, point 8): at most 10 seconds, so
    // "Saving…" can never hang
    function post(url, body, keepalive) {
      var ctrl = window.AbortController ? new AbortController() : null;
      var timer = ctrl ? setTimeout(function () { ctrl.abort(); }, 10000) : 0;
      return fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), signal: ctrl ? ctrl.signal : undefined, keepalive: !!keepalive })
        .then(function (r) { return r.json().catch(function () { return null; }); })
        .catch(function () { return null; })
        .then(function (d) { clearTimeout(timer); return d; });
    }

    function save() {
      saving = true;
      btn.disabled = true;
      btn.textContent = 'Saving…';
      errorBox.hidden = true;
      var a = answers();
      post('/api/company-details', Object.assign({}, a, opts.booking())).then(function (data) {
        if (data && data.ok) { // saving stays on: nothing more to save from here
          setTimeout(opts.onDone, FINISH_MS);
          try { sessionStorage.removeItem(DRAFT); } catch (e) {}
          opts.onSaved(data);
          finish();
          return;
        }
        failures++;
        if (failures >= 2 && opts.onGiveUp) { opts.onGiveUp(a); return; } // they leave this page: saving stays on
        saving = false;
        btn.disabled = false;
        btn.textContent = 'Finish booking';
        errorBox.hidden = false;
        errorBox.textContent = 'We couldn’t save this. Please try again.';
        if (failures >= 2) {
          // Never trap them (5 Dec): Shubhang gets the answers. Point 8 (6 Dec): the form and the answers stay, with a message.
          // Fee flow 17 (6 Dec): "sent to our team" only when that send really worked
          errorBox.textContent = 'We still couldn’t save this. One moment…';
          post('/api/step3-failed', Object.assign({ answers: a }, opts.booking())).then(function (d) {
            var ok = !!(d && d.ok && ['alerted', 'recent', 'done'].indexOf(d.result) >= 0);
            errorBox.textContent = ok
              ? 'We still couldn’t save this. We’ve sent your answers to our team, so nothing is lost. You can try again.'
              : 'We still couldn’t save this. Please try again in a minute, or WhatsApp us your answers.';
          });
        }
        btn.scrollIntoView({ block: 'nearest' }); // the message is right above it: both are in sight
      });
    }

    function finish() {
      changedAt = performance.now();
      var title = root.querySelector('.sf-win-title');
      title.textContent = 'You are all set' + (opts.name ? ', ' + opts.name : '');
      root.querySelector('.sf-win-when').textContent = opts.when() || '';
      form.hidden = true;
      root.querySelector('.sf-finish').hidden = false;
      steps(4);
      bar(100);
      say('All 4 steps done');
      root.scrollIntoView({ block: 'start' });
      title.focus({ preventScroll: true });
    }

    if (state) G.STATES.forEach(function (n) { state.add(new Option(n, n)); });
    readDraft();
    syncState();

    // Each change: first the answer, then the bar and the line, then the quiet save
    function typed(e) {
      var el = e.target;
      var clean = el === leads ? leadsClean(el.value) : el === gstin ? el.value.toUpperCase().replace(/[^0-9A-Z]/g, '').slice(0, 15) : el.value;
      if (clean !== el.value) el.value = clean;
      if (el === state) statePicked = el.value;
      if (el === city || el === gstin || el === state) syncState();
      progress();
      keepDraft();
    }
    form.addEventListener('input', typed);
    form.addEventListener('change', typed); // the State list in older browsers
    form.addEventListener('click', function (e) {
      var chip = e.target.closest('.choice-chip');
      if (chip) tap(chip);
      else if (e.target.closest('.sf-add-gstin')) openGstin(true);
      else if (e.target.closest('.td-back') && !saving) goTo(1, true);
      else return;
      progress();
      keepDraft();
    });
    form.addEventListener('click', savePartial);
    form.addEventListener('focusout', savePartial);
    document.addEventListener('visibilitychange', function (e) { if (document.visibilityState === 'hidden') savePartial(e); });
    window.addEventListener('pagehide', savePartial);
    // A logo that did not load leaves only its name
    form.addEventListener('error', function (e) { if (e.target.tagName === 'IMG') e.target.remove(); }, true);

    // "Next" on the phone's keyboard goes to the next question, never to a page full of errors
    form.addEventListener('keydown', function (e) {
      if (e.key !== 'Enter' || e.isComposing || !e.target.matches('input') || e.target === leads || e.target === gstin) return;
      e.preventDefault();
      var list = checks(screen).map(function (c) { return c[1]; });
      var next = list[list.indexOf(e.target) + 1];
      if (next) next.focus();
    });
    form.addEventListener('submit', function (e) {
      e.preventDefault();
      if (saving || !screenOk(screen)) return;
      if (screen === 1) { goTo(2); keepDraft(); return; }
      // A draft can open on screen 2: screen 1 is checked again, never sent with something missing
      if (!checks(1).every(function (c) { return c[2]; })) { goTo(1, true); screenOk(1); return; }
      save();
    });

    screens.forEach(function (s, i) { s.hidden = i !== screen - 1; });
    steps(screen + 1);
    setTimeout(progress, 60); // from the start of the bar to half full, as a move they can see
    (window.matchMedia && window.matchMedia('(hover: hover)').matches && screen === 1 ? company : screens[screen - 1].querySelector('h3')).focus({ preventScroll: true });
  }

  window.SVDetails = { mount: mount, gstinOk: gstinOk };
})();
