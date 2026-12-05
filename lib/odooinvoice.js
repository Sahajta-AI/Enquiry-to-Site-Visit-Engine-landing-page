// The automatic GST invoice for the ₹299 + GST (₹352.82) application fee (Fee flow 11), and its credit note on a refund.
// Production only, with a live Razorpay key, with ODOO_V2 on: previews, local copies and test payments write the same
// real Odoo, so they never make an invoice. Every step checks Odoo's state first, so a retry never doubles anything:
//   1. claim inv:{payment_id} for 10 minutes (a run that finds it claimed looks again in 3 minutes) (the step-3 submit and the 1-hour fallback share it); invdone:{payment_id}
//      marks it finished; step 3 after that is compared with what was billed (lateDetails)
//   2. find the invoice by ref = payment ID, else create it (customer invoice, product "Warm-Chain System Application
//      Fee", billed to the step-3 company / GSTIN / state, or the person's name if step 3 was skipped)
//   3. check the total is exactly the fee, then post it (draft only), 4. register the Razorpay payment (only while unpaid), 5. email it from Odoo (once).
// The product's price, tax and SAC come from Odoo's product; the partner's state picks CGST+SGST or IGST (Odoo's
// fiscal positions "Within Karnataka" / "Inter State"). The Odoo IDs are found by name, never by number.
const cfg = require('./config');
const odoo = require('./odoo');
const store = require('./store');
const alerts = require('./alerts');
const logsafe = require('./logsafe');
const rzp = require('./razorpay');
const gst = require('./gststates');

const PRODUCT = 'Warm-Chain System Application Fee';
const JOURNAL = 'Razorpay';
const TTL = 400 * 86400;
const tidy = (s) => String(s || '').replace(/\s+/g, ' ').trim();
const istDate = (ms) => new Date((ms || Date.now()) + 5.5 * 3600 * 1000).toISOString().slice(0, 10);

// The switch: production + a live key + ODOO_V2, and never a test payment
function enabled(rec) {
  return cfg.isProduction() && rzp.isLiveKey(rzp.keyId()) && cfg.odooV2() && odoo.configured() && !!rec && !rec.test;
}

const productId = () => odoo.cached('product:' + PRODUCT, () => odoo.firstId('product.product', [['name', '=', PRODUCT]]));
const journalId = () => odoo.cached('journal:' + JOURNAL, () => odoo.firstId('account.journal', [['name', '=', JOURNAL]]));
const stateIdOf = (name) => odoo.cached('state:' + name, () => odoo.firstId('res.country.state', [['country_id.code', '=', 'IN'], ['name', '=ilike', name]]));
const indiaId = () => odoo.cached('country:IN', () => odoo.firstId('res.country', [['code', '=', 'IN']]));

// Who the invoice is for. With a GSTIN: the business (a company partner, never a person). Without: the step-3 company (or
// the person, if step 3 was skipped) as an unregistered buyer. The invoice is emailed to its partner, so a partner is
// reused only when its email IS the payer's (Shubhang, 3 and 4 Dec): with a GSTIN, a company with that GSTIN and the
// payer's email; without, the same name and the payer's email. Never by GSTIN or name alone (both are public), so a
// typed GSTIN can never bill or email another customer. A reused partner gets the state, country and GST treatment it
// is missing; a GSTIN is never written onto an existing partner.
const m2o = (v) => (Array.isArray(v) ? v[0] : v) || false;
const low = (s) => tidy(s).toLowerCase();

function billing(rec) {
  const c = rec.company || {};
  // Place of supply: the GSTIN's state, else the city's; step 3 skipped (or a city we don't know): Karnataka, CGST + SGST
  // (Shubhang, 3 Dec). An unknown city still gets the "check the place of supply" line in the Odoo note.
  const fromStep3 = gst.stateFor({ gstin: c.gstin, city: c.city });
  const gstin = String(c.gstin || '').toUpperCase();
  return { c, gstin, fromStep3, state: fromStep3 || 'Karnataka', name: tidy(c.company) || tidy(rec.name) };
}
// What the invoice is billed with: if step 3 later says something else, the invoice has to follow (or Shubhang re-issues)
const billSig = (rec) => { const b = billing(rec); return [low(b.name), b.gstin, b.state].join('|'); };

