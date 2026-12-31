// Fee flow 17 QA: every journey on the local copy (harness2.js on :3456), in headless Chrome, each in its own fresh
// browser profile. Razorpay's checkout.js and Meta's fbevents.js are swapped for stand-ins (no real money, nothing
// sent to Meta: the Pixel calls stay in fbq.queue and are read back). Prints one line per check: PASS / FAIL.
const { spawn } = require('child_process'); const fs = require('fs'); const crypto = require('crypto');
const OUT = process.argv[2] || 'qa-shots';
fs.mkdirSync(OUT, { recursive: true });
const BASE = 'http://localhost:3456';
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
const chrome = spawn('/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', ['--headless=new', '--remote-debugging-port=9340', '--no-first-run', `--user-data-dir=${OUT}/prof`, 'about:blank'], { stdio: 'ignore' });
const results = [];
const check = (scenario, what, ok, detail) => { results.push({ scenario, what, ok: !!ok, detail }); console.log(`${ok ? 'PASS' : 'FAIL'} [${scenario}] ${what}${!ok && detail !== undefined ? ' :: ' + JSON.stringify(detail).slice(0, 300) : ''}`); };
const get = async (p) => (await fetch(BASE + p)).json();

// The checkout stand-in. Modes: ok, fail (payment.failed then closed), cancel (closed, no payment), pending (UPI not
// yet captured), silent (paid, but the tab is closed before the page hears back), leave (redirect mode: the page goes
// away at once), stay (the window stays open, nothing happens)
const RZP_STUB = `window.__rzpRuns=(window.__rzpRuns||0)+1;window.Razorpay=function(o){var h={};this.close=function(){window.__closed=(window.__closed||0)+1};this.on=function(e,f){h[e]=f};this.open=function(){window.__rzpOpts=o;var m=window.__qaMode||'ok';
if(m==='leave'){location.href='/__fake/state';return} if(m==='stay'){window.__opens=(window.__opens||0)+1;return}
if(m==='cancel'){setTimeout(function(){o.modal.ondismiss()},300);return}
if(m==='alreadypaid'){fetch('/__fake/pay?mode=ok&order='+o.order_id).then(function(){h['payment.failed']&&h['payment.failed']({error:{code:'BAD_REQUEST_ERROR',description:'Order has already been paid',metadata:{}}})});return}
if(m==='away'||m==='dismisspending'){fetch('/__fake/pay?mode=pending&order='+o.order_id).then(function(){if(m==='dismisspending')setTimeout(function(){o.modal.ondismiss()},300)});return}
fetch('/__fake/pay?mode='+(m==='silent'?'ok':m)+'&order='+o.order_id).then(function(r){return r.json()}).then(function(r){window.__lastPay=r;
if(m==='fail'){h['payment.failed']&&h['payment.failed']({error:{metadata:{payment_id:r.razorpay_payment_id}}});setTimeout(function(){o.modal.ondismiss()},300)}
else if(m!=='silent'){setTimeout(function(){o.handler(r)},300)}})}};`;

let bws; let bid = 0; const bpend = {};
const bsend = (method, params) => new Promise(r => { const i = ++bid; bpend[i] = r; bws.send(JSON.stringify({ id: i, method, params })); });

async function newPage(W, H, ua, sameAs) {
  const browserContextId = sameAs ? sameAs.browserContextId : (await bsend('Target.createBrowserContext', {})).result.browserContextId;
  const { result: { targetId } } = await bsend('Target.createTarget', { url: 'about:blank', browserContextId });
  const list = await (await fetch('http://127.0.0.1:9340/json/list')).json();
  const ws = new WebSocket(list.find(t => t.id === targetId).webSocketDebuggerUrl);
  await new Promise(r => ws.onopen = r);
  let id = 0; const pend = {}; const errors = [];
  const rzp = { mode: 'ok', asked: 0, held: [] }; // Razorpay's script: ok, block, hold (no answer until release), or a delay in ms
  const release = () => { rzp.mode = 'ok'; rzp.held.splice(0).forEach(f => f()); };
  // A Chrome command that never answers (a hung page) gives up after 15 s instead of stopping the whole run
  const send = (method, params) => new Promise(r => {
    const i = ++id; pend[i] = r; ws.send(JSON.stringify({ id: i, method, params }));
    setTimeout(() => { if (pend[i]) { delete pend[i]; r({ result: {} }); } }, 15000);
  });
  ws.onmessage = (m) => {
    const d = JSON.parse(m.data);
    if (d.id && pend[d.id]) { pend[d.id](d); delete pend[d.id]; }
    if (d.method === 'Fetch.requestPaused') {
      const isRzp = d.params.request.url.includes('razorpay');
      const body = isRzp ? RZP_STUB : '/* fbevents stand-in: calls stay in fbq.queue */';
      const answer = () => send('Fetch.fulfillRequest', { requestId: d.params.requestId, responseCode: 200, responseHeaders: [{ name: 'Content-Type', value: 'application/javascript' }], body: Buffer.from(body).toString('base64') });
      if (isRzp) rzp.asked++;
      if (isRzp && rzp.mode === 'block') send('Fetch.failRequest', { requestId: d.params.requestId, errorReason: 'BlockedByClient' });
      else if (isRzp && rzp.mode === 'hold') rzp.held.push(answer);
      else if (isRzp && rzp.mode > 0) setTimeout(answer, rzp.mode);
      else answer();
    }
    if (d.method === 'Runtime.exceptionThrown') errors.push((d.params.exceptionDetails.exception || {}).description || d.params.exceptionDetails.text);
  };
  await send('Runtime.enable'); await send('Page.enable');
  await send('Emulation.setDeviceMetricsOverride', { width: W, height: H, deviceScaleFactor: 1, mobile: W < 600 });
  if (ua) await send('Emulation.setUserAgentOverride', { userAgent: ua });
  await send('Fetch.enable', { patterns: [{ urlPattern: 'https://checkout.razorpay.com/*' }, { urlPattern: 'https://connect.facebook.net/*' }] });
  const ev = async (expr) => { const r = await send('Runtime.evaluate', { expression: expr, awaitPromise: true, returnByValue: true }); return r && r.result && r.result.result ? r.result.result.value : undefined; }; // a page mid-navigation answers with an error
  const waitFor = async (expr, ms) => { const end = Date.now() + (ms || 8000); while (Date.now() < end) { if (await ev(expr)) return true; await sleep(200); } return false; };
  const go = async (path) => { await send('Page.navigate', { url: BASE + path }); await sleep(2200); };
  const shot = async (name) => { const r = await send('Page.captureScreenshot', { format: 'png' }); fs.writeFileSync(`${OUT}/${name}.png`, Buffer.from(r.result.data, 'base64')); };
  const close = async () => { ws.close(); await bsend('Target.closeTarget', { targetId }); if (!sameAs) await bsend('Target.disposeBrowserContext', { browserContextId }).catch(() => {}); };
  return { send, ev, waitFor, go, shot, close, errors, targetId, browserContextId, rzp, release };
}

const step = (p) => p.ev(`(document.querySelector('.wizard-step.active')||{}).id`);
async function fillStep1(p, email, phone, name) {
  await p.ev(`document.querySelector('.js-open-modal').click()`); await sleep(700);
  await p.ev(`(function(){const s=(id,v)=>{const e=document.getElementById(id);e.value=v;e.dispatchEvent(new Event('input',{bubbles:true}));e.dispatchEvent(new Event('change',{bubbles:true}))};s('field-name',${JSON.stringify(name || 'Asha Rao')});s('field-email',${JSON.stringify(email)});s('field-whatsapp',${JSON.stringify(phone)});document.getElementById('field-consent').click();})()`);
  await sleep(3200); // the form must be open 3 s (bot check)
}
// Runs before the page's own scripts, on every load of this page
const early = (p, source) => p.send('Page.addScriptToEvaluateOnNewDocument', { source });
// Our own API calls answer later (ms) or never (null); a call the page gives up on fails, as in a real browser
const slowApi = (p, map) => early(p, `(function(){var rf=window.fetch,m=${JSON.stringify(map)};window.fetch=function(u,o){var k=Object.keys(m).find(function(x){return String(u).split('?')[0]===x});if(!k)return rf(u,o);
return new Promise(function(res,rej){if(o&&o.signal)o.signal.addEventListener('abort',function(){rej(new DOMException('stopped','AbortError'))});if(m[k]!==null)setTimeout(function(){rf(u,o).then(res,rej)},m[k])})}})()`);
// A real finger: Chrome makes the mouse and click events itself, as on a phone (.click() has no double taps)
async function touch(p, at) { await p.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: at[0], y: at[1] }] }); await sleep(20); await p.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] }); }
const middle = (sel) => `(r=>[r.left+r.width/2,r.top+r.height/2])(document.querySelector(${JSON.stringify(sel)}).getBoundingClientRect())`;
const chipOf = (v) => `.choice-chip[data-value="${v}"]`;
const picks = (p) => p.ev(`[...document.querySelectorAll('.choice-chip[aria-pressed="true"]')].map(c=>c.dataset.value).join()`);
const TOO_WIDE = `[...document.querySelectorAll('.sf-tiles .choice-chip')].filter(c=>c.scrollWidth>c.clientWidth||c.lastElementChild.scrollWidth>c.clientWidth-4).map(c=>c.textContent)`;
const INSTAGRAM = 'Mozilla/5.0 (Linux; Android 14; Pixel 7 Build/UQ1A; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/126.0 Mobile Safari/537.36 Instagram 340.0.0.22.109 Android';
const openForm = async (p) => { await p.ev(`document.querySelector('.js-open-modal').click()`); await sleep(900); };
const pay = async (p, mode) => { await p.ev(`window.__qaMode=${JSON.stringify(mode)}`); await p.ev(`document.getElementById('btn-pay').click()`); };
const pixel = (p) => p.ev(`(window.fbq&&window.fbq.queue||[]).map(a=>Array.from(a)).filter(a=>a[0]==='track'||a[0]==='trackCustom').map(a=>({name:a[1],value:(a[2]||{}).value,id:(a[3]||{}).eventID}))`);
async function bookFirst(p) { await p.waitFor(`!!document.getElementById('btn-confirm-final-slot')&&!document.getElementById('btn-confirm-final-slot').disabled`, 10000); await p.ev(`document.getElementById('btn-confirm-final-slot').click()`); }
// Step 3's form, the same in the pop-up and on the thank-you page
const SET = `const s=(id,v)=>{const e=document.getElementById('td-'+id);e.value=v;e.dispatchEvent(new Event('input',{bubbles:true}))};const t=(g,v)=>document.querySelector('.choice-chip[data-group="'+g+'"][data-value="'+v+'"]').click();`;
const screen1 = (p, company, city) => p.ev(`(function(){${SET}s('company',${JSON.stringify(company)});t('business','Broker');s('city',${JSON.stringify(city || 'Pune')});s('leads','450');document.querySelector('.td-next').click();})()`);
const screen2 = (p) => p.ev(`(function(){${SET}t('lead_sources','Meta ads');t('crm','LeadRat');t('first_call','Under 5 min');document.querySelector('.td-submit').click();})()`);
const onScreen = (n) => `!!document.querySelector('.sf-screen[data-screen="${n}"]') && !document.querySelector('.sf-screen[data-screen="${n}"]').hidden`;
function signCal(raw) { return crypto.createHmac('sha256', 'calwh').update(raw).digest('hex'); }
async function calHook(body) { const raw = JSON.stringify(body); return fetch(BASE + '/api/cal-webhook', { method: 'POST', headers: { 'Content-Type': 'application/json', 'x-cal-signature-256': signCal(raw) }, body: raw }); }
async function waHook(body) { const raw = JSON.stringify(body); return (await fetch(BASE + '/api/whatsapp-answers', { method: 'POST', headers: { 'Content-Type': 'application/json', 'x-sahajta-signature': crypto.createHmac('sha256', 'inboxfake').update(raw).digest('hex') }, body: raw })).json(); }
async function rzpHook(body, eventId) { const raw = JSON.stringify(body); return fetch(BASE + '/api/razorpay-webhook', { method: 'POST', headers: { 'Content-Type': 'application/json', 'x-razorpay-signature': crypto.createHmac('sha256', 'whfake').update(raw).digest('hex'), 'x-razorpay-event-id': eventId }, body: raw }); }

