/**
 * Step 3 ("Complete your details") on the thank-you page (Fee flow 05, Shubhang 5 Dec): the same questions and checks
 * as the pop-up's step 3 (lib/payments.js validateCompany is the server's copy). The form opens in the page itself.
 * window.SVDetails.mount(container, { code, onSaved(data), onGiveUp() })
 */
(function () {
  'use strict';

  var LEADS = ['Under 300', '300–1,000', '1,000–3,000', '3,000+'];
  var PROBLEMS = ['Slow replies', 'Few site visits', 'No-shows', 'Leads lost at handover'];
  var GSTIN_CHARS = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ';

  function gstinOk(v) {
    if (!v) return true;
    if (!/^\d{2}[A-Z]{5}\d{4}[A-Z][1-9A-Z]Z[0-9A-Z]$/.test(v) || +v.slice(0, 2) < 1) return false;
    var sum = 0;
    for (var i = 0; i < 14; i++) { var p = GSTIN_CHARS.indexOf(v[i]) * (i % 2 === 0 ? 1 : 2); sum += Math.floor(p / 36) + (p % 36); }
    return GSTIN_CHARS[(36 - (sum % 36)) % 36] === v[14];
  }

  function chips(name, values) {
    return values.map(function (v) {
      return '<button type="button" class="choice-chip" data-group="' + name + '" data-value="' + v + '" aria-pressed="false">' + v + '</button>';
    }).join('');
  }

  var FORM =
    '<form class="td-form" novalidate>' +
      '<div class="form-row">' +
        '<div class="form-group"><label class="form-label" for="td-company">Company or project <span class="nowrap">name <span class="req" aria-hidden="true">★</span></span></label>' +
          '<input type="text" id="td-company" class="form-input" placeholder="Sunrise Homes" aria-required="true" maxlength="100" autocomplete="organization" enterkeyhint="next">' +
          '<span class="error-msg">Please enter your company or project name.</span></div>' +
        '<div class="form-group"><label class="form-label" for="td-role">Your <span class="nowrap">role <span class="req" aria-hidden="true">★</span></span></label>' +
          '<input type="text" id="td-role" class="form-input" placeholder="Founder, Sales Head" aria-required="true" maxlength="60" autocomplete="organization-title" enterkeyhint="next">' +
          '<span class="error-msg">Please enter your role.</span></div>' +
      '</div>' +
      '<div class="form-row"><div>' +
        '<div class="form-group"><label class="form-label" for="td-city">Project <span class="nowrap">city <span class="req" aria-hidden="true">★</span></span></label>' +
          '<input type="text" id="td-city" class="form-input" placeholder="Pune" aria-required="true" maxlength="60" autocomplete="address-level2" enterkeyhint="next">' +
          '<span class="error-msg">Please enter your project’s city.</span></div>' +
        '<div class="form-group td-state-group" hidden><label class="form-label" for="td-state">Business <span class="nowrap">state <span class="req" aria-hidden="true">★</span></span></label>' +
          '<select id="td-state" class="form-input" aria-required="true" aria-describedby="td-state-hint" autocomplete="address-level1"><option value="">Choose a state</option></select>' +
          '<span class="field-hint" id="td-state-hint">Where your business is registered. It goes on your GST invoice.</span>' +
          '<span class="error-msg">Please choose the state where your business is registered.</span></div>' +
      '</div>' +
        '<div class="form-group"><label class="form-label" for="td-gstin">GSTIN <span class="label-optional">(optional)</span></label>' +
          '<input type="text" id="td-gstin" class="form-input" placeholder="29ABCDE1234F1Z5" maxlength="15" autocapitalize="characters" spellcheck="false" enterkeyhint="next">' +
          '<span class="field-hint">Add it to get a GST invoice in your company’s name.</span>' +
          '<span class="error-msg">Please check your GSTIN. It has 15 characters, like 29ABSCS8297F1ZB.</span></div>' +
      '</div>' +
      '<fieldset class="choice-group" data-for="leads"><legend class="form-label">How many paid leads do you get a <span class="nowrap">month? <span class="req" aria-hidden="true">★</span></span></legend>' +
        '<div class="choice-row">' + chips('leads', LEADS) + '</div><span class="error-msg">Please pick one.</span></fieldset>' +
      '<fieldset class="choice-group" data-for="problem"><legend class="form-label">What is your biggest problem right <span class="nowrap">now? <span class="req" aria-hidden="true">★</span></span></legend>' +
        '<div class="choice-row">' + chips('problem', PROBLEMS) + '</div><span class="error-msg">Please pick one.</span></fieldset>' +
      '<p class="pay-error td-error" role="alert" hidden></p>' +
      '<div class="wizard-footer td-footer"><button type="submit" class="btn-primary td-submit">Finish booking</button></div>' +
    '</form>';

  function mount(container, opts) {
    container.innerHTML = FORM;
    var form = container.querySelector('form');
    var q = function (id) { return container.querySelector('#' + id); };
    var company = q('td-company'), role = q('td-role'), city = q('td-city'), gstin = q('td-gstin');
    // The State box (Shubhang, 21 Dec), as in the pop-up (app.js): filled from a city we know, a hand pick is kept,
    // hidden while a whole GSTIN gives the state. No /js/gst-states.js: no box (the server uses the city as before).
    var G = window.SVGst;
    var stateGroup = container.querySelector('.td-state-group');
    var state = G ? q('td-state') : null;
    var statePicked = '';
    var errorBox = container.querySelector('.td-error');
    var btn = container.querySelector('.td-submit');
    var choice = { leads: '', problem: '' };
    var failures = 0;
    var saving = false;

    Array.prototype.forEach.call(container.querySelectorAll('.choice-chip'), function (chip) {
      chip.addEventListener('click', function () {
        var g = chip.getAttribute('data-group');
        choice[g] = chip.getAttribute('data-value');
        Array.prototype.forEach.call(container.querySelectorAll('.choice-chip[data-group="' + g + '"]'), function (c) {
          c.setAttribute('aria-pressed', c === chip ? 'true' : 'false');
        });
        chip.closest('.choice-group').classList.remove('has-error');
      });
    });
    gstin.addEventListener('input', function () {
      gstin.value = gstin.value.toUpperCase().replace(/[^0-9A-Z]/g, '').slice(0, 15);
      if (gstin.closest('.form-group').classList.contains('has-error')) gstin.closest('.form-group').classList.toggle('has-error', !gstinOk(gstin.value));
    });
    [company, role, city].forEach(function (el) {
      el.addEventListener('input', function () {
        if (el.closest('.form-group').classList.contains('has-error')) el.closest('.form-group').classList.toggle('has-error', !el.value.trim());
      });
    });
    function syncState() {
      var g = gstin.value.trim();
      var v = G.stateBox(city.value, gstinOk(g) ? g : '', statePicked);
      stateGroup.hidden = !v.show;
      state.value = v.value;
      if (stateGroup.classList.contains('has-error')) stateGroup.classList.toggle('has-error', v.show && !v.value);
    }
    if (state) {
      G.STATES.forEach(function (n) { state.add(new Option(n, n)); });
      state.addEventListener('change', function () { statePicked = state.value; syncState(); });
      city.addEventListener('input', syncState);
      gstin.addEventListener('input', syncState);
      syncState();
    }

    function answers() {
      return { company: company.value.trim(), role: role.value.trim(), city: city.value.trim(), state: state && !stateGroup.hidden ? state.value : '', gstin: gstin.value.trim(), leads: choice.leads, problem: choice.problem };
    }

    // Half filled: the same quiet save as the pop-up's (app.js savePartial)
    var partialSaved = {};
    function savePartial() {
      if (saving) return;
      var a = answers();
      if (!gstinOk(a.gstin)) a.gstin = '';
      var keys = Object.keys(a).filter(function (k) { return a[k] || partialSaved[k]; });
      if (!keys.some(function (k) { return a[k] !== partialSaved[k]; })) return;
      partialSaved = a;
      var body = { details_code: opts.code };
      keys.forEach(function (k) { body[k] = a[k]; });
      body = JSON.stringify(body);
      try { if (navigator.sendBeacon && navigator.sendBeacon('/api/company-partial', new Blob([body], { type: 'application/json' }))) return; } catch (e) {}
      fetch('/api/company-partial', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: body, keepalive: true }).catch(function () {});
    }
    form.addEventListener('click', savePartial);
    form.addEventListener('focusout', savePartial);
    document.addEventListener('visibilitychange', function () { if (document.visibilityState === 'hidden') savePartial(); });
    window.addEventListener('pagehide', savePartial);

    form.addEventListener('submit', function (e) {
      e.preventDefault();
      if (saving) return;
      var a = answers();
      var checks = [[company, !!a.company], [role, !!a.role], [city, !!a.city], [gstin, gstinOk(a.gstin)]];
      if (state) checks.splice(3, 0, [state, stateGroup.hidden || !!a.state]);
      checks.forEach(function (c) { c[0].closest('.form-group').classList.toggle('has-error', !c[1]); });
      var leadsGroup = container.querySelector('[data-for="leads"]'), problemGroup = container.querySelector('[data-for="problem"]');
      leadsGroup.classList.toggle('has-error', !a.leads);
      problemGroup.classList.toggle('has-error', !a.problem);
      var bad = checks.filter(function (c) { return !c[1]; })[0];
      if (bad) { bad[0].focus(); return; }
      if (!a.leads || !a.problem) { (a.leads ? problemGroup : leadsGroup).scrollIntoView({ block: 'nearest' }); return; }
      saving = true;
      btn.disabled = true;
      btn.textContent = 'Saving…';
      errorBox.hidden = true;
      var body = Object.assign({ details_code: opts.code }, a);
      // Fee flow 05 (Shubhang, 6 Dec, point 8): at most 10 seconds, so "Saving…" can never hang
      var ctrl = window.AbortController ? new AbortController() : null;
      var timer = ctrl ? setTimeout(function () { ctrl.abort(); }, 10000) : 0;
      fetch('/api/company-details', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), signal: ctrl ? ctrl.signal : undefined })
        .then(function (r) { return r.json().catch(function () { return null; }); })
        .catch(function () { return null; })
        .then(function (data) {
          clearTimeout(timer);
          if (data && data.ok) { opts.onSaved(data); return; } // saving stays on: nothing more to save from here
          saving = false;
          failures++;
          btn.disabled = false;
          btn.textContent = 'Finish booking';
          errorBox.hidden = false;
          if (failures >= 2) {
            // Never trap them (5 Dec): Shubhang gets the answers. Point 8 (6 Dec): the form and the answers stay, with a message.
            // Fee flow 17 (6 Dec): "sent to our team" only when that send really worked
            var noted = 'We still couldn’t save this. We’ve sent your answers to our team, so nothing is lost. You can try again.';
            var notNoted = 'We still couldn’t save this. Please try again in a minute, or WhatsApp us your answers.';
            errorBox.textContent = 'We still couldn’t save this. One moment…';
            var c2 = window.AbortController ? new AbortController() : null;
            var t2 = c2 ? setTimeout(function () { c2.abort(); }, 10000) : 0;
            fetch('/api/step3-failed', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ details_code: opts.code, answers: a }), signal: c2 ? c2.signal : undefined })
              .then(function (r) { return r.json().catch(function () { return null; }); })
              .catch(function () { return null; })
              .then(function (d) {
                clearTimeout(t2);
                var ok = !!(d && d.ok && ['alerted', 'recent', 'done'].indexOf(d.result) >= 0);
                errorBox.textContent = ok ? noted : notNoted;
              });
            if (opts.onGiveUp) opts.onGiveUp();
            return;
          }
          errorBox.textContent = 'We couldn’t save this. Please try again.';
        });
    });

    if (window.matchMedia && window.matchMedia('(hover: hover)').matches) company.focus({ preventScroll: true });
  }

  window.SVDetails = { mount: mount, gstinOk: gstinOk };
})();