async function billTo(rec) {
  const { c, gstin, fromStep3, state, name } = billing(rec);
  const isCompany = !!(gstin || c.company);
  const vals = {
    name,
    is_company: isCompany,
    email: String(rec.email || '').trim().toLowerCase(),
    city: tidy(c.city) || false,
    country_id: await indiaId(),
    l10n_in_gst_treatment: gstin ? 'regular' : (c.company ? 'unregistered' : 'consumer')
  };
  if (gstin) vals.vat = gstin;
  const sid = state ? await stateIdOf(state) : null;
  if (sid) vals.state_id = sid;
  Object.keys(vals).forEach(k => { if (vals[k] === false || vals[k] == null) delete vals[k]; });
  const fields = ['id', 'name', 'email', 'vat', 'state_id', 'country_id', 'l10n_in_gst_treatment'];
  let found = null;
  if (vals.email) {
    const domain = gstin
      ? [['vat', '=', gstin], ['is_company', '=', true], ['email', '=ilike', vals.email]]
      : [['name', '=', name], ['is_company', '=', isCompany], ['email', '=ilike', vals.email]];
    const rows = await odoo.searchRead('res.partner', domain, fields, { limit: 5 });
    found = (rows || []).find(p => low(p.email) === vals.email) || null;
  }
  let id;
  if (found) {
    id = found.id;
    const fix = {};
    if (sid && (!m2o(found.state_id) || (fromStep3 && m2o(found.state_id) !== sid))) fix.state_id = sid;
    if (vals.country_id && !m2o(found.country_id)) fix.country_id = vals.country_id;
    if (!found.l10n_in_gst_treatment || (gstin && found.l10n_in_gst_treatment !== 'regular')) fix.l10n_in_gst_treatment = vals.l10n_in_gst_treatment;
    if (Object.keys(fix).length) await odoo.write('res.partner', [id], fix);
  } else {
    id = await odoo.create('res.partner', vals, gstin ? ['vat', 'email'] : ['name', 'email']);
  }
  return { id, state, stateKnown: !!sid && (!!fromStep3 || !rec.company) };
}

// Our own Odoo user (the API key's): the context's uid
const ourUserId = () => odoo.cached('me:uid', async () => {
  const ctx = await odoo.call('res.users', 'context_get', {}).catch(() => null);
  return (ctx && Number(ctx.uid)) || null; // null is not remembered: asked again next time
}).then(v => v || 0).catch(() => 0);

async function invoiceOf(paymentId) {
  const rows = await odoo.searchRead('account.move', [['move_type', '=', 'out_invoice'], ['ref', '=', paymentId]],
    ['id', 'name', 'state', 'payment_state', 'partner_id', 'amount_total', 'posted_before', 'is_move_sent', 'create_date', 'write_date', 'write_uid'], { limit: 1 });
  return rows && rows[0] ? rows[0] : null;
}

// A draft our code may delete: the one it made (invmade), never posted, never edited since (Odoo's write_date still
// equals its create_date, give or take a few seconds of Odoo's own work at creation)
function deletable(inv, made) {
  if (!made || made.moveId !== inv.id || inv.posted_before || (inv.name && inv.name !== '/')) return false;
  const c = Date.parse(String(inv.create_date || '').replace(' ', 'T') + 'Z');
  const w = Date.parse(String(inv.write_date || '').replace(' ', 'T') + 'Z');
  return !!c && !!w && w - c <= 10000;
}