(async () => {
  // Chrome can take a few seconds to open its port
  for (let i = 0; i < 40 && !(await fetch('http://127.0.0.1:9340/json/version').catch(() => null)); i++) await sleep(500);
  bws = new WebSocket((await (await fetch('http://127.0.0.1:9340/json/version')).json()).webSocketDebuggerUrl);
  await new Promise(r => bws.onopen = r);
  bws.onmessage = (m) => { const d = JSON.parse(m.data); if (d.id && bpend[d.id]) { bpend[d.id](d); delete bpend[d.id]; } };

  // A. Desktop: pay (card/UPI intent stand-in) -> step 2 -> book -> full step 3 -> thank-you; Pixel + server events
  {
    const S = 'A desktop happy path'; const p = await newPage(1366, 768);
    await p.go('/');
    check(S, 'every fee line says ₹299 (incl. GST), nothing says "+ GST"', await p.ev(`!/\\+ *GST/i.test(document.body.innerText) && document.querySelectorAll('.cta-fee').length>0 && [...document.querySelectorAll('.cta-fee')].every(e=>/₹299 \\(incl\\. GST\\)/.test(e.textContent))`));
    await fillStep1(p, 'asha.qa@skyline.in', '9876500001');
    check(S, 'step 1 button "Pay ₹299 and pick a time"', await p.ev(`/Pay ₹299 and pick a time/.test(document.getElementById('btn-pay').textContent)`));
    await p.shot('A1-step1');
    await pay(p, 'ok');
    const at2 = await p.waitFor(`(document.querySelector('.wizard-step.active')||{}).id==='wizard-step-2'`, 10000);
    check(S, 'paid -> step 2', at2, await step(p));
    const o = await p.ev(`({amount:__rzpOpts.amount,prefill:__rzpOpts.prefill,readonly:__rzpOpts.readonly,redirect:!!__rzpOpts.redirect})`);
    check(S, 'Razorpay gets 29900 paise, email + number filled in and locked, no redirect on desktop', o && o.amount === 29900 && o.prefill.email === 'asha.qa@skyline.in' && o.readonly.email && o.readonly.contact && !o.redirect, o);
    check(S, 'step 2 banner "✓ Payment received. Now pick your time."', await p.ev(`document.getElementById('wizard-step-2').innerText.includes('Payment received. Now pick your time.')`));
    await p.waitFor(`document.querySelectorAll('#cal-embed-container .week-day').length>0`, 8000);
    check(S, 'step 2: only the next 7 days (no month calendar, no month arrows)', await p.ev(`document.querySelectorAll('#cal-embed-container .week-day').length===7 && !document.querySelector('#cal-prev-month,#cal-next-month,.calendar-days-grid')`), await p.ev(`document.querySelectorAll('#cal-embed-container .week-day').length`));
    check(S, 'nothing the lead reads says "Razorpay"; no line under the Pay button', await p.ev(`!/Razorpay/i.test(document.getElementById('intake-modal').innerText + document.getElementById('intake-modal').dataset.msgPayWait) && !document.querySelector('.pay-note')`));
    await p.shot('A2-step2');
    await bookFirst(p);
    check(S, 'booked -> step 3', await p.waitFor(`(document.querySelector('.wizard-step.active')||{}).id==='wizard-step-3'`, 10000), await step(p));
    check(S, 'step 3: "Next" on the first screen, "Finish booking" on the second, no Skip', await p.ev(`document.querySelector('#wizard-step-3 .td-next').textContent==='Next' && document.querySelector('#wizard-step-3 .td-submit').textContent==='Finish booking' && !/skip/i.test(document.getElementById('wizard-step-3').textContent)`));
    await screen1(p, 'Skyline Homes'); await screen2(p);
    check(S, 'step 3 sent -> /thank-you: no "Payment received", no video part or 3 numbers, no "One last step" box (step 3 done)', await p.waitFor(`location.pathname==='/thank-you' && !document.getElementById('ty-paid') && !/Payment received/.test(document.body.innerText) && !document.querySelector('video, #before') && !/before your call|3 numbers/i.test(document.body.innerText) && document.getElementById('ty-final').hidden`, 10000));
    await p.shot('A3-thankyou');
    const st = await get('/__fake/state');
    const bk = st.bookings[st.bookings.length - 1] || {};
    check(S, 'Cal.com booking carries paid = yes and the visit id', bk.metadata && bk.metadata.paid === 'yes' && !!bk.metadata.lead_event_id, bk.metadata);
    const id = bk.metadata && bk.metadata.lead_event_id;
    const srv = st.meta.filter(m => String(m.id).startsWith(id));
    const want = [['Lead', id], ['InitiateCheckout', id + '-checkout'], ['Purchase', id + '-pay'], ['CompanyFormDone', id + '-company']];
    for (const [name, eid] of want) {
      const s = st.meta.find(m => m.name === name && (eid ? m.id === eid : String(m.id).includes(id.slice(0, 8))));
      check(S, `server event ${name}${eid ? ' ' + eid.replace(id, '{id}') : ''}`, !!s, st.meta.map(m => m.name));
    }
    const purch = st.meta.find(m => m.name === 'Purchase' && m.id === id + '-pay');
    check(S, 'server Purchase value 299', purch && purch.value === 299, purch);
    void srv;
    p.ids = { id, uid: bk.uid, email: 'asha.qa@skyline.in' };
    check(S, 'no page errors', !p.errors.length, p.errors);
    A = p;
  }

  // A2. The Pixel calls in the browser (same IDs as the server: Meta counts each once)
  {
    const S = 'A Pixel (browser)'; const p = await newPage(1366, 768);
    await p.go('/'); await fillStep1(p, 'pixel.qa@skyline.in', '9876500002'); await pay(p, 'ok');
    await p.waitFor(`(document.querySelector('.wizard-step.active')||{}).id==='wizard-step-2'`, 10000);
    await sleep(800);
    const px = await pixel(p);
    const leadId = await p.ev(`(JSON.parse(sessionStorage.getItem('sv_lead')||'null')||{}).lead_event_id || ''`);
    const byName = (n) => px.filter(e => e.name === n);
    check(S, 'browser Lead / InitiateCheckout / Purchase fire once each, each with an event ID', ['Lead', 'InitiateCheckout', 'Purchase'].every(n => byName(n).length === 1 && byName(n)[0].id), px);
    const ic = byName('InitiateCheckout')[0] || {}, pu = byName('Purchase')[0] || {};
    check(S, 'browser InitiateCheckout + Purchase value 299, IDs {id}-checkout / {id}-pay', ic.value === 299 && pu.value === 299 && /-checkout$/.test(ic.id) && /-pay$/.test(pu.id), { ic, pu, leadId });
    const st = await get('/__fake/state');
    check(S, 'the server sent the same Purchase ID (deduplicated by Meta)', st.meta.some(m => m.name === 'Purchase' && m.id === pu.id), st.meta.filter(m => m.name === 'Purchase'));
    await bookFirst(p);
    await p.waitFor(`(document.querySelector('.wizard-step.active')||{}).id==='wizard-step-3'`, 10000);
    await sleep(800);
    const sch = (await pixel(p)).filter(e => e.name === 'Schedule');
    const st2 = await get('/__fake/state');
    check(S, 'Schedule: once in the browser, and the server sent the same ID', sch.length === 1 && st2.meta.some(m => m.name === 'Schedule' && m.id === sch[0].id), { sch });
    await p.close();
  }

  // B. Phone: step 3 can't be closed (5 Dec); a reload sends every button to the thank-you page, whose box opens the form there
  {
    const S = 'B phone, step 3 + thank-you box'; const p = await newPage(390, 844);
    await p.go('/'); await fillStep1(p, 'phone.qa@skyline.in', '9876500003'); await p.shot('B1-step1-phone');
    await pay(p, 'ok');
    check(S, 'paid -> step 2', await p.waitFor(`(document.querySelector('.wizard-step.active')||{}).id==='wizard-step-2'`, 10000));
    check(S, 'no sideways scroll', !(await p.ev(`document.documentElement.scrollWidth > innerWidth`)));
    await p.waitFor(`document.querySelectorAll('#cal-embed-container .week-day').length===7`, 8000); await sleep(600);
    check(S, 'the 7 days fit on a phone (no day cut off)', await p.ev(`[...document.querySelectorAll('.week-day')].every(d=>{const r=d.getBoundingClientRect();return r.left>=0&&r.right<=innerWidth&&r.width>=36})`));
    await p.shot('B1b-step2-phone');
    await bookFirst(p);
    await p.waitFor(`(document.querySelector('.wizard-step.active')||{}).id==='wizard-step-3'`, 10000);
    // Step 3 (28 Dec): its own bar in place of "Step 3 of 3"; no ×, Escape and a tap outside don't close it
    check(S, 'step 3: "Your time is booked. You are halfway there", Paid and Booked ticked, no "Step 3 of 3"', await p.waitFor(`(function(){const t=document.getElementById('intake-modal').innerText;return t.includes('Your time is booked. You are halfway there') && !/Step 3 of 3/i.test(t) && document.querySelectorAll('.sf-steps .is-done').length===2})()`, 3000), await p.ev(`document.getElementById('intake-modal').innerText.slice(0,200)`));
    check(S, 'step 3: no × button', await p.ev(`getComputedStyle(document.getElementById('modal-close-btn')).display==='none'`));
    await p.ev(`document.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',bubbles:true})); document.getElementById('intake-modal').dispatchEvent(new MouseEvent('click',{bubbles:true})); true`);
    await sleep(400);
    check(S, 'step 3: Escape and a tap outside don’t close it', await p.ev(`document.getElementById('intake-modal').classList.contains('active')`) && (await step(p)) === 'wizard-step-3');
    await p.shot('B2-step3-phone');
    // leaves step 3 another way (a reload), then every button: the thank-you page, with the box at the very top
    await p.go('/'); await p.ev(`document.querySelector('.js-open-modal').click()`);
    check(S, 'reload on step 3, then the button: the thank-you page, never step 1', await p.waitFor(`location.pathname==='/thank-you'`, 8000), await p.ev(`location.pathname`));
    check(S, 'thank-you: the "One last step to finish your booking" box at the very top, above "You’re booked"', await p.waitFor(`(function(){const f=document.getElementById('ty-final');const h=document.getElementById('ty-h1');return f&&!f.hidden&&/One last step to finish your booking/.test(f.innerText)&&/A few quick details, so I come to your call ready/.test(f.innerText)&&(f.compareDocumentPosition(h)&Node.DOCUMENT_POSITION_FOLLOWING)})()`, 8000));
    await p.shot('B3-thankyou-box-phone');
    await p.ev(`document.getElementById('ty-final-btn').click()`);
    check(S, '"Complete your details" opens the form on the thank-you page itself', await p.waitFor(`location.pathname==='/thank-you' && !document.getElementById('ty-final-form').hidden && !!document.getElementById('td-company')`, 4000));
    await screen1(p, 'Phone Homes'); await screen2(p);
    check(S, 'saved: the box says "✓ Details received."', await p.waitFor(`!document.getElementById('ty-final-done').hidden && /Details received\./.test(document.getElementById('ty-final-done').innerText)`, 8000));
    await p.shot('B4-thankyou-done-phone');
    // the emailed link opens the thank-you page with the form open (a fresh browser, another booking)
    const q = await newPage(390, 844);
    await q.go('/'); await fillStep1(q, 'emaillink.qa@skyline.in', '9876500013'); await pay(q, 'ok');
    await q.waitFor(`(document.querySelector('.wizard-step.active')||{}).id==='wizard-step-2'`, 10000);
    await bookFirst(q);
    await q.waitFor(`(document.querySelector('.wizard-step.active')||{}).id==='wizard-step-3'`, 10000);
    const dcode = await q.ev(`JSON.parse(sessionStorage.getItem('sv_booked')||'{}').detailsCode`);
    await q.close();
    const r = await newPage(390, 844);
    await r.go('/thank-you?d=' + dcode);
    check(S, 'the emailed link (/thank-you?d=) opens the thank-you page with the booking and the form open; the code is taken out of the address', await r.waitFor(`location.pathname==='/thank-you' && !location.search && /You’re booked/.test(document.getElementById('ty-h1').innerText) && !document.getElementById('ty-final-form').hidden && !!document.getElementById('td-company')`, 10000), await r.ev(`location.href`));
    check(S, 'no page errors (emailed link)', !r.errors.length, r.errors);
    await r.close();
    check(S, 'no page errors', !p.errors.length, p.errors);
    await p.close();
  }

  // C. Failure, then a second try that works
  {
    const S = 'C payment fails, then works'; const p = await newPage(390, 844);
    await p.go('/'); await fillStep1(p, 'fail.qa@skyline.in', '9876500004');
    await pay(p, 'fail');
    check(S, 'failed: the "payment didn\'t go through" box, still step 1', await p.waitFor(`!document.getElementById('pay-failed').hidden`, 8000) && (await step(p)) === 'wizard-step-1');
    await p.shot('C1-failed');
    await sleep(500);
    const px = await pixel(p);
    check(S, 'PaymentFailed with {id}-fail-1', px.some(e => e.name === 'PaymentFailed' && /-fail-1$/.test(e.id)), px);
    await pay(p, 'ok');
    check(S, 'second try paid -> step 2', await p.waitFor(`(document.querySelector('.wizard-step.active')||{}).id==='wizard-step-2'`, 10000));
    await p.close();
  }

  // D. Checkout closed without paying
  {
    const S = 'D checkout cancelled'; const p = await newPage(1366, 768);
    await p.go('/'); await fillStep1(p, 'cancel.qa@skyline.in', '9876500005');
    const before = (await get('/__fake/state')).payments.length;
    await pay(p, 'cancel');
    check(S, 'back on step 1, can pay again, nothing charged', await p.waitFor(`!!window.__rzpOpts && (document.querySelector('.wizard-step.active')||{}).id==='wizard-step-1' && !document.getElementById('btn-pay').disabled`, 8000) && (await get('/__fake/state')).payments.length === before);
    // Fee flow 17 (7 Dec, point 11): closed without trying -> quietly: no "didn't go through", no PaymentFailed
    check(S, 'point 11: no failure message, Pay button says Pay', await p.ev(`(function(){var b=document.getElementById('pay-failed');return (!b||b.hidden)&&!/didn.t go through/i.test(document.getElementById('wizard-step-1').innerText)&&!/try again/i.test(document.getElementById('btn-pay').textContent)})()`), await p.ev(`document.getElementById('wizard-step-1').innerText.slice(0,300)`));
    check(S, 'point 11: no PaymentFailed sent', !(await p.ev(`JSON.stringify((window.fbq&&window.fbq.queue)||[])`)).includes('PaymentFailed'));
    await p.close();
  }

  // E. UPI pending: the page waits ("processing") and moves on once Razorpay captures it
  {
    const S = 'E UPI pending'; const p = await newPage(390, 844);
    await p.go('/'); await fillStep1(p, 'pending.qa@skyline.in', '9876500006');
    await pay(p, 'pending');
    check(S, 'not captured yet: the processing screen, not step 2', await p.waitFor(`(document.querySelector('.wizard-step.active')||{}).id==='wizard-step-paying'`, 6000), await step(p));
    await p.shot('E1-processing');
    const order = await p.ev(`__rzpOpts.order_id`);
    await get('/__fake/capture?order=' + order);
    check(S, 'captured -> step 2 by itself', await p.waitFor(`(document.querySelector('.wizard-step.active')||{}).id==='wizard-step-2'`, 20000), await step(p));
    await p.close();
  }

  // F. Paid, tab closed before the page heard back: Razorpay's webhook marks it paid; the recovery email goes
  {
    const S = 'F tab closed after paying'; const p = await newPage(390, 844);
    await p.go('/'); await fillStep1(p, 'closed.qa@skyline.in', '9876500007');
    await pay(p, 'silent'); await p.waitFor(`!!window.__lastPay`, 15000);
    const payRes = await p.ev(`window.__lastPay`); const order = await p.ev(`__rzpOpts.order_id`);
    await p.close();
    const pst = await (await fetch(BASE + '/__fake/state')).json(); void pst;
    const ent = { id: payRes.razorpay_payment_id, order_id: order, status: 'captured', amount: 29900, currency: 'INR', method: 'upi' };
    const w = await (await rzpHook({ event: 'payment.captured', payload: { payment: { entity: ent } } }, 'evt-qa-f')).json();
    check(S, 'Razorpay webhook marks it paid', w.result === 'paid', w);
    await get('/__fake/tick');
    const mail = (await get('/__fake/state')).mail.filter(m => /closed\.qa/.test(m.to));
    check(S, 'recovery email "Got your ₹299 (incl. GST). Next: pick a time", then "Your call still needs a time"', mail.length >= 1 && mail[0].subject === 'Got your ₹299 (incl. GST). Next: pick a time' && (!mail[1] || mail[1].subject === 'Your call still needs a time'), mail);
  }

  // G. A paid person comes back (Shubhang, 4 Dec): same browser -> step 2; another device (same email or number) ->
  // "You've already paid", the "Pick your time" link by email to the payer, never a second order or charge
  {
    const S = 'G paid person comes back, no second charge'; const t1 = await newPage(1366, 768);
    await t1.go('/'); await fillStep1(t1, 'twotabs.qa@skyline.in', '9876500008'); await pay(t1, 'ok');
    await t1.waitFor(`(document.querySelector('.wizard-step.active')||{}).id==='wizard-step-2'`, 10000);
    const orders = (await get('/__fake/state')).orders;
    const tab = await newPage(1366, 768, null, t1); // another tab of the same browser
    await tab.go('/'); await tab.ev(`document.querySelector('.js-open-modal').click()`);
    check(S, 'another tab of the same browser opens at step 2 (no Pay button)', await tab.waitFor(`(document.querySelector('.wizard-step.active')||{}).id==='wizard-step-2'`, 8000), await step(tab));
    await sleep(800);
    check(S, 'that tab doesn’t fire the browser Purchase again (the mark is kept with the visit)', !(await pixel(tab)).some(e => e.name === 'Purchase'), await pixel(tab));
    const mailBefore = (await get('/__fake/state')).mail.length;
    const t2 = await newPage(1366, 768); // another device, same email
    await t2.go('/'); await fillStep1(t2, 'twotabs.qa@skyline.in', '9876500018'); await pay(t2, 'ok');
    check(S, 'another device, same email: "You’ve already paid. We’ve just emailed you a link to pick your time."', await t2.waitFor(`/You’ve already paid\. We’ve just emailed you a link to pick your time\./.test(document.getElementById('pay-error').textContent)`, 8000), await t2.ev(`document.getElementById('pay-error').textContent`));
    await sleep(800);
    const st = await get('/__fake/state');
    check(S, '"already paid" has a way out: "Didn’t get the email? WhatsApp us"', await t2.ev(`document.getElementById('pay-error').textContent.includes('Didn’t get the email? WhatsApp us') && ((document.querySelector('#pay-error a')||{}).href||'').includes('wa.me/')`));
    check(S, 'the link went to the payer’s email', st.mail.slice(mailBefore).some(m => m.to === 'twotabs.qa@skyline.in' && /Next: pick a time/.test(m.subject)), st.mail.slice(mailBefore));
    const t3 = await newPage(390, 844); // same WhatsApp number, another email
    await t3.go('/'); await fillStep1(t3, 'other.qa@skyline.in', '9876500008'); await pay(t3, 'ok');
    check(S, 'same WhatsApp number, other email: "already paid" too', await t3.waitFor(`/already paid/.test(document.getElementById('pay-error').textContent)`, 8000));
    check(S, 'no second Razorpay order', (await get('/__fake/state')).orders === orders, (await get('/__fake/state')).orders - orders);
    await bookFirst(t1);
    await t1.waitFor(`(document.querySelector('.wizard-step.active')||{}).id==='wizard-step-3'`, 10000);
    const bookings = (await get('/__fake/state')).bookings.filter(b => b.email === 'twotabs.qa@skyline.in');
    check(S, 'the payment books once', bookings.length === 1, bookings.length);
    for (const t of [tab, t1, t2, t3]) await t.close();
  }

  // G6. The "Pick your time" link (/?p=) end to end (Shubhang, 4 Dec): paid on one device, starts again on another ->
  // "already paid" + the link by email -> the link -> pick a time -> step 3 -> the thank-you page. No second charge.
  {
    const S = 'G6 /?p= link end to end'; const t1 = await newPage(1366, 768);
    await t1.go('/'); await fillStep1(t1, 'plink.qa@skyline.in', '9876500068', 'Priya Link'); await pay(t1, 'ok');
    await t1.waitFor(`(document.querySelector('.wizard-step.active')||{}).id==='wizard-step-2'`, 10000);
    await t1.close(); // the tab is closed before picking a time
    const orders = (await get('/__fake/state')).orders;
    const t2 = await newPage(390, 844); // another device
    await t2.go('/'); await fillStep1(t2, 'plink.qa@skyline.in', '9876500068', 'Priya Link'); await pay(t2, 'ok');
    check(S, 'another device: "You’ve already paid. We’ve just emailed you a link…", no second order', await t2.waitFor(`/You’ve already paid/.test(document.getElementById('pay-error').textContent)`, 8000) && (await get('/__fake/state')).orders === orders);
    await sleep(800);
    const mail = (await get('/__fake/state')).mail.filter(m => m.to === 'plink.qa@skyline.in' && /^\/\?p=/.test(m.link || ''));
    check(S, 'the email to the payer has the /?p= link', mail.length >= 1, mail);
    await t2.close();
    const p = await newPage(390, 844); // opened from the email (a fresh browser)
    await p.go(mail.length ? mail[mail.length - 1].link : '/');
    check(S, 'the link opens step 2 with "Welcome back, Priya."', await p.waitFor(`(document.querySelector('.wizard-step.active')||{}).id==='wizard-step-2' && /Welcome back, Priya/.test(document.getElementById('wizard-step-2').innerText)`, 10000), await step(p));
    await bookFirst(p);
    check(S, 'pick a time -> step 3 (company form)', await p.waitFor(`(document.querySelector('.wizard-step.active')||{}).id==='wizard-step-3'`, 10000), await step(p));
    await screen1(p, 'Link Homes'); await screen2(p);
    check(S, 'step 3 sent -> the thank-you page, booked', await p.waitFor(`location.pathname==='/thank-you' && /You’re booked, Priya/.test(document.body.innerText)`, 10000), await p.ev(`location.pathname`));
    const bookings = (await get('/__fake/state')).bookings.filter(b => b.email === 'plink.qa@skyline.in');
    check(S, 'one booking, paid = yes, one payment', bookings.length === 1 && bookings[0].metadata && bookings[0].metadata.paid === 'yes' && (await get('/__fake/state')).orders === orders, bookings.length);
    check(S, 'no page errors', !p.errors.length, p.errors);
    await p.close();
  }

  // G2. The UPI app returns as a new tab (empty sessionStorage), and a reload on "Confirming your payment" (how
  // Shubhang paid twice on his phone): both come back to the confirming screen, then step 2; never step 1
  {
    const S = 'G2 UPI return in a new tab / reload'; const p = await newPage(390, 844);
    await p.go('/'); await fillStep1(p, 'upiaway.qa@skyline.in', '9876500028');
    await pay(p, 'away'); await sleep(1200);
    const order = await p.ev(`__rzpOpts.order_id`);
    const back = await newPage(390, 844, null, p); // the UPI app opens the site again in a new tab
    await back.go('/');
    check(S, 'new tab after the UPI app: "Confirming your payment", not step 1', await back.waitFor(`(document.querySelector('.wizard-step.active')||{}).id==='wizard-step-paying'`, 8000), await step(back));
    await back.go('/'); // a reload on the confirming screen
    check(S, 'reload on "Confirming your payment": the same screen again', await back.waitFor(`(document.querySelector('.wizard-step.active')||{}).id==='wizard-step-paying'`, 8000), await step(back));
    await get('/__fake/capture?order=' + order);
    check(S, 'captured -> step 2 by itself', await back.waitFor(`(document.querySelector('.wizard-step.active')||{}).id==='wizard-step-2'`, 20000), await step(back));
    await back.close(); await p.close();
  }

  // G7. Fee flow 08 (5 Dec, point 1): a very fast form (autofill) holds its browser Lead until payment. The UPI app
  // returns as a new tab: the "Lead owed" flag is kept with the visit, so the Lead still fires there, after Purchase
  {
    const S = 'G7 fast form, UPI return: the held Lead still fires'; const p = await newPage(390, 844);
    await p.go('/');
    await p.ev(`document.querySelector('.js-open-modal').click()`); await sleep(700);
    await p.ev(`(function(){const s=(id,v)=>{const e=document.getElementById(id);e.value=v;e.dispatchEvent(new Event('input',{bubbles:true}))};s('field-name','Fast Fill');s('field-email','fastfill.qa@skyline.in');s('field-whatsapp','9876500041');document.getElementById('field-consent').click();})()`);
    await pay(p, 'away'); await sleep(1500); // paid under 3 s after the form showed
    check(S, 'no browser Lead at step 1 (held)', !(await pixel(p)).some(e => e.name === 'Lead'), await pixel(p));
    const order = await p.ev(`__rzpOpts.order_id`);
    const back = await newPage(390, 844, null, p);
    await back.go('/');
    await back.waitFor(`(document.querySelector('.wizard-step.active')||{}).id==='wizard-step-paying'`, 8000);
    await get('/__fake/capture?order=' + order);
    await back.waitFor(`(document.querySelector('.wizard-step.active')||{}).id==='wizard-step-2'`, 20000);
    await sleep(800);
    const px = await pixel(back);
    const names = px.map(e => e.name);
    const leadEv = px.find(e => e.name === 'Lead') || {}, pu = px.find(e => e.name === 'Purchase') || {};
    check(S, 'in the new tab: Purchase, then the held Lead (once, same ID as the visit)', names.filter(n => n === 'Lead').length === 1 && names.indexOf('Purchase') > -1 && names.indexOf('Purchase') < names.indexOf('Lead') && pu.id === leadEv.id + '-pay', px);
    const st = await get('/__fake/state');
    check(S, 'the server sent the same Lead ID', st.meta.some(m => m.name === 'Lead' && m.id === leadEv.id), st.meta.filter(m => m.name === 'Lead'));
    check(S, 'the flag is cleared once fired', !(await back.ev(`localStorage.getItem('sv_lead_owed')`)), null);
    await back.close(); await p.close();
  }

  // G3. Razorpay's window closed while a UPI payment is still going: "Checking your payment…", never "no money was
  // taken" straight away; captured -> step 2
  {
    const S = 'G3 checkout closed during UPI'; const p = await newPage(390, 844);
    await p.go('/'); await fillStep1(p, 'upiclose.qa@skyline.in', '9876500038');
    await pay(p, 'dismisspending');
    check(S, '"Checking your payment…" after the window closed', await p.waitFor(`(document.querySelector('.wizard-step.active')||{}).id==='wizard-step-paying' && /Checking your payment/.test(document.querySelector('#wizard-step-paying .paying-title').textContent)`, 8000), await step(p));
    await sleep(4000);
    check(S, 'no "payment didn’t go through" while UPI is pending', (await step(p)) === 'wizard-step-paying' && await p.ev(`document.getElementById('pay-failed').hidden`));
    check(S, 'after 30 s: step 1 with "We’re still checking. We’ll email you as soon as it’s confirmed." and "Try again"', await p.waitFor(`(document.querySelector('.wizard-step.active')||{}).id==='wizard-step-1' && /We’re still checking\. We’ll email you as soon as it’s confirmed\./.test(document.getElementById('pay-error').textContent) && /Try again/.test(document.getElementById('btn-pay').textContent) && !document.getElementById('btn-pay').disabled`, 35000), await step(p));
    // Fee flow 05 (6 Dec, point 1): after "still checking" once, a return to the tab never shows "Checking your payment…" again
    await p.ev(`document.dispatchEvent(new Event('visibilitychange')); window.dispatchEvent(new Event('focus')); window.dispatchEvent(new Event('pageshow')); true`);
    await sleep(3000);
    await p.ev(`window.dispatchEvent(new Event('focus')); true`);
    await sleep(2500);
    check(S, 'a return to the tab: still step 1 with Pay (background check only, no "Checking your payment…")', (await step(p)) === 'wizard-step-1' && await p.ev(`!document.getElementById('btn-pay').hidden && !document.getElementById('btn-pay').disabled`), await step(p));
    await get('/__fake/capture?order=' + await p.ev(`__rzpOpts.order_id`));
    check(S, 'still checked in the background: captured -> step 2', await p.waitFor(`(document.querySelector('.wizard-step.active')||{}).id==='wizard-step-2'`, 20000), await step(p));
    await p.close();
  }

  // G4. Double tap on Pay: the button is off at the first tap, one order only
  {
    const S = 'G4 double tap on Pay'; const p = await newPage(390, 844);
    await p.go('/'); await fillStep1(p, 'doubletap.qa@skyline.in', '9876500048');
    const before = (await get('/__fake/state')).orders;
    await p.ev(`window.__qaMode='ok'; const b=document.getElementById('btn-pay'); b.click(); b.click(); document.getElementById('intake-contact-form').requestSubmit(); true`);
    check(S, 'the button is off straight away', await p.ev(`document.getElementById('btn-pay').disabled`));
    await p.waitFor(`(document.querySelector('.wizard-step.active')||{}).id==='wizard-step-2'`, 10000);
    check(S, 'one Razorpay order for three taps', (await get('/__fake/state')).orders - before === 1, (await get('/__fake/state')).orders - before);
    await p.close();
  }

  // G5. Razorpay says "order already paid" inside its window: the window closes, step 2. Back to the page (reload) and
  // the button again: step 2, never step 1's Pay button
  {
    const S = 'G5 order already paid + back'; const p = await newPage(1366, 768);
    await p.go('/'); await fillStep1(p, 'alreadypaid.qa@skyline.in', '9876500058');
    await pay(p, 'alreadypaid');
    check(S, '"order already paid" error -> step 2', await p.waitFor(`(document.querySelector('.wizard-step.active')||{}).id==='wizard-step-2'`, 10000), await step(p));
    await p.ev(`document.getElementById('modal-close-btn').click()`); await sleep(300);
    await p.ev(`document.querySelector('.js-open-modal').click()`);
    check(S, 'closed and opened again: step 2', await p.waitFor(`(document.querySelector('.wizard-step.active')||{}).id==='wizard-step-2'`, 6000), await step(p));
    await p.go('/'); await p.ev(`document.querySelector('.js-open-modal').click()`);
    check(S, 'back on the page (reload), the button: step 2, never step 1', await p.waitFor(`(document.querySelector('.wizard-step.active')||{}).id==='wizard-step-2'`, 8000), await step(p));
    await p.close();
  }

  // H. The time is taken between paying and booking
  {
    const S = 'H slot taken after paying'; const p = await newPage(1366, 768);
    await p.go('/'); await fillStep1(p, 'taken.qa@skyline.in', '9876500009'); await pay(p, 'ok');
    await p.waitFor(`(document.querySelector('.wizard-step.active')||{}).id==='wizard-step-2'`, 10000);
    await get('/__fake/takeNext');
    await bookFirst(p);
    check(S, '"That time was just taken" and still on step 2', await p.waitFor(`/just taken/i.test(document.getElementById('wizard-step-2').innerText)`, 8000) && (await step(p)) === 'wizard-step-2');
    await p.shot('H1-taken');
    await bookFirst(p);
    check(S, 'another time books with the same payment', await p.waitFor(`(document.querySelector('.wizard-step.active')||{}).id==='wizard-step-3'`, 10000));
    await p.close();
  }

  // I. Someone with an upcoming call is stopped before paying
  {
    const S = 'I already booked, before paying'; const p = await newPage(390, 844);
    await get('/__fake/upcoming?email=booked.qa@skyline.in');
    const before = (await get('/__fake/state')).orders;
    await p.go('/'); await fillStep1(p, 'booked.qa@skyline.in', '9876500010'); await pay(p, 'ok');
    check(S, '"You already have a call booked", no Razorpay order', await p.waitFor(`/You already have a call booked/.test(document.getElementById('wizard-step-1').innerText)`, 8000) && (await step(p)) === 'wizard-step-1' && (await get('/__fake/state')).orders === before);
    await p.shot('I1-already-booked');
    await p.close();
  }

  // J. Reschedule from the thank-you page: 2 moves, then the limit
  {
    const S = 'J reschedule limit'; const p = A;
    let uid = p.ids.uid; const md = { paid: 'yes', lead_event_id: p.ids.id };
    for (let n = 1; n <= 3; n++) {
      await p.ev(`document.getElementById('ty-resched-link').click()`);
      await p.waitFor(`!!document.querySelector('#rs-picker .week-day.available')`, 8000);
      if (n === 1) check(S, 'Fee flow 17 point 1: the same 7-day picker as step 2 (no month calendar)', await p.ev(`document.querySelectorAll('#rs-picker .week-day').length===7 && !document.querySelector('#rs-picker .cal-day-cell, #rs-prev')`));
      await p.ev(`(function(){const d=[...document.querySelectorAll('#rs-picker .week-day.available')];d[Math.min(${n},d.length-1)].click()})()`);
      await p.waitFor(`!!document.querySelector('#rs-picker .time-slot-btn')`, 8000);
      await p.ev(`document.querySelector('#rs-picker .time-slot-btn').click()`);
      await p.ev(`document.getElementById('rs-confirm').click()`);
      if (n < 3) {
        const moved = await p.waitFor(`!!document.querySelector('.rs-done')`, 8000);
        check(S, `move ${n} goes through`, moved, await p.ev(`document.getElementById('rs-picker').innerText`));
        const st = await get('/__fake/state'); const nb = st.bookings[st.bookings.length - 1];
        await calHook({ triggerEvent: 'BOOKING_RESCHEDULED', payload: { uid: nb.uid, rescheduleUid: uid, eventTypeId: 7785231, startTime: nb.start, endTime: nb.start, organizer: { email: 'host@sahajta.com', name: 'Shubhang' }, attendees: [{ name: 'Asha Rao', email: p.ids.email, timeZone: 'Asia/Kolkata' }], metadata: md, responses: {} } });
        uid = nb.uid;
        await p.ev(`document.getElementById('rs-done-close').click()`); await sleep(400);
      } else {
        check(S, 'move 3 refused: "already moved this call 2 times", no Cal.com fallback link', await p.waitFor(`/already moved this call 2 times/.test(document.getElementById('rs-picker').innerText) && !document.querySelector('#rs-picker .rs-fallback')`, 8000), await p.ev(`document.getElementById('rs-picker').innerText`));
        await p.shot('J1-limit');
      }
    }
    check(S, 'no page errors', !p.errors.length, p.errors);
    await p.close();
  }

  // K. Facebook / Instagram in-app browser: Razorpay's redirect mode
  {
    const S = 'K Facebook in-app browser'; const p = await newPage(390, 844, 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148 [FBAN/FBIOS;FBAV/450.0]');
    await p.go('/'); await fillStep1(p, 'fb.qa@skyline.in', '9876500011'); await pay(p, 'silent'); await sleep(1500);
    const o = await p.ev(`({redirect:!!__rzpOpts.redirect, cb:__rzpOpts.callback_url})`);
    check(S, 'checkout opens in redirect mode with our callback', o.redirect && /\/api\/pay\/callback$/.test(o.cb), o);
    await p.close();
  }

  // L. Unpaid follow-up: step 1, no payment -> 4 emails; M. a booking straight on Cal.com without paying -> alert
  {
    const S = 'L unpaid follow-up'; const p = await newPage(1366, 768);
    await p.go('/'); await fillStep1(p, 'unpaid.qa@skyline.in', '9876500012'); await pay(p, 'cancel'); await sleep(1500);
    await p.close();
    await get('/__fake/tick');
    const mail = (await get('/__fake/state')).mail.filter(m => /unpaid\.qa/.test(m.to)).map(m => m.subject);
    check(S, '4 emails: "One step left: book your call" then 3 "Re:" replies', mail.length === 4 && mail[0] === 'One step left: book your call' && mail.slice(1).every(s => s === 'Re: One step left: book your call'), mail);

    const S2 = 'M unpaid booking via the public Cal.com page';
    const r = await calHook({ triggerEvent: 'BOOKING_CREATED', payload: { uid: 'bk-public-1', eventTypeId: 7785231, startTime: new Date(Date.now() + 2 * 86400000).toISOString(), endTime: new Date(Date.now() + 2 * 86400000 + 2700000).toISOString(), organizer: { email: 'host@sahajta.com', name: 'Shubhang' }, attendees: [{ name: 'Sneaky', email: 'sneaky.qa@skyline.in', timeZone: 'Asia/Kolkata' }], metadata: {}, responses: {} } });
    await sleep(1500);
    const alert = (await get('/__fake/state')).mail.find(m => m.subject === 'A call was booked without paying');
    check(S2, 'alert "A call was booked without paying"', r.status === 200 && !!alert, (await get('/__fake/state')).mail.map(m => m.subject));
  }

  // N. Fee flow 05 (Shubhang, 6 Dec): points 2, 4, 5, 6, 7, 8, 11, 12
  {
    const S = 'N1 step 2 return + reload on step 3 + thank-you form';
    const p = await newPage(1366, 768);
    await p.go('/'); await fillStep1(p, 'n1.qa@skyline.in', '9876500061');
    await pay(p, 'ok');
    await p.waitFor(`(document.querySelector('.wizard-step.active')||{}).id==='wizard-step-2'`, 10000);
    await p.waitFor(`!!document.getElementById('btn-confirm-final-slot')`, 10000);
    // point 6: a return to the tab on step 2 redraws nothing (a marked node stays) and never turns Book back on mid-booking
    await p.ev(`document.querySelector('#cal-embed-container .week-picker').dataset.qa='kept'; document.getElementById('modal-body') && (document.getElementById('modal-body').scrollTop=40); true`);
    await p.ev(`window.dispatchEvent(new Event('focus')); document.dispatchEvent(new Event('visibilitychange')); true`);
    await sleep(3000);
    check(S, 'point 6: a return to the tab on step 2 redraws nothing', await p.ev(`(document.querySelector('#cal-embed-container .week-picker')||{dataset:{}}).dataset.qa==='kept'`));
    await bookFirst(p);
    await p.waitFor(`(document.querySelector('.wizard-step.active')||{}).id==='wizard-step-3'`, 10000);
    // point 7: a reload on step 3 -> /thank-you with the slot and the form open
    await p.send('Page.reload', {}); await sleep(3500);
    check(S, 'point 7: reload on step 3 -> /thank-you, the box at the top with the form open', await p.waitFor(`location.pathname==='/thank-you' && !document.getElementById('ty-final').hidden && !document.getElementById('ty-final-form').hidden && !!document.getElementById('td-company')`, 10000), await p.ev('location.href'));
    // point 8: two failures keep the form and the answers, with a message (and a 10 s timeout)
    await p.ev(`(function(){window.__realFetch=window.fetch;window.__cdCalls=0;window.fetch=function(u,o){if(String(u).indexOf('/api/company-details')>=0){window.__cdCalls++; if(window.__cdCalls===1) return new Promise(function(r,j){ if(o&&o.signal) o.signal.addEventListener('abort',function(){j(new Error('aborted'))}); }); return Promise.resolve(new Response('{}',{status:503}));} return window.__realFetch(u,o);};})(); true`);
    await screen1(p, 'N1 Homes'); await screen2(p);
    check(S, 'point 8: a hung save gives up after 10 s ("Saving…" never hangs)', await p.waitFor(`document.querySelector('.td-submit').textContent==='Finish booking' && !document.querySelector('.td-error').hidden`, 13000), await p.ev(`document.querySelector('.td-submit').textContent`));
    await p.ev(`document.querySelector('.td-submit').click()`);
    check(S, 'point 8: second failure: the form and the answers stay, with a message', await p.waitFor(`!!document.getElementById('td-company') && document.getElementById('td-company').value==='N1 Homes' && /We’ve sent your answers to our team/.test(document.querySelector('.td-error').textContent)`, 5000), await p.ev(`(document.querySelector('.td-error')||{}).textContent`));
    await p.ev(`window.fetch=window.__realFetch; document.querySelector('.td-submit').click(); true`);
    check(S, 'third try saves: "✓ Details received."', await p.waitFor(`!document.getElementById('ty-final-done').hidden`, 8000));
    // point 12: it stays after a reload
    await p.send('Page.reload', {}); await sleep(3000);
    check(S, 'point 12: "✓ Details received." stays after a reload', await p.waitFor(`!document.getElementById('ty-final').hidden && !document.getElementById('ty-final-done').hidden && document.getElementById('ty-final-ask').hidden`, 6000));
    check(S, 'no page errors', !p.errors.length, p.errors);
    await p.close();
  }
  {
    const S = 'N2 tab closed on step 3';
    const p = await newPage(390, 844);
    await p.go('/'); await fillStep1(p, 'n2.qa@skyline.in', '9876500062');
    await pay(p, 'ok');
    await p.waitFor(`(document.querySelector('.wizard-step.active')||{}).id==='wizard-step-2'`, 10000);
    await bookFirst(p);
    await p.waitFor(`(document.querySelector('.wizard-step.active')||{}).id==='wizard-step-3'`, 10000);
    const p2 = await newPage(390, 844, null, p); // same browser (localStorage), a new tab (empty sessionStorage)
    await bsend('Target.closeTarget', { targetId: p.targetId });
    await p2.go('/'); await sleep(2500);
    check(S, 'point 7: the site again in a new tab -> /thank-you with the slot, the box and the form', await p2.waitFor(`location.pathname==='/thank-you' && !document.getElementById('ty-final').hidden && !!document.getElementById('td-company') && !document.getElementById('ty-card-time').hidden && !document.getElementById('ty-resched').hidden`, 10000), await p2.ev('location.href'));
    await p2.close();
  }
  {
    const S = 'N3 reply lost, another time picked';
    const p = await newPage(1366, 768);
    await p.go('/'); await fillStep1(p, 'n3.qa@skyline.in', '9876500063');
    await pay(p, 'ok');
    await p.waitFor(`(document.querySelector('.wizard-step.active')||{}).id==='wizard-step-2'`, 10000);
    // the first booking goes through on the server, but its reply never reaches the page
    await p.ev(`(function(){window.__realFetch=window.fetch;var lost=true;window.fetch=function(u,o){if(lost&&String(u).indexOf('/api/submit-lead')>=0){lost=false;return window.__realFetch(u,o).then(function(){throw new TypeError('Failed to fetch')});}return window.__realFetch(u,o);};})(); true`);
    await bookFirst(p);
    await p.waitFor(`!!document.querySelector('.cal-error')`, 10000);
    const firstSlot = (await get('/__fake/state')).bookings.slice(-1)[0];
    await p.waitFor(`document.querySelectorAll('.js-time-slot').length>1`, 8000);
    await p.ev(`document.querySelectorAll('.js-time-slot')[1].click(); true`); await sleep(400);
    await bookFirst(p);
    check(S, 'point 11: "already booked" for its own booking -> step 3 opens', await p.waitFor(`(document.querySelector('.wizard-step.active')||{}).id==='wizard-step-3'`, 10000), await step(p));
    const istTime = new Date(firstSlot.start).toLocaleTimeString('en-US', { timeZone: 'Asia/Kolkata', hour: 'numeric', minute: '2-digit' }).toLowerCase();
    await screen1(p, 'N3 Homes'); await screen2(p);
    check(S, 'point 11: the last screen says that booking\'s time', await p.waitFor(`/^[A-Z][a-z][a-z], [0-9]+ [A-Z][a-z][a-z] at ${istTime} IST$/.test((document.querySelector('.sf-win-when')||{}).textContent)`, 5000), [istTime, await p.ev(`(document.querySelector('.sf-win-when')||{}).textContent`)]);
    check(S, 'no second booking', (await get('/__fake/state')).bookings.filter(b => b.email === 'n3.qa@skyline.in').length === 1, firstSlot);
    await p.close();
  }
  {
    const S = 'N4 links and messages';
    const p = await newPage(390, 844);
    await p.go('/?p=' + 'Z'.repeat(22)); await sleep(1500);
    check(S, 'point 4: an old /?p= link says why in one line', await p.waitFor(`!!document.querySelector('.link-notice') && /This link has expired or isn’t valid\./.test(document.querySelector('.link-notice').textContent)`, 6000));
    await p.go('/thank-you?d=' + 'Z'.repeat(22)); await sleep(1500);
    check(S, 'point 4: an old /thank-you?d= link says why in one line', await p.waitFor(`!document.getElementById('ty-final').hidden && /This link has expired or isn’t valid\./.test((document.getElementById('ty-final-note')||{}).textContent||'')`, 6000));
    // point 5: a domain that can't take mail and no suggestion: "Use it anyway"
    await p.go('/');
    await p.ev(`(function(){var rf=window.fetch;window.fetch=function(u,o){if(String(u).indexOf('/api/check-email')>=0)return Promise.resolve(new Response(JSON.stringify({ok:false,suggestion:''}),{status:200,headers:{'Content-Type':'application/json'}}));return rf(u,o);};})(); true`);
    await fillStep1(p, 'someone@nomail-qa.example', '9876500064');
    await p.ev(`window.__qaMode='cancel'; document.getElementById('btn-pay').click(); true`); await sleep(1500);
    check(S, 'point 5: no suggestion -> "Use it anyway"', await p.waitFor(`[...document.querySelectorAll('#email-hint .email-hint-btn')].some(b=>b.textContent==='Use it anyway')`, 5000));
    await p.ev(`[...document.querySelectorAll('#email-hint .email-hint-btn')].find(b=>b.textContent==='Use it anyway').click(); true`);
    check(S, '"Use it anyway" goes on to pay', await p.waitFor(`!!window.__rzpOpts`, 8000));
    await p.close();
    // point 2: the next 7 days full -> the message and a WhatsApp button
    await get('/__fake/notimes?on=1');
    const q = await newPage(390, 844);
    await q.go('/'); await fillStep1(q, 'n5.qa@skyline.in', '9876500065');
    await pay(q, 'ok');
    check(S, 'point 2: no times in 7 days -> the message and a WhatsApp button', await q.waitFor(`/No open times in the next 7 days/.test(document.getElementById('cal-embed-container').innerText) && ((document.querySelector('#cal-embed-container .cal-wa')||{}).href||'').indexOf('https://wa.me/')===0`, 10000), await q.ev(`document.getElementById('cal-embed-container').innerText`));
    await get('/__fake/notimes?on=0');
    await q.close();
  }

  // O. Fee flow 05 (Shubhang, 6 Dec): the host cancels a paid booking -> they book again free, never pay again
  {
    const S = 'O host cancels a paid booking';
    const p = await newPage(390, 844);
    await p.go('/'); await fillStep1(p, 'o1.qa@skyline.in', '9876500071');
    await pay(p, 'ok');
    await p.waitFor(`(document.querySelector('.wizard-step.active')||{}).id==='wizard-step-2'`, 10000);
    await bookFirst(p);
    await p.waitFor(`(document.querySelector('.wizard-step.active')||{}).id==='wizard-step-3'`, 10000);
    const bk = (await get('/__fake/state')).bookings.filter(b => b.email === 'o1.qa@skyline.in').slice(-1)[0];
    const cancelBody = (b) => ({ triggerEvent: 'BOOKING_CANCELLED', payload: { uid: b.uid, eventTypeId: 7785231, startTime: b.start, cancelledBy: 'host@sahajta.com', organizer: { email: 'host@sahajta.com' }, attendees: [{ name: b.name, email: b.email, timeZone: 'Asia/Kolkata' }], metadata: b.metadata } });
    // (a) Cal.com hasn't said who cancelled yet
    await get('/__fake/caldown?on=1&uid=' + bk.uid);
    await calHook(cancelBody(bk)); await sleep(1500);
    const orders = (await get('/__fake/state')).orders;
    await p.go('/'); await sleep(2500);
    check(S, '(a) back while it is being checked: the message, never Pay', await p.waitFor(`document.getElementById('intake-modal').classList.contains('active') && /you won’t pay again/.test(document.getElementById('pay-error').textContent)`, 8000), await p.ev(`document.getElementById('pay-error').textContent`));
    await p.ev(`document.getElementById('btn-pay').click(); true`); await sleep(2000);
    check(S, '(a) no payment started', (await get('/__fake/state')).orders === orders, (await get('/__fake/state')).orders - orders);
    // Cal.com answers: the host -> the open page moves on to "pick a time" by itself, free
    await get('/__fake/caldown?on=0&uid=' + bk.uid);
    await get('/__fake/calwho?cancelled=host@sahajta.com&uid=' + bk.uid);
    await get('/__fake/tick');
    check(S, '(a) once Cal.com says the host: "pick a time", no charge', await p.waitFor(`(document.querySelector('.wizard-step.active')||{}).id==='wizard-step-2'`, 26000) && (await get('/__fake/state')).orders === orders, await step(p));
    await p.close();

    // (b) Cal.com names nobody: free re-book, and Shubhang is told
    const q = await newPage(390, 844);
    await q.go('/'); await fillStep1(q, 'o2.qa@skyline.in', '9876500072');
    await pay(q, 'ok');
    await q.waitFor(`(document.querySelector('.wizard-step.active')||{}).id==='wizard-step-2'`, 10000);
    await bookFirst(q);
    await q.waitFor(`(document.querySelector('.wizard-step.active')||{}).id==='wizard-step-3'`, 10000);
    const bk2 = (await get('/__fake/state')).bookings.filter(b => b.email === 'o2.qa@skyline.in').slice(-1)[0];
    await get('/__fake/calwho?cancelled=&uid=' + bk2.uid);
    await calHook(cancelBody(bk2)); await sleep(1500);
    const orders2 = (await get('/__fake/state')).orders;
    await q.go('/'); await sleep(2500);
    await q.ev(`document.querySelector('.js-open-modal').click(); true`); await sleep(1500);
    check(S, '(b) no canceller named: back to "pick a time", never Pay', await q.waitFor(`(document.querySelector('.wizard-step.active')||{}).id==='wizard-step-2'`, 8000) && (await get('/__fake/state')).orders === orders2, await step(q));
    check(S, '(b) Shubhang is told it can’t be told', (await get('/__fake/state')).mail.some(m => m.subject === 'Who cancelled a paid call can’t be told'), (await get('/__fake/state')).mail.map(m => m.subject).slice(-5));
    check(S, 'no page errors', !p.errors.length && !q.errors.length, p.errors.concat(q.errors));
    await q.close();
  }

  // P. Fee flow 07 (Shubhang, 6 Dec): pay, close the tab, the Razorpay webhook never comes, NUDGES_ENABLED off (and once
  // with a "possible bot" visit): the payment is still counted, Purchase and "Pick your time" go, and Shubhang is told
  {
    const S = 'P paid, tab closed, no webhook';
    await get('/__fake/nudges?on=0');
    const journeys = [['p1.qa@skyline.in', '9876500081', false], ['p2.qa@skyline.in', '9876500082', true]];
    for (const [email, phone, fast] of journeys) {
      const p = await newPage(390, 844);
      await p.go('/');
      if (fast) {
        // a "possible bot": the form sent in under 3 seconds (no unpaid follow-up for it)
        await p.ev(`document.querySelector('.js-open-modal').click()`); await sleep(500);
        await p.ev(`(function(){const s=(id,v)=>{const e=document.getElementById(id);e.value=v;e.dispatchEvent(new Event('input',{bubbles:true}))};s('field-name','Pat Bot');s('field-email',${JSON.stringify(email)});s('field-whatsapp',${JSON.stringify(phone)});document.getElementById('field-consent').click();})()`);
      } else {
        await fillStep1(p, email, phone, 'Pat Paid');
      }
      await pay(p, 'silent'); // paid in Razorpay; the page never hears back
      await p.waitFor(`!!window.__lastPay`, 8000);
      await p.close(); // the tab is closed: no status check, no verify
      const who = fast ? 'possible bot' : 'normal visit';
      const before = await get('/__fake/state');
      const purchases = (st) => st.meta.filter(m => m.name === 'Purchase').length;
      const told = (st) => st.mail.filter(m => m.subject === 'A payment was found by the 15-minute check').length;
      const pickMail = (st) => st.mail.filter(m => String(m.to).includes(email) && /pick a time/i.test(m.subject)).length;
      await get('/__fake/tick'); // the 15-minute check (and what it queues) runs
      const st = await get('/__fake/state');
      check(S, `${who}: the payment is counted and Purchase sent once`, purchases(st) === purchases(before) + 1, [purchases(before), purchases(st)]);
      check(S, `${who}: the "Pick your time" email went`, pickMail(st) === 1, st.mail.filter(m => String(m.to).includes(email)).map(m => m.subject));
      check(S, `${who}: Shubhang is told`, told(st) === told(before) + 1, st.mail.map(m => m.subject).slice(-6));
    }
    await get('/__fake/nudges?on=1');
  }

  // Q. Fee flow 12 (Shubhang, 6 Dec): 21 step-1 forms from one address in 10 minutes (an office or college on one
  // connection): the 21st person is still saved (and goes to Odoo); only their unpaid emails are skipped; Shubhang is told
  {
    const S = 'Q 21 forms from one address';
    await get('/__fake/leadlimit?on=1');
    for (let i = 0; i < 20; i++) {
      await fetch(BASE + '/api/lead', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({
        lead_event_id: crypto.randomUUID(), name: 'Office Person ' + i, email: `office${i}.qa@skyline.in`, whatsapp_number: '98765' + String(10000 + i), form_ms: 9000, hp_note: '' }) });
    }
    const p = await newPage(390, 844);
    await p.go('/'); await fillStep1(p, 'office21.qa@skyline.in', '9876500091', 'Office Twentyone');
    await pay(p, 'cancel'); await sleep(2500);
    const id = await p.ev(`localStorage.getItem('sv_lead_event_id') && JSON.parse(localStorage.getItem('sv_lead_event_id')).v`);
    const rec = await get('/__fake/lead?id=' + encodeURIComponent(id || ''));
    check(S, 'the 21st person is still saved as a lead', !!(rec.lead && rec.lead.lead && rec.lead.lead.email === 'office21.qa@skyline.in' && rec.lead.ipLimited), rec.lead && { ipLimited: rec.lead.ipLimited });
    check(S, 'the page carried on to payment as normal (nothing refused)', await p.ev(`!!window.__rzpOpts`));
    await get('/__fake/tick');
    const st = await get('/__fake/state');
    check(S, 'no unpaid emails for the 21st', !st.mail.some(m => String(m.to).includes('office21.qa@skyline.in')), st.mail.filter(m => String(m.to).includes('office21')).map(m => m.subject));
    const al = st.mail.find(m => m.subject === 'Many step-1 forms from one place');
    check(S, 'Shubhang is told', !!al, st.mail.map(m => m.subject).slice(-5));
    check(S, 'no page errors', !p.errors.length, p.errors);
    await get('/__fake/leadlimit?on=0');
    await p.close();
  }

  // R. Fee flow 17 (Shubhang, 4 Dec): the browser's Back from step 2 and from step 3, then back to the site
  {
    const S = 'R Back from step 2 and step 3';
    const p = await newPage(390, 844);
    await p.go('/'); await fillStep1(p, 'back.qa@skyline.in', '9876500095');
    await pay(p, 'ok');
    await p.waitFor(`(document.querySelector('.wizard-step.active')||{}).id==='wizard-step-2'`, 10000);
    const orders = (await get('/__fake/state')).orders;
    await p.ev(`history.back(); true`); await sleep(1500);
    await p.ev(`history.forward(); true`); await sleep(2500);
    await p.ev(`document.querySelector('.js-open-modal').click(); true`); await sleep(1200);
    check(S, 'Back from step 2, then back on the site: step 2 again, never Pay', await p.waitFor(`(document.querySelector('.wizard-step.active')||{}).id==='wizard-step-2'`, 8000) && (await get('/__fake/state')).orders === orders, await step(p));
    await bookFirst(p);
    await p.waitFor(`(document.querySelector('.wizard-step.active')||{}).id==='wizard-step-3'`, 10000);
    await p.ev(`history.back(); true`); await sleep(1500);
    await p.ev(`history.forward(); true`); await sleep(2500);
    await p.ev(`(document.querySelector('.js-open-modal')||{click(){}}).click(); true`); await sleep(1500);
    check(S, 'Back from step 3, then back on the site: the thank-you page with the details form (one home after booking)', await p.waitFor(`location.pathname==='/thank-you' && !document.getElementById('ty-final').hidden`, 10000), await p.ev('location.href'));
    check(S, 'one booking, no second payment', (await get('/__fake/state')).bookings.filter(b => b.email === 'back.qa@skyline.in').length === 1 && (await get('/__fake/state')).orders === orders);
    check(S, 'no page errors', !p.errors.length, p.errors);
    await p.close();
  }

  // S. Step 3 half filled, then finished on WhatsApp: one answer in the pop-up, the page is closed, the inbox sends the rest
  {
    const S = 'S half filled, then WhatsApp';
    const p = await newPage(390, 844);
    const email = 'half.qa@skyline.in';
    const inbox = async () => (await get('/__fake/state')).inbox.filter(m => m.email === email);
    await p.go('/'); await fillStep1(p, email, '9876500096');
    await pay(p, 'ok');
    await p.waitFor(`(document.querySelector('.wizard-step.active')||{}).id==='wizard-step-2'`, 10000);
    await bookFirst(p);
    await p.waitFor(`(document.querySelector('.wizard-step.active')||{}).id==='wizard-step-3'`, 10000);
    await p.ev(`document.querySelector('.choice-chip[data-group="business"][data-value="Broker"]').click(); true`);
    await sleep(1200);
    const one = await inbox();
    check(S, 'one tap: that answer is at the inbox, signed, with the booking', one.length === 1 && one[0].signed && /^bk-qa-/.test(one[0].booking_uid) && one[0].phone === '+919876500096' && JSON.stringify(one[0].answers) === '{"business":"Broker"}', one);
    check(S, 'the quiet save shows nothing; the line under the bar counts the answer', await p.ev(`document.querySelector('.sf-line').textContent==='1 of 4 answers done. 3 to go' && document.querySelector('.td-error').hidden`) && (await step(p)) === 'wizard-step-3', await p.ev(`document.querySelector('.sf-line').textContent`));
    // typed but the box never left: saved when the page goes away
    await p.ev(`document.getElementById('td-city').focus(); true`);
    await p.send('Input.insertText', { text: 'Pune' });
    await p.go('/thank-you');
    const two = await inbox();
    check(S, 'a half-typed page that closes: saved too', two.length === 2 && two[1].answers.city === 'Pune' && two[1].answers.business === 'Broker', two);
    // the thank-you page's form: what was typed in the pop-up is there
    await p.waitFor(`!document.getElementById('ty-final').hidden`, 8000);
    await p.ev(`document.getElementById('ty-final-form').hidden && document.getElementById('ty-final-btn').click(); true`);
    await p.waitFor(`!!document.getElementById('td-company')`, 4000);
    check(S, 'the thank-you page\'s form has what was typed in the pop-up', await p.ev(`document.getElementById('td-city').value==='Pune' && document.querySelector('.choice-chip[data-value="Broker"]').getAttribute('aria-pressed')==='true'`));
    await p.ev(`document.getElementById('td-leads').focus(); true`);
    await p.send('Input.insertText', { text: '1,200' });
    await p.ev(`document.getElementById('td-company').focus(); true`);
    await sleep(1200);
    const three = await inbox();
    check(S, 'the thank-you page\'s form: saved after leaving a box, the earlier answers stay', three.length === 3 && JSON.stringify(three[2].answers) === JSON.stringify({ business: 'Broker', city: 'Pune', state: 'Maharashtra', leads: '1200' }), three);
    await p.shot('S1-half-filled');
    check(S, 'no page errors', !p.errors.length, p.errors);
    await p.close();
    const st = await get('/__fake/state');
    const bk = st.bookings.find(b => b.email === email);
    const company = (s) => s.meta.filter(m => m.name === 'CompanyFormDone' && m.id === bk.metadata.lead_event_id + '-company').length;
    check(S, 'step 3 is not finished yet', company(st) === 0);
    const wa = { booking_uid: bk.uid, email, phone: '+919876500096', answers: { company: 'Half Homes', crm: 'Zoho' }, missing: [], complete: true };
    const r1 = await waHook(wa); const r2 = await waHook(wa);
    await sleep(800);
    await get('/__fake/tick');
    const st2 = await get('/__fake/state');
    check(S, 'WhatsApp sends the rest (twice): step 3 is done, CompanyFormDone once', r1.matched && r2.matched && company(st2) === 1, [r1, r2, company(st2)]);
    check(S, 'no "Complete your details" email after that', !st2.mail.some(m => String(m.to).includes(email) && /One small step|details are still missing/.test(m.subject)), st2.mail.filter(m => String(m.to).includes(email)).map(m => m.subject));
  }

  // Y. The new form (28 Dec) in the pop-up, a small phone in Instagram's browser: errors, "Other", GSTIN, back and forth, the last screen
  {
    const S = 'Y new form, pop-up, Instagram 360x740';
    const p = await newPage(360, 740, INSTAGRAM);
    const email = 'newform.qa@skyline.in';
    const noSideways = `document.querySelector('.modal-body').scrollWidth<=document.querySelector('.modal-body').clientWidth && document.documentElement.scrollWidth<=innerWidth`;
    const barAt = () => p.ev(`+(/translateX\\((-?[0-9.]+)%/.exec(document.querySelector('.sf-fill').style.transform)||[])[1]+100`);
    await p.go('/'); await fillStep1(p, email, '9876500097', 'Dr Amit Shah');
    await pay(p, 'ok');
    await p.waitFor(`(document.querySelector('.wizard-step.active')||{}).id==='wizard-step-2'`, 10000);
    await bookFirst(p);
    await p.waitFor(onScreen(1), 10000); await sleep(1200);
    check(S, 'the bar starts half full', (await barAt()) === 50, await barAt());
    await p.shot('T1-screen1-360');
    check(S, 'screen 1: no sideways scroll, every tap target at least 44 px high', await p.ev(noSideways) && await p.ev(`[...document.querySelectorAll('.sf-screen[data-screen="1"] button, .sf-screen[data-screen="1"] input')].filter(e=>e.offsetParent).every(e=>e.getBoundingClientRect().height>=44)`), await p.ev(`[...document.querySelectorAll('.sf-screen[data-screen="1"] button, .sf-screen[data-screen="1"] input')].filter(e=>e.offsetParent).map(e=>[e.id||e.textContent,e.getBoundingClientRect().height])`));
    // Next with nothing filled: the errors, the first box in focus and in sight
    await p.ev(`document.querySelector('.td-next').click(); true`); await sleep(900);
    check(S, 'nothing filled: 4 errors (the State box waits for the city), the first box has the focus and is in sight', await p.ev(`(function(){const e=[...document.querySelectorAll('.sf .has-error')].filter(x=>x.offsetParent);const r=document.getElementById('td-company').getBoundingClientRect();return e.length===4&&document.querySelector('.td-state-group').hidden&&document.activeElement.id==='td-company'&&r.top>0&&r.bottom<innerHeight&&document.getElementById('td-company').getAttribute('aria-describedby')==='td-company-err'})()`), await p.ev(`[document.querySelectorAll('.sf .has-error').length, document.activeElement.id]`));
    await p.shot('T2-errors1-360');
    // Other opens a box in focus, and the box must be filled
    await p.ev(`(function(){${SET}s('company','Skyline Homes');t('business','Other');})()`); await sleep(300);
    check(S, '"Other" opens a box and puts the cursor in it', await p.ev(`document.activeElement.id==='td-business-other'`));
    await p.ev(`(function(){${SET}s('city','Delhi NCR');s('leads','1,250');document.querySelector('.sf-add-gstin').click();s('gstin','29abc');})()`); await sleep(300);
    check(S, 'leads: the comma goes; a city we don’t know shows the State box; the GSTIN box is open', await p.ev(`document.getElementById('td-leads').value==='1250' && !document.querySelector('.td-state-group').hidden && document.activeElement.id==='td-gstin' && document.getElementById('td-gstin').value==='29ABC'`));
    await p.ev(`document.querySelector('.td-next').click(); true`); await sleep(900);
    check(S, 'an empty "Other", no state and a wrong GSTIN stop "Next"', await p.ev(`${onScreen(1)} && [...document.querySelectorAll('.sf .has-error')].map(e=>(e.querySelector('input,select')||{}).id).join()==='td-business-other,td-state,td-gstin' && document.activeElement.id==='td-business-other'`), await p.ev(`[...document.querySelectorAll('.sf .has-error')].map(e=>(e.querySelector('input,select')||{}).id)`));
    await p.shot('T3-errors1b-360');
    await p.ev(`(function(){${SET}s('business-other','Channel partner');const st=document.getElementById('td-state');st.value='Haryana';st.dispatchEvent(new Event('input',{bubbles:true}));s('gstin','');})()`); await sleep(300);
    check(S, 'errors go as they are put right; "All 4 done. Tap Next"', await p.ev(`!document.querySelector('.sf .has-error') && document.querySelector('.sf-line').textContent==='All 4 done. Tap Next'`), await p.ev(`document.querySelector('.sf-line').textContent`));
    check(S, 'the bar moved with every answer', (await barAt()) === 76, await barAt());
    await p.ev(`document.querySelector('.td-next').click(); true`); await sleep(900);
    check(S, 'screen 2: its heading has the focus, 3 ticks, no sideways scroll, all logos loaded', await p.ev(`${onScreen(2)} && document.activeElement.textContent==='Your leads' && document.querySelectorAll('.sf-steps .is-done').length===3 && document.querySelector('.sf-line').offsetHeight<40 && [...document.querySelectorAll('.sf-tiles img')].filter(i=>i.complete&&i.naturalWidth>0).length===10 && ${noSideways}`), await p.ev(`[document.activeElement.textContent, document.querySelectorAll('.sf-tiles img').length]`));
    await p.shot('T4-screen2-360');
    await p.ev(`document.querySelector('.td-submit').click(); true`); await sleep(900);
    check(S, 'nothing picked: 3 errors, nothing sent', await p.ev(`[...document.querySelectorAll('.sf .has-error')].filter(x=>x.offsetParent).length===3`));
    await p.shot('T5-errors2-360');
    await p.ev(`(function(){${SET}t('lead_sources','Other');s('lead_sources-other','Hoardings');t('lead_sources','99acres');t('lead_sources','Meta ads');t('lead_sources','Housing');t('lead_sources','Housing');t('crm','Zoho');t('crm','Other');s('crm-other','My CRM');})()`); await sleep(400);
    check(S, '"2 of 3 done. Just 1 to go"', await p.ev(`document.querySelector('.sf-line').textContent==='2 of 3 done. Just 1 to go'`), await p.ev(`document.querySelector('.sf-line').textContent`));
    // back and forth
    await p.ev(`document.querySelector('.td-back').click(); true`); await sleep(700);
    check(S, 'Back: screen 1 with everything typed', await p.ev(`${onScreen(1)} && document.activeElement.textContent==='Your company' && document.getElementById('td-company').value==='Skyline Homes' && document.getElementById('td-business-other').value==='Channel partner' && document.getElementById('td-state').value==='Haryana'`));
    await p.ev(`document.querySelector('.td-next').click(); true`); await sleep(700);
    check(S, 'and Next again: screen 2 with everything picked', await p.ev(`${onScreen(2)} && document.getElementById('td-crm-other').value==='My CRM' && [...document.querySelectorAll('.choice-chip[aria-pressed="true"]')].map(c=>c.dataset.value).join()==='Other,Meta ads,99acres,Other,Other'`), await p.ev(`[...document.querySelectorAll('.choice-chip[aria-pressed="true"]')].map(c=>c.dataset.value)`));
    await p.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'reduce' }] });
    check(S, 'reduced motion: nothing keeps moving', await p.ev(`document.getAnimations().filter(a=>a.playState==='running'&&document.querySelector('.sf').contains(a.effect.target)).length===0`));
    await p.send('Emulation.setEmulatedMedia', { features: [] });
    await p.ev(`(function(){${SET}t('first_call','1 hour to 1 day');})()`); await sleep(500);
    await p.shot('T6-screen2-filled-360');
    await p.ev(`document.querySelector('.td-submit').click(); true`);
    check(S, 'saved: "You are all set, Amit" with the time, "All 4 steps done"', await p.waitFor(`document.querySelector('.sf-win-title').textContent==='You are all set, Amit' && / at .* IST$/.test(document.querySelector('.sf-win-when').textContent) && document.querySelector('.sf-line').textContent==='All 4 steps done' && document.querySelectorAll('.sf-steps .is-done').length===4`, 5000));
    await sleep(700); await p.shot('T7-finish-360');
    check(S, 'then the thank-you page, step 3 done', await p.waitFor(`location.pathname==='/thank-you' && document.getElementById('ty-final').hidden && /You’re booked, Amit/.test(document.body.innerText)`, 6000), await p.ev(`location.href`));
    const st = await get('/__fake/state');
    const last = st.inbox.filter(m => m.email === email).at(-1).answers;
    check(S, 'the saved answers', JSON.stringify(last, Object.keys(last).sort()) === JSON.stringify({ business: 'Channel partner', city: 'Delhi NCR', company: 'Skyline Homes', crm: 'My CRM', first_call: '1 hour to 1 day', lead_sources: 'Meta ads, 99acres, Hoardings', leads: '1250', state: 'Haryana' }), last);
    check(S, 'CompanyFormDone once', st.meta.filter(m => m.name === 'CompanyFormDone' && m.id.startsWith(st.bookings.find(b => b.email === email).metadata.lead_event_id)).length === 1);
    check(S, 'no page errors', !p.errors.length, p.errors);
    await p.close();
  }

  // Z. The new form on the thank-you page (Instagram's browser): half filled on screen 2, a reload, then finished in the box
  {
    const S = 'Z new form, thank-you page, Instagram 360x740';
    const p = await newPage(360, 740, INSTAGRAM);
    await p.go('/'); await fillStep1(p, 'newform2.qa@skyline.in', '9876500098', 'Amit Shah');
    await pay(p, 'ok');
    await p.waitFor(`(document.querySelector('.wizard-step.active')||{}).id==='wizard-step-2'`, 10000);
    await bookFirst(p);
    await p.waitFor(onScreen(1), 10000);
    await p.send('Page.reload', {});
    await p.waitFor(`location.pathname==='/thank-you' && ${onScreen(1)}`, 10000); await sleep(1500);
    check(S, 'no sideways scroll; the line under the bar is one line', await p.ev(`document.documentElement.scrollWidth<=innerWidth && document.querySelector('.sf-line').offsetHeight<40`));
    await p.shot('U1-thankyou-screen1-360');
    await screen1(p, 'Phone Homes'); await sleep(500);
    await p.ev(`(function(){${SET}t('crm','Kylas');})()`); await sleep(500);
    await p.send('Page.reload', {});
    await p.waitFor(`location.pathname==='/thank-you' && !document.getElementById('ty-final').hidden`, 10000);
    await p.ev(`document.getElementById('ty-final-btn').click(); true`); await sleep(1500);
    check(S, 'half filled, then a reload: screen 2 again, with the answers of both screens', await p.ev(`${onScreen(2)} && document.getElementById('td-company').value==='Phone Homes' && document.getElementById('td-leads').value==='450' && document.querySelector('.choice-chip[data-value="Kylas"]').getAttribute('aria-pressed')==='true' && document.querySelector('.sf-line').textContent==='1 of 3 done. 2 to go'`), await p.ev(`(document.querySelector('.sf-line')||{}).textContent`));
    await p.shot('U2-thankyou-screen2-360');
    await p.ev(`(function(){${SET}t('lead_sources','Website');t('first_call','Over 1 day');document.querySelector('.td-submit').click();})()`);
    check(S, 'the last screen shows inside the box', await p.waitFor(`!document.getElementById('ty-final-ask').hidden && document.getElementById('ty-final-done').hidden && document.querySelector('.sf-win-title').textContent==='You are all set, Amit' && / at .* IST$/.test(document.querySelector('.sf-win-when').textContent)`, 4000), await p.ev(`document.querySelector('.sf-win-when').textContent`));
    await sleep(700); await p.shot('U3-thankyou-finish-360');
    check(S, 'then "✓ Details received."', await p.waitFor(`!document.getElementById('ty-final-done').hidden && document.getElementById('ty-final-ask').hidden`, 4000));
    check(S, 'no page errors', !p.errors.length, p.errors);
    await p.close();
  }

  // Z2. The save fails twice in the pop-up: on to the thank-you page with the answers kept, Shubhang gets them; and the old form's answers still save
  {
    const S = 'Z2 save fails twice in the pop-up; the old form';
    const p = await newPage(1366, 768);
    const email = 'newform3.qa@skyline.in';
    await p.go('/'); await fillStep1(p, email, '9876500099', 'Amit Shah');
    await pay(p, 'ok');
    await p.waitFor(`(document.querySelector('.wizard-step.active')||{}).id==='wizard-step-2'`, 10000);
    await bookFirst(p);
    await p.waitFor(onScreen(1), 10000); await sleep(1200);
    check(S, 'desktop: the cursor is in "Company name"', await p.ev(`document.activeElement.id==='td-company'`), await p.ev(`document.activeElement.id`));
    await p.shot('V1-screen1-desktop');
    await p.ev(`(function(){var rf=window.fetch;window.fetch=function(u,o){return String(u).indexOf('/api/company-details')>=0?Promise.resolve(new Response('{}',{status:503})):rf(u,o);};})(); true`);
    await screen1(p, 'Fail Homes'); await sleep(900);
    await p.shot('V2-screen2-desktop');
    await screen2(p); await sleep(600);
    check(S, 'first failure: the message, the form and the answers stay', await p.ev(`${onScreen(2)} && !document.querySelector('.td-error').hidden && document.querySelector('.td-error').textContent==='We couldn’t save this. Please try again.' && !document.querySelector('.td-submit').disabled && document.querySelector('.td-error').getBoundingClientRect().top>70 && document.querySelector('.td-submit').getBoundingClientRect().bottom<=innerHeight`));
    await p.shot('V3-save-failed-desktop');
    await p.ev(`document.querySelector('.td-submit').click(); true`);
    check(S, 'second failure: the thank-you page, its form has the answers', await p.waitFor(`location.pathname==='/thank-you' && !document.getElementById('ty-final').hidden`, 10000) && await p.ev(`document.getElementById('ty-final-btn').click(); ${onScreen(2)} && document.getElementById('td-company').value==='Fail Homes' && document.querySelector('.choice-chip[data-value="LeadRat"]').getAttribute('aria-pressed')==='true'`), await p.ev(`location.href`));
    await sleep(1200); await p.shot('V4-thankyou-desktop');
    const alert = (await get('/__fake/state')).mail.filter(m => m.subject === 'Step 3 could not be saved');
    check(S, 'Shubhang gets one alert', alert.length === 1, alert.length);
    const post = (body) => p.ev(`fetch('/api/company-details',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(Object.assign({details_code:JSON.parse(sessionStorage.getItem('sv_booked')).detailsCode},${JSON.stringify(body)}))}).then(r=>r.status)`);
    const old = { company: 'Old Homes', role: 'Owner', city: 'Pune', state: '', gstin: '', leads: '3,000+', problem: 'No-shows' };
    check(S, 'the old form\'s answers: refused when one is missing, else saved', (await post(Object.assign({}, old, { role: '' }))) === 400 && (await post(old)) === 200);
    await p.ev(`document.querySelector('.td-submit').click(); true`); await sleep(800);
    await p.shot('V5-thankyou-finish-desktop');
    check(S, 'and the new form saves after it', await p.waitFor(`!document.getElementById('ty-final-done').hidden`, 5000));
    check(S, 'no page errors', !p.errors.length, p.errors);
    await p.close();
  }

  // T. Instagram on Android: the page leaves for Razorpay at once and /api/lead never arrives: the lead is saved without
  // paying. The app is closed (sessionStorage gone, localStorage kept) and opened again: "Welcome back", tick, pay
  {
    const S = 'T Instagram, back after closing the app'; const email = 'closedapp.qa@skyline.in';
    const p = await newPage(390, 844, INSTAGRAM);
    await slowApi(p, { '/api/lead': null });
    await p.go('/'); await fillStep1(p, email, '9876500101', 'Meera Nair');
    const id = await (async () => { await pay(p, 'leave'); await p.waitFor(`location.pathname==='/__fake/state'`, 8000); return (String(await p.ev(`JSON.stringify(Object.assign({},localStorage))`)).match(/[0-9a-f]{8}-[0-9a-f-]{27}/) || [''])[0]; })();
    await sleep(500);
    const rec = await get('/__fake/lead?id=' + id);
    check(S, 'never paid, /api/lead never arrived: the lead is on the server, with the unpaid follow-up', rec.lead && rec.lead.lead.email === email && !!rec.unpaid, rec);
    const leads = async () => (await get('/__fake/state')).meta.filter(m => m.name === 'Lead' && m.id === id).length;
    check(S, 'one server Lead with the visit\'s ID', (await leads()) === 1);
    const kept = await p.ev(`JSON.stringify(Object.assign({},localStorage))`);
    check(S, 'nothing personal in localStorage', !/Meera|Nair|closedapp|98765/i.test(kept), kept);
    await p.ev(`sessionStorage.clear(); true`);
    await p.go('/');
    check(S, 'the pop-up does not open by itself', !(await p.ev(`document.getElementById('intake-modal').classList.contains('active')`)));
    const fields = `['field-name','field-email','field-whatsapp'].some(i=>document.getElementById(i).offsetParent!==null)`;
    await openForm(p);
    check(S, '"Welcome back, Meera. Your details are saved." with "Not you? Start again" and no boxes to fill', await p.ev(`/Welcome back, Meera\\. Your details are saved\\./.test(document.getElementById('wizard-step-1').innerText) && /Not you\\? Start again/.test(document.getElementById('wizard-step-1').innerText) && !${fields}`), await p.ev(`document.getElementById('wizard-step-1').innerText`));
    check(S, 'the page shows only the first name', !(await p.ev(`/Nair|closedapp|98765/i.test(document.documentElement.innerHTML)`)));
    check(S, 'Pay needs the tick', await p.ev(`document.getElementById('btn-pay').disabled`));
    await p.ev(`document.getElementById('field-consent').click(); true`);
    await p.shot('T1-welcome-back');
    const orders = (await get('/__fake/state')).orders;
    await pay(p, 'ok');
    check(S, 'paid -> step 2', await p.waitFor(`(document.querySelector('.wizard-step.active')||{}).id==='wizard-step-2'`, 10000), await step(p));
    const o = await p.ev(`({redirect:!!__rzpOpts.redirect,email:__rzpOpts.prefill.email,contact:__rzpOpts.prefill.contact})`);
    check(S, 'redirect mode, the saved email and number, the same order', o && o.redirect && o.email === email && /9876500101$/.test(o.contact) && (await get('/__fake/state')).orders === orders, o);
    const px = await pixel(p);
    check(S, 'Pixel: no FollowUpPayClick, no second Lead, InitiateCheckout and Purchase with the same IDs', !px.some(e => ['FollowUpPayClick', 'Lead'].includes(e.name)) && px.filter(e => e.name === 'InitiateCheckout').map(e => e.id).join() === id + '-checkout' && px.filter(e => e.name === 'Purchase').map(e => e.id).join() === id + '-pay', px);
    check(S, 'still one server Lead', (await leads()) === 1);
    // paid now: never "Welcome back" again
    await p.ev(`sessionStorage.clear(); true`); await p.go('/'); await openForm(p);
    check(S, 'paid, back again: step 2 as before', await p.waitFor(`(document.querySelector('.wizard-step.active')||{}).id==='wizard-step-2'`, 8000), await step(p));
    check(S, 'no page errors', !p.errors.length, p.errors);
    await p.close();
  }

  // U. "Not you? Start again", and an id the server doesn't know
  {
    const S = 'U not you / unknown visit'; const p = await newPage(390, 844);
    await p.go('/'); await fillStep1(p, 'notyou.qa@skyline.in', '9876500102', 'Ravi Shah');
    await pay(p, 'leave'); await p.waitFor(`location.pathname==='/__fake/state'`, 8000);
    const first = (String(await p.ev(`JSON.stringify(Object.assign({},localStorage))`)).match(/[0-9a-f]{8}-[0-9a-f-]{27}/) || [''])[0];
    await slowApi(p, { '/api/pay/followup': 5000 }); // the greeting comes while they are already in a box
    await p.ev(`sessionStorage.clear(); true`); await p.go('/'); await openForm(p);
    await p.ev(`document.getElementById('field-email').focus(); true`);
    check(S, 'the greeting is announced (role="status") and the focus goes from the boxes to the tick box', await p.waitFor(`(document.querySelector('.follow-up-line')||{getAttribute(){}}).getAttribute('role')==='status' && document.activeElement.id==='field-consent'`, 8000), await p.ev(`document.activeElement.id`));
    await p.ev(`document.getElementById('field-consent').click(); document.querySelector('.follow-up-again').click(); true`);
    check(S, '"Not you?": the focus is in the name box', await p.ev(`document.activeElement.id==='field-name'`), await p.ev(`document.activeElement.id`));
    check(S, '"Not you?": empty boxes, no tick, no greeting', await p.ev(`!document.querySelector('.follow-up-line') && ['field-name','field-email','field-whatsapp'].every(i=>document.getElementById(i).offsetParent!==null && !document.getElementById(i).value) && !document.getElementById('field-consent').checked && document.getElementById('btn-pay').disabled`));
    await p.shot('U1-not-you');
    await fillStep1(p, 'someoneelse.qa@skyline.in', '9876500103', 'Kiran Rao');
    await pay(p, 'ok');
    check(S, 'the new person pays -> step 2', await p.waitFor(`(document.querySelector('.wizard-step.active')||{}).id==='wizard-step-2'`, 10000));
    const px = await pixel(p); const ld = px.filter(e => e.name === 'Lead');
    check(S, 'a new visit: one Lead with a new ID', ld.length === 1 && !!ld[0].id && ld[0].id !== first, px);
    await p.close();
    const q = await newPage(390, 844);
    await early(q, `sessionStorage.setItem('sv_lead_event_id','${crypto.randomUUID()}')`);
    await q.go('/'); await openForm(q);
    check(S, 'an id the server doesn\'t know: the normal empty step 1', await q.ev(`!document.querySelector('.follow-up-line') && document.getElementById('field-name').offsetParent!==null`));
    await q.close();
  }

  // V. Tap -> Razorpay with /api/lead and /api/check-email 3 s late; a late typo answer; a double tap; /api/lead never answers
  {
    const S = 'V Razorpay opens without waiting';
    const timed = async (typedLate, n) => {
      const p = await newPage(390, 844);
      await slowApi(p, { '/api/lead': 3000, '/api/check-email': 3000 });
      await p.go('/'); await fillStep1(p, `fast${n}.qa@skyline.in`, '987650011' + n);
      const ms = await p.ev(`(async()=>{${typedLate ? `const e=document.getElementById('field-email');e.value='late${n}.qa@skyline.in';e.dispatchEvent(new Event('input',{bubbles:true}));` : ''}window.__qaMode='stay';const t=performance.now();document.getElementById('btn-pay').click();while(!window.__rzpOpts&&performance.now()-t<14000)await new Promise(r=>setTimeout(r,10));return Math.round(performance.now()-t)})()`);
      await p.close(); return ms;
    };
    const a = await timed(false, 1), b = await timed(true, 2);
    console.log(`TIMING tap to Razorpay: email check already back ${a} ms, email check not started before the tap ${b} ms`);
    check(S, 'under 1 second, both ways', a < 1000 && b < 1000, [a, b]);

    const p = await newPage(390, 844);
    await early(p, `(function(){var rf=window.fetch;window.fetch=function(u,o){if(String(u)==='/api/lead')return new Promise(function(){});if(String(u)==='/api/check-email')return new Promise(function(r){setTimeout(function(){r(new Response(JSON.stringify({ok:true,suggestion:'typo.qa@gmail.com'}),{status:200,headers:{'Content-Type':'application/json'}}))},4500)});return rf(u,o)}})()`);
    await p.go('/'); await fillStep1(p, 'typo.qa@gmial.com', '9876500113');
    const before = (await get('/__fake/state')).orders;
    await p.ev(`window.__qaMode='stay'; for(let i=0;i<4;i++)document.getElementById('btn-pay').click(); document.getElementById('intake-contact-form').requestSubmit(); true`);
    check(S, 'no answer yet about the email, /api/lead never answers: Razorpay opens', await p.waitFor(`window.__opens===1`, 3000));
    await sleep(2500);
    const hint = `!!document.querySelector('#email-hint .email-hint-btn') && document.getElementById('email-hint').offsetParent!==null`;
    check(S, 'the answer comes while paying: nothing on the page changes', !(await p.ev(hint)));
    check(S, 'five taps: one order, opened once', (await get('/__fake/state')).orders === before + 1 && (await p.ev(`window.__opens`)) === 1);
    await p.ev(`window.__rzpOpts.modal.ondismiss(); true`);
    await p.waitFor(`!document.getElementById('btn-pay').disabled && (document.querySelector('.wizard-step.active')||{}).id==='wizard-step-1'`, 15000);
    await p.ev(`document.getElementById('btn-pay').click(); true`); await sleep(1200);
    check(S, 'back unpaid, next tap: the typo warning', (await p.ev(hint)) && (await p.ev(`window.__opens`)) === 1);
    await p.ev(`document.getElementById('btn-pay').click(); true`);
    check(S, 'only once: the tap after it opens Razorpay', await p.waitFor(`window.__opens===2`, 5000));
    await p.close();
  }

  // W. Razorpay's script blocked, slow, and late: the message with the WhatsApp link, never a stuck button
  {
    const S = 'W Razorpay script'; const say = `(function(){const t=document.getElementById('wizard-step-1').innerText;return /We couldn’t open the payment page\\. Please check your connection and try again\\./.test(t)&&/Or WhatsApp us\\./.test(t)&&!document.getElementById('btn-pay').disabled})()`;
    const p = await newPage(390, 844); p.rzp.mode = 'block';
    await p.go('/'); check(S, 'not loaded with the page', p.rzp.asked === 0, p.rzp.asked);
    await fillStep1(p, 'block.qa@skyline.in', '9876500121');
    check(S, 'blocked: tried twice when the pop-up opens', p.rzp.asked === 2, p.rzp.asked);
    await pay(p, 'ok');
    check(S, 'blocked: the message with the WhatsApp link, the button works', await p.waitFor(say, 5000));
    await p.shot('W1-blocked');
    p.release(); await pay(p, 'ok');
    check(S, 'not blocked any more: the next tap pays', await p.waitFor(`(document.querySelector('.wizard-step.active')||{}).id==='wizard-step-2'`, 10000));
    await p.close();

    const q = await newPage(390, 844); q.rzp.mode = 7000;
    await q.go('/'); await fillStep1(q, 'slow.qa@skyline.in', '9876500122'); await pay(q, 'ok');
    check(S, 'slow (7 s): opens when it arrives', await q.waitFor(`(document.querySelector('.wizard-step.active')||{}).id==='wizard-step-2'`, 12000) && q.rzp.asked === 1, q.rzp.asked);
    await q.close();

    const r = await newPage(390, 844); r.rzp.mode = 'hold';
    await r.go('/'); await fillStep1(r, 'late.qa@skyline.in', '9876500123'); await pay(r, 'ok');
    const t = Date.now();
    check(S, 'no answer at all: the message after two tries of 10 s', await r.waitFor(say, 25000) && r.rzp.asked === 2, r.rzp.asked);
    console.log(`TIMING no script at all: message ${Math.round((Date.now() - t) / 1000)} s after the tap`);
    r.release(); await sleep(600);
    check(S, 'it arrives late: nothing opens by itself', !(await r.ev(`!!window.__rzpOpts`)));
    await pay(r, 'ok');
    check(S, 'the next tap uses it, without loading it again', await r.waitFor(`(document.querySelector('.wizard-step.active')||{}).id==='wizard-step-2'`, 10000) && r.rzp.asked === 2, r.rzp.asked);
    await r.close();

    // The first requests hang for good; the network is back for new ones. Then the old ones answer after all
    const u = await newPage(390, 844); u.rzp.mode = 'hold';
    await u.go('/'); await fillStep1(u, 'hang.qa@skyline.in', '9876500124'); await pay(u, 'stay');
    await u.waitFor(say, 25000);
    u.rzp.mode = 'ok'; await pay(u, 'stay');
    check(S, 'both tries still hang: the next tap asks at a new address and opens', await u.waitFor(`window.__opens===1`, 5000) && u.rzp.asked === 3, u.rzp.asked);
    u.release(); await sleep(800);
    check(S, 'the old tries answer under the open window: the script doesn\'t run again', (await u.ev(`window.__rzpRuns`)) === 1, await u.ev(`window.__rzpRuns`));
    await u.close();
  }

  // R. Back from Razorpay in Instagram (Shubhang, 28 Dec): "Confirming your payment" from the first paint until the time step;
  // the landing page is never on the screen, also when our server answers slowly or not at all at first
  {
    // Every frame: what is at the middle and near the top of the screen (the cover, the pop-up, or the page itself)
    const watch = (p) => early(p, `window.__seen=[];(function f(){var b=document.body;if(b){var w=innerWidth/2,top=[innerHeight/2,40].map(function(y){var e=document.elementFromPoint(w,y);
var m=document.getElementById('intake-modal');return e&&e.closest('.pay-cover')?'cover':m&&m.contains(e)&&getComputedStyle(m).opacity==='1'?'popup':'page'}).join();if(__seen[__seen.length-1]!==top)__seen.push(top)}requestAnimationFrame(f)})()`);
    const back = (p) => p.ev(`(async function(){const o=__rzpOpts;const r=await (await fetch('/__fake/pay?mode='+(window.__backMode||'ok')+'&order='+o.order_id)).json();
      const f=document.createElement('form');f.method='POST';f.action=new URL(o.callback_url).pathname;const add=(k,v)=>{const i=document.createElement('input');i.name=k;i.value=v;f.append(i)};
      if(window.__backMode==='fail'){add('error[code]','BAD_REQUEST_ERROR');add('error[metadata]',JSON.stringify({order_id:o.order_id,payment_id:r.razorpay_payment_id}))}else Object.keys(r).forEach(k=>add(k,r[k]));document.body.append(f);f.submit()})()`);
    const COVER = `(document.querySelector('.pay-cover')||{}).innerText||''`;
    for (const [name, slow, n] of [['fast', null, 1], ['slow internet (3 s an answer)', 3000, 2]]) {
      const S = 'R back from Razorpay, Instagram, ' + name;
      const p = await newPage(360, 740, INSTAGRAM);
      await p.go('/'); await fillStep1(p, `return${n}.qa@skyline.in`, '987650020' + n); await pay(p, 'stay');
      await p.waitFor(`window.__opens===1`, 8000);
      await watch(p); if (slow) await slowApi(p, { '/api/pay/status': slow });
      await back(p); await sleep(900);
      if (slow) { check(S, '"Confirming your payment" fills the screen', await p.ev(`document.documentElement.classList.contains('pay-return')&&/Confirming your payment/.test(${COVER})&&!/Checking/.test(${COVER})`), await p.ev(COVER)); await p.shot('R-cover'); }
      check(S, 'then "pick a time"', await p.waitFor(`document.querySelector('.wizard-step.active').id==='wizard-step-2'&&!document.documentElement.classList.contains('pay-return')`, 15000), await step(p));
      await sleep(500);
      const seen = await p.ev(`__seen`);
      check(S, 'the landing page was never on the screen', seen && seen.length && !seen.join().includes('page') && seen[0] === 'cover,cover', seen);
      check(S, 'one Purchase, no code in the address', (await pixel(p)).filter(e => e.name === 'Purchase').length === 1 && await p.ev(`location.search===''`));
      check(S, 'no page errors', p.errors.length === 0, p.errors); await p.close();
    }
    {
      const S = 'R back from Razorpay, no answer at first';
      const p = await newPage(360, 740, INSTAGRAM);
      await p.go('/'); await fillStep1(p, 'return3.qa@skyline.in', '9876500203'); await pay(p, 'stay');
      await p.waitFor(`window.__opens===1`, 8000); await watch(p);
      // the first two status calls fail (offline), later ones answer
      await early(p, `(function(){var rf=window.fetch,n=0;window.fetch=function(u,o){return String(u).startsWith('/api/pay/status')&&++n<=2?Promise.reject(new TypeError('offline')):rf(u,o)}})()`);
      await back(p);
      check(S, 'it asks again and opens "pick a time"', await p.waitFor(`document.querySelector('.wizard-step.active')&&document.querySelector('.wizard-step.active').id==='wizard-step-2'&&!document.documentElement.classList.contains('pay-return')`, 15000), await step(p));
      const seen = await p.ev(`__seen`);
      check(S, 'the landing page was never on the screen', seen && !seen.join().includes('page'), seen);
      await p.close();
    }
    {
      const S = 'R back from Razorpay, the payment failed';
      const p = await newPage(360, 740, INSTAGRAM);
      await p.go('/'); await fillStep1(p, 'return4.qa@skyline.in', '9876500204'); await pay(p, 'stay');
      await p.waitFor(`window.__opens===1`, 8000); await p.ev(`window.__backMode='fail'`); await back(p);
      check(S, 'step 1 with the "didn\'t go through" message, the cover gone', await p.waitFor(`document.querySelector('.wizard-step.active').id==='wizard-step-1'&&!document.getElementById('pay-failed').hidden&&!document.documentElement.classList.contains('pay-return')`, 12000), await step(p));
      await p.close();
    }
    {
      const S = 'R "still checking" was shown before, a second try is not confirmed yet';
      const p = await newPage(360, 740, INSTAGRAM);
      await p.go('/'); await fillStep1(p, 'return6.qa@skyline.in', '9876500206'); await pay(p, 'stay');
      await p.waitFor(`window.__opens===1`, 8000); await watch(p);
      await p.ev(`localStorage.setItem('sv_still',localStorage.getItem('sv_lead_event_id'));window.__backMode='pending';true`); await back(p);
      check(S, 'the pop-up says it is checking', await p.waitFor(`document.querySelector('.wizard-step.active')&&document.querySelector('.wizard-step.active').id==='wizard-step-paying'&&document.getElementById('intake-modal').classList.contains('active')`, 12000), await step(p));
      await sleep(800);
      const seen = await p.ev(`__seen`);
      check(S, 'the landing page was never on the screen', seen && seen.length && !seen.join().includes('page'), seen);
      await p.close();
    }
    {
      const S = 'R opened the payment, never paid, page loaded again';
      const p = await newPage(360, 740, INSTAGRAM);
      await p.go('/'); await fillStep1(p, 'return5.qa@skyline.in', '9876500205'); await pay(p, 'stay');
      await p.waitFor(`window.__opens===1`, 8000); await slowApi(p, { '/api/pay/status': 1500 });
      await p.go('/').catch(() => {});
      check(S, 'the landing page comes back by itself, no pop-up', await p.waitFor(`!document.documentElement.classList.contains('pay-return')&&!document.getElementById('intake-modal').classList.contains('active')`, 12000));
      await p.ev(`(function(){const o={v:'1',exp:Date.now()+23*3600e3};sessionStorage.setItem('sv_paying','1');localStorage.setItem('sv_paying',JSON.stringify(o))})()`);
      await early(p, `document.addEventListener('DOMContentLoaded',function(){window.__cov=document.documentElement.classList.contains('pay-return')})`);
      await p.go('/');
      check(S, 'an hour later: the landing page at once, no cover', await p.ev(`window.__cov===false`));
      await p.close();
    }
  }

  // X. Instagram with storage fully blocked; and the page restored as it was left after Razorpay's page (back button)
  {
    const S = 'X storage blocked / back button';
    const p = await newPage(390, 844, INSTAGRAM);
    await early(p, `['localStorage','sessionStorage'].forEach(function(k){Object.defineProperty(window,k,{get:function(){throw new DOMException('blocked','SecurityError')}})})`);
    await p.go('/'); await fillStep1(p, 'nostore.qa@skyline.in', '9876500131'); await pay(p, 'ok');
    check(S, 'storage blocked: paid -> step 2', await p.waitFor(`(document.querySelector('.wizard-step.active')||{}).id==='wizard-step-2'`, 10000), [await step(p), p.errors]);
    check(S, 'storage blocked: no page errors', !p.errors.length, p.errors);
    await p.close();
    const q = await newPage(390, 844, INSTAGRAM);
    await q.go('/'); await fillStep1(q, 'bfcache.qa@skyline.in', '9876500132'); await pay(q, 'stay');
    await q.waitFor(`window.__opens===1`, 5000);
    check(S, 'while Razorpay\'s page loads the button is off', await q.ev(`document.getElementById('btn-pay').disabled`));
    await q.ev(`window.dispatchEvent(new PageTransitionEvent('pageshow',{persisted:true})); true`);
    check(S, 'back on the page unpaid: Pay works again', await q.waitFor(`!document.getElementById('btn-pay').disabled`, 6000));
    check(S, 'back on the page: Razorpay\'s layer is closed', (await q.ev(`window.__closed`)) === 1);
    await pay(q, 'ok');
    check(S, 'and pays -> step 2', await q.waitFor(`(document.querySelector('.wizard-step.active')||{}).id==='wizard-step-2'`, 10000));
    await q.close();
  }

  // Z3. "Move the call" (28 Dec): Shubhang frees a paid call -> the lead's link -> a new time without paying, twice
  {
    const S = 'Z3 move the call'; const email = 'move.qa@skyline.in';
    const mine = (st) => st.bookings.filter(b => b.email === email);
    const release = async (uid) => {
      const raw = JSON.stringify({ booking_uid: uid });
      const r = await fetch(BASE + '/api/bookings/release', { method: 'POST', headers: { 'Content-Type': 'application/json', 'x-sahajta-signature': crypto.createHmac('sha256', 'inboxfake').update(raw).digest('hex') }, body: raw });
      return { status: r.status, body: await r.json() };
    };
    const cancelled = (b) => calHook({ triggerEvent: 'BOOKING_CANCELLED', payload: { uid: b.uid, eventTypeId: 7785231, startTime: b.start, organizer: { email: 'host@sahajta.com' }, attendees: [{ name: b.name, email: b.email, timeZone: 'Asia/Kolkata' }], metadata: b.metadata } });
    const at = (p, id) => p.waitFor(`(document.querySelector('.wizard-step.active')||{}).id==='${id}'`, 10000);
    const p = await newPage(390, 844);
    await p.go('/'); await fillStep1(p, email, '9876500141', 'Mohan Move'); await pay(p, 'ok');
    await at(p, 'wizard-step-2'); await bookFirst(p);
    check(S, 'paid and booked', await at(p, 'wizard-step-3'), await step(p));
    const orders = (await get('/__fake/state')).orders;
    const first = mine(await get('/__fake/state')).slice(-1)[0];
    const r1 = await release(first.uid);
    const path1 = '/' + String(r1.body.link || '').split('/').pop();
    check(S, 'moved: Cal.com cancelled, the answer has a /?p= link', r1.status === 200 && r1.body.ok && /^\/\?p=/.test(path1) && mine(await get('/__fake/state'))[0].status === 'cancelled', [r1.status, Object.keys(r1.body)]);
    await cancelled(first); await sleep(800);
    // the "Complete your details" link of the call that is gone leads to the new time too
    const code = await p.ev(`(JSON.parse(sessionStorage.getItem('sv_booked')||'{}')).detailsCode`);
    const d = await newPage(390, 844);
    await d.go('/?d=' + code);
    check(S, 'the details link of the moved call opens "pick a time"', await at(d, 'wizard-step-2'), [await d.ev(`location.pathname`), await step(d)]);
    await d.close();
    // opened from WhatsApp on another phone
    const q = await newPage(390, 844);
    await q.go(path1);
    check(S, 'the link opens "pick a time"', await at(q, 'wizard-step-2'), await step(q));
    await bookFirst(q);
    check(S, 'a new time without paying -> step 3 (not filled yet)', await at(q, 'wizard-step-3') && (await get('/__fake/state')).orders === orders, await step(q));
    await sleep(800);
    const told = (await get('/__fake/state')).meta.filter(m => m.name === 'Schedule').map(m => m.id);
    const said = [await pixel(p), await pixel(q)].map(l => l.filter(e => e.name === 'Schedule').length);
    const [idA, idB] = mine(await get('/__fake/state')).map(b => b.metadata.schedule_event_id);
    check(S, 'Meta gets one Schedule, for the first booking only (page and server)', said[0] === 1 && said[1] === 0 && told.includes(idA) && !told.includes(idB), [said, told.includes(idA), told.includes(idB)]);
    await q.waitFor(onScreen(1), 5000); await screen1(q, 'Move Homes'); await sleep(900); await screen2(q);
    check(S, 'step 3 sent -> the thank-you page', await q.waitFor(`location.pathname==='/thank-you' && /You’re booked, Mohan/.test(document.body.innerText)`, 10000), await q.ev(`location.pathname`));
    const second = mine(await get('/__fake/state')).slice(-1)[0];
    const r2 = await release(second.uid);
    const path2 = '/' + String(r2.body.link || '').split('/').pop();
    await cancelled(second); await cancelled(first); await sleep(800);
    const t = await newPage(1366, 768);
    await t.go(path2);
    check(S, 'moved again: the link opens "pick a time"', r2.status === 200 && await at(t, 'wizard-step-2'), [r2.status, await step(t)]);
    await bookFirst(t);
    check(S, 'picked again without paying: straight to the thank-you page, step 3 is not asked again', await t.waitFor(`location.pathname==='/thank-you' && /You’re booked, Mohan/.test(document.body.innerText)`, 10000), [await t.ev(`location.pathname`), await step(t)]);
    await cancelled(second); await get('/__fake/tick');
    const st = await get('/__fake/state');
    check(S, 'one payment, three bookings, only the last one is on', st.orders === orders && mine(st).length === 3 && mine(st).filter(b => b.status !== 'cancelled').length === 1 && mine(st)[2].status !== 'cancelled', mine(st).map(b => b.status || 'on'));
    check(S, 'nobody is told "who cancelled" or "can book again", and no "pick your time" email', !st.mail.some(m => /Who cancelled|can book again/.test(m.subject) || (m.to === email && /pick a time|still needs a time|cancel/i.test(m.subject))), st.mail.filter(m => m.to === email || /cancel|again/.test(m.subject)).map(m => m.subject));
    check(S, 'no page errors', !p.errors.length && !q.errors.length && !t.errors.length, p.errors.concat(q.errors, t.errors));
    await p.close(); await q.close(); await t.close();
  }

  // Z4. Double taps with a real finger (28 Dec): the second tap never presses something on the next screen
  {
    const S = 'Z4 double taps'; const email = 'double.qa@skyline.in';
    const p = await newPage(360, 740, INSTAGRAM);
    await p.send('Emulation.setTouchEmulationEnabled', { enabled: true });
    await p.go('/'); await fillStep1(p, email, '9876500151', 'Amit Shah'); await pay(p, 'ok');
    await p.waitFor(`!!document.getElementById('btn-confirm-final-slot')&&!document.getElementById('btn-confirm-final-slot').disabled`, 10000);
    await p.ev(`document.getElementById('btn-confirm-final-slot').scrollIntoView({block:'center'})`); await sleep(400);
    await touch(p, await p.ev(middle('#btn-confirm-final-slot')));
    // right when screen 1 is there: on "Broker", and on a box
    await touch(p, await p.ev(`new Promise(r=>{(function f(){const c=document.querySelector('${chipOf('Broker')}');c?r(${middle(chipOf('Broker'))}):requestAnimationFrame(f)})()})`));
    await touch(p, await p.ev(middle('#td-company'))); await sleep(100);
    check(S, 'the double tap that picks the time presses nothing on screen 1', (await picks(p)) === '' && await p.ev(`document.activeElement.id!=='td-company'`), [await picks(p), await p.ev(`document.activeElement.id`)]);
    await sleep(500); await touch(p, await p.ev(middle(chipOf('Broker')))); await sleep(200);
    check(S, 'a moment later a tap works', (await picks(p)) === 'Broker', await picks(p));
    await p.ev(`(function(){${SET}s('company','Tap Homes');s('city','Pune');s('leads','450');})()`);
    for (const gap of [60, 150, 300]) {
      await p.ev(`document.querySelector('.td-next').scrollIntoView({block:'center'})`); await sleep(300);
      const before = (await get('/__fake/state')).inbox.filter(m => m.email === email).length;
      await touch(p, await p.ev(middle('.td-next'))); await sleep(gap - 20);
      await touch(p, await p.ev(middle(chipOf('LeadRat')))); await sleep(700);
      const sent = (await get('/__fake/state')).inbox.filter(m => m.email === email).slice(before);
      check(S, `"Next" twice, ${gap} ms apart: screen 2, no CRM picked or saved`, await p.ev(onScreen(2)) && (await picks(p)) === 'Broker' && !sent.some(m => m.answers.crm), [await picks(p), sent.map(m => m.answers)]);
      await p.ev(`document.querySelector('.td-back').scrollIntoView({block:'center'})`); await sleep(300);
      await touch(p, await p.ev(middle('.td-back'))); await sleep(gap - 20);
      await touch(p, await p.ev(middle(chipOf('Builder or developer')))); await sleep(600);
      check(S, `"Back" twice, ${gap} ms apart: screen 1, the answer stays`, await p.ev(onScreen(1)) && (await picks(p)) === 'Broker', await picks(p));
    }
    // the keyboard is never held back
    const key = async (k, code, n) => { await p.send('Input.dispatchKeyEvent', { type: 'keyDown', key: k, code, windowsVirtualKeyCode: n, text: k === 'Enter' ? '\r' : k }); await p.send('Input.dispatchKeyEvent', { type: 'keyUp', key: k, code, windowsVirtualKeyCode: n }); };
    await p.ev(`document.querySelector('.td-next').focus();true`); await key('Enter', 'Enter', 13);
    await p.ev(`document.querySelector('${chipOf('LeadRat')}').focus();true`); await key(' ', 'Space', 32); await sleep(100);
    check(S, 'keyboard: Enter on "Next" and Space on a CRM right after it work', await p.ev(onScreen(2)) && (await picks(p)) === 'Broker,LeadRat', await picks(p));
    await p.send('Emulation.setDeviceMetricsOverride', { width: 320, height: 640, deviceScaleFactor: 1, mobile: true });
    await p.ev(`document.documentElement.style.fontSize='130%';true`); await sleep(400);
    const wide = await p.ev(TOO_WIDE);
    check(S, '320 px, letters 30% larger: every CRM name fits its tile', wide && !wide.length, wide);
    await p.ev(`document.querySelector('.sf-tiles').scrollIntoView({block:'center'});true`); await sleep(300); await p.shot('Z4-tiles-320-large');
    await p.ev(`document.documentElement.style.fontSize='';true`);
    await p.send('Emulation.setDeviceMetricsOverride', { width: 360, height: 740, deviceScaleFactor: 1, mobile: true });
    await p.ev(`(function(){${SET}t('lead_sources','Meta ads');t('first_call','Under 5 min');sessionStorage.setItem('qa_saves','0');const f=window.fetch;window.fetch=function(u,o){if(String(u).indexOf('/api/company-details')>=0)sessionStorage.setItem('qa_saves',+sessionStorage.getItem('qa_saves')+1);return f(u,o)};document.querySelector('.td-submit').scrollIntoView({block:'center'})})()`); await sleep(500);
    const fin = await p.ev(middle('.td-submit'));
    await touch(p, fin); await sleep(80); await touch(p, fin);
    check(S, '"Finish booking" twice: saved once, then the thank-you page', await p.waitFor(`location.pathname==='/thank-you' && /You’re booked, Amit/.test(document.body.innerText)`, 8000) && (await p.ev(`sessionStorage.getItem('qa_saves')`)) === '1', await p.ev(`sessionStorage.getItem('qa_saves')`));
    check(S, 'no page errors', !p.errors.length, p.errors);
    await p.close();
  }

  // Z5. The form on the thank-you page (28 Dec review): the leads number, what counts as done, quiet saves one at a time, a moved call
  {
    const S = 'Z5 leads, line, quiet saves, moved call';
    const p = await newPage(360, 740, INSTAGRAM);
    await p.go('/'); await fillStep1(p, 'review.qa@skyline.in', '9876500152', 'Amit Shah'); await pay(p, 'ok');
    await p.waitFor(`(document.querySelector('.wizard-step.active')||{}).id==='wizard-step-2'`, 10000); await bookFirst(p);
    await p.waitFor(onScreen(1), 10000);
    await p.send('Page.reload', {}); await p.waitFor(`location.pathname==='/thank-you' && ${onScreen(1)}`, 10000); await sleep(1000);
    const line = () => p.ev(`document.querySelector('.sf-line').textContent`);
    // quiet saves take 600 ms here, and are written down
    await p.ev(`(function(){window.__q={now:0,most:0,sent:[],beacons:[],full:0};const f=window.fetch,b=navigator.sendBeacon.bind(navigator);
      window.fetch=function(u,o){u=String(u);if(u.indexOf('/api/company-details')>=0)__q.full=__q.now;if(u.indexOf('/api/company-partial')<0)return f(u,o);
        __q.sent.push(JSON.parse(o.body));__q.now++;__q.most=Math.max(__q.most,__q.now);return new Promise(r=>setTimeout(r,600)).then(()=>f(u,o)).finally(()=>{__q.now--})};
      navigator.sendBeacon=function(u,d){d.text().then(t=>__q.beacons.push(JSON.parse(t)));return b(u,d)};})();true`);
    // typed key by key, and in one go (paste, the phone's autofill)
    const leads = async (text, oneGo) => {
      await p.ev(`(function(){const e=document.getElementById('td-leads');e.focus();e.select();})()`); await p.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Backspace', code: 'Backspace', windowsVirtualKeyCode: 8 });
      for (const t of oneGo ? [text] : text) await p.send('Input.insertText', { text: t });
      return p.ev(`document.getElementById('td-leads').value`);
    };
    await p.ev(`(function(){${SET}s('company','Review Homes');t('business','Broker');s('city','Pune');})()`);
    for (const [text, want] of [['1,500', '1500'], ['15,000', '15000'], ['1,00,000', '100000'], ['450', '450']]) for (const oneGo of [false, true]) {
      const got = await leads(text, oneGo);
      check(S, `leads "${text}" ${oneGo ? 'pasted' : 'typed'} -> ${want}, all 4 done`, got === want && (await line()) === 'All 4 done. Tap Next', [got, await line()]);
    }
    await leads('450 ', true); check(S, 'a space after the number (autofill) is fine', (await line()) === 'All 4 done. Tap Next', await line());
    await p.ev(`document.getElementById('td-company').focus();true`); await sleep(1500);
    for (const text of ['500, 600', '500 600', '500,600', '500-600', '1.5k', '2 lakh', '99999999']) for (const oneGo of [false, true]) {
      const got = await leads(text, oneGo);
      await p.ev(`document.querySelector('.td-next').click();true`); await sleep(100);
      check(S, `leads "${text}" ${oneGo ? 'pasted' : 'typed'}: kept, and "Next" says why`, got === text && await p.ev(`${onScreen(1)} && document.activeElement.id==='td-leads' && getComputedStyle(document.getElementById('td-leads-err')).display!=='none' && document.getElementById('td-leads-err').textContent==='Please type digits only, like 500.'`) && (await line()) === '3 of 4 answers done. Just 1 more', [got, await line()]);
    }
    await sleep(1500);
    check(S, 'a wrong number is never saved quietly', await p.ev(`__q.sent.every(m=>!m.leads||m.leads==='450') && __q.sent.at(-1).leads===''`), await p.ev(`__q.sent.map(m=>m.leads)`));
    await leads('', true); check(S, 'emptied: the other message', await p.ev(`document.getElementById('td-leads-err').textContent==='Please enter a number. If you get none, type 0.'`));
    await leads('450', true);
    // what counts as done
    const fill = () => p.ev(`document.querySelector('.sf-fill').style.transform`);
    const before = await fill();
    await p.ev(`(function(){document.querySelector('.sf-add-gstin').click();${SET}s('gstin','27AAP');})()`);
    check(S, 'a half-typed GSTIN changes neither the line nor the bar', (await line()) === 'All 4 done. Tap Next' && (await fill()) === before, [await line(), before, await fill()]);
    await p.ev(`document.querySelector('.td-next').click();true`); await sleep(100);
    check(S, 'a wrong GSTIN: "Next" stays here and shows its error, the line stays', await p.ev(`${onScreen(1)} && document.activeElement.id==='td-gstin' && getComputedStyle(document.getElementById('td-gstin-err')).display!=='none'`) && (await line()) === 'All 4 done. Tap Next', await line());
    await p.ev(`(function(){${SET}s('gstin','');t('business','Other');})()`);
    check(S, 'an empty "Other": not "All 4 done"', (await line()) === '3 of 4 answers done. Just 1 more', await line());
    await p.ev(`(function(){${SET}t('business','Broker');s('city','');})()`);
    check(S, 'no city: no State box', await p.ev(`document.querySelector('.td-state-group').hidden`));
    await p.ev(`(function(){${SET}s('city','Pune');})()`);
    check(S, 'a city: the State box, filled in', await p.ev(`!document.querySelector('.td-state-group').hidden && document.getElementById('td-state').value==='Maharashtra'`));
    await p.ev(`document.querySelector('.td-next').click();true`); await sleep(1500);
    await p.ev(`(function(){${SET}t('lead_sources','Meta ads');t('lead_sources','Other');t('crm','Zoho');t('first_call','Over 1 day');})()`);
    check(S, 'an empty "Other" on screen 2: not "All 3 done"', (await line()) === '2 of 3 done. Just 1 to go', await line());
    await p.ev(`(function(){${SET}t('lead_sources','Other');})()`); await sleep(1500);
    // quiet saves: one on the way, only the newest waits; leaving the page does not wait
    await p.ev(`(function(){__q.sent=[];__q.most=0;${SET}t('crm','Odoo');t('crm','Kylas');t('crm','HubSpot');t('crm','Salesforce');})()`); await sleep(1500);
    check(S, 'four quick taps: two quiet saves, never two at once, the newest last', await p.ev(`__q.most===1 && __q.sent.map(m=>m.crm).join()==='Odoo,Salesforce'`), await p.ev(`[__q.most,__q.sent.map(m=>m.crm)]`));
    await p.ev(`(function(){__q.sent=[];__q.beacons=[];${SET}t('crm','Odoo');t('crm','Kylas');window.dispatchEvent(new Event('pagehide'));})()`); await sleep(1500);
    check(S, 'leaving the page while one is on the way: the newest goes at once, and nothing after it', await p.ev(`__q.beacons.map(m=>m.crm).join()==='Kylas' && __q.sent.map(m=>m.crm).join()==='Odoo'`), await p.ev(`[__q.beacons.map(m=>m.crm),__q.sent.map(m=>m.crm)]`));
    // 320 px and 30% larger letters
    await p.send('Emulation.setDeviceMetricsOverride', { width: 320, height: 640, deviceScaleFactor: 1, mobile: true });
    await p.ev(`document.documentElement.style.fontSize='130%';true`); await sleep(400);
    const wide = await p.ev(TOO_WIDE);
    await p.ev(`document.querySelector('.sf-tiles').scrollIntoView({block:'center'});true`); await sleep(300); await p.shot('Z5-tiles-320-large');
    check(S, '320 px, letters 30% larger: every CRM name fits its tile', wide && !wide.length, wide);
    await p.ev(`document.documentElement.style.fontSize='';true`);
    await p.send('Emulation.setDeviceMetricsOverride', { width: 360, height: 740, deviceScaleFactor: 1, mobile: true });
    // the call is moved while the form is open
    const was = await p.ev(`document.getElementById('ty-card-time').textContent`);
    await p.ev(`document.getElementById('ty-resched-link').click();true`);
    await p.waitFor(`[...document.querySelectorAll('#rs-picker button')].some(b=>/[0-9]:[0-9]/.test(b.textContent)&&!b.disabled)`, 8000);
    await p.ev(`[...document.querySelectorAll('#rs-picker button')].filter(b=>/[0-9]:[0-9]/.test(b.textContent)&&!b.disabled).pop().click();true`); await sleep(500);
    await p.ev(`document.getElementById('rs-confirm').click();true`);
    const moved = await p.waitFor(`document.getElementById('ty-card-time').textContent!==${JSON.stringify(was)}`, 8000);
    await p.ev(`document.getElementById('rs-done-close').click();true`); await sleep(400);
    const slotTime = await p.ev(`document.getElementById('ty-card-time').textContent.split(' at ')[1]`);
    await p.ev(`(function(){${SET}t('crm','Zoho');document.querySelector('.td-submit').click();})()`);
    await p.waitFor(`!document.querySelector('.sf-finish').hidden`, 5000);
    check(S, 'the last screen says the new time', moved && (await p.ev(`document.querySelector('.sf-win-when').textContent`)).endsWith(' at ' + slotTime), [was, slotTime, await p.ev(`document.querySelector('.sf-win-when').textContent`)]);
    check(S, '"Finish booking" did not wait for the quiet save', await p.ev(`__q.full===1`), await p.ev(`__q.full`));
    check(S, 'no page errors', !p.errors.length, p.errors);
    await p.close();
  }

  // Z6. The form's file does not load: one reload by itself, then WhatsApp
  {
    const S = 'Z6 the form’s file does not load';
    const p = await newPage(360, 740, INSTAGRAM);
    await p.send('Network.enable'); await p.send('Network.setBlockedURLs', { urls: ['*details-form.js*'] });
    await p.go('/'); await fillStep1(p, 'nofile.qa@skyline.in', '9876500153', 'Amit Shah'); await pay(p, 'ok');
    await p.waitFor(`(document.querySelector('.wizard-step.active')||{}).id==='wizard-step-2'`, 10000); await bookFirst(p);
    check(S, 'booked: the thank-you page with its button', await p.waitFor(`location.pathname==='/thank-you' && !document.getElementById('ty-final').hidden`, 10000));
    const tap = async () => { await p.ev(`window.__same=true;document.getElementById('ty-final-btn').click();true`); await p.waitFor(`!window.__same && document.readyState==='complete'`, 8000); await sleep(800); };
    await tap();
    check(S, 'still missing after one reload: "Message us on WhatsApp" in place of the button', await p.ev(`document.getElementById('ty-final-btn').hidden && document.querySelector('#ty-final-form .cal-wa').href.indexOf('https://wa.me/91')===0 && document.querySelector('#ty-final-form').innerText.trim()==='Message us on WhatsApp'`), await p.ev(`document.getElementById('ty-final').innerText`));
    await p.shot('Z6-no-file-360');
    await p.ev(`window.__same=true`); await sleep(1500);
    check(S, 'and no more reloads', await p.ev(`window.__same===true`));
    // it loads the second time: the form opens by itself
    await p.ev(`sessionStorage.removeItem('sv_form_reload');true`); await p.send('Page.reload', {}); await sleep(2000);
    await p.send('Network.setBlockedURLs', { urls: [] });
    await tap();
    check(S, 'loaded after the reload: the form is open', await p.waitFor(onScreen(1), 5000));
    check(S, 'no page errors', !p.errors.length, p.errors);
    await p.close();
  }

  // Z7. The sales video's player (29 Dec): the muted start, then one bar and a big play button, the same on a phone and a laptop
  {
    // A short video of our own instead of the Mux stream, so this never waits for the internet
    const LOCAL = `(function(){var rf=window.fetch;window.fetch=function(u,o){if(String(u)!=='/api/config')return rf(u,o);return rf(u,o).then(function(r){return r.json()}).then(function(c){
c.salesVideoUrl='/videos/briefing-v6-540.mp4';c.salesVideoCaptions='/videos/briefing-v6.vtt';return new Response(JSON.stringify(c),{headers:{'Content-Type':'application/json'}})})};
document.addEventListener('playing',function(e){if(e.target.id==='sales-video'&&!window.__first)window.__first=performance.now()},true)})()`;
    const V = `document.getElementById('sales-video')`;
    const inBar = (t) => `#sales-player media-control-bar media-${t}`;
    const PARTS = ['play-button', 'time-display', 'time-range', 'mute-button', 'playback-rate-button', 'fullscreen-button'];
    const SEEN = `(function(){const b=document.getElementById('sales-panel').getBoundingClientRect();return ${JSON.stringify(PARTS.map(inBar))}.every(s=>{const r=document.querySelector(s).getBoundingClientRect();return r.width>15&&r.height>15&&r.left>=b.left-1&&r.right<=b.right+1&&r.bottom<=b.bottom+1})})()`;
    const BIG = `document.querySelector('.sales-big').offsetWidth>70`;
    for (const [name, W, H, phone] of [['small phone', 320, 640, true], ['phone', 360, 740, true], ['laptop', 1280, 720, false]]) {
      const S = 'Z7 video player, ' + name;
      const p = await newPage(W, H, phone ? INSTAGRAM : null);
      if (phone) { await p.send('Emulation.setTouchEmulationEnabled', { enabled: true }); await p.send('Emulation.setEmitTouchEventsForMouse', { enabled: true, configuration: 'mobile' }); }
      await p.send('Page.bringToFront'); await early(p, LOCAL);
      await early(p, `if(window.ScreenOrientation)ScreenOrientation.prototype.lock=function(o){window.__turn=o;return Promise.reject(new DOMException('no','NotSupportedError'))}`);
      const tap = async (expr) => { const at = await p.ev(expr);
        if (phone) await touch(p, at); else for (const type of ['mouseMoved', 'mousePressed', 'mouseReleased']) await p.send('Input.dispatchMouseEvent', { type, x: at[0], y: at[1], button: 'left', clickCount: type === 'mouseMoved' ? 0 : 1 });
        await sleep(350); };
      const picture = `(r=>[r.left+r.width/2,r.top+r.height*0.25])(document.getElementById('sales-panel').getBoundingClientRect())`;
      await p.go('/');
      check(S, 'starts on its own without sound, "Click for sound" over it, no bar', await p.waitFor(`!${V}.paused && ${V}.muted && !!document.querySelector('#sales-sound-btn').offsetWidth && !document.querySelector('#sales-player media-control-bar').offsetWidth && !${V}.controls`, 6000));
      check(S, 'media-chrome is asked for only after the video plays', await p.waitFor(`!!customElements.get('media-controller') && performance.getEntriesByType('resource').find(e=>/media-chrome/.test(e.name)).startTime >= window.__first`, 6000));
      await p.waitFor(`${V}.currentTime>2.5`, 6000);
      await tap(picture);
      check(S, 'a tap: from the start, with sound, at 1x, the bar shows with all six parts', await p.ev(`!${V}.muted && !${V}.paused && ${V}.currentTime<1.5 && ${V}.playbackRate===1 && ${SEEN}`), await p.ev(`[${V}.muted,${V}.paused,${V}.currentTime,${SEEN}]`));
      check(S, 'never the browser’s own bar', await p.ev(`!${V}.controls`));
      await p.shot(`Z7-playing-${W}`);
      await tap(picture);
      const hid = await p.ev(`document.getElementById('sales-player').hasAttribute('userinactive')`);
      if (phone) await tap(picture);
      check(S, 'a tap on the picture never pauses; on a phone it hides the bar and shows it again', hid === phone && await p.ev(`!${V}.paused && !${V}.muted && !document.getElementById('sales-player').hasAttribute('userinactive') && ${SEEN}`), [hid, await p.ev(`${V}.paused`)]);
      await tap(middle(inBar('play-button')));
      check(S, 'the play button in the bar pauses: the big play button and the bar show, the caption sits above the bar', await p.ev(`${V}.paused && ${BIG} && ${SEEN} && document.getElementById('sales-cap').getBoundingClientRect().bottom <= document.querySelector('#sales-player media-control-bar').getBoundingClientRect().top + 1`), await p.ev(`[${V}.paused,${BIG},${SEEN}]`));
      await p.shot(`Z7-paused-${W}`);
      await tap(middle(inBar('playback-rate-button')));
      check(S, 'the speed changes', await p.ev(`${V}.playbackRate===1.2`), await p.ev(`${V}.playbackRate`));
      // A finger rarely hits the middle: every button takes a tap over the bar's full height
      const edge = (y) => `((r,b)=>[r.left+r.width/2,${y}])(document.querySelector('${inBar('playback-rate-button')}').getBoundingClientRect(),document.querySelector('#sales-player media-control-bar').getBoundingClientRect())`;
      await tap(edge('b.top+4')); await tap(edge('b.bottom-4'));
      check(S, 'the speed also changes with a tap at the top and at the bottom edge of the bar', await p.ev(`${V}.playbackRate===1.7`), await p.ev(`${V}.playbackRate`));
      await tap(middle(inBar('mute-button')));
      check(S, 'mute works', await p.ev(`${V}.muted`)); await tap(middle(inBar('mute-button')));
      await tap(middle(inBar('time-range')));
      check(S, 'a tap in the middle of the line jumps to the middle', await p.ev(`Math.abs(${V}.currentTime/${V}.duration-0.5)<0.06`), await p.ev(`${V}.currentTime/${V}.duration`));
      await tap(middle('.sales-big media-play-button'));
      check(S, 'the big button plays on, with sound, and goes away', await p.waitFor(`!${V}.paused && !${V}.muted && !document.querySelector('.sales-big').offsetWidth`, 3000));
      // The bar fades out slowly: as long as any of it shows, the caption stays above it
      await p.ev(`window.__over=0;window.__seen=0;window.__iv=setInterval(()=>{const b=document.querySelector('#sales-player media-control-bar'),c=document.getElementById('sales-cap');if(+getComputedStyle(b).opacity>0.02){__seen++;if(c.getBoundingClientRect().bottom>b.getBoundingClientRect().top+1)__over++}},30);true`);
      check(S, 'the bar hides while it plays', await p.waitFor(`document.getElementById('sales-player').hasAttribute('userinactive') && getComputedStyle(document.querySelector('#sales-player media-control-bar')).opacity==='0'`, 6000));
      const before = await p.ev(`document.getElementById('sales-panel').offsetWidth`);
      await tap(picture);
      check(S, 'the caption never covers the bar, also while it fades in and out', await p.ev(`clearInterval(__iv),__seen>20&&__over===0`), await p.ev(`[__seen,__over]`));
      check(S, 'that tap shows the bar and the video plays on', await p.ev(`!${V}.paused && !document.getElementById('sales-player').hasAttribute('userinactive')`));
      await tap(middle(inBar('play-button')));
      await tap(middle(inBar('fullscreen-button'))); await sleep(700);
      check(S, 'full screen: our own bar and captions, the whole picture', await p.ev(`(document.fullscreenElement||{}).id==='sales-panel' && !${V}.controls && ${SEEN} && document.getElementById('sales-panel').getBoundingClientRect().width>=innerWidth-1`), await p.ev(`[(document.fullscreenElement||{}).id,${SEEN},document.getElementById('sales-panel').getBoundingClientRect().width,innerWidth]`));
      await p.shot(`Z7-full-${W}`);
      check(S, 'full screen asks the phone to turn the video sideways', await p.ev(`window.__turn==='landscape'`), await p.ev(`String(window.__turn)`));
      await tap(middle(inBar('fullscreen-button'))); await sleep(900);
      check(S, 'and back, the same size as before', await p.ev(`!document.fullscreenElement && Math.abs(document.getElementById('sales-panel').offsetWidth-${before})<2`), await p.ev(`document.getElementById('sales-panel').offsetWidth`));
      check(S, 'one VSLStart only', (await pixel(p)).filter(e => e.name === 'VSLStart').length === 1, await pixel(p));
      check(S, 'no page errors', !p.errors.length, p.errors);
      await p.close();
    }
    {
      const S = 'Z7 media-chrome does not load';
      const p = await newPage(360, 740, INSTAGRAM);
      await p.send('Emulation.setTouchEmulationEnabled', { enabled: true }); await p.send('Page.bringToFront'); await early(p, LOCAL);
      await p.send('Network.enable'); await p.send('Network.setBlockedURLs', { urls: ['*media-chrome*'] });
      await p.go('/'); await p.waitFor(`!${V}.paused`, 6000); await touch(p, await p.ev(middle('#sales-sound-btn')));
      check(S, 'it still plays with sound, with the browser’s own bar', await p.waitFor(`!${V}.paused && !${V}.muted && ${V}.controls`, 6000), await p.ev(`[${V}.paused,${V}.muted,${V}.controls]`));
      check(S, 'no page errors', !p.errors.length, p.errors);
      await p.close();
    }
    {
      const S = 'Z7 the phone blocks the muted start';
      const p = await newPage(360, 740, INSTAGRAM);
      await p.send('Emulation.setTouchEmulationEnabled', { enabled: true }); await p.send('Page.bringToFront'); await early(p, LOCAL);
      await early(p, `(function(){var rp=HTMLMediaElement.prototype.play;HTMLMediaElement.prototype.play=function(){return this.muted?Promise.reject(new DOMException('no','NotAllowedError')):rp.call(this)}})()`);
      await p.go('/');
      check(S, 'the first picture with the big play button', await p.waitFor(`${V}.paused && !!document.getElementById('sales-play-badge').offsetWidth && !document.getElementById('sales-sound-btn').offsetWidth`, 5000));
      await p.shot('Z7-blocked-360');
      await touch(p, await p.ev(middle('#sales-play-badge')));
      check(S, 'a tap plays it with sound, with our bar', await p.waitFor(`!${V}.paused && !${V}.muted && !${V}.controls && ${SEEN}`, 6000), await p.ev(`[${V}.paused,${V}.muted,${V}.controls,${SEEN}]`));
      check(S, 'no page errors', !p.errors.length, p.errors);
      await p.close();
    }
  }

  // Z8. /booked (29 Dec): the same page with the booked leads' video; someone who just booked stays on it
  {
    const S = 'Z8 /booked';
    const V = `document.getElementById('sales-video')`;
    const video = (url) => `(function(){var rf=window.fetch;window.fetch=function(u,o){if(String(u)!=='/api/config')return rf(u,o);return rf(u,o).then(function(r){return r.json()}).then(function(c){
c.salesVideoUrl='/videos/main-test.mp4';c.bookedVideoUrl='${url}';c.bookedVideoPoster='/videos/briefing-v6-poster.jpg';c.bookedVideoCaptions='/videos/briefing-v6.vtt';c.metaPixelId='1234567890';return new Response(JSON.stringify(c),{headers:{'Content-Type':'application/json'}})})}})()`;
    const words = `(function(){document.getElementById('sales-cap').textContent='';return document.querySelector('main').innerText.replace(/\\s+/g,' ')})()`;
    const p = await newPage(360, 740, INSTAGRAM);
    await p.go('/'); const main = await p.ev(words);
    await fillStep1(p, 'booked.qa@skyline.in', '9876500154', 'Amit Shah'); await pay(p, 'ok');
    await p.waitFor(`(document.querySelector('.wizard-step.active')||{}).id==='wizard-step-2'`, 10000); await bookFirst(p);
    check(S, 'booked, step 3 not filled in yet', await p.waitFor(`(document.querySelector('.wizard-step.active')||{}).id==='wizard-step-3'`, 10000), await step(p));
    // The link on WhatsApp opens a new tab of the same browser
    const q = await newPage(360, 740, INSTAGRAM, p);
    await q.send('Page.bringToFront'); await early(q, video('/videos/briefing-v6-540.mp4'));
    await q.go('/booked'); await sleep(2500);
    check(S, 'stays on /booked, no pop-up', await q.ev(`location.pathname==='/booked' && !document.querySelector('.modal-backdrop.active')`), await q.ev(`location.href`));
    check(S, 'plays the booked leads’ video, not the main one', await q.waitFor(`!${V}.paused && /briefing-v6-540/.test(${V}.currentSrc) && /briefing-v6-poster/.test(${V}.poster)`, 6000), await q.ev(`[${V}.currentSrc,${V}.poster]`));
    const booked = await q.ev(words);
    check(S, 'the same words as the main page', main.length > 500 && booked === main);
    check(S, 'search engines are told not to list it', (await fetch(BASE + '/booked')).headers.get('x-robots-tag') === 'noindex' && !(await fetch(BASE + '/')).headers.get('x-robots-tag'));
    await q.shot('Z8-booked-360');
    await q.ev(`document.getElementById('sales-sound-btn').click();true`); await sleep(1500);
    check(S, 'nothing goes to Meta: no Pixel, no events, also after the video starts with sound; the main page still sends PageView', await q.ev(`!window.fbq && !document.querySelector('script[src*="fbevents"]') && !${V}.muted`) && (await pixel(p)).some(e => e.name === 'PageView'), [await q.ev(`typeof window.fbq`), await pixel(p)]);
    await q.ev(`window.__same=true;true`); await q.send('Page.reload', {}); await sleep(3500);
    check(S, 'a reload stays there too', await q.ev(`!window.__same && location.pathname==='/booked'`));
    await q.ev(`document.querySelector('.js-open-modal').click();true`);
    check(S, 'the button goes to their thank-you page, never to paying again', await q.waitFor(`location.pathname==='/thank-you'`, 8000), await q.ev(`location.href`));
    check(S, 'no page errors', !p.errors.length && !q.errors.length, p.errors.concat(q.errors));
    await q.close(); await p.close();
    const n = await newPage(360, 740, INSTAGRAM); await early(n, video(''));
    await n.go('/booked');
    check(S, 'no address set yet: "Video coming soon", never the main video', await n.waitFor(`!document.getElementById('sales-placeholder').hidden && document.getElementById('sales-placeholder').offsetHeight>10 && ${V}.hidden && !${V}.currentSrc`, 5000), await n.ev(`[${V}.hidden,${V}.currentSrc]`));
    await n.shot('Z8-not-set-360');
    await n.close();
  }

  const failed = results.filter(r => !r.ok);
  fs.writeFileSync(`${OUT}/results.json`, JSON.stringify(results, null, 1));
  console.log(`\n${results.length - failed.length}/${results.length} checks passed`);
  bws.close(); chrome.kill(); process.exit(0);
})().catch(e => { console.error('QA crashed:', e); chrome.kill(); process.exit(1); });
let A;
