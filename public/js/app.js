/**
 * SAHAJTA AI — ENQUIRY-TO-SITE-VISIT ENGINE
 * Client-side booking pop-up (Fee flow 05: details + pay, pick a time, company details), Meta Pixel and page behaviour
 */

document.addEventListener('DOMContentLoaded', () => {
  // The fee as Meta gets it: ₹299, GST included (Shubhang, 26 Dec). Fee flow 08 point 6: the amount comes from the server
  // (APPLICATION_FEE_PAISE, in its payment replies); 299 only until it has answered.
  let FEE_VALUE = 299;
  // State. lead_event_id: this visit's id. It ties the lead record, the payment and the booking together, and stays in
  // sessionStorage from the payment until the booking (Fee flow 06 point 9).
  const wizardState = {
    step: '1',            // '1' | 'paying' | '2' | '3'
    paid: false,          // the server said this visit's payment is paid
    booked: false,        // the payment booked a call (reopening goes to /thank-you)
    payTest: false,       // a test payment: the browser's Purchase never reaches the live Pixel
    name: '',
    email: '',
    whatsapp_number: '',
    lead_event_id: '',
    schedule_event_id: '',
    consent_at: '',
    timezone: Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC'
  };

  // Opened from a nudge's link ({ code, firstName }) or a "Pick your time" link ({ payCode, firstName }).
  // The browser never holds their email, number or answers then.
  let resume = null;
  let noTimesSent = false;
  let formShownAt = 0;       // when step 1 first showed: form_ms counts from here
  let popupOpenTracked = false;
  let calendarViewTracked = false;

  const ss = {
    get: (k) => { try { return sessionStorage.getItem(k) || ''; } catch (e) { return ''; } },
    set: (k, v) => { try { sessionStorage.setItem(k, v); } catch (e) {} },
    del: (k) => { try { sessionStorage.removeItem(k); } catch (e) {} }
  };

  // Fee flow 05 point 1 (Shubhang, 4 Dec): the visit id and the "paying" flag are also kept in localStorage for 24 hours.
  // A UPI app often returns as a reloaded or new tab with an empty sessionStorage: the payment must still be found.
  // Only these two values (an id and a flag) go there, never a name, email or number.
  const KEEP_MS = 24 * 3600 * 1000;
  const keep = {
    get: (k) => {
      const v = ss.get(k);
      if (v) return v;
      try {
        const o = JSON.parse(localStorage.getItem(k) || 'null');
        if (o && o.exp > Date.now() && o.v) { ss.set(k, o.v); return o.v; }
        if (o) localStorage.removeItem(k);
      } catch (e) {}
      return '';
    },
    set: (k, v) => { ss.set(k, v); try { localStorage.setItem(k, JSON.stringify({ v, exp: Date.now() + KEEP_MS })); } catch (e) {} },
    del: (k) => { ss.del(k); try { localStorage.removeItem(k); } catch (e) {} }
  };

  function newId() {
    try { if (crypto.randomUUID) return crypto.randomUUID(); } catch (err) {}
    try {
      const a = new Uint8Array(16);
      crypto.getRandomValues(a);
      a[6] = (a[6] & 0x0f) | 0x40; a[8] = (a[8] & 0x3f) | 0x80;
      const h = Array.from(a, b => b.toString(16).padStart(2, '0')).join('');
      return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
    } catch (err) {
      return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, c => { const r = Math.random() * 16 | 0; return (c === 'x' ? r : (r & 0x3 | 0x8)).toString(16); });
    }
  }

  function readCookie(name) {
    const m = document.cookie.match(new RegExp('(?:^|; )' + name + '=([^;]*)'));
    return m ? decodeURIComponent(m[1]) : '';
  }

  function postJson(url, body) {
    return fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      keepalive: true
    }).catch(() => {});
  }

  // POST and read the JSON reply: { res, data } (data null on no reply)
  async function api(url, body, waitMs) {
    const ctrl = typeof AbortController === 'function' ? new AbortController() : null;
    const timer = waitMs ? setTimeout(() => { if (ctrl) ctrl.abort(); }, waitMs) : 0;
    try {
      const res = await fetch(url, {
        method: body === undefined ? 'GET' : 'POST',
        headers: body === undefined ? {} : { 'Content-Type': 'application/json' },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: ctrl ? ctrl.signal : undefined
      });
      const data = await res.json().catch(() => null);
      if (data && Number(data.feeValue) > 0) FEE_VALUE = Number(data.feeValue); // their order's amount, or what they paid
      return { res, data };
    } catch (err) {
      return { res: null, data: null };
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  // DOM Elements
  const modalBackdrop = document.getElementById('intake-modal');
  const modalCloseBtn = document.getElementById('modal-close-btn');
  const ctaButtons = document.querySelectorAll('.js-open-modal');
  const steps = {
    1: document.getElementById('wizard-step-1'),
    paying: document.getElementById('wizard-step-paying'),
    2: document.getElementById('wizard-step-2'),
    3: document.getElementById('wizard-step-3')
  };
  const stepPill = document.getElementById('wizard-step-pill');
  const progressFill = document.getElementById('wizard-progress-fill');
  const modalBody = modalBackdrop.querySelector('.modal-body');

  // Words for the pop-up live in data attributes on it
  const msg = (key) => modalBackdrop.dataset[key] || '';

  // Events that must fire once, even after closing and reopening the pop-up
  const firedOnce = {};

  // Tracking goes through /js/sv-core.js (a neutral name, so ad blockers don't block it). Fee flow 08:
  // standard() for Lead and Schedule (as before); event() for the rest, behind NEW_TRACKING like the server, with an
  // optional event ID shared with the server.
  const track = {
    standard: (name, params, eventId) => { if (window.SVTrack) window.SVTrack.standard(name, params, eventId); },
    event: (name, params, custom, eventId) => { if (window.SVTrack) window.SVTrack.newEvent(name, params, custom, eventId); }
  };
  // InitiateCheckout, Purchase, PaymentFailed and CompanyFormDone: a test payment never reaches the live Pixel
  function trackPay(name, params, custom, eventId, test) {
    if (!window.SVTrack) return;
    window.SVTrack.config().then(cfg => {
      if (test && cfg.pixelKind === 'live') return;
      track.event(name, params, custom, eventId);
    });
  }

  let waNumber = '919731173205';
  if (window.SVTrack) window.SVTrack.config().then(cfg => { if (cfg && cfg.whatsappNumber) waNumber = String(cfg.whatsappNumber).replace(/\D/g, ''); setWaLinks(); });
  function setWaLinks() {
    ['pay-failed-wa', 'paying-wa'].forEach(id => { const a = document.getElementById(id); if (a) a.href = 'https://wa.me/' + waNumber; });
  }
  setWaLinks();

  // 1. Pop-up: reopening returns to where they were; after paying, step 2; after booking, the thank-you page
  let lastOpener = null;

  // Razorpay's checkout script, loaded once, only when the pop-up first opens (Fee flow 04)
  // On a bad network it can hang without an error: 10 seconds, one more try, then false (the next tap tries again)
  const RAZORPAY_WAIT_MS = 10000;
  let razorpayLoading = null;
  function loadRazorpay() {
    if (window.Razorpay) return Promise.resolve(true);
    if (razorpayLoading) return razorpayLoading;
    razorpayLoading = new Promise((resolve) => {
      let tries = 0;
      let timer = 0;
      const end = (ok) => { clearTimeout(timer); razorpayLoading = null; resolve(ok); };
      const tryOnce = () => {
        clearTimeout(timer);
        if (window.Razorpay || tries === 2) { end(!!window.Razorpay); return; }
        const n = ++tries;
        timer = setTimeout(tryOnce, RAZORPAY_WAIT_MS);
        const s = document.createElement('script');
        // Another address for the new try: the browser joins the same one to the request that hangs
        s.src = 'https://checkout.razorpay.com/v1/checkout.js' + (n === 1 ? '' : '?retry=1');
        s.async = true;
        // A slow first try stays in the page: whichever try arrives first is used, however late
        s.onload = () => { if (window.Razorpay) end(true); else if (n === tries) tryOnce(); };
        s.onerror = () => { s.remove(); if (n === tries) tryOnce(); };
        document.head.appendChild(s);
      };
      tryOnce();
    });
    return razorpayLoading;
  }

  // The thank-you page after a booking. Fee flow 05 (Shubhang, 6 Dec, point 7): while step 3 isn't saved, with its
  // details code (/thank-you?d=), so a reload or a closed tab still lands on the page with the slot, the box and the form
  let bookedDetails = '';
  const bookedHome = () => (/^[A-Za-z0-9_-]{16,64}$/.test(bookedDetails) ? '/thank-you?d=' + encodeURIComponent(bookedDetails) : '/thank-you');

  function openModal(opener) {
    if (wizardState.booked && !resume) { window.location.assign(bookedHome()); return; }
    loadRazorpay();
    lastOpener = opener || document.activeElement;
    modalBackdrop.classList.add('active');
    document.body.classList.add('modal-open');
    goToStep(wizardState.paid && wizardState.step === '1' ? '2' : wizardState.step);
    if (modalCloseBtn) modalCloseBtn.focus({ preventScroll: true });
    checkPayment(); // Fee flow 05 point 2: paid elsewhere (a UPI app, another tab) -> step 2
  }

  function closeModal() {
    modalBackdrop.classList.remove('active');
    document.body.classList.remove('modal-open');
    if (lastOpener && typeof lastOpener.focus === 'function') lastOpener.focus({ preventScroll: true });
    updateStickyButton();
  }

  // Where the button is: hero, fee (the fee section), videos, final or sticky
  function buttonLocation(btn) {
    if (btn.closest('#sticky-cta')) return 'sticky';
    const sec = btn.closest('section');
    const map = { hero: 'hero', book: 'fee', testimonials: 'videos', final: 'final' };
    return (sec && map[sec.id]) || 'page';
  }

  ctaButtons.forEach(btn => {
    btn.addEventListener('click', (e) => {
      e.preventDefault();
      track.event('BookMyCallClick', { location: buttonLocation(btn) });
      openModal(btn.closest('#sticky-cta') ? null : btn);
    });
  });

  // Closed by the person. On step 3 (after the booking, Fee flow 05 point 4: no Skip button) the booking stays and the
  // thank-you page opens, with its "Complete your details" link
  function userClose() {
    // Fee flow 05 (Shubhang, 5 Dec): step 3 can't be closed (no ×, no tap outside, no Escape): "Finish booking" only
    if (wizardState.step === '3' && modalBackdrop.classList.contains('active')) return;
    closeModal();
  }
  if (modalCloseBtn) modalCloseBtn.addEventListener('click', userClose);
  modalBackdrop.addEventListener('click', (e) => { if (e.target === modalBackdrop) userClose(); });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && modalBackdrop.classList.contains('active')) userClose();
  });

  // 2. Steps
  function goToStep(step) {
    step = String(step);
    if (step === '2' && !wizardState.paid && !resume) step = '1'; // no time step without a payment
    if (step === '1' && wizardState.paid && !resume) step = '2'; // and never step 1's Pay button again once paid (point 11)
    wizardState.step = step;
    const box = document.querySelector('#intake-modal .modal-container');
    if (box) box.classList.toggle('is-time-step', step === '2');
    modalBackdrop.classList.toggle('is-final-step', step === '3'); // Fee flow 05 (5 Dec): no × on step 3

    if (step === '1' && !formShownAt) formShownAt = Date.now();
    if (step === '1' && !popupOpenTracked) { popupOpenTracked = true; track.event('PopupOpen'); }

    Object.values(steps).forEach(el => { if (el) el.classList.remove('active'); });
    const stepEl = steps[step];
    if (stepEl) stepEl.classList.add('active');
    progressFill.style.width = (stepEl && stepEl.dataset.progress) || '33%';
    stepPill.textContent = (stepEl && stepEl.dataset.progressLabel) || '';
    if (modalBody) modalBody.scrollTop = 0;

    if (step === '1') { preloadMonthSlots(); updatePayButton(); }
    if (step === '2') { renderTimeZoneLine(); loadCalComEmbed(); if (wizardState.paid && !wizardState.booked) leaveArmed = true; }
    if (step === '3') { const c = document.getElementById('field-company'); if (c && window.matchMedia('(hover: hover)').matches) c.focus({ preventScroll: true }); }
  }

  // 3. Step 1: details
  const contactForm = document.getElementById('intake-contact-form');
  const nameInput = document.getElementById('field-name');
  const emailInput = document.getElementById('field-email');
  const phoneInput = document.getElementById('field-whatsapp');
  const phoneIntlInput = document.getElementById('field-whatsapp-intl');
  const phoneIndiaRow = document.getElementById('phone-india');
  const toggleIntl = document.getElementById('toggle-intl');
  const toggleIndia = document.getElementById('toggle-india');
  const consentInput = document.getElementById('field-consent');
  const payBtn = document.getElementById('btn-pay');
  const payFailedBox = document.getElementById('pay-failed');
  const payErrorBox = document.getElementById('pay-error');
  const errWhatsapp = document.getElementById('err-whatsapp');
  const errWhatsappDefault = errWhatsapp ? errWhatsapp.textContent : '';
  let phoneIsInternational = false;

  const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

  // Indian number: keep only digits; while more than 10 are left, drop a leading 0 or 91
  // ("+91 98765 43210", "091…", "0091…" all give 9876543210); keep the first 10.
  function cleanIndianDigits(raw) {
    let digits = String(raw).replace(/\D/g, '');
    while (digits.length > 10 && digits.startsWith('0')) digits = digits.slice(1);
    if (digits.length > 10 && digits.startsWith('91')) digits = digits.slice(2);
    return digits.slice(0, 10);
  }

  function cleanIntlNumber(raw) {
    const trimmed = String(raw).trim();
    const digits = trimmed.replace(/\D/g, '').slice(0, 15);
    return (trimmed.startsWith('+') ? '+' : '') + digits;
  }

  const validators = {
    // The same limits as the server (lib/payments.js validateStep1): name 2 to 80, email up to 200
    name: () => { const n = nameInput.value.trim().length; return n >= 2 && n <= 80; },
    email: () => { const v = emailInput.value.trim(); return emailRegex.test(v) && v.length <= 200; },
    whatsapp: () => {
      if (phoneIsInternational) return /^\+\d{8,15}$/.test(phoneIntlInput.value.trim());
      return /^[6-9]\d{9}$/.test(phoneInput.value);
    }
  };

  const fieldGroups = {
    name: nameInput.closest('.form-group'),
    email: emailInput.closest('.form-group'),
    whatsapp: document.getElementById('group-whatsapp')
  };

  const fieldInputs = {
    name: nameInput,
    email: emailInput,
    whatsapp: () => (phoneIsInternational ? phoneIntlInput : phoneInput)
  };

  function validateField(key) {
    const ok = validators[key]();
    fieldGroups[key].classList.toggle('has-error', !ok);
    return ok;
  }

  function focusField(key) {
    const el = typeof fieldInputs[key] === 'function' ? fieldInputs[key]() : fieldInputs[key];
    if (el) el.focus();
  }

  // "Pay ₹299 and pick a time" stays off until the details are valid and the box is ticked
  let paying = false;
  let submitBusy = false; // Fee flow 05 point 7: from the first tap until step 1 is done
  // From an unpaid follow-up's link (/?u=), or back in this browser with this visit's details saved ('saved'): the
  // details are already on the server; only the tick box is asked
  let followCode = '';
  function updatePayButton() {
    if (!payBtn) return;
    const ok = (followCode || (validators.name() && validators.email() && validators.whatsapp())) && consentInput.checked;
    payBtn.disabled = !ok || paying || submitBusy;
  }

  function setPhoneMode(international) {
    phoneIsInternational = international;
    phoneIndiaRow.hidden = international;
    phoneIntlInput.hidden = !international;
    toggleIntl.hidden = international;
    toggleIndia.hidden = !international;
    errWhatsapp.textContent = international ? msg('errPhoneIntl') : errWhatsappDefault;
    fieldGroups.whatsapp.classList.remove('has-error');
    focusField('whatsapp');
    updatePayButton();
  }

  toggleIntl.addEventListener('click', () => setPhoneMode(true));
  toggleIndia.addEventListener('click', () => setPhoneMode(false));
  phoneInput.addEventListener('input', () => { phoneInput.value = cleanIndianDigits(phoneInput.value); });
  phoneIntlInput.addEventListener('input', () => { phoneIntlInput.value = cleanIntlNumber(phoneIntlInput.value); });
  consentInput.addEventListener('change', updatePayButton);

  // Show errors when a field loses focus, never while someone is still typing
  [['name', nameInput], ['email', emailInput], ['whatsapp', phoneInput], ['whatsapp', phoneIntlInput]]
    .forEach(([key, el]) => {
      el.addEventListener('blur', () => {
        if (el.value.trim() === '' && !fieldGroups[key].classList.contains('has-error') && !el.dataset.touched) return;
        validateField(key);
      });
      el.addEventListener('input', () => {
        el.dataset.touched = '1';
        if (fieldGroups[key].classList.contains('has-error')) validateField(key);
        updatePayButton();
      });
    });

  // Enter moves to the next field; on the last field it presses the button
  [[nameInput, emailInput], [emailInput, null]].forEach(([from, to]) => {
    from.addEventListener('keydown', (e) => {
      if (e.key !== 'Enter') return;
      e.preventDefault();
      if (to) to.focus(); else focusField('whatsapp');
    });
  });
  [phoneInput, phoneIntlInput].forEach(el => {
    el.addEventListener('keydown', (e) => {
      if (e.key !== 'Enter') return;
      e.preventDefault();
      if (!payBtn.disabled) submitStep1(); else consentInput.focus();
    });
  });

  // Trap and bot timer: a filled trap field, or a form sent in under 3 seconds since step 1, counts as a bot.
  const trapInput = document.getElementById('field-hp-note');
  const formMs = () => (formShownAt ? Date.now() - formShownAt : 0);
  // Read from what the last tap on Pay sent (step1Body), so the page and the server always agree
  let leadBody = {};
  const looksLikeBot = () => !!leadBody.hp_note || leadBody.form_ms < 3000;

  // Lead (content_name "Step 1: details"), with the event ID shared with the server, after /api/lead or /api/pay/order
  // says ok (whichever is first: both save the lead)
  let leadHeldAsBot = false; // Fee flow 08 point 5: a very fast form's Lead waits until they pay (then it fires, same ID)
  // Fee flow 08 (5 Dec, point 1): the "Lead owed at payment" flag is kept with the visit (sessionStorage + 24 h
  // localStorage, like the visit id), so a reload or a UPI app's return still fires it once they pay
  function onLeadAccepted(data) {
    if (firedOnce.Lead) return; // the other reply came first
    if (looksLikeBot()) { leadHeldAsBot = true; keep.set('sv_lead_owed', wizardState.lead_event_id); }
    if (looksLikeBot() || !window.SVTrack) return;
    const id = wizardState.lead_event_id;
    window.SVTrack.config().then(cfg => {
      if (data.test && cfg.pixelKind === 'live') return; // on production a test never reaches the live Pixel
      if (firedOnce.Lead) return;
      firedOnce.Lead = true;
      // Fee flow 12 (6 Dec, small): a normal Lead went: nothing is owed any more (no second Lead after paying)
      leadHeldAsBot = false;
      keep.del('sv_lead_owed');
      track.standard('Lead', { content_name: 'Step 1: details' }, id);
    });
  }

  // Where the visitor came from, even when an ad blocker stopped sv-core.js (same storage key and shape)
  function attributionNow() {
    if (window.SVTrack) return window.SVTrack.attribution();
    try {
      const o = JSON.parse(window.localStorage.getItem('sv_attrib') || 'null');
      if (o && o.exp > Date.now() && o.data) return o.data;
    } catch (e) { /* storage blocked */ }
    return {};
  }

  // Pay from a follow-up link: the server fills in the saved name, email and number (never sent back to the page)
  async function submitFollowUp() {
    if (!consentInput.checked) { consentInput.focus(); return; }
    showPayError('');
    if (payFailedBox) payFailedBox.hidden = true;
    wizardState.consent_at = new Date().toISOString();
    setPaying(true);
    const { res, data } = await api('/api/pay/order', Object.assign(step1Body(), { consent: true, follow_code: followCode }), 15000);
    if (data && data.ok && data.paid) { setPaying(false); onPaid({ carried: !!data.carried }); return; }
    if (data && data.code === 'already-booked') { setPaying(false); showAlreadyBookedOnStep1(data); return; }
    if (data && data.code === 'already-paid') { setPaying(false); showAlreadyPaid(data.error); return; }
    if (data && data.code === 'cancel-pending') { setPaying(false); onCancelPending(data.error); return; }
    // The saved details are gone (24 hours), or this visit's call is over: the normal empty step 1
    if (followCode === 'saved' && data && (data.code === 'invalid' || data.code === 'used')) { setPaying(false); endFollowUp(); return; }
    if (!res || !data || !data.ok || !data.checkout) { setPaying(false); showPayErrorWithWa(res && res.status === 429 ? 'Too many tries. Please wait a few minutes.' : msg('msgPayError'), 'Or WhatsApp us.'); return; }
    wizardState.payTest = !!data.test;
    if (!firedOnce.InitiateCheckout) {
      firedOnce.InitiateCheckout = true;
      trackPay('InitiateCheckout', { value: FEE_VALUE, currency: 'INR' }, false, wizardState.lead_event_id + '-checkout', data.test);
    }
    openCheckout(data.checkout);
  }

  function step1Body() {
    return {
      lead_event_id: wizardState.lead_event_id,
      name: wizardState.name,
      email: wizardState.email,
      whatsapp_number: wizardState.whatsapp_number,
      timezone: wizardState.timezone,
      page_url: window.location.href.split('#')[0],
      sv_attrib: attributionNow(),
      fbp: readCookie('_fbp'),
      fbc: readCookie('_fbc'),
      hp_note: trapInput ? trapInput.value : '',
      form_ms: formMs()
    };
  }

  // POST /api/lead (the lead record, Odoo, the server's Lead). Never waited for: /api/pay/order saves the same lead if
  // this one doesn't arrive. On no reply or an error it tries again in the background (up to twice), with the same body.
  async function sendLeadRecord(attempt, body) {
    const { res, data } = await api('/api/lead', body, 4000);
    if (res && res.ok && data && data.ok) { if (leadBody === body) onLeadAccepted(data); return; }
    if (res && res.status === 400) return; // the server refused the details themselves: retrying won't help
    // A newer tap or a new visit sends its own: an old try must not put a corrected email back
    if (attempt < 2) setTimeout(() => { if (leadBody === body) sendLeadRecord(attempt + 1, body); }, 3000 + attempt * 2000);
  }

  // The email check (Notion, 26 Nov): typos and domains that can't take mail. It never blocks on its own failure.
  const errEmail = document.getElementById('err-email');
  const errEmailDefault = errEmail ? errEmail.textContent : '';
  const emailHint = document.getElementById('email-hint');
  let emailCheckedFor = '';

  // Started when they leave the email box ('change' too: a phone's autofill fills it without entering it). Pay only
  // looks at an answer that is already here; a late one is there for their next tap.
  let emailCheck = { email: '', answer: null };
  async function startEmailCheck(email) {
    if (emailCheck.email === email) return;
    const mine = emailCheck = { email, answer: null };
    const { data } = await api('/api/check-email', { email }, 3500);
    if (data && typeof data.ok === 'boolean') mine.answer = data;
    else if (emailCheck === mine) emailCheck = { email: '', answer: null }; // no answer: asked again next time
  }
  ['blur', 'change'].forEach(ev => emailInput.addEventListener(ev, () => {
    if (validators.email()) startEmailCheck(emailInput.value.trim());
  }));

  function hideEmailHint() {
    if (emailHint) { emailHint.hidden = true; emailHint.textContent = ''; }
  }

  function setEmailError(text) {
    if (errEmail) errEmail.textContent = text || errEmailDefault;
    fieldGroups.email.classList.toggle('has-error', !!text);
  }

  // "Did you mean …?" (one tap to use it), and for a domain that can't take mail, a clear error
  function showEmailProblem(r, typed) {
    hideEmailHint();
    const domain = typed.split('@').pop();
    if (!r.ok) setEmailError(`Please check your email: we couldn’t find “${domain}”.`);
    if (!emailHint) { focusField('email'); return; }
    if (!r.suggestion) {
      // Point 5 (6 Dec): no suggestion to offer: "Use it anyway" (the check never stops a payer)
      const anyway = document.createElement('button');
      anyway.type = 'button';
      anyway.className = 'email-hint-btn is-quiet';
      anyway.textContent = 'Use it anyway';
      anyway.addEventListener('click', () => {
        emailCheckedFor = typed;
        setEmailError('');
        hideEmailHint();
        submitStep1();
      });
      emailHint.appendChild(anyway);
      emailHint.hidden = false;
      focusField('email');
      return;
    }
    const line = document.createElement('p');
    line.className = 'email-hint-line';
    line.textContent = `Did you mean ${r.suggestion}?`;
    const use = document.createElement('button');
    use.type = 'button';
    use.className = 'email-hint-btn';
    use.textContent = 'Yes, use it';
    use.addEventListener('click', () => {
      emailInput.value = r.suggestion;
      setEmailError('');
      hideEmailHint();
      updatePayButton();
      submitStep1();
    });
    emailHint.appendChild(line);
    emailHint.appendChild(use);
    { // "No, keep mine" always (review point 3: the check never stops a payer)
      const keep = document.createElement('button');
      keep.type = 'button';
      keep.className = 'email-hint-btn is-quiet';
      keep.textContent = 'No, keep mine';
      keep.addEventListener('click', () => {
        emailCheckedFor = typed;
        hideEmailHint();
        submitStep1();
      });
      emailHint.appendChild(keep);
    }
    emailHint.hidden = false;
    use.focus();
  }

  emailInput.addEventListener('input', () => {
    hideEmailHint();
    if (errEmail && errEmail.textContent !== errEmailDefault) errEmail.textContent = errEmailDefault;
  });

  function showPayError(text) {
    if (payFailedBox) payFailedBox.hidden = true;
    if (!payErrorBox) return;
    payErrorBox.hidden = !text;
    payErrorBox.textContent = text || '';
  }

  function showPayFailed() {
    showPayError('');
    if (payFailedBox) payFailedBox.hidden = false;
    if (payBtn) payBtn.textContent = 'Try again';
    goToStep('1');
    if (payFailedBox) payFailedBox.scrollIntoView({ block: 'nearest' });
  }

  function setPaying(on, label) {
    paying = on;
    if (payBtn) payBtn.textContent = on ? msg('msgPayWait') : (label || msg('msgPay'));
    updatePayButton();
  }

  // Step 1's details stay in this tab's session memory, so a return from Razorpay's redirect can fill the form again
  function keepStep1() {
    ss.set('sv_step1', JSON.stringify({ name: wizardState.name, email: wizardState.email, phone: wizardState.whatsapp_number, intl: phoneIsInternational }));
  }
  function restoreStep1() {
    let d = null;
    try { d = JSON.parse(ss.get('sv_step1') || 'null'); } catch (e) {}
    if (!d) return;
    nameInput.value = d.name || '';
    emailInput.value = d.email || '';
    if (d.intl) { setPhoneMode(true); phoneIntlInput.value = d.phone || ''; } else phoneInput.value = d.phone || '';
    emailCheckedFor = d.email || '';
    updatePayButton();
  }

  function ensureLeadId() {
    if (wizardState.lead_event_id) return;
    const kept = keep.get('sv_lead_event_id');
    wizardState.lead_event_id = /^[0-9a-f-]{36}$/i.test(kept) ? kept : newId();
    keep.set('sv_lead_event_id', wizardState.lead_event_id);
  }

  // "Pay ₹299 and pick a time": /api/pay/order, then Razorpay. Nothing else is waited for (the email check, /api/lead).
  // Fee flow 05 point 7: the button goes off at the first tap, so two taps can never send two
  // /api/lead or /api/pay/order calls; the server's per-visit lock is the second guard.
  async function submitStep1() {
    if (submitBusy || paying) return;
    submitBusy = true;
    if (payBtn) payBtn.disabled = true;
    loadRazorpay(); // if it failed when the pop-up opened: again now, beside the order
    try { await submitStep1Now(); } finally { submitBusy = false; updatePayButton(); }
  }

  let usedRetry = false;
  async function submitStep1Now() {
    if (paying) return;
    if (followCode) { await submitFollowUp(); return; }
    const order = ['name', 'email', 'whatsapp'];
    let firstInvalid = null;
    order.forEach(key => { if (!validateField(key) && !firstInvalid) firstInvalid = key; });
    if (firstInvalid) { focusField(firstInvalid); return; }
    if (!consentInput.checked) { consentInput.focus(); return; }

    const typedEmail = emailInput.value.trim();
    startEmailCheck(typedEmail); // does nothing when leaving the box started it
    const r = emailCheck.email === typedEmail ? emailCheck.answer : null;
    if (r && emailCheckedFor !== typedEmail) {
      // Review point 3 (4 Dec): warn once, never block. The next tap on Pay goes ahead with the email as typed.
      emailCheckedFor = typedEmail;
      if (!r.ok || r.suggestion) { showEmailProblem(r, typedEmail); return; }
    }
    hideEmailHint();
    showPayError('');
    if (payFailedBox) payFailedBox.hidden = true;

    wizardState.name = nameInput.value.trim();
    wizardState.email = emailInput.value.trim();
    wizardState.whatsapp_number = phoneIsInternational ? phoneIntlInput.value.trim() : phoneInput.value;
    ensureLeadId();
    wizardState.consent_at = new Date().toISOString();
    keepStep1();

    setPaying(true);
    const body = leadBody = step1Body(); // the same for both, so they agree on "possible bot"
    sendLeadRecord(0, body);
    const { res, data } = await api('/api/pay/order', Object.assign({}, body, { consent: true }), 15000);
    if (data && data.ok && data.paid) {
      setPaying(false);
      onPaid({ carried: !!data.carried });
      return;
    }
    if (data && data.code === 'already-booked') {
      setPaying(false);
      showAlreadyBookedOnStep1(data);
      return;
    }
    // Point 3 (6 Dec): this visit's payment went to a call that was cancelled or is over: a new visit, and Pay again
    if (data && data.code === 'used' && !usedRetry) {
      usedRetry = true;
      setPaying(false);
      startNewVisit();
      ensureLeadId();
      await submitStep1Now();
      return;
    }
    if (data && data.code === 'already-paid') { setPaying(false); showAlreadyPaid(data.error); return; }
    if (data && data.code === 'cancel-pending') { setPaying(false); onCancelPending(data.error); return; }
    if (!res || !data || !data.ok || !data.checkout) {
      setPaying(false);
      // Fee flow 17 (7 Dec, point 10): never only 'Try again': the WhatsApp link too
      showPayErrorWithWa(res && res.status === 429 ? 'Too many tries. Please wait a few minutes.' : msg('msgPayError'), 'Or WhatsApp us.');
      return;
    }
    wizardState.payTest = !!data.test;
    onLeadAccepted(data); // before Razorpay opens: in-app browsers leave the page then
    // InitiateCheckout: the order is made and checkout opens (ID shared with the server)
    if (!firedOnce.InitiateCheckout) {
      firedOnce.InitiateCheckout = true;
      trackPay('InitiateCheckout', { value: FEE_VALUE, currency: 'INR' }, false, wizardState.lead_event_id + '-checkout', data.test);
    }
    openCheckout(data.checkout);
  }

  if (contactForm) contactForm.addEventListener('submit', (e) => { e.preventDefault(); submitStep1(); });

  // A message with a way out: "WhatsApp us" (review points 2 and 6: never a dead end)
  function showPayErrorWithWa(text, linkText) {
    showPayError(text);
    if (!payErrorBox) return;
    const wa = document.createElement('a');
    wa.href = 'https://wa.me/' + waNumber;
    wa.target = '_blank';
    wa.rel = 'noopener';
    wa.textContent = ' ' + linkText;
    payErrorBox.appendChild(wa);
  }
  function showAlreadyPaid(text) { showPayErrorWithWa(text || msg('msgAlreadyPaid'), 'Didn’t get the email? WhatsApp us'); }

  function showAlreadyBookedOnStep1(r) {
    showPayError((r && r.error) || 'You already have a call booked with us.');
    if (payErrorBox) {
      const wa = document.createElement('a');
      wa.href = 'https://wa.me/' + waNumber;
      wa.target = '_blank';
      wa.rel = 'noopener';
      wa.textContent = ' Need help? Message us on WhatsApp.';
      payErrorBox.appendChild(wa);
    }
  }

  // 4. Razorpay. Facebook's and Instagram's in-app browsers can't run the pop-up checkout well: there the page goes to
  // Razorpay and comes back (redirect mode), and the server's callback sends them back with a short code only.
  const inAppBrowser = () => /FBAN|FBAV|FB_IAB|Instagram/i.test(navigator.userAgent || '');

  async function openCheckout(c) {
    if (!(await loadRazorpay())) {
      setPaying(false);
      showPayErrorWithWa('We couldn’t open the payment page. Please check your connection and try again.', 'Or WhatsApp us.');
      return;
    }
    let reportedFailure = false;
    let succeeded = false;
    closingOurselves = false;
    const options = {
      key: c.key,
      order_id: c.orderId,
      amount: c.amount,
      currency: c.currency,
      name: 'Sahajta AI',
      description: 'Application fee: Lead Conversion Clarity Call',
      // Step 1's name, email and number, the email and number locked (Shubhang, 2 Dec): never typed twice
      prefill: { name: c.name, email: c.email || '', contact: c.contact },
      readonly: { email: !!c.email, contact: true },
      theme: { color: '#0B422A' },
      handler: (r) => { succeeded = true; checkoutOpen = false; onCheckoutSuccess(r); },
      modal: {
        ondismiss: () => {
          checkoutOpen = false;
          setPaying(false);
          if (succeeded || closingOurselves) return;
          // Fee flow 05 point 4: a UPI payment can still be completing in the app. Never "no money was taken" straight
          // away: "Checking your payment…" while we ask the server (up to 60 s). Only a failed payment, or no payment
          // on the order at all, shows the failure (with one PaymentFailed if no failed try was counted yet).
          dismissNeedsReport = !reportedFailure;
          startPolling('check');
        }
      }
    };
    if (inAppBrowser()) {
      options.redirect = true;
      options.callback_url = c.callbackUrl;
    }
    keep.set('sv_paying', '1');
    const cantOpen = () => {
      checkoutOpen = false;
      setPaying(false);
      keep.del('sv_paying');
      showPayErrorWithWa(msg('msgPayError'), 'Or WhatsApp us.');
    };
    let rzp;
    try { rzp = new window.Razorpay(options); } catch (err) { cantOpen(); return; }
    activeRzp = rzp;
    checkoutOpen = true;
    rzp.on('payment.failed', (r) => {
      // Razorpay keeps its window open to try again; the failure is counted now (one PaymentFailed per payment)
      reportedFailure = true;
      const pid = r && r.error && r.error.metadata && r.error.metadata.payment_id;
      reportFailure(pid || '');
    });
    try { rzp.open(); } catch (err) { cantOpen(); }
  }

  // Our own close of Razorpay's window (the order turned out paid): not a dismiss
  let activeRzp = null;
  let checkoutOpen = false;
  let closingOurselves = false;
  let dismissNeedsReport = false;
  // Back from Razorpay's page (redirect mode) can restore this page as it was left: the button must work again, and
  // checkPayment (below, on the same event) says what happened to the payment
  window.addEventListener('pageshow', (e) => {
    if (e.persisted && checkoutOpen && inAppBrowser()) { checkoutOpen = false; setPaying(false); }
  });
  function closeCheckout() {
    if (!checkoutOpen || !activeRzp) return;
    closingOurselves = true;
    checkoutOpen = false;
    try { activeRzp.close(); } catch (e) {}
  }

  async function reportFailure(paymentId) {
    const { data } = await api('/api/pay/failed', { lead_event_id: wizardState.lead_event_id, payment_id: paymentId || '' }, 8000);
    // Fee flow 05 point 5: "Order already paid" inside Razorpay's window -> close it and go to step 2
    if (data && data.status === 'paid') { closeCheckout(); onPaid({}); return; }
    if (data && data.n) trackPay('PaymentFailed', {}, true, `${wizardState.lead_event_id}-fail-${data.n}`, wizardState.payTest);
  }

  // 5. Processing: from Razorpay's success until the server says paid (UPI can stay pending for a while)
  let pollTimer = 0;
  let pollUntil = 0;

  async function onCheckoutSuccess(r) {
    goToStep('paying');
    showSlow(false);
    const { data } = await api('/api/pay/verify', {
      lead_event_id: wizardState.lead_event_id,
      order_id: r.razorpay_order_id, payment_id: r.razorpay_payment_id, signature: r.razorpay_signature
    }, 20000);
    if (data && data.status === 'paid') { onPaid({}); return; }
    if (data && data.status === 'failed') { keep.del('sv_paying'); showPayFailed(); return; }
    startPolling();
  }

  function showSlow(on) {
    const slow = document.getElementById('paying-slow');
    const note = document.getElementById('paying-note');
    if (slow) slow.hidden = !on;
    if (note) note.hidden = on;
  }

  // mode 'verify': after Razorpay's success (a payment exists). mode 'check': after Razorpay's window was closed, or the
  // page came back while paying: the answer decides ("none" or "failed" = no money taken; "pending" = keep waiting).
  let pollMode = 'verify';
  // mode 'check' (after Razorpay's window closed, or the page came back while paying): after 30 seconds still pending
  // (review point 1, 4 Dec), step 1 shows "We're still checking…" with "Try again", which always lets them pay; the
  // check goes on in the background (mode 'background', up to 10 minutes) and a payment that lands goes to step 2.
  let pollStart = 0;
  function setPayingTitle(mode) {
    const t = document.querySelector('#wizard-step-paying .paying-title');
    if (t) t.textContent = mode === 'verify' ? 'Confirming your payment' : 'Checking your payment…';
  }
  function startPolling(mode) {
    pollMode = mode || 'verify';
    setPayingTitle(pollMode);
    showSlow(false);
    goToStep('paying');
    clearTimeout(pollTimer);
    pollStart = Date.now();
    pollUntil = pollStart + 60000;
    poll();
  }

  function stillChecking() {
    keep.del('sv_paying');
    // Point 1 (6 Dec): shown once for this visit; after that a return to the tab only checks in the background
    if (wizardState.lead_event_id) keep.set('sv_still', wizardState.lead_event_id);
    dismissNeedsReport = false;
    goToStep('1');
    setPaying(false, msg('msgRetry') || 'Try again');
    showPayError(msg('msgStillChecking'));
    pollMode = 'background';
    clearTimeout(pollTimer);
    pollTimer = setTimeout(poll, 5000);
  }
  const isPolling = () => wizardState.step === 'paying';
  const stillShown = (id) => !!id && keep.get('sv_still') === id;
  // The background check (every 5 s, up to 10 minutes), started again if it had stopped
  function backgroundCheck() {
    if (pollMode === 'background' && pollTimer && Date.now() - pollStart < 10 * 60 * 1000) return;
    pollMode = 'background';
    pollStart = Date.now();
    clearTimeout(pollTimer);
    pollTimer = setTimeout(poll, 5000);
  }

  function closedWithoutPaying() {
    clearTimeout(pollTimer);
    pollTimer = 0;
    keep.del('sv_paying');
    dismissNeedsReport = false;
    showPayError('');
    if (payFailedBox) payFailedBox.hidden = true;
    goToStep('1');
    setPaying(false);
  }

  function noMoneyTaken() {
    clearTimeout(pollTimer);
    pollTimer = 0;
    keep.del('sv_paying');
    if (dismissNeedsReport) { dismissNeedsReport = false; reportFailure(''); }
    showPayFailed();
  }

  async function poll() {
    pollTimer = 0;
    if (pollMode === 'check' && Date.now() - pollStart > 30000) { stillChecking(); return; }
    if (pollMode === 'background') {
      if (Date.now() - pollStart > 10 * 60 * 1000) return;
      const { data } = await api('/api/pay/status?lead_event_id=' + encodeURIComponent(wizardState.lead_event_id), undefined, 8000);
      if (data && typeof data.test === 'boolean') wizardState.payTest = data.test;
      if (data && data.used) { startNewVisit(); return; }
      if (data && data.cancelCheck) { onCancelPending(); return; }
      if (data && data.detailsCode) bookedDetails = data.detailsCode;
      if (data && data.status === 'paid') { if (data.booked) onBookedElsewhere(); else onPaid({}); return; }
      if (pollMode === 'background') pollTimer = setTimeout(poll, 5000);
      return;
    }
    const { data } = await api('/api/pay/status?lead_event_id=' + encodeURIComponent(wizardState.lead_event_id), undefined, 8000);
    if (data && typeof data.test === 'boolean') wizardState.payTest = data.test;
    if (data && data.used) { startNewVisit(); return; }
    if (data && data.detailsCode) bookedDetails = data.detailsCode;
    if (data && data.status === 'paid') {
      if (data.booked) { onBookedElsewhere(); return; }
      onPaid({});
      return;
    }
    // Fee flow 17 (7 Dec, point 11): closed without trying to pay (no payment on the order) -> back to step 1 quietly:
    // no "didn't go through", no PaymentFailed. A real failed try still shows it.
    if (pollMode === 'check' && data && data.attempt === 'none' && data.status !== 'pending') { closedWithoutPaying(); return; }
    if (pollMode === 'check' && data && (data.attempt === 'none' || data.attempt === 'failed')) { noMoneyTaken(); return; }
    if (pollMode === 'verify' && data && data.status === 'failed' && Date.now() > pollUntil - 50000) { keep.del('sv_paying'); showPayFailed(); return; }
    if (Date.now() > pollUntil) { showSlow(true); pollTimer = setTimeout(poll, 10000); return; } // still asking, slower
    pollTimer = setTimeout(poll, 2000);
  }

  // Paid (this visit's own payment): Purchase once, then step 2
  function onPaid(opts) {
    clearTimeout(pollTimer);
    pollTimer = 0;
    dismissNeedsReport = false;
    closeCheckout();
    keep.del('sv_paying');
    wizardState.paid = true;
    const id = wizardState.lead_event_id;
    if (!opts.carried && id && keep.get('sv_purchase') !== id) {
      keep.set('sv_purchase', id); // Fee flow 08 point 7: kept with the visit (localStorage too), so a new tab doesn't fire it again
      trackPay('Purchase', { value: FEE_VALUE, currency: 'INR', content_name: 'Application fee' }, false, id + '-pay', wizardState.payTest);
    }
    // The held Lead (a very fast form) after Purchase, same ID as the server's; also after a reload or a UPI return
    if (id && (leadHeldAsBot || keep.get('sv_lead_owed') === id) && !firedOnce.Lead) {
      firedOnce.Lead = true; leadHeldAsBot = false; keep.del('sv_lead_owed');
      trackPay('Lead', { content_name: 'Step 1: details' }, false, id, wizardState.payTest);
    }
    if (!modalBackdrop.classList.contains('active')) { if (wizardState.step !== '3') wizardState.step = '2'; return; } // closed meanwhile: step 2 on reopen
    // Point 6 (6 Dec): already on step 2 (or 3): nothing redrawn, no scroll to the top, a booking going on is left alone
    if (wizardState.step === '2' || wizardState.step === '3') return;
    goToStep('2');
  }

  function onBookedElsewhere() {
    clearTimeout(pollTimer);
    keep.del('sv_paying');
    wizardState.paid = true;
    wizardState.booked = true;
    window.location.assign(bookedHome());
  }

  // Fee flow 05 (Shubhang, 6 Dec): their paid call was cancelled and who cancelled it is still being checked. Never Pay:
  // step 1 says so (with WhatsApp), and the page asks again every 20 seconds while it is open; once the check frees the
  // payment (we cancelled it), it goes straight to "pick a time" without paying again.
  let cancelWatch = 0;
  function onCancelPending(text) {
    wizardState.booked = false;
    keep.del('sv_paying');
    if (!modalBackdrop.classList.contains('active')) openModal(null);
    if (wizardState.step !== '1') goToStep('1');
    showPayErrorWithWa(text || 'Your call was cancelled, and we’re checking it now. If we cancelled it, you won’t pay again: please come back in a few minutes to pick a new time.', 'Questions? WhatsApp us');
    if (cancelWatch) return;
    const until = Date.now() + 15 * 60 * 1000;
    cancelWatch = setInterval(async () => {
      if (Date.now() > until) { clearInterval(cancelWatch); cancelWatch = 0; return; }
      const id = wizardState.lead_event_id || keep.get('sv_lead_event_id');
      if (!/^[0-9a-f-]{36}$/i.test(id)) return;
      const { data } = await api('/api/pay/status?lead_event_id=' + encodeURIComponent(id), undefined, 8000);
      if (!data || data.cancelCheck) return;
      clearInterval(cancelWatch); cancelWatch = 0;
      showPayError('');
      if (data.used) { startNewVisit(); return; } // they had cancelled it themselves
      if (data.status === 'paid' && !data.booked) { wizardState.lead_event_id = id; onPaid({ carried: true }); }
    }, 20000);
  }

  // Point 3 (6 Dec): this visit's payment booked a call that was cancelled or is over: a new booking is a new visit
  // (a new id and a new payment), never "already booked"
  function startNewVisit() {
    clearTimeout(pollTimer);
    pollTimer = 0;
    keep.del('sv_paying');
    keep.del('sv_still');
    ss.del('sv_booked');
    wizardState.paid = false;
    wizardState.booked = false;
    wizardState.lead_event_id = newId();
    keep.set('sv_lead_event_id', wizardState.lead_event_id);
    leadBody = {};
    firedOnce.InitiateCheckout = false;
    if (payBtn) payBtn.textContent = msg('msgPay');
    if (wizardState.step === '2' || wizardState.step === 'paying') goToStep('1');
  }

  // 5. Open times
  let isSubmittingLead = false;

  const monthSlotsCache = {};
  const monthSlotsLoading = {}; // one load per month at a time (the preload on screen 3 is reused)
  const SLOTS_MAX_AGE = 2 * 60 * 1000; // older open times are loaded again (Notion, 26 Nov: short booking notice)

  async function preloadMonthSlots(year, month) {
    const today = new Date();
    const targetYear = year || today.getFullYear();
    const targetMonth = month !== undefined ? month : today.getMonth();
    const monthStr = `${targetYear}-${String(targetMonth + 1).padStart(2, '0')}`;
    const tz = wizardState.timezone || 'Asia/Kolkata';
    const cacheKey = `${monthStr}_${tz}`;
    const hit = monthSlotsCache[cacheKey];
    if (hit && Date.now() - hit.fetchedAt < SLOTS_MAX_AGE) return hit;
    if (monthSlotsLoading[cacheKey]) return monthSlotsLoading[cacheKey];

    monthSlotsLoading[cacheKey] = (async () => {
      try {
        const asked = Date.now();
        const monthRes = await fetch(`/api/available-slots?month=${monthStr}&timeZone=${encodeURIComponent(tz)}`);
        if (monthRes.ok) {
          const monthData = await monthRes.json();
          if (monthData && monthData.availableDates) {
            monthData.fetchedAt = Date.now();
            // The server's clock, so a phone with a wrong clock still hides the right times
            monthData.clockOffset = Number.isFinite(monthData.serverNow) ? monthData.serverNow - Math.round((asked + Date.now()) / 2) : 0;
            monthSlotsCache[cacheKey] = monthData;
            return monthData;
          }
        }
      } catch (err) {}
      return null;
    })().finally(() => { delete monthSlotsLoading[cacheKey]; });
    return monthSlotsLoading[cacheKey];
  }

  // Only the times that can still be booked: a time earlier than now + Cal.com's notice has gone since the list loaded
  // (with a short notice, today's early times expire while someone fills the form). Without the exact times or the
  // notice (an old server), the list is used as it came.
  function liveSlots(monthData) {
    if (!monthData) return monthData;
    const starts = monthData.startsByDate;
    if (!starts || !Number.isFinite(monthData.noticeMinutes)) return monthData;
    const cutoff = Date.now() + (monthData.clockOffset || 0) + monthData.noticeMinutes * 60000;
    const slotsByDate = {};
    const availableDates = [];
    (monthData.availableDates || []).forEach(day => {
      const times = (monthData.slotsByDate[day] || []).filter((tm, i) => {
        const at = new Date((starts[day] || [])[i]).getTime();
        return !Number.isFinite(at) || at >= cutoff;
      });
      if (times.length) { slotsByDate[day] = times; availableDates.push(day); }
    });
    return Object.assign({}, monthData, { slotsByDate, availableDates });
  }

  function renderTimeZoneLine() {
    const line = document.getElementById('tz-line');
    if (!line) return;
    // Fee flow 05: only "Times in your time zone (IST)" (the city's name outside India)
    const tz = wizardState.timezone || '';
    const zone = (tz === 'Asia/Kolkata' || tz === 'Asia/Calcutta') ? 'IST' : (tz.split('/').pop().replace(/_/g, ' ') || tz);
    line.textContent = msg('tzLine').replace('{zone}', zone);
  }

  // Time picker state lives outside the render so a failed booking can reload the times
  const picker = {
    selectedDate: null,
    selectedTimeStr: null,
    bookingError: false,
    loadError: false
  };

  let pickerRender = null;

  function loadCalComEmbed() {
    const container = document.getElementById('cal-embed-container');
    if (!container) return;
    // The time screen opens: open times are loaded again (a preload still loading, or under 30 s old, is used)
    Object.keys(monthSlotsCache).forEach(k => { if (Date.now() - monthSlotsCache[k].fetchedAt > 30 * 1000) delete monthSlotsCache[k]; });

    isSubmittingLead = false;
    picker.monthChecked = false;
    picker.noTimesWeek = false;
    const today = new Date();
    pickerRender = fetchAndRenderCalendar;

    const monthNames = [
      'January', 'February', 'March', 'April', 'May', 'June',
      'July', 'August', 'September', 'October', 'November', 'December'
    ];

    const pad = (n) => String(n).padStart(2, '0');
    const dateKey = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;

    // Fee flow 05 (Shubhang, 4 Dec): only the next 7 days, as in the mockup: a row of 7 days, then that day's times.
    // No month calendar. The 7 days may cross into next month: both months' open times are loaded and joined.
    const DAYS = 7;
    const dayShort = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
    const weekDays = () => Array.from({ length: DAYS }, (_, i) => new Date(today.getFullYear(), today.getMonth(), today.getDate() + i));
    async function weekData() {
      const tz = wizardState.timezone || 'Asia/Kolkata';
      const months = [];
      weekDays().forEach(d => { const k = d.getFullYear() * 12 + d.getMonth(); if (!months.includes(k)) months.push(k); });
      const out = { availableDates: [], slotsByDate: {} };
      for (const k of months) {
        const y = Math.floor(k / 12); const m = k % 12;
        const key = `${y}-${pad(m + 1)}_${tz}`;
        let md = monthSlotsCache[key];
        if (md && Date.now() - md.fetchedAt >= SLOTS_MAX_AGE) md = null; // too old: load again
        if (!md) md = await preloadMonthSlots(y, m);
        if (!md) return null;
        const live = liveSlots(md) || {};
        (live.availableDates || []).forEach(day => { out.availableDates.push(day); out.slotsByDate[day] = live.slotsByDate[day]; });
      }
      const inWeek = weekDays().map(dateKey);
      out.availableDates = out.availableDates.filter(day => inWeek.includes(day));
      return out;
    }

    async function fetchAndRenderCalendar(focusKey) {
      if (!Object.keys(monthSlotsCache).length) container.innerHTML = `<p class="cal-status">${msg('msgFinding')}</p>`;
      const live = await weekData();
      picker.loadError = !live;

      if (!live) {
        container.innerHTML = `
          <div class="cal-status">
            <p>${msg('msgLoadError')}</p>
            <button type="button" class="cal-retry" id="cal-retry">${msg('msgRetry')}</button>
            <p class="cal-wa-line"><a href="https://wa.me/${waNumber}" target="_blank" rel="noopener">Or WhatsApp us and we’ll book it for you.</a></p>
          </div>`;
        container.querySelector('#cal-retry').addEventListener('click', () => {
          picker.loadError = false;
          fetchAndRenderCalendar();
        });
        return;
      }

      const availableDates = live.availableDates;
      const slotsByDate = live.slotsByDate;
      // No times in the whole 7 days: say so, and tell the server (once)
      if (!picker.monthChecked) {
        picker.monthChecked = true;
        if (!availableDates.length) { picker.noTimesWeek = true; sendNoTimesSignal(); }
      }

      if (availableDates.length > 0 && !calendarViewTracked) {
        calendarViewTracked = true;
        track.event('CalendarView');
      }

      // Select the first day with open times, so the times show without an extra tap
      if (availableDates.length > 0) {
        const currentSelectedStr = picker.selectedDate ? dateKey(picker.selectedDate) : '';
        if (!picker.selectedDate || !availableDates.includes(currentSelectedStr)) {
          const parts = availableDates[0].split('-');
          picker.selectedDate = new Date(parseInt(parts[0], 10), parseInt(parts[1], 10) - 1, parseInt(parts[2], 10));
          picker.selectedTimeStr = null;
        }
      } else {
        picker.selectedDate = null;
      }

      const daysGridHtml = weekDays().map(d => {
        const key = dateKey(d);
        const label = `<span class="week-day-name">${dayShort[d.getDay()]}</span><span class="week-day-num">${d.getDate()}</span>`;
        if (!availableDates.includes(key)) return `<div class="week-day disabled" aria-disabled="true">${label}</div>`;
        const sel = !!picker.selectedDate && dateKey(picker.selectedDate) === key;
        return `<button type="button" class="week-day available ${sel ? 'selected' : ''}" data-date="${key}" aria-pressed="${sel ? 'true' : 'false'}" aria-label="${dayShort[d.getDay()]} ${d.getDate()} ${monthNames[d.getMonth()]}">${label}</button>`;
      }).join('');

      let availableSlots = [];
      const selectedKey = picker.selectedDate ? dateKey(picker.selectedDate) : null;
      if (selectedKey && slotsByDate[selectedKey]) availableSlots = slotsByDate[selectedKey];

      if (availableSlots.length > 0) {
        if (!picker.selectedTimeStr || !availableSlots.includes(picker.selectedTimeStr)) {
          picker.selectedTimeStr = availableSlots[0];
        }
      } else {
        picker.selectedTimeStr = null;
      }

      // Grouped by AM/PM only ("10:00 PM" is not morning)
      const morningSlots = availableSlots.filter(s => /\bam$/i.test(String(s).trim()));
      const afternoonSlots = availableSlots.filter(s => !morningSlots.includes(s));

      const renderSlotBtn = (timeStr) => `
        <button type="button" class="time-slot-btn js-time-slot ${timeStr === picker.selectedTimeStr ? 'selected' : ''}" data-time="${timeStr}" aria-pressed="${timeStr === picker.selectedTimeStr ? 'true' : 'false'}">${timeStr}</button>
      `;

      let slotsHtml = '';
      if (availableSlots.length > 0) {
        if (morningSlots.length > 0) {
          slotsHtml += `
            <div class="time-section-label">${msg('labelMorning')}</div>
            <div class="time-slots-grid">${morningSlots.map(renderSlotBtn).join('')}</div>`;
        }
        if (afternoonSlots.length > 0) {
          slotsHtml += `
            <div class="time-section-label">${msg('labelAfternoon')}</div>
            <div class="time-slots-grid">${afternoonSlots.map(renderSlotBtn).join('')}</div>`;
        }
      } else {
        // no times in the 7 days. Point 2 (6 Dec): never only a message: a WhatsApp button too
        slotsHtml = `<div class="cal-status"><p>${msg('msgNoneWeek')}</p><a class="btn-primary cal-wa" href="https://wa.me/${waNumber}" target="_blank" rel="noopener">Message us on WhatsApp</a></div>`;
      }


      const activeFullSlot = (picker.selectedDate && picker.selectedTimeStr)
        ? niceSlot(picker.selectedDate, picker.selectedTimeStr)
        : '';

      const isConfirmDisabled = !picker.selectedDate || !picker.selectedTimeStr;

      container.innerHTML = `
        ${picker.bookingError ? `<p class="cal-error" role="alert">${msg(picker.bookingError === 'taken' ? 'msgTaken' : 'msgBookingError')}${picker.bookingError === 'taken' ? '' : ` <a href="https://wa.me/${waNumber}" target="_blank" rel="noopener">Or WhatsApp us and we’ll book it for you.</a>`}</p>` : ''}
        <div class="month-calendar-wrapper week-picker">
          <div class="week-days" role="group" aria-label="The next 7 days">${daysGridHtml}</div>
          <div class="time-slots-container">${slotsHtml}</div>

          <div class="slot-summary-box">
            <div class="selected-slot-badge">${activeFullSlot}</div>
            <button type="button" class="btn-primary" id="btn-confirm-final-slot" ${isConfirmDisabled ? 'disabled' : ''}>${isConfirmDisabled ? 'Book' : bookLabel(picker.selectedDate, picker.selectedTimeStr)}</button>
          </div>
        </div>
      `;

      container.querySelectorAll('.week-day.available').forEach(cell => {
        cell.addEventListener('click', () => {
          const parts = cell.dataset.date.split('-');
          picker.selectedDate = new Date(parseInt(parts[0], 10), parseInt(parts[1], 10) - 1, parseInt(parts[2], 10));
          picker.selectedTimeStr = null;
          picker.bookingError = false;
          fetchAndRenderCalendar(`.week-day[data-date="${cell.dataset.date}"]`);
        });
      });

      container.querySelectorAll('.js-time-slot').forEach(btn => {
        btn.addEventListener('click', () => {
          picker.selectedTimeStr = btn.dataset.time;
          picker.bookingError = false;
          fetchAndRenderCalendar(`.js-time-slot[data-time="${btn.dataset.time}"]`);
        });
      });

      const btnConfirmFinal = container.querySelector('#btn-confirm-final-slot');
      if (btnConfirmFinal && !isConfirmDisabled) {
        btnConfirmFinal.addEventListener('click', () => {
          if (isSubmittingLead) return;
          isSubmittingLead = true;
          btnConfirmFinal.disabled = true;
          btnConfirmFinal.textContent = msg('msgBooking');
          const sel = picker.selectedDate;
          wizardState.slotDate = `${sel.getFullYear()}-${pad(sel.getMonth() + 1)}-${pad(sel.getDate())}`;
          wizardState.slotTime = picker.selectedTimeStr;
          const finalSlotStr = niceSlot(sel, picker.selectedTimeStr);
          handleSlotConfirmation(finalSlotStr);
        });
      }

      if (typeof focusKey === 'string' && focusKey) {
        const toFocus = container.querySelector(focusKey);
        if (toFocus) toFocus.focus({ preventScroll: true });
      }
    }

    fetchAndRenderCalendar();
  }

  // "Thu, 12 Nov at 12:35 pm IST" ("{city} time" outside India), never "(Asia/Calcutta)"
  function niceSlot(date, timeStr) {
    const days = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
    const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
    const tz = wizardState.timezone || 'Asia/Kolkata';
    const zone = (tz === 'Asia/Kolkata' || tz === 'Asia/Calcutta') ? 'IST' : tz.split('/').pop().replace(/_/g, ' ') + ' time';
    const time = String(timeStr || '').replace(/^0(\d)/, '$1').replace(/\s*([AP])M$/i, (m, x) => ' ' + x.toLowerCase() + 'm');
    return `${days[date.getDay()]}, ${date.getDate()} ${months[date.getMonth()]} at ${time} ${zone}`;
  }

  // "Book Thu 3 Dec, 11:00 am" (Fee flow 05: "Book {day date}, {time}")
  function bookLabel(date, timeStr) {
    const days = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
    const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
    const time = String(timeStr || '').replace(/^0(\d)/, '$1').replace(/\s*([AP])M$/i, (m, x) => ' ' + x.toLowerCase() + 'm');
    return msg('msgBook').replace('{slot}', `${days[date.getDay()]} ${date.getDate()} ${months[date.getMonth()]}, ${time}`);
  }

  // The booking failed: stay on the time screen, show the message, reload the times, let the visitor pick again
  function showBookingFailure(kind) {
    isSubmittingLead = false;
    picker.bookingError = kind === 'taken' ? 'taken' : true;
    if (kind === 'taken') picker.selectedTimeStr = null;
    Object.keys(monthSlotsCache).forEach(k => delete monthSlotsCache[k]);
    if (typeof pickerRender === 'function') pickerRender();
  }

  // One upcoming call per person (Notion, 27 Nov): no new booking, and no details on the page (no time, no link),
  // only that the details are in their email and WhatsApp for help.
  function showAlreadyBooked(r) {
    isSubmittingLead = false;
    const container = document.getElementById('cal-embed-container');
    if (!container) return;
    const box = document.createElement('div');
    box.className = 'already-booked';
    box.setAttribute('role', 'status');
    const title = document.createElement('p');
    title.className = 'already-booked-title';
    title.textContent = (r && r.error) || 'You already have a call booked with us.';
    box.appendChild(title);
    const note = document.createElement('p');
    note.className = 'already-booked-note';
    // Never the time or a reschedule link here (Shubhang's review, 27 Nov): anyone can type someone's email
    note.textContent = /in your email/i.test(title.textContent)
      ? 'One call per person. Need help? Message us on WhatsApp.'
      : 'One call per person. The details are in the email we sent you. Need help? Message us on WhatsApp.';
    box.appendChild(note);
    const a = document.createElement('a');
    a.className = 'btn-primary already-booked-btn';
    a.target = '_blank';
    a.rel = 'noopener';
    const wa = String((r && r.whatsappNumber) || '').replace(/\D/g, '');
    if (wa) { a.href = 'https://wa.me/' + wa; a.textContent = 'Message us on WhatsApp'; box.appendChild(a); }
    container.replaceChildren(box);
    container.scrollIntoView({ block: 'nearest' });
  }

  // Left at the time step without booking (Fee flow 09): armed ONLY once the payment is confirmed, so switching to a
  // UPI app to pay never counts as leaving. Disarmed by a booking. Once per visit.
  let leaveArmed = false;
  let leaveSent = false;
  function sendLeaveSignal() {
    if (!leaveArmed || leaveSent || wizardState.booked || !wizardState.lead_event_id || (resume && (resume.payCode || resume.code))) return;
    leaveSent = true;
    const body = JSON.stringify({ kind: 'didnt_book', lead_event_id: wizardState.lead_event_id });
    try { if (navigator.sendBeacon && navigator.sendBeacon('/api/lead-signal', new Blob([body], { type: 'application/json' }))) return; } catch (e) {}
    postJson('/api/lead-signal', JSON.parse(body));
  }
  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'hidden') sendLeaveSignal(); });
  window.addEventListener('pagehide', sendLeaveSignal);

  // No times in the whole 7 days: tell the server once. Shubhang WhatsApps these himself.
  function sendNoTimesSignal() {
    if (noTimesSent) return;
    if (resume && resume.code) { noTimesSent = true; postJson('/api/lead-signal', { kind: 'no_times', resume_code: resume.code }); return; }
    // Point 2 (6 Dec): a "Pick your time" link (/?p=) sends it too, by its code
    if (resume && resume.payCode) { noTimesSent = true; postJson('/api/lead-signal', { kind: 'no_times', pay_code: resume.payCode }); return; }
    if (!wizardState.lead_event_id) return;
    noTimesSent = true;
    postJson('/api/lead-signal', { kind: 'no_times', lead_event_id: wizardState.lead_event_id });
  }

  // 6. The booking (step 2's button). The server books only with a paid, unused payment and takes the name, email and
  // number from it: the browser sends only which payment (this visit's ID, or the link's code) and the time.
  function handleSlotConfirmation(slotText) {
    // The Schedule event ID is made before the booking call. A retry reuses it, so Meta counts it once.
    if (!wizardState.schedule_event_id) wizardState.schedule_event_id = newId();
    const payload = {
      slotDate: wizardState.slotDate,
      slotTime: wizardState.slotTime,
      bookedSlot: slotText,
      timezone: wizardState.timezone,
      schedule_event_id: wizardState.schedule_event_id,
      page_url: window.location.href.split('#')[0],
      sv_attrib: attributionNow(),
      fbp: readCookie('_fbp'),
      fbc: readCookie('_fbc'),
      consent_at: wizardState.consent_at
    };
    if (resume && resume.payCode) payload.pay_code = resume.payCode;
    else if (resume && resume.code) payload.resume_code = resume.code;
    else payload.lead_event_id = wizardState.lead_event_id;
    submitBooking(payload);
  }

  async function submitBooking(payload) {
    let result = null;
    let succeeded = false;
    try {
      const response = await fetch('/api/submit-lead', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload)
      });
      result = await response.json();
      succeeded = response.ok && !!result && result.success === true;
    } catch (err) {
      console.error('Error booking:', err);
    }

    // Anything but a booking stays on step 2 (their payment is safe)
    // Point 11 (6 Dec): the booking's reply was lost and another time was picked: the server gives back this payment's
    // own booking (its time and details code), and step 3 opens for it like a booking that just went through
    if (!succeeded && result && result.code === 'already-booked' && result.booking && result.booking.detailsCode && result.booking.slotDate) {
      const ob = result.booking;
      payload = Object.assign({}, payload, { slotDate: ob.slotDate, slotTime: ob.slotTime, timezone: ob.timezone || payload.timezone });
      result = { success: true, test: !!ob.test, rescheduleUrl: ob.rescheduleUrl || '', bookingCode: ob.bookingCode || '', detailsCode: ob.detailsCode, lead: { name: ob.name || '' } };
      succeeded = true;
    }
    if (!succeeded) {
      if (result && result.code === 'already-booked') { showAlreadyBooked(result); return; }
      if (result && result.code === 'taken') { showBookingFailure('taken'); return; }
      if (result && result.code === 'not-paid') { isSubmittingLead = false; wizardState.paid = false; endResume(); goToStep('1'); return; }
      showBookingFailure();
      return;
    }

    // Schedule (content_name "Clarity Call booked"), once, with the server's ID. The /thank-you page never fires it.
    const scheduleId = payload.schedule_event_id;
    if (window.SVTrack) window.SVTrack.config().then(cfg => {
      if (result && result.test && cfg.pixelKind === 'live') return;
      track.standard('Schedule', { content_name: 'Clarity Call booked' }, scheduleId);
    });

    // The booking details stay in this browser's session memory, never in the page address
    const fullName = (resume && resume.firstName) || (result && result.lead && result.lead.name) || wizardState.name || '';
    const booked = {
      firstName: String(fullName).trim().split(/\s+/)[0] || '',
      slotDate: payload.slotDate,
      slotTime: payload.slotTime,
      timezone: payload.timezone,
      rescheduleUrl: (result && result.rescheduleUrl) || '',
      bookingCode: (result && result.bookingCode) || '', // "Ref …" on the WhatsApp confirm message
      detailsCode: (result && result.detailsCode) || '', // Fee flow 05 point 5: "Complete your details" (/?d=)
      needsDetails: !!(result && result.detailsCode)
    };
    ss.set('sv_booked', JSON.stringify(booked));
    // Step 3 is saved by this booking's own code: works for every way in (this visit, a /?p= or a /?r= link; review
    // point 4: a /?r= booking used to send no id at all)
    bookedDetailsCode = booked.detailsCode;
    bookedDetails = booked.detailsCode;
    wizardState.booked = true;
    leaveArmed = false;
    isSubmittingLead = false;
    bookingTest = !!(result && result.test);
    // Step 3: company details. "✓ Slot saved: {day, date, time}" (Fee flow 05, 5 Dec)
    const whenEl = document.getElementById('slot-saved-when');
    if (whenEl) {
      const dd = String(payload.slotDate || '').split('-').map(Number);
      whenEl.textContent = dd.length === 3 ? niceSlot(new Date(dd[0], dd[1] - 1, dd[2]), payload.slotTime) : '';
    }
    goToStep('3');
  }

  // 7. Step 3: company details
  let bookingTest = false;
  const companyForm = document.getElementById('company-form');
  const companyInput = document.getElementById('field-company');
  const gstinInput = document.getElementById('field-gstin');
  const companyChoice = { leads: '', problem: '' };
  [['choice-leads', 'leads'], ['choice-problem', 'problem']].forEach(([id, key]) => {
    const row = document.getElementById(id);
    if (!row) return;
    row.querySelectorAll('.choice-chip').forEach(chip => {
      chip.addEventListener('click', () => {
        const on = companyChoice[key] !== chip.dataset.value;
        companyChoice[key] = on ? chip.dataset.value : '';
        row.querySelectorAll('.choice-chip').forEach(c => c.setAttribute('aria-pressed', String(on && c === chip)));
      });
    });
  });
  // The same checks as the server (lib/payments.js validateCompany, gstinValid)
  const GSTIN_CHARS = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ';
  const gstinOk = (v) => {
    if (!v) return true;
    if (!/^\d{2}[A-Z]{5}\d{4}[A-Z][1-9A-Z]Z[0-9A-Z]$/.test(v) || +v.slice(0, 2) < 1) return false;
    let sum = 0;
    for (let i = 0; i < 14; i++) { const p = GSTIN_CHARS.indexOf(v[i]) * (i % 2 === 0 ? 1 : 2); sum += Math.floor(p / 36) + (p % 36); }
    return GSTIN_CHARS[(36 - (sum % 36)) % 36] === v[14];
  };
  if (gstinInput) gstinInput.addEventListener('input', () => {
    gstinInput.value = gstinInput.value.toUpperCase().replace(/[^0-9A-Z]/g, '').slice(0, 15);
    if (gstinInput.closest('.form-group').classList.contains('has-error')) gstinInput.closest('.form-group').classList.toggle('has-error', !gstinOk(gstinInput.value));
  });
  const roleInput = document.getElementById('field-role');
  const cityInput = document.getElementById('field-city');
  [companyInput, roleInput, cityInput].forEach(el => el && el.addEventListener('input', () => {
    if (el.closest('.form-group').classList.contains('has-error')) el.closest('.form-group').classList.toggle('has-error', !el.value.trim());
  }));
  // The State box (Shubhang, 21 Dec): where their business is, for the GST invoice. Filled from a city we know and they
  // can change it; once picked by hand, a later city never overwrites it. Hidden while a whole GSTIN gives the state.
  // No /js/gst-states.js (a failed load): no box, and the server falls back to the city as before.
  const G = window.SVGst;
  const stateGroup = document.getElementById('group-state');
  const stateInput = G && stateGroup ? document.getElementById('field-state') : null;
  let statePicked = '';
  const gstinValue = () => (gstinInput ? gstinInput.value.trim() : '');
  function syncState() {
    const v = G.stateBox(cityInput.value, gstinOk(gstinValue()) ? gstinValue() : '', statePicked);
    stateGroup.hidden = !v.show;
    stateInput.value = v.value;
    if (stateGroup.classList.contains('has-error')) stateGroup.classList.toggle('has-error', v.show && !v.value);
  }
  if (stateInput) {
    G.STATES.forEach(n => stateInput.add(new Option(n, n)));
    stateInput.addEventListener('change', () => { statePicked = stateInput.value; syncState(); });
    cityInput.addEventListener('input', syncState);
    if (gstinInput) gstinInput.addEventListener('input', syncState);
    syncState();
  }
  const stateAnswer = () => (stateInput && !stateGroup.hidden ? stateInput.value : '');
  document.querySelectorAll('.choice-chip').forEach(chip => chip.addEventListener('click', () => {
    const g = chip.closest('.choice-group'); if (g) g.classList.remove('has-error');
  }));

  function finishToThankYou() {
    endResume();
    keep.del('sv_lead_event_id'); // after a booking, a new booking is a new visit
    ss.del('sv_step1');
    setTimeout(() => { window.location.assign('/thank-you'); }, 300); // the events leave the browser first
  }

  let savingCompany = false;
  let bookedDetailsCode = '';
  const step3Answers = () => ({
    company: companyInput.value.trim(), role: roleInput.value.trim(), city: cityInput.value.trim(), state: stateAnswer(),
    gstin: gstinValue(), leads: companyChoice.leads, problem: companyChoice.problem
  });
  // Which booking step 3 is for: the details link, the "Pick your time" link or this visit
  const step3Booking = () => {
    const code = (resume && resume.detailsCode) || bookedDetailsCode;
    return code ? { details_code: code } : (resume && resume.payCode) ? { pay_code: resume.payCode } : { lead_event_id: wizardState.lead_event_id };
  };
  // Half filled: the answers so far are saved quietly (after a tap, after leaving a box, when the page closes), so
  // someone who never presses "Finish booking" isn't asked the same on WhatsApp. An emptied box is sent once, as empty.
  let partialSaved = {};
  function savePartial() {
    if (savingCompany || !wizardState.booked) return;
    const a = step3Answers();
    if (!gstinOk(a.gstin)) a.gstin = '';
    const keys = Object.keys(a).filter(k => a[k] || partialSaved[k]);
    if (!keys.some(k => a[k] !== partialSaved[k])) return;
    partialSaved = a;
    const body = JSON.stringify(Object.assign(step3Booking(), Object.fromEntries(keys.map(k => [k, a[k]]))));
    try { if (navigator.sendBeacon && navigator.sendBeacon('/api/company-partial', new Blob([body], { type: 'application/json' }))) return; } catch (e) {}
    postJson('/api/company-partial', JSON.parse(body));
  }
  if (companyForm) {
    companyForm.addEventListener('click', savePartial);
    companyForm.addEventListener('focusout', savePartial);
    document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'hidden') savePartial(); });
    window.addEventListener('pagehide', savePartial);
  }
  let companyFailures = 0;
  const companyError = document.getElementById('company-error');
  if (companyForm) companyForm.addEventListener('submit', async (e) => {
    e.preventDefault();
    if (savingCompany) return;
    const company = companyInput.value.trim();
    const gstin = gstinValue();
    const checks = [
      [companyInput, !!company], [roleInput, !!roleInput.value.trim()], [cityInput, !!cityInput.value.trim()],
      [stateInput, !stateInput || stateGroup.hidden || !!stateInput.value], [gstinInput, gstinOk(gstin)]
    ].filter(([el]) => el);
    checks.forEach(([el, ok]) => el.closest('.form-group').classList.toggle('has-error', !ok));
    const leadsGroup = document.getElementById('group-leads');
    const problemGroup = document.getElementById('group-problem');
    leadsGroup.classList.toggle('has-error', !companyChoice.leads);
    problemGroup.classList.toggle('has-error', !companyChoice.problem);
    const bad = checks.find(([, ok]) => !ok);
    if (bad) { bad[0].focus(); return; }
    if (!companyChoice.leads || !companyChoice.problem) { (companyChoice.leads ? problemGroup : leadsGroup).scrollIntoView({ block: 'nearest' }); return; }
    savingCompany = true;
    const btn = document.getElementById('btn-company-submit');
    if (btn) { btn.disabled = true; btn.textContent = 'Saving…'; }
    const body = Object.assign(step3Answers(), step3Booking());
    const { data } = await api('/api/company-details', body, 10000);
    // Review point 4: a save that failed stays on step 3 (the answers are kept in the form) with "Try again".
    // A second failure never traps them (5 Dec): Shubhang gets the answers, and on to the thank-you page (its box asks again)
    if ((!data || !data.ok) && ++companyFailures >= 2) {
      api('/api/step3-failed', Object.assign({ answers: body }, step3Booking()), 5000);
      setTimeout(finishToThankYou, 400);
      return;
    }
    if (!data || !data.ok) {
      savingCompany = false;
      if (btn) { btn.disabled = false; btn.textContent = 'Finish booking'; }
      if (companyError) { companyError.hidden = false; companyError.textContent = 'We couldn’t save this. Please try again.'; companyError.scrollIntoView({ block: 'nearest' }); }
      return;
    }
    if (data.eventId) trackPay('CompanyFormDone', {}, true, data.eventId, data.test || bookingTest);
    // step 3 is done: the thank-you page no longer asks for it
    try { const bk = JSON.parse(ss.get('sv_booked') || 'null'); if (bk) { bk.needsDetails = false; ss.set('sv_booked', JSON.stringify(bk)); } } catch (err) {}
    finishToThankYou();
  });

  // Back from /thank-you can restore this page from the browser's cache: the pop-up goes to the thank-you page again
  window.addEventListener('pageshow', (e) => {
    if (e.persisted && ss.get('sv_booked') && wizardState.booked) closeModal();
  });

  // 8. Links that open the pop-up (the head script already took each code out of the address)
  const welcomeLine = document.getElementById('welcome-line');
  const startAgainRow = document.getElementById('start-again-row');
  const btnStartAgain = document.getElementById('btn-start-again');

  function showResumeParts(on) {
    if (welcomeLine) {
      welcomeLine.hidden = !on;
      welcomeLine.textContent = on
        ? (resume && resume.firstName ? msg('msgWelcome').replace('{name}', resume.firstName) : 'Welcome back.')
        : '';
    }
    if (startAgainRow) startAgainRow.hidden = !on;
  }

  function endResume() {
    resume = null;
    ss.del('sv_resume');
    ss.del('sv_paycode');
    ss.del('sv_details');
    showResumeParts(false);
  }

  // A nudge's link (/?r=): only with an unused payment (the server checks)
  async function tryResume() {
    const code = ss.get('sv_resume');
    if (!code) return false;
    const { res, data } = await api('/api/resume', { code }, 8000);
    if (!res) return false; // no connection: keep the code for a reload
    if (!data || !data.ok) { ss.del('sv_resume'); return false; }
    resume = { code, firstName: String(data.firstName || '') };
    wizardState.paid = true;
    showResumeParts(true);
    wizardState.step = '2';
    openModal(null);
    return true;
  }

  // Fee flow 05 (Shubhang, 6 Dec, point 4): a "Pick your time" link that no longer works says why, in one line
  const LINK_NOTICES = {
    booked: 'You’ve already booked your call with this link. The details are in your email.',
    cancelled: 'This link no longer works because your call was cancelled.',
    past: 'This link no longer works because your call has already taken place.',
    refunded: 'This link no longer works because the payment was refunded.',
    error: 'We couldn’t open your link just now. Please try again in a minute.',
    'cancel-pending': 'Your call was cancelled, and we’re checking it now. If we cancelled it, you won’t pay again: please come back in a few minutes to pick a new time.',
    invalid: 'This link has expired or isn’t valid.'
  };
  function showLinkNotice(reason) {
    const text = LINK_NOTICES[reason] || LINK_NOTICES.invalid;
    const bar = document.createElement('div');
    bar.className = 'link-notice';
    bar.setAttribute('role', 'status');
    const p = document.createElement('p');
    p.textContent = text + ' ';
    const wa = document.createElement('a');
    wa.href = 'https://wa.me/' + waNumber;
    wa.target = '_blank';
    wa.rel = 'noopener';
    wa.textContent = 'Need help? WhatsApp us.';
    p.appendChild(wa);
    const x = document.createElement('button');
    x.type = 'button';
    x.className = 'link-notice-close';
    x.setAttribute('aria-label', 'Close');
    x.textContent = '×';
    x.addEventListener('click', () => bar.remove());
    bar.appendChild(p);
    bar.appendChild(x);
    document.body.appendChild(bar);
  }

  // "Pick your time" (/?p=): paid, didn't book (Fee flow 07)
  async function tryPayCode() {
    const code = ss.get('sv_paycode');
    if (!code) return false;
    track.event('FollowUpSlotClick');
    const { res, data } = await api('/api/pay/resume', { code }, 8000);
    if (!res) return false;
    // Fee flow 17 (6 Dec): our server's error says "try again" and keeps the link (a reload retries it)
    if (!data || !data.ok) { const why = (data && data.reason) || (res.status >= 500 ? 'error' : 'invalid'); if (why !== 'error') ss.del('sv_paycode'); showLinkNotice(why); return false; }
    resume = { payCode: code, firstName: String(data.firstName || '') };
    wizardState.paid = true;
    showResumeParts(true);
    if (data.step === 3) { // booked from this link, step 3 not saved yet: the thank-you page with the form (Fee flow 05, 5 Dec)
      ss.del('sv_paycode');
      if (data.detailsCode) { window.location.replace('/thank-you?d=' + encodeURIComponent(data.detailsCode)); return true; }
      wizardState.booked = true;
      showResumeParts(false);
      wizardState.step = '3';
      openModal(null);
      goToStep('3');
      return true;
    }
    wizardState.step = '2';
    openModal(null);
    return true;
  }

  // Fee flow 05 points 2 and 8 (Shubhang, 4 Dec): once someone has paid, every path brings them to step 2. The payment
  // is checked every time the page comes back (load, a UPI app's return, another tab, a reload on "Confirming your
  // payment") and every time the pop-up opens. paid -> step 2 (booked -> the thank-you page); a payment still going on
  // -> "Confirming your payment" with polling; nothing on the order -> the paying flag is dropped quietly.
  let checkingPayment = false;
  let lastPaymentCheck = 0;
  async function checkPayment() {
    if (checkingPayment || resume || (wizardState.booked && wizardState.paid) || isSubmittingLead) return;
    const id = wizardState.lead_event_id || keep.get('sv_lead_event_id');
    if (!/^[0-9a-f-]{36}$/i.test(id) || isPolling()) return;
    if (Date.now() - lastPaymentCheck < 2000) return;
    checkingPayment = true;
    lastPaymentCheck = Date.now();
    try {
      const { data } = await api('/api/pay/status?lead_event_id=' + encodeURIComponent(id), undefined, 8000);
      if (!data || !data.ok || data.status === 'none') return;
      wizardState.lead_event_id = id;
      if (typeof data.test === 'boolean') wizardState.payTest = data.test; // Fee flow 08 point 2: after a reload, new tab or redirect
      if (data.used) { startNewVisit(); return; } // point 3: its call was cancelled or is over
      if (data.cancelCheck) { onCancelPending(); return; } // Fee flow 05 (6 Dec): who cancelled is being checked
      if (data.detailsCode) bookedDetails = data.detailsCode; // point 7
      if (isSubmittingLead) return; // point 6: a booking is going on: its own reply decides
      const modalOpen = modalBackdrop.classList.contains('active');
      const wasPaying = keep.get('sv_paying') === '1';
      if (data.status === 'paid') {
        wizardState.paid = true;
        if (data.booked) {
          wizardState.booked = true;
          // Point 7 (6 Dec): booked with step 3 not saved (the tab was closed on step 3): straight to /thank-you?d=
          if (modalOpen || wasPaying || data.detailsCode) onBookedElsewhere();
          return;
        }
        if (!modalOpen && (wasPaying || checkoutOpen)) openModal(null);
        onPaid({});
        return;
      }
      if (checkoutOpen || isPolling()) return; // Razorpay's window is still open: it reports itself
      if (data.status === 'refunded') { keep.del('sv_paying'); return; }
      const pending = data.status === 'pending' || data.attempt === 'pending';
      if (!wasPaying && !pending) return;
      if (data.attempt === 'none') { keep.del('sv_paying'); return; } // checkout was opened, nothing was paid
      if (data.attempt === 'failed' && !pending) {
        keep.del('sv_paying');
        if (!modalOpen) openModal(null);
        showPayFailed();
        return;
      }
      // Point 1 (6 Dec): once "still checking" has shown, never "Checking your payment…" again (Pay stays): background only
      if (stillShown(id)) { backgroundCheck(); return; }
      if (!modalOpen) openModal(null);
      startPolling('check'); // created / pending (or not known yet): "Confirming", asked again every 2 s
    } finally {
      checkingPayment = false;
    }
  }

  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') checkPayment(); });
  window.addEventListener('pageshow', () => checkPayment());
  window.addEventListener('focus', () => checkPayment());

  // Back from Razorpay's redirect (/?pay_s=), or a reload / new tab after paying: the server's status decides the screen
  async function tryPayReturn() {
    const code = ss.get('sv_pay_s');
    ss.del('sv_pay_s');
    if (code) {
      const { data } = await api('/api/pay/status?pay_s=' + encodeURIComponent(code), undefined, 8000);
      if (data && data.lead_event_id) { keep.set('sv_lead_event_id', data.lead_event_id); keep.set('sv_paying', '1'); }
    }
    const id = keep.get('sv_lead_event_id');
    if (!/^[0-9a-f-]{36}$/i.test(id)) return;
    wizardState.lead_event_id = id;
    restoreStep1();
    lastPaymentCheck = 0;
    // An in-app browser closed and reopened: the visit id is still here (localStorage), step 1's details are not. The
    // server has them for 24 hours: while unpaid, step 1 is ready with them when they open it (it never opens itself)
    const saved = ss.get('sv_step1') || ss.get('sv_followup') ? null : api('/api/pay/followup', { lead_event_id: id }, 8000);
    await checkPayment();
    const { data } = (await saved) || {};
    if (!data || !data.ok || wizardState.paid || wizardState.lead_event_id !== id || submitBusy || paying) return;
    if (nameInput.value || emailInput.value || phoneInput.value || phoneIntlInput.value) return; // already typing
    showFollowUp('saved', data.firstName);
  }

  // "Complete your details" (/?d=, Fee flow 05 point 5): step 3 for that booking, from the thank-you page or the email
  async function tryDetails() {
    const code = ss.get('sv_details');
    if (!code) return false;
    // One home after booking (Fee flow 05, 5 Dec): the thank-you page, with the form open there
    ss.del('sv_details');
    window.location.replace('/thank-you?d=' + encodeURIComponent(code));
    return true;
  }

  // Step 1 with the details saved on the server: "Welcome back", the tick box and Pay
  function showFollowUp(code, firstName) {
    followCode = code;
    contactForm.classList.add('is-follow-up');
    const hello = document.createElement('p');
    hello.className = 'follow-up-line';
    hello.textContent = `Welcome back, ${firstName || 'there'}. Your details are saved.`;
    const again = document.createElement('button');
    again.type = 'button';
    again.className = 'link-btn follow-up-again';
    again.textContent = 'Not you? Start again';
    again.addEventListener('click', () => { if (!paying) endFollowUp(); });
    contactForm.prepend(hello, again);
    updatePayButton();
  }
  // The empty step 1 as a new visit: nothing of the last one stays (its tick, its messages, its once-only events)
  function endFollowUp() {
    followCode = '';
    contactForm.classList.remove('is-follow-up');
    contactForm.querySelectorAll('.follow-up-line, .follow-up-again').forEach(el => el.remove());
    consentInput.checked = false;
    showPayError('');
    delete firedOnce.Lead;
    startNewVisit();
    updatePayButton();
  }

  // An unpaid follow-up's link (/?u=): the pop-up opens at step 1
  // An unpaid follow-up's link (/?u=): step 1 with the saved details (only the first name shows) and the tick box
  async function tryFollowUp() {
    const code = ss.get('sv_followup');
    if (!code) return false;
    track.event('FollowUpPayClick');
    const { res, data } = await api('/api/pay/followup', { code }, 8000);
    if (!res) return false; // no connection: keep the code for a reload
    ss.del('sv_followup');
    if (!data || !data.ok) { openModal(null); return true; } // used or expired: the normal step 1
    wizardState.lead_event_id = data.lead_event_id;
    keep.set('sv_lead_event_id', data.lead_event_id);
    showFollowUp(code, data.firstName);
    openModal(null);
    return true;
  }

  if (btnStartAgain) {
    btnStartAgain.addEventListener('click', () => {
      // Drops the link (its payment stays unused) and opens step 1 as a new visit
      endResume();
      wizardState.paid = false;
      wizardState.step = '1';
      wizardState.lead_event_id = '';
      keep.del('sv_lead_event_id');
      delete firedOnce.Lead;
      delete firedOnce.InitiateCheckout;
      goToStep('1');
    });
  }

  // Booked in this tab already (back on the page after /thank-you): the button goes to the thank-you page, never
  // step 1's Pay button (Fee flow 05 point 11). A link with a code (/?d=, /?p=, /?r=) still opens its own step.
  // Review point 7: only while that booking is still on (not cancelled, the call not over); else the saved visit is cleared
  (function checkSavedBooking() {
    let bk = null;
    try { bk = JSON.parse(ss.get('sv_booked') || 'null'); } catch (e) {}
    if (!bk) return;
    const clear = () => { ss.del('sv_booked'); wizardState.booked = false; wizardState.paid = false; };
    const m = String(bk.slotTime || '').match(/(\d{1,2}):(\d{2})\s*(AM|PM)/i);
    const day = String(bk.slotDate || '').split('-').map(Number);
    if (m && day.length === 3) {
      const h = (parseInt(m[1], 10) % 12) + (/pm/i.test(m[3]) ? 12 : 0);
      const at = new Date(day[0], day[1] - 1, day[2], h, parseInt(m[2], 10)).getTime(); // the visitor's own clock, as booked
      if (Number.isFinite(at) && at + 45 * 60 * 1000 < Date.now()) { clear(); return; }
    }
    wizardState.paid = true;
    wizardState.booked = true;
    if (bk.needsDetails) bookedDetails = bk.detailsCode || '';
    // Point 7 (6 Dec): a reload on step 3 (it can't be closed) goes on to the thank-you page with the form open
    let reloaded = false;
    try { const nav = performance.getEntriesByType('navigation')[0]; reloaded = !!nav && nav.type === 'reload'; } catch (e) {}
    if (reloaded && bk.needsDetails && /^[A-Za-z0-9_-]{16,64}$/.test(bookedDetails) && !ss.get('sv_details') && !ss.get('sv_paycode') && !ss.get('sv_resume')) {
      window.location.replace(bookedHome());
      return;
    }
    if (/^[A-Za-z0-9_-]{16,64}$/.test(bk.detailsCode || '')) {
      api('/api/details/resume', { code: bk.detailsCode }, 8000).then(({ res, data }) => {
        if (res && (!data || !data.ok || data.active === false)) {
          clear(); // cancelled or over: a new visit
          // Fee flow 05 (6 Dec): the payment check skipped while this tab still thought it was booked: run it now (a
          // host cancel being checked shows its message; a freed payment goes to "pick a time")
          lastPaymentCheck = 0;
          checkPayment();
        }
      });
    }
  })();

  (async () => {
    if (await tryDetails()) return;
    if (await tryPayCode()) return;
    if (await tryResume()) return;
    await tryPayReturn();
    await tryFollowUp();
  })();


  // Video Testimonial Interactive Controller (Auto-Pause Others & Full Native Controls)
  const allVideos = document.querySelectorAll('.video-wrapper video');
  allVideos.forEach(video => {
    const wrapper = video.closest('.video-wrapper');
    const overlayBtn = wrapper ? wrapper.querySelector('.video-play-overlay') : null;

    if (overlayBtn) {
      overlayBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        video.controls = true;
        if (wrapper) wrapper.classList.add('has-controls');
        if (video.paused) {
          video.play().catch(() => {});
        } else {
          video.pause();
        }
      });
    }

    video.addEventListener('play', () => {
      if (!video.dataset.tracked) {
        video.dataset.tracked = '1';
        // The client's first name, from the poster file name (for example /videos/rahul-jain.webp -> Rahul)
        let who = '';
        try { who = new URL(video.poster, window.location.href).pathname.split('/').pop().split('.')[0].split('-')[0]; } catch (err) {}
        who = who.charAt(0).toUpperCase() + who.slice(1);
        if (who) track.event('TestimonialPlay', { name: who });
      }
      // Pause any other video testimonials on the page
      allVideos.forEach(otherVideo => {
        if (otherVideo !== video && !otherVideo.paused) {
          otherVideo.pause();
        }
      });
      if (wrapper) wrapper.classList.add('is-playing');
    });

    video.addEventListener('pause', () => {
      if (wrapper) wrapper.classList.remove('is-playing');
    });

    video.addEventListener('ended', () => {
      if (wrapper) wrapper.classList.remove('is-playing');
    });
  });

  // ---------- Sales video (Build Brief 5.2, Notion card 11 Nov) ----------
  // 1. Starts on its own, muted, captions on. 2. A big gold "Click for sound" button over it.
  // 3. On tap: restarts from 0:00 with sound, captions stay on. 4. If the phone blocks autoplay
  // (low-power mode, data saver): the poster with the same button, which plays it with sound.
  // Tracking (Fee flow 08): VSLStart when it starts with sound (a muted autoplay is not a view), then
  // VSLProgress at 25, 50, 75 and 95 percent of that watch (each once).
  const salesVideo = document.getElementById('sales-video');
  const salesBtn = document.getElementById('sales-sound-btn');
  const salesPanel = document.getElementById('sales-panel');
  if (salesVideo && salesBtn && salesPanel) {
    let withSound = false;
    let cfgUrl = '';
    const reached = {};

    // Captions on from the start, drawn by us at the very bottom of the picture (the browser's own captions
    // move up over the video whenever its control bar shows; Shubhang 15 Nov)
    // We read the .vtt file ourselves instead of using a <track>: the streaming player (hls.js) wipes a track's
    // captions, so this works the same for an MP4 or a Mux stream, in every browser.
    const capBox = document.getElementById('sales-cap');
    let capCues = [];
    const vttTime = (t) => t.split(':').reduce((sum, part) => sum * 60 + parseFloat(part), 0);
    const loadCaptions = (url) => {
      fetch(url).then(r => (r.ok ? r.text() : '')).then(vtt => {
        capCues = vtt.replace(/\r/g, '').split(/\n\n+/).map(block => {
          const lines = block.split('\n');
          const at = lines.findIndex(l => l.includes('-->'));
          if (at < 0) return null;
          const [from, to] = lines[at].split('-->').map(x => vttTime(x.trim().split(/\s+/)[0]));
          const parts = lines.slice(at + 1).map(l => l.trim()).filter(Boolean);
          // One line at a time (Shubhang, 18 Nov): a 2-line caption is shown as 2 one-line captions,
          // its time shared by the length of each line
          const total = parts.reduce((n, l) => n + l.length, 0) || 1;
          let start = from;
          return parts.map((text, i) => {
            const end = i === parts.length - 1 ? to : start + (to - from) * text.length / total;
            const cue = { from: start, to: end, text };
            start = end;
            return cue;
          });
        }).filter(Boolean).flat();
        showCaptions();
      }).catch(() => {});
    };
    let capShown = '';
    const showCaptions = () => {
      if (!capBox) return;
      const t = salesVideo.currentTime;
      let text = '';
      // Only the newest caption: two overlapping ones stacked up cover his face
      for (let i = capCues.length - 1; i >= 0; i--) {
        if (t >= capCues[i].from && t < capCues[i].to) { text = capCues[i].text; break; }
      }
      if (text === capShown) return;
      capShown = text;
      capBox.textContent = text;
      capBox.classList.toggle('is-on', !!text);
    };
    salesVideo.addEventListener('timeupdate', showCaptions);
    salesVideo.addEventListener('seeked', showCaptions);

    // The video's address: an MP4, or a streaming address ending in .m3u8 (Mux). A stream picks the quality
    // that fits the viewer's internet, so it doesn't stall on a slow phone. iPhones and Safari play it on their own;
    // other browsers get the hls.js player (the full build: Mux sends the sound as a separate track, which the light build can't play), loaded only then. Our own player, captions and tracking stay.
    let sourceReady = null; // a promise, once the address is attached
    let attached = false;   // true once it is attached (so a tap can play at once)
    const isStream = (u) => /\.m3u8(\?|$)/i.test(u);
    const HLS_SRC = '/js/vendor/hls-1.6.13.min.js';
    const attachSource = (u) => {
      // Built-in streaming only on Safari and iPhones (they do it well). Desktop Chrome says "maybe" but doesn't play it.
      const safari = /^((?!chrome|chromium|android|crios|fxios|edg).)*safari/i.test(navigator.userAgent);
      const native = salesVideo.canPlayType('application/vnd.apple.mpegurl') && (safari || !window.MediaSource);
      if (!isStream(u) || native) {
        salesVideo.src = u;
        return Promise.resolve();
      }
      return new Promise((resolve) => {
        const go = () => {
          const Hls = window.Hls;
          if (!Hls || !Hls.isSupported()) { salesVideo.src = u; resolve(); return; } // last resort: try it directly
          // startLevel 0: the first seconds come in the lowest quality (a small download, so the first frame shows fast),
          // then hls.js steps up to what the viewer's internet and screen can take (Fee flow 17, 7 Dec)
          const hls = new Hls({ capLevelToPlayerSize: true, startLevel: 0 });
          hls.loadSource(u);
          hls.attachMedia(salesVideo);
          resolve();
        };
        if (window.Hls) { go(); return; }
        // Fee flow 17 (7 Dec): hls.js from our own site (the <head> already started loading it, so this is usually instant)
        const s = document.createElement('script');
        s.src = HLS_SRC;
        s.async = true;
        s.onload = go;
        s.onerror = go;
        document.head.appendChild(s);
      });
    };
    const ensureSource = () => sourceReady || (sourceReady = attachSource(cfgUrl).then(() => { attached = true; }));

    // Phones and tablets (touch, no mouse) get our own control bar
    const touch = window.matchMedia && window.matchMedia('(hover: none) and (pointer: coarse)').matches;
    const salesBar = document.getElementById('sales-bar');

    let wantSound = false;
    const startWithSound = () => {
      if (!cfgUrl) { wantSound = true; return; } // the address is still on its way: start the moment it arrives
      withSound = true;
      salesBtn.hidden = true;
      salesPanel.classList.add('has-sound');
      salesVideo.muted = false;
      // Laptops: the browser's own control bar. Phones: ours (each phone's own bar is different; an iPhone's has no pause)
      if (touch && salesBar) salesBar.hidden = false; else salesVideo.controls = true;
      showCaptions();
      track.event('VSLStart');
      const playFromStart = () => { salesVideo.currentTime = 0; salesVideo.play().catch(() => {}); };
      // Already attached: play now, inside the tap (iPhones need that). Otherwise as soon as it is attached.
      if (attached) playFromStart();
      else ensureSource().then(playFromStart);
    };

    salesBtn.addEventListener('click', startWithSound);
    // The play button on the poster when the phone blocked autoplay: the same as "Click for sound" (plays with sound)
    const playBadge = document.getElementById('sales-play-badge');
    if (playBadge) playBadge.addEventListener('click', startWithSound);

    // Phones: the video's own controls take every tap on the picture, so a tap never paused it.
    // An invisible layer over the picture (the bottom strip stays free for the control bar) takes the tap instead:
    // before the sound is on it starts it with sound, after that it pauses and plays.
    const tapLayer = document.getElementById('sales-tap');
    if (tapLayer) {
      tapLayer.addEventListener('click', () => {
        if (!withSound) { startWithSound(); return; }
        if (salesVideo.paused) salesVideo.play().catch(() => {}); else salesVideo.pause();
      });
    }

    // Our phone control bar
    if (salesBar) {
      const playBtn = document.getElementById('sb-play');
      const timeEl = document.getElementById('sb-time');
      const trackEl = document.getElementById('sb-track');
      const fillEl = document.getElementById('sb-fill');
      const fullBtn = document.getElementById('sb-full');
      const clock = (t) => { t = Math.max(0, Math.floor(t || 0)); return Math.floor(t / 60) + ':' + String(t % 60).padStart(2, '0'); };
      const drawBar = () => {
        const d = isFinite(salesVideo.duration) ? salesVideo.duration : 0;
        timeEl.textContent = clock(salesVideo.currentTime) + ' / ' + clock(d);
        fillEl.style.width = (d ? (salesVideo.currentTime / d) * 100 : 0) + '%';
      };
      const drawPlay = () => {
        salesBar.classList.toggle('is-paused', salesVideo.paused);
        playBtn.setAttribute('aria-label', salesVideo.paused ? 'Play' : 'Pause');
      };
      ['timeupdate', 'durationchange', 'seeked', 'loadedmetadata'].forEach(ev => salesVideo.addEventListener(ev, drawBar));
      ['play', 'pause', 'ended'].forEach(ev => salesVideo.addEventListener(ev, drawPlay));
      playBtn.addEventListener('click', () => { if (salesVideo.paused) salesVideo.play().catch(() => {}); else salesVideo.pause(); });
      // Seek: tap or drag along the bar
      const seekTo = (x) => {
        const r = trackEl.getBoundingClientRect();
        const d = salesVideo.duration;
        if (!isFinite(d) || !r.width) return;
        salesVideo.currentTime = Math.min(1, Math.max(0, (x - r.left) / r.width)) * d;
        drawBar();
      };
      let dragging = false;
      trackEl.addEventListener('pointerdown', (e) => { dragging = true; trackEl.setPointerCapture && trackEl.setPointerCapture(e.pointerId); seekTo(e.clientX); });
      trackEl.addEventListener('pointermove', (e) => { if (dragging) seekTo(e.clientX); });
      ['pointerup', 'pointercancel'].forEach(ev => trackEl.addEventListener(ev, () => { dragging = false; }));
      // Full screen: the phone's own full-screen player (iPhones only allow that one), with its own controls
      fullBtn.addEventListener('click', () => {
        if (salesVideo.webkitEnterFullscreen && !salesVideo.requestFullscreen) { salesVideo.webkitEnterFullscreen(); return; }
        if (salesVideo.requestFullscreen) {
          salesVideo.controls = true;
          salesVideo.requestFullscreen().catch(() => { salesVideo.controls = false; if (salesVideo.webkitEnterFullscreen) salesVideo.webkitEnterFullscreen(); });
        } else if (salesVideo.webkitEnterFullscreen) salesVideo.webkitEnterFullscreen();
      });
      document.addEventListener('fullscreenchange', () => { if (!document.fullscreenElement && touch) salesVideo.controls = false; });
      drawBar(); drawPlay();
    }

    // While the control bar shows (paused, or just after the mouse or a finger moved over the video),
    // the caption moves up above it, so it never covers the seek bar; then it goes back to the very bottom.
    let barTimer = 0;
    const barUp = () => {
      if (!withSound) return;
      salesPanel.classList.add('bar-up');
      clearTimeout(barTimer);
      barTimer = setTimeout(() => { if (!salesVideo.paused) salesPanel.classList.remove('bar-up'); }, 2800);
    };
    ['pointermove', 'pointerdown', 'touchstart'].forEach(ev => salesPanel.addEventListener(ev, barUp, { passive: true }));
    salesBtn.addEventListener('click', () => setTimeout(barUp, 0)); // show the bar for a moment when the sound comes on
    salesVideo.addEventListener('pause', () => { if (withSound) { clearTimeout(barTimer); salesPanel.classList.add('bar-up'); } });
    salesVideo.addEventListener('play', barUp);

    salesVideo.addEventListener('timeupdate', () => {
      if (!withSound || !salesVideo.duration || !isFinite(salesVideo.duration)) return;
      const pct = (salesVideo.currentTime / salesVideo.duration) * 100;
      [25, 50, 75, 95].forEach(mark => {
        if (pct >= mark && !reached[mark]) {
          reached[mark] = true;
          track.event('VSLProgress', { percent: mark });
        }
      });
    });

    // Only one video plays at a time: the sales video pauses when a client video starts, and the other way round
    salesVideo.addEventListener('play', () => {
      if (!withSound) return;
      document.querySelectorAll('.video-wrapper video').forEach(v => { if (!v.paused) v.pause(); });
    });
    document.querySelectorAll('.video-wrapper video').forEach(v => {
      v.addEventListener('play', () => { if (!salesVideo.paused) salesVideo.pause(); });
    });

    // Pause the muted autoplay while it is scrolled out of view (saves data), resume when it comes back
    let inView = true;
    if ('IntersectionObserver' in window) {
      new IntersectionObserver(entries => {
        inView = entries[0].isIntersecting;
        if (withSound || salesVideo.hidden || !sourceReady) return;
        // Never resume over a client video that is playing
        const clientPlaying = [...document.querySelectorAll('.video-wrapper video')].some(v => !v.paused && !v.ended);
        if (inView && !clientPlaying) salesVideo.play().catch(() => {}); else if (!inView) salesVideo.pause();
      }, { threshold: 0.25 }).observe(salesPanel);
    }

    const setUp = (cfg) => {
      const url = cfg && cfg.salesVideoUrl;
      cfgUrl = url || '';
      if (!url) {
        // No video set: only then "Video coming soon" (the poster and button show from the first paint otherwise)
        salesVideo.hidden = true;
        salesBtn.hidden = true;
        salesPanel.classList.remove('has-video');
        const ph0 = document.getElementById('sales-placeholder');
        if (ph0) ph0.hidden = false;
        return;
      }
      // Open the connection to the video host now, so the first seconds arrive without a wait
      try {
        const link = document.createElement('link');
        link.rel = 'preconnect';
        link.href = new URL(url, window.location.href).origin;
        link.crossOrigin = '';
        document.head.appendChild(link);
      } catch (err) {}
      if (cfg.salesVideoPoster) salesVideo.poster = cfg.salesVideoPoster;
      if (cfg.salesVideoCaptions) loadCaptions(cfg.salesVideoCaptions);
      // The poster shows at once. The stream is attached as soon as the page is ready (Fee flow 17, 7 Dec: it used to
      // wait for the whole page to load, which cost 2 to 8 seconds on a phone); it starts with the lowest quality.
      salesVideo.hidden = false;
      const ph = document.getElementById('sales-placeholder');
      if (ph) ph.hidden = true;
      salesPanel.classList.add('has-video');
      salesBtn.hidden = false;
      const start = () => {
        salesVideo.preload = 'auto';
        ensureSource().then(() => {
          if (!inView || withSound) return;
          // Muted autoplay; if the phone blocks it, the poster and the button stay (the button plays it with sound)
          const tryPlay = salesVideo.play();
          if (tryPlay && tryPlay.catch) tryPlay.catch(() => salesPanel.classList.add('autoplay-blocked'));
        });
      };
      if (wantSound) { start(); startWithSound(); return; }
      start();
    };

    const cfgPromise = window.SVTrack ? window.SVTrack.config() : fetch('/api/config').then(r => r.json());
    Promise.resolve(cfgPromise).then(setUp).catch(() => {});
  }

  // ---------- Hero size: the same look on every laptop ----------
  // The "Book My Call Now!" button and the fee line under it always fit the first screen; the client faces under them may not
  // (Shubhang, 18 Nov; the fee line from Fee flow 04).
  // The hero is laid out once for the boss's Mac screen (REF_W x REF_H) and then zoomed as one piece to fit this
  // screen, so the text, video and button box keep the same sizes next to each other on every laptop
  // (an HP at 1920x1080 with Windows' 125% scaling showed a small video beside full-size text, 17 Nov).
  // Inside that layout the video takes the height that is left, up to 1000px wide; the button box gets the same width.
  // Phones and tablets (under 1024px wide) keep the normal layout; the CSS handles them.
  (function fitHero() {
    const hero = document.getElementById('hero');
    const inner = document.querySelector('.hero-inner');
    const panel = document.getElementById('sales-panel');
    const box = document.getElementById('cta-hero');
    if (!hero || !inner || !panel || !box) return;
    const MAX = 1000, MIN = 440, BOTTOM = 6;
    const fit = () => {
      const s = window.heroZoom ? window.heroZoom() : 1; // also set in the <head>, so the first paint is already right
      if (window.innerWidth < 768) { inner.style.removeProperty('--hero-w'); return; }
      // Measured with the zoom switched off for a moment (and the hero given the width the zoom would give it):
      // browsers don't agree on how they report sizes inside a zoomed box (Safari differs from Chrome), plain px they do
      const heroTop = (hero.getBoundingClientRect().top + window.scrollY) / s; // what is above the hero, in hero px
      hero.style.zoom = '1';
      hero.style.width = (window.innerWidth / s) + 'px';
      const cs = getComputedStyle(inner);
      const room = Math.min(MAX, inner.clientWidth - parseFloat(cs.paddingLeft) - parseFloat(cs.paddingRight));
      let w = room;
      // Twice: the box's height depends on its width (its text can wrap)
      for (let i = 0; i < 2; i++) {
        inner.style.setProperty('--hero-w', w + 'px');
        const top = heroTop + panel.getBoundingClientRect().top - hero.getBoundingClientRect().top;
        const gap = parseFloat(getComputedStyle(box).marginTop) || 0;
        // What must fit is the box down to the fee line under the button; the client faces under it may go below
        const last = box.querySelector('.cta-fee') || box.querySelector('.btn-primary');
        const need = last ? last.getBoundingClientRect().bottom - box.getBoundingClientRect().top + 12 : box.offsetHeight;
        const height = window.innerHeight / s - top - gap - need - BOTTOM;
        w = Math.max(MIN, Math.min(room, Math.floor(height * 16 / 9)));
      }
      hero.style.removeProperty('zoom');
      hero.style.removeProperty('width');
      inner.style.setProperty('--hero-w', w + 'px');
    };
    let queued = false;
    const later = () => { if (queued) return; queued = true; requestAnimationFrame(() => { queued = false; fit(); }); };
    fit();
    if (document.fonts && document.fonts.ready) document.fonts.ready.then(fit); // the headline's font changes its height
    window.addEventListener('resize', later);
    window.addEventListener('load', fit, { once: true });
  })();

  // Sticky button (phones): shows whenever no page button is on screen, the footer is off screen and the form is closed
  const stickyCta = document.getElementById('sticky-cta');
  const stickyBtn = stickyCta ? stickyCta.querySelector('button') : null;
  const siteFooter = document.getElementById('site-footer');
  const pageButtons = Array.from(document.querySelectorAll('.js-open-modal')).filter(b => !b.closest('#sticky-cta'));
  const visibleAnchors = new Set();

  function updateStickyButton() {
    if (!stickyCta) return;
    const show = visibleAnchors.size === 0 && !modalBackdrop.classList.contains('active');
    stickyCta.classList.toggle('is-shown', show);
    stickyCta.setAttribute('aria-hidden', show ? 'false' : 'true');
    if (stickyBtn) stickyBtn.tabIndex = show ? 0 : -1;
  }

  if (stickyCta && 'IntersectionObserver' in window) {
    const stickyObserver = new IntersectionObserver((entries) => {
      entries.forEach(entry => {
        if (entry.isIntersecting) visibleAnchors.add(entry.target);
        else visibleAnchors.delete(entry.target);
      });
      updateStickyButton();
    });
    pageButtons.forEach(b => stickyObserver.observe(b));
    if (siteFooter) stickyObserver.observe(siteFooter);
  }
  updateStickyButton();

  // Logos scroll back to the top of the page instead of reloading it
  document.querySelectorAll('.js-to-top').forEach(link => {
    link.addEventListener('click', (e) => {
      e.preventDefault();
      window.scrollTo({ top: 0, behavior: 'smooth' });
    });
  });

});