// The wizards run on the invoice (Odoo's own "Register payment", "Send", "Credit note" buttons)
const onMove = (moveIds) => ({ active_model: 'account.move', active_ids: moveIds, active_id: moveIds[0] });
async function wizard(model, moveIds, vals, method) {
  const id = (await odoo.call(model, 'create', { vals_list: [vals], context: onMove(moveIds) }))[0];
  return odoo.call(model, method, { ids: [id], context: onMove(moveIds) });
}

async function registerPayment(moveId, amount, journal, memo, dateMs) {
  await wizard('account.payment.register', [moveId], { journal_id: journal, payment_date: istDate(dateMs), communication: memo, amount }, 'action_create_payments');
}

const CLAIM_TTL = 10 * 60; // inv:{payment_id} is only the in-flight lock now; invdone:{payment_id} marks it finished
const crypto = require('crypto');
const paise = (n) => Math.round(Number(n || 0) * 100);
const short = (s) => crypto.createHash('sha256').update(String(s)).digest('hex').slice(0, 12);
class HeldError extends Error { constructor(kind, msg, key) { super(msg); this.kind = kind; this.key = key; } }
const again = (id, ms) => require('./scheduler').schedule('pay-invoice', { key: id }, Date.now() + ms).catch(() => {});
const isRefunded = async (id) => ((await store.get('pay:' + id).catch(() => null)) || {}).status === 'refunded';

// id: the pay record (lead_event_id). Returns 'issued' | 'exists' | 'exists:by-hand' | 'late:alerted' | 'held:amount' |
// 'held:draft' | 'held:email' | 'refunded' | 'skipped:…' | 'claimed' | 'failed'.
async function issue(id, why) {
  const rec = await store.get('pay:' + id);
  if (!rec || rec.status !== 'paid' || !rec.paymentId) return 'skipped:not-paid';
  if (!enabled(rec)) return 'skipped:off';
  const pid = rec.paymentId;
  const done = await store.get('invdone:' + pid);
  if (done) return lateDetails(id, rec, done);
  if (!(await store.set('inv:' + pid, { id, why, at: Date.now() }, { nx: true, ttl: CLAIM_TTL }))) {
    // Another run is making it right now (the 1-hour job and step 3 at once): look again in 3 minutes, whoever this is,
    // so a failed run is picked up and step 3's details are compared with what was billed
    await again(id, 3 * 60 * 1000);
    return 'claimed';
  }
  let step = 'find';
  const finish = async (inv, sig, extra) => {
    const finished = Object.assign({ id: inv.id, name: inv.name, sig, at: Date.now() }, extra || {});
    await store.set('invdone:' + pid, finished, { ttl: TTL });
    await store.update('pay:' + id, { invoice: { id: inv.id, name: inv.name, at: finished.at } });
    return finished;
  };
  const leadNote = async (text) => {
    const lead = await require('./odooleads').leadOfPerson({ email: rec.email, phone: rec.phone, test: false }).catch(() => null);
    if (lead) await odoo.note(lead.id, text).catch(() => {});
  };
  try {
    let inv = await invoiceOf(pid);
    let made = (await store.get('invmade:' + pid).catch(() => null)) || null; // { moveId, sig, posted }
    let partner = null;

    // Posted, but not by our code: Shubhang made, fixed or sent it by hand (e.g. after a hold). Ours to leave alone:
    // no payment, no email, marked done (Shubhang, 4 Dec)
    // Fee flow 11 (4 Dec night): our own post whose reply was lost (a timeout, or the run died before invmade.posted was
    // saved) must not be taken for Shubhang's. A "we are posting" mark alone isn't proof (our post may have failed and he
    // posted it by hand), so Odoo decides: no payment and no email on it yet, and the last change made by our own API
    // user -> ours, carry on. A payment or an email already there -> his. Can't be told -> alert, never guess.
    if (inv && inv.state === 'posted' && !(made && made.posted === inv.id) && made && made.posting === inv.id) {
      const untouched = !['paid', 'in_payment'].includes(inv.payment_state) && !inv.is_move_sent;
      const me = untouched ? await ourUserId() : 0;
      const by = m2o(inv.write_uid);
      if (untouched && me && by === me) {
        made = Object.assign({}, made, { posted: inv.id });
        await store.set('invmade:' + pid, made, { ttl: TTL });
      } else if (untouched && (!me || !by)) {
        throw new HeldError('unsure', 'it is posted, but Odoo can’t tell whether our system or you posted it (no payment or email on it yet), so nothing more was done', 'invunsure:' + pid);
      } else if (untouched) {
        // Fee flow 11 (5 Dec, point 2): we were posting it, but its last change was by another user or an Odoo job (it
        // may have touched it after our post). Never dropped silently: Shubhang checks it
        throw new HeldError('unsure', 'our system was posting it, but its last change in Odoo was made by another user or an Odoo job, so it can’t be told whether you posted it (no payment or email on it yet); nothing more was done', 'invother:' + pid);
      }
    }
    if (inv && inv.state === 'posted' && !(made && made.posted === inv.id)) {
      if (inv.is_move_sent) await store.set('invsent:' + pid, { at: Date.now(), byHand: true }, { ttl: TTL });
      const finished = await finish(inv, billSig(rec), { byHand: true });
      await leadNote(`GST invoice ${odoo.esc(inv.name)} was posted by hand${inv.is_move_sent ? ' and sent' : ''}: not emailed again by our system`);
      await store.del('inv:' + pid).catch(() => {});
      const now = await store.get('pay:' + id).catch(() => null);
      if (now && billSig(now) !== finished.sig) await lateDetails(id, now, finished);
      return 'exists:by-hand';
    }

    // Still a draft: it must be billed with today's details (step 3 may have come since). Only our own untouched draft
    // is deleted and made again; one edited by hand (or posted once and reset) is left, and Shubhang is told
    if (inv && inv.state === 'draft') {
      step = 'customer';
      partner = await billTo(rec);
      if (m2o(inv.partner_id) !== partner.id || (made && made.sig !== billSig(rec))) {
        if (!deletable(inv, made)) {
          throw new HeldError('draft', `the draft invoice was edited by hand (or posted once and reset), so it was not changed to the new details`, 'invdraft:' + pid + ':' + short(billSig(rec)));
        }
        step = 'redo draft';
        await odoo.call('account.move', 'unlink', { ids: [inv.id] });
        inv = null;
      }
    }
    if (!inv) {
      step = 'customer';
      partner = partner || await billTo(rec);
      const product = await productId();
      if (!product) throw new Error(`the product "${PRODUCT}" was not found`);
      step = 'create';
      const moveId = await odoo.create('account.move', {
        move_type: 'out_invoice', partner_id: partner.id, ref: pid, invoice_date: istDate(rec.paidAt),
        invoice_line_ids: [[0, 0, { product_id: product, quantity: 1 }]]
      }, ['ref']);
      made = { moveId, sig: billSig(rec) };
      await store.set('invmade:' + pid, made, { ttl: TTL });
      inv = await invoiceOf(pid);
      if (!inv) throw new Error('the invoice was not found after creating it');
    }
    // The total must be exactly the fee (APPLICATION_FEE_PAISE, ₹352.82) before it is posted or paid. Alerted once per
    // draft and total, so a draft made again with the same wrong price alerts again
    if (!['paid', 'in_payment'].includes(inv.payment_state) && paise(inv.amount_total) !== rzp.feePaise()) {
      step = 'amount';
      throw new HeldError('amount', `the invoice total is ₹${Number(inv.amount_total || 0).toFixed(2)}, not ₹${(rzp.feePaise() / 100).toFixed(2)} (the fee paid)`, `invamount:${pid}:${inv.id}:${paise(inv.amount_total)}`);
    }
    // Refunded meanwhile (a refund while the invoice was being made): never posted. Our draft is removed.
    if (inv.state === 'draft' && await isRefunded(id)) {
      if (deletable(inv, made)) await odoo.call('account.move', 'unlink', { ids: [inv.id] }).catch(() => {});
      await store.del('inv:' + pid).catch(() => {});
      return 'refunded';
    }
    if (inv.state === 'draft') {
      step = 'post';
      made = Object.assign({}, made, { posting: inv.id }); // "we are posting" (see above: Odoo has the last word)
      await store.set('invmade:' + pid, made, { ttl: TTL });
      try {
        await odoo.call('account.move', 'action_post', { ids: [inv.id] });
      } catch (err) {
        // Fee flow 11 (5 Dec): still a draft after the error -> our post surely failed, so the mark goes. A post by hand
        // later is then plainly his; a posted invoice that still has the mark is ours, or (another user since) an alert
        const now = await invoiceOf(pid).catch(() => null);
        if (now && now.state === 'draft') {
          made = Object.assign({}, made, { posting: null });
          await store.set('invmade:' + pid, made, { ttl: TTL }).catch(() => {});
        }
        throw err;
      }
      made = Object.assign({}, made, { posted: inv.id });
      await store.set('invmade:' + pid, made, { ttl: TTL });
      inv = await invoiceOf(pid);
    }
    if (inv.state !== 'posted') throw new Error('the invoice is ' + inv.state);
    if (!['paid', 'in_payment'].includes(inv.payment_state)) {
      step = 'payment';
      const journal = await journalId();
      if (!journal) throw new Error(`the "${JOURNAL}" journal was not found`);
      await registerPayment(inv.id, rzp.feePaise() / 100, journal, 'Razorpay ' + pid, rec.paidAt);
    }
    // Refunded meanwhile, after posting: no email; the credit note (which found no invoice before) is made now
    if (await isRefunded(id)) {
      await finish(inv, (made && made.sig) || billSig(rec), { refunded: true });
      await store.del('inv:' + pid).catch(() => {});
      await creditNote(id).catch(() => {});
      return 'refunded';
    }
    if (inv.is_move_sent) await store.set('invsent:' + pid, { at: Date.now() }, { ttl: TTL });
    if (!(await store.get('invsent:' + pid))) {
      step = 'email';
      // It goes to the invoice's partner: that must be the payer's own email (Shubhang, 4 Dec), else it is not sent
      const pr = await odoo.searchRead('res.partner', [['id', '=', m2o(inv.partner_id)]], ['id', 'email'], { limit: 1 });
      const to = low(pr && pr[0] && pr[0].email);
      if (to !== low(rec.email)) {
        throw new HeldError('email', `the invoice's customer in Odoo has the email "${to || '(none)'}", not the payer's (${rec.email}), so it was not sent`, 'invemail:' + pid + ':' + short(to));
      }
      // Shubhang's words for this email (3 Dec); Odoo still attaches the invoice PDF from its own template
      const mail = require('./emails').invoiceEmail({ first: String(rec.name || '').trim().split(/\s+/)[0] });
      await wizard('account.move.send.wizard', [inv.id], { subject: mail.subject, body: mail.html, mail_partner_ids: [[6, 0, [m2o(inv.partner_id)]]] }, 'action_send_and_print');
      await store.set('invsent:' + pid, { at: Date.now() }, { ttl: TTL });
    }
    const finished = await finish(inv, (made && made.sig) || billSig(rec));
    const stateLine = partner && !partner.stateKnown ? ' · state not known from the city: check the place of supply' : '';
    await leadNote(`GST invoice ${odoo.esc(inv.name)} sent to ${odoo.esc(rec.email)}${rec.company && rec.company.gstin ? ' (GSTIN ' + odoo.esc(rec.company.gstin) + ')' : ''}${stateLine}`);
    console.log(`🧾 [GST invoice]: ${inv.name} issued (${why})`);
    await store.del('inv:' + pid).catch(() => {});
    // A refund that came during the email: the credit note now
    if (await isRefunded(id)) await creditNote(id).catch(() => {});
    // Step 3 may have come while it was being made: if the details changed, Shubhang is told
    const now = await store.get('pay:' + id).catch(() => null);
    if (now && billSig(now) !== finished.sig) await lateDetails(id, now, finished);
    return 'issued';
  } catch (err) {
    console.error(`❌ [GST invoice ${step}]:`, logsafe.safe(err.message));
    await store.del('inv:' + pid).catch(() => {}); // the next try (a retry job, or step 3) picks it up
    if (err instanceof HeldError) {
      const what = err.kind === 'email' ? 'was NOT emailed' : err.kind === 'unsure' ? 'was NOT finished' : 'was NOT posted';
      const todo = err.kind === 'amount'
        ? `Please check the product's price and taxes and the customer's state in Odoo (Invoices, reference ${pid}), then post it, register the Razorpay payment and send it by hand.`
        : err.kind === 'draft'
          ? `Please update the draft by hand (Invoices, reference ${pid}) to: ${billing(rec).name}${billing(rec).gstin ? ', GSTIN ' + billing(rec).gstin : ''}, place of supply ${billing(rec).state}; then post it, register the Razorpay payment and send it.`
          : err.kind === 'unsure'
            ? `Please check the invoice (reference ${pid}): if you didn't post it, register the Razorpay payment and send it to ${rec.email}.`
            : `Please check the customer on the invoice (reference ${pid}) and send it to ${rec.email} by hand.`;
      await alerts.send(err.kind === 'email' ? 'A GST invoice was not emailed' : err.kind === 'unsure' ? 'A GST invoice needs a check' : 'A GST invoice was left in draft',
        `The GST invoice for ${rec.name}'s ₹299 + GST fee ${what}: ${err.message}. ${todo}\n\nName: ${rec.name}\nEmail: ${rec.email}`,
        err.key, { backup: false }).catch(() => {});
      return 'held:' + err.kind;
    }
    await alerts.rateLimited('invoice:' + pid, 6 * 3600, 'A GST invoice could not be made',
      `The GST invoice for a ₹299 + GST fee could not be finished (step: ${step}). Please check Odoo (Invoices, reference ${pid}).\n\nOdoo said: ${err.message}\n\nName: ${rec.name}\nEmail: ${rec.email}`, { backup: false }).catch(() => {});
    return 'failed';
  }
}

// The invoice was already sent, and step 3 came (or changed) after it: e.g. they booked the next day from the "Pick your
// time" email, after the 1-hour job. A sent invoice is never changed by our code: Shubhang re-issues it if needed.
async function lateDetails(id, rec, done) {
  const sig = billSig(rec);
  if (!done.sig || done.sig === sig) return 'exists';
  const key = 'invlate:' + rec.paymentId + ':' + crypto.createHash('sha256').update(sig).digest('hex').slice(0, 12);
  if (!(await store.set(key, 1, { nx: true, ttl: TTL }).catch(() => false))) return 'exists';
  const b = billing(rec);
  const text = `The GST invoice ${done.name || ''} was already sent before ${rec.name} gave these company details, so it doesn't show them. If they need them on it, please re-issue it in Odoo (a credit note, then a new invoice).\n\nCompany: ${b.c.company || '(none)'}\nGSTIN: ${b.gstin || '(none)'}\nPlace of supply: ${b.state}\nEmail: ${rec.email}\nInvoice reference: ${rec.paymentId}`;
  await alerts.send('Company details came after the GST invoice', text, key, { backup: false }).catch(() => {});
  const lead = await require('./odooleads').leadOfPerson({ email: rec.email, phone: rec.phone, test: false }).catch(() => null);
  if (lead) await odoo.note(lead.id, `Company details came after GST invoice ${odoo.esc(done.name || '')} was sent: re-issue it if they need ${b.gstin ? 'GSTIN ' + odoo.esc(b.gstin) : 'the company name'} on it`).catch(() => {});
  return 'late:alerted';
}

// Fee flow 11 point 5: a TEST_EMAILS address paid real money on production with the live key. It gets no GST
// invoice (test payments never touch Odoo's books), so Shubhang is told to make one by hand or refund it.
async function checkTestPaidLive(rec) {
  if (!rec || !rec.test || !cfg.isProduction() || !rzp.isLiveKey(rzp.keyId())) return false;
  await alerts.send('A test email paid real money',
    `${rec.email} is on TEST_EMAILS but paid ₹${(rzp.feePaise() / 100).toFixed(2)} for real on the live site (Razorpay ${rec.paymentId}). Test payments get no GST invoice, so please make one in Odoo by hand, or refund it if it was a test.\n\nName: ${rec.name}`,
    'testpaidlive:' + rec.paymentId, { backup: false }).catch(() => {});
  return true;
}

// On a refund: a credit note against the invoice, posted, with the refund registered on the Razorpay journal
// (which reconciles it). Once per payment's refund. The amount is the TOTAL refunded (part refunds that add up to the
// fee: rec.refundPaise). If the invoice is still being made, it tries again in 3 minutes (and issue() makes the credit
// note itself if it finishes after the refund). Returns 'credited' | 'retry' | 'skipped:…' | 'claimed' | 'failed'.
async function creditNote(id, refund) {
  const rec = await store.get('pay:' + id);
  if (!rec || !rec.paymentId) return 'skipped:no-record';
  if (!enabled(Object.assign({}, rec, { test: rec.test }))) return 'skipped:off';
  const refundId = String(rec.refundId || (refund && refund.id) || 'refund');
  const amountPaise = Number(rec.refundPaise || (refund && refund.amount) || rzp.feePaise());
  if (!(await store.set('credit:' + rec.paymentId, { id, refundId, at: Date.now() }, { nx: true, ttl: TTL }))) return 'claimed';
  try {
    const inv = await invoiceOf(rec.paymentId);
    if (!inv || inv.state !== 'posted') {
      await store.del('credit:' + rec.paymentId);
      if (await store.get('inv:' + rec.paymentId).catch(() => null)) {
        await require('./scheduler').schedule('pay-credit', { key: id }, Date.now() + 3 * 60 * 1000).catch(() => {});
        return 'retry';
      }
      return 'skipped:no-invoice';
    }
    const found = await odoo.searchRead('account.move', [['move_type', '=', 'out_refund'], ['reversed_entry_id', '=', inv.id]], ['id', 'state', 'payment_state'], { limit: 1 });
    let cn = found && found[0];
    if (!cn) {
      await wizard('account.move.reversal', [inv.id], { reason: 'Refund ' + refundId }, 'refund_moves');
      cn = (await odoo.searchRead('account.move', [['move_type', '=', 'out_refund'], ['reversed_entry_id', '=', inv.id]], ['id', 'state', 'payment_state'], { limit: 1 }))[0];
      if (!cn) throw new Error('the credit note was not found after making it');
    }
    if (cn.state === 'draft') await odoo.call('account.move', 'action_post', { ids: [cn.id] });
    if (!['paid', 'in_payment', 'reversed'].includes(cn.payment_state)) {
      await registerPayment(cn.id, amountPaise / 100, await journalId(), 'Razorpay refund ' + refundId, Date.now());
    }
    console.log('🧾 [Credit note]: made for a refund');
    return 'credited';
  } catch (err) {
    console.error('❌ [Credit note]:', logsafe.safe(err.message));
    await store.del('credit:' + rec.paymentId).catch(() => {});
    await alerts.send('A credit note could not be made',
      `A ₹299 + GST fee was refunded, but the Odoo credit note could not be finished. Please make it from the invoice (reference ${rec.paymentId}).\n\nOdoo said: ${err.message}`,
      'credit:' + refundId, { backup: false }).catch(() => {});
    return 'failed';
  }
}

module.exports = { enabled, issue, creditNote, billTo, billSig, checkTestPaidLive, PRODUCT, JOURNAL };
