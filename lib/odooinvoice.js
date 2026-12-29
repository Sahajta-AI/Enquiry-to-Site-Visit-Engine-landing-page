// The automatic GST invoice for the application fee (Fee flow 11), and its credit note on a refund. ₹299, GST included, has
// its own Odoo product; ₹352.82 (₹299 + GST, paid before 26 Dec) keeps the old one.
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

const PRODUCT = 'Warm-Chain System Application Fee (incl. GST)';
const OLD_PRODUCT = 'Warm-Chain System Application Fee';
const productFor = (rec) => (rzp.isOldFee(rec) ? OLD_PRODUCT : PRODUCT);
const feeText = (rec) => '₹' + (rzp.amountOf(rec) / 100).toFixed(2);
const JOURNAL = 'Razorpay';
const TTL = 400 * 86400;
const tidy = (s) => String(s || '').replace(/\s+/g, ' ').trim();
const istDate = (ms) => new Date((ms || Date.now()) + 5.5 * 3600 * 1000).toISOString().slice(0, 10);

// The switch: production + a live key + ODOO_V2, and never a test payment
function enabled(rec) {
  return cfg.isProduction() && rzp.isLiveKey(rzp.keyId()) && cfg.odooV2() && odoo.configured() && !!rec && !rec.test;
}

const productId = (name) => odoo.cached('product:' + name, () => odoo.firstId('product.product', [['name', '=', name]]));
const journalId = () => odoo.cached('journal:' + JOURNAL, () => odoo.firstId('account.journal', [['name', '=', JOURNAL]]));
const stateIdOf = (name) => odoo.cached('state:' + name, () => odoo.firstId('res.country.state', [['country_id.code', '=', 'IN'], ['name', '=ilike', name]]));
const indiaId = () => odoo.cached('country:IN', () => odoo.firstId('res.country', [['code', '=', 'IN']]));

// Who the invoice is for. With a GSTIN: the business (a company partner, never a person). Without: the step-3 company (or
// the person, if step 3 was skipped) as an unregistered buyer. The invoice is emailed to its partner, so a partner is
// reused only when its email IS the payer's (Shubhang, 3 and 4 Dec): with a GSTIN, a company with that GSTIN and the
// payer's email; without, the same name and the payer's email. Never by GSTIN or name alone (both are public), so a
// typed GSTIN can never bill or email another customer. A reused partner gets the state, country and GST treatment it
// is missing; a GSTIN is never written onto an existing partner. The project city is never written as their address
// (it is where the project is, not where the business is; Shubhang, 21 Dec).
const m2o = (v) => (Array.isArray(v) ? v[0] : v) || false;
const low = (s) => tidy(s).toLowerCase();

function billing(rec) {
  const c = rec.company || {};
  // Place of supply: the GSTIN's state, else the state they chose (where their business is), else (older records, or
  // finished on WhatsApp) the project city's; step 3 skipped: Karnataka, CGST + SGST (Shubhang, 3 Dec).
  // Fee flow 11 (6 Dec, point 3): step 3 given but none of these (a city we don't recognise): no state is guessed; the
  // invoice is held as a draft and Shubhang sets the place of supply (unless the reused customer already has a state)
  const fromStep3 = gst.stateFor(c);
  const gstin = String(c.gstin || '').toUpperCase();
  const unknownCity = !fromStep3 && !!rec.company;
  return { c, gstin, fromStep3, unknownCity, state: fromStep3 || (unknownCity ? '' : 'Karnataka'), name: tidy(c.company) || tidy(rec.name) };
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
    country_id: await indiaId(),
    l10n_in_gst_treatment: gstin ? 'regular' : (c.company ? 'unregistered' : 'consumer')
  };
  if (gstin) vals.vat = gstin;
  const sid = state ? await stateIdOf(state) : null;
  if (sid) vals.state_id = sid;
  Object.keys(vals).forEach(k => { if (vals[k] === false || vals[k] == null) delete vals[k]; });
  const fields = ['id', 'name', 'email', 'vat', 'state_id', 'country_id', 'l10n_in_gst_treatment'];
  let found = null;
  // Fee flow 11 (6 Dec, small): no GSTIN: the lead's own contact (the person, with the payer's email) is reused, so no
  // duplicate contact is made. Billed to a company: only when that person's company in Odoo has the same name.
  if (vals.email && !gstin) found = await leadContact(rec, c, vals.email, fields).catch(() => null);
  if (!found && vals.email) {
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

async function leadContact(rec, c, email, fields) {
  const lead = await require('./odooleads').leadOfPerson({ email: rec.email, phone: rec.phone, test: false });
  if (!lead) return null;
  const lr = await odoo.searchRead('crm.lead', [['id', '=', lead.id]], ['id', 'partner_id'], { limit: 1, context: { active_test: false } });
  const pid = lr && lr[0] && m2o(lr[0].partner_id);
  if (!pid) return null;
  const pr = await odoo.searchRead('res.partner', [['id', '=', pid]], fields.concat(['is_company', 'parent_id']), { limit: 1 });
  const person = pr && pr[0];
  if (!person || low(person.email) !== email) return null;
  if (!c.company) return person;
  const parent = Array.isArray(person.parent_id) ? low(person.parent_id[1]) : '';
  return parent && parent === low(c.company) ? person : null;
}

async function invoiceOf(paymentId) {
  const rows = await odoo.searchRead('account.move', [['move_type', '=', 'out_invoice'], ['ref', '=', paymentId]],
    ['id', 'name', 'state', 'payment_state', 'partner_id', 'amount_total', 'posted_before', 'is_move_sent', 'create_date', 'write_date', 'write_uid', 'journal_id'], { limit: 1 });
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
// Point 1 (6 Dec): the wizard's button is pressed once only (noRetry); its caller reads the invoice again on an error
// Fee flow 11 (6 Dec): the button gets 30 seconds (Odoo can take 15-20 s to register a payment or send), never two tries
const ACTION_TIMEOUT_MS = 30 * 1000;
let actionTimeoutMs = ACTION_TIMEOUT_MS;
async function wizard(model, moveIds, vals, method) {
  const id = (await odoo.call(model, 'create', { vals_list: [vals], context: onMove(moveIds) }))[0];
  return odoo.call(model, method, { ids: [id], context: onMove(moveIds) }, { noRetry: true, timeoutMs: actionTimeoutMs });
}

// Fee flow 11 (Shubhang, 6 Dec): a press that may still be finishing in Odoo. Before pressing, a "pressed at" mark is
// saved. The next run first looks for what that press makes (the payment by its memo, or is_move_sent) and never presses
// again while Odoo may still be at it (SETTLE_MS): it comes back later. After that, a payment with no match is made again
// (the memo search proves there is none); an email is never sent again blind: Shubhang checks it.
const SETTLE_MS = 5 * 60 * 1000;
class LaterError extends Error {}
const unsureErr = (err) => !err || !err.status || err.status >= 500; // a timeout, a dropped connection, an Odoo error
async function paymentByMemo(memo) {
  for (const field of ['memo', 'ref']) { // Odoo 18+ calls it memo; older ones ref
    try {
      const rows = await odoo.searchRead('account.payment', [[field, '=', memo]], ['id', 'state'], { limit: 1 });
      return (rows && rows[0]) || null;
    } catch (err) { if (field === 'ref') throw err; }
  }
  return null;
}
// Register a payment once: { key } the mark, memo its text, isPaid() reads the move again. Returns true when paid.
async function payOnce(key, memo, isPaid, press) {
  const mark = await store.get(key).catch(() => null);
  if (mark) {
    let found;
    try { found = await paymentByMemo(memo); } catch (err) {
      throw new HeldError('unsure', `the Razorpay payment was being registered, but Odoo couldn't be searched for it (${err.message}), so it was not registered again`, 'invpaysearch:' + key);
    }
    if (found) {
      if (await isPaid()) return true;
      throw new HeldError('unsure', `a payment "${memo}" exists in Odoo, but the invoice isn't shown as paid, so no second payment was made`, 'invpaynotrec:' + key);
    }
    if (Date.now() - mark.at < SETTLE_MS) throw new LaterError('Odoo may still be registering the payment');
  }
  await store.set(key, { at: Date.now() }, { ttl: TTL });
  try {
    await press();
  } catch (err) {
    if (await isPaid()) return true;
    if (unsureErr(err)) throw new LaterError('Odoo didn’t answer in time: ' + err.message);
    await store.del(key).catch(() => {}); // Odoo refused it (4xx): surely nothing was made, the next run may press again
    throw err;
  }
  return true;
}
const POST_WINDOW_MS = 2 * 60 * 1000;
let rereadWaitMs = 3000; // Odoo may still be finishing the first try: a few seconds before reading again
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
async function rereadInvoice(paymentId) {
  await sleep(rereadWaitMs);
  return invoiceOf(paymentId).catch(() => null);
}
const creditOf = async (invId) => ((await odoo.searchRead('account.move', [['move_type', '=', 'out_refund'], ['reversed_entry_id', '=', invId]], ['id', 'state', 'payment_state'], { limit: 1 })) || [])[0] || null;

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
    // Fee flow 11 (Shubhang, 6 Dec): no separate API user (the key is his own login, so the user can't tell us apart).
    // The mark keeps the time we posted; a posted invoice is ours only if its last change (write_date) is within about
    // 2 minutes of that time. Later than that, someone else may have changed it: Shubhang checks it.
    if (inv && inv.state === 'posted' && !(made && made.posted === inv.id) && made && made.posting === inv.id) {
      const untouched = !['paid', 'in_payment'].includes(inv.payment_state) && !inv.is_move_sent;
      const w = Date.parse(String(inv.write_date || '').replace(' ', 'T') + 'Z');
      const near = !!made.postingAt && Number.isFinite(w) && Math.abs(w - made.postingAt) <= POST_WINDOW_MS;
      if (untouched && near) {
        made = Object.assign({}, made, { posted: inv.id });
        await store.set('invmade:' + pid, made, { ttl: TTL });
      } else if (untouched) {
        throw new HeldError('unsure', 'our system was posting it, but it was last changed in Odoo more than 2 minutes after that, so it can’t be told whether you posted it (no payment or email on it yet); nothing more was done', 'invother:' + pid);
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
      const product = await productId(productFor(rec));
      if (!product) throw new Error(`the product "${productFor(rec)}" was not found`);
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
    // The total must be exactly what they paid before it is posted or paid. Alerted once per
    // draft and total, so a draft made again with the same wrong price alerts again
    if (!['paid', 'in_payment'].includes(inv.payment_state) && paise(inv.amount_total) !== rzp.amountOf(rec)) {
      step = 'amount';
      throw new HeldError('amount', `the invoice total is ₹${Number(inv.amount_total || 0).toFixed(2)}, not ${feeText(rec)} (the fee paid)`, `invamount:${pid}:${inv.id}:${paise(inv.amount_total)}`);
    }
    // Refunded meanwhile (a refund while the invoice was being made): never posted. Our draft is removed.
    if (inv.state === 'draft' && await isRefunded(id)) {
      if (deletable(inv, made)) await odoo.call('account.move', 'unlink', { ids: [inv.id] }).catch(() => {});
      await store.del('inv:' + pid).catch(() => {});
      return 'refunded';
    }
    // Point 3 (6 Dec): a city we don't recognise (step 3 given, no GSTIN) and a customer with no state in Odoo: held as a
    // draft, never posted with a guessed place of supply
    // Fee flow 17 (7 Dec, point 13): the same when we know the state but Odoo has no state by that name (stateIdOf found
    // nothing, so the customer got no state): never posted without a place of supply, held as a draft and Shubhang told
    if (inv.state === 'draft') {
      const b = billing(rec);
      const pr = await odoo.searchRead('res.partner', [['id', '=', m2o(inv.partner_id)]], ['id', 'state_id'], { limit: 1 });
      if (!(pr && pr[0] && m2o(pr[0].state_id))) {
        step = 'place of supply';
        if (b.unknownCity) throw new HeldError('state', `no GSTIN or state was given and the project city "${tidy(rec.company.city)}" isn’t one our system recognises, so the place of supply (CGST + SGST or IGST) can’t be set`, 'invstate:' + pid + ':' + short(low(rec.company.city)));
        throw new HeldError('state', `Odoo has no Indian state named "${b.state}" (the place of supply), so the customer has no state and the invoice can’t get the right GST (CGST + SGST or IGST). Please set the customer's state in Odoo`, 'invstate:' + pid + ':' + short(low(b.state)));
      }
    }
    if (inv.state === 'draft') {
      step = 'post';
      made = Object.assign({}, made, { posting: inv.id, postingAt: Date.now() }); // "we are posting", and when (see above)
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
      // Point 1 + 6 Dec: pressed once; a slow Odoo is waited for (never a second payment)
      let latest = null;
      await payOnce('invpressed:' + pid + ':payment', 'Razorpay ' + pid,
        async () => { latest = await rereadInvoice(pid); return !!latest && ['paid', 'in_payment'].includes(latest.payment_state); },
        () => registerPayment(inv.id, rzp.amountOf(rec) / 100, journal, 'Razorpay ' + pid, rec.paidAt));
      inv = latest || (await invoiceOf(pid)) || inv;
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
      const emails = require('./emails');
      const mail = emails.invoiceEmail({ first: emails.firstName(rec.name), oldFee: rzp.isOldFee(rec) });
      // 6 Dec: a "pressed at" mark; a press that may still be finishing is waited for, and never pressed again blind
      const skey = 'invpressed:' + pid + ':send';
      const sent = await store.get(skey).catch(() => null);
      if (sent) {
        const now = await rereadInvoice(pid);
        if (!(now && now.is_move_sent)) {
          if (Date.now() - sent.at < SETTLE_MS) throw new LaterError('Odoo may still be sending the invoice email');
          throw new HeldError('sendcheck', `the invoice email was handed to Odoo ${Math.round((Date.now() - sent.at) / 60000)} minutes ago, but Odoo doesn’t show it as sent, so it was not sent again`, 'invsendcheck:' + pid);
        }
      } else {
        await store.set(skey, { at: Date.now() }, { ttl: TTL });
        try {
          await wizard('account.move.send.wizard', [inv.id], { subject: mail.subject, body: mail.html, mail_partner_ids: [[6, 0, [m2o(inv.partner_id)]]] }, 'action_send_and_print');
        } catch (err) {
          // Point 1 (6 Dec): never a second email. Sent before the error (is_move_sent) -> done
          const now = await rereadInvoice(pid);
          if (!now || !now.is_move_sent) {
            if (unsureErr(err)) throw new LaterError('Odoo didn’t answer in time: ' + err.message);
            await store.del(skey).catch(() => {}); // Odoo refused it: surely not sent
            throw err;
          }
          console.warn('⚠️ [GST invoice email]: Odoo sent it after all (' + logsafe.safe(err.message) + '); not sent again');
        }
      }
      await store.set('invsent:' + pid, { at: Date.now() }, { ttl: TTL });
    }
    const finished = await finish(inv, (made && made.sig) || billSig(rec));
    const stateLine = billing(rec).unknownCity ? ' · place of supply from the customer in Odoo (no state given, the city wasn’t recognised)' : '';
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
    if (err instanceof LaterError) {
      // Odoo may still be finishing a press: looked at again in 5 minutes, nothing pressed twice, no alert yet
      await again(id, SETTLE_MS + 15 * 1000);
      return 'later:odoo-finishing';
    }
    if (err instanceof HeldError) {
      const what = err.kind === 'email' ? 'was NOT emailed' : err.kind === 'sendcheck' ? 'may NOT have been emailed' : err.kind === 'unsure' ? 'was NOT finished' : 'was NOT posted';
      const todo = err.kind === 'sendcheck'
        ? `Please open the invoice in Odoo (reference ${pid}) and check its messages: if the email to ${rec.email} isn't there, send it by hand.`
        : err.kind === 'state'
        ? `Please set the customer's state in Odoo (the draft invoice, reference ${pid}), then post it, register the Razorpay payment and send it to ${rec.email}.`
        : err.kind === 'amount'
        ? `Please check the product's price and taxes and the customer's state in Odoo (Invoices, reference ${pid}), then post it, register the Razorpay payment and send it by hand.`
        : err.kind === 'draft'
          ? `Please update the draft by hand (Invoices, reference ${pid}) to: ${billing(rec).name}${billing(rec).gstin ? ', GSTIN ' + billing(rec).gstin : ''}, place of supply ${billing(rec).state}; then post it, register the Razorpay payment and send it.`
          : err.kind === 'unsure'
            ? `Please check the invoice (reference ${pid}): if you didn't post it, register the Razorpay payment and send it to ${rec.email}.`
            : `Please check the customer on the invoice (reference ${pid}) and send it to ${rec.email} by hand.`;
      await alerts.send(err.kind === 'email' ? 'A GST invoice was not emailed' : err.kind === 'sendcheck' ? 'A GST invoice email needs a check' : err.kind === 'unsure' ? 'A GST invoice needs a check' : 'A GST invoice was left in draft',
        `The GST invoice for ${rec.name}'s ${feeText(rec)} fee ${what}: ${err.message}. ${todo}\n\nName: ${rec.name}\nEmail: ${rec.email}`,
        err.key, { backup: false }).catch(() => {});
      return 'held:' + err.kind;
    }
    await alerts.rateLimited('invoice:' + pid, 6 * 3600, 'A GST invoice could not be made',
      `The GST invoice for a ${feeText(rec)} fee could not be finished (step: ${step}). Please check Odoo (Invoices, reference ${pid}).\n\nOdoo said: ${err.message}\n\nName: ${rec.name}\nEmail: ${rec.email}`, { backup: false }).catch(() => {});
    return 'failed';
  }
}

// Fee flow 11 (Shubhang, 6 Dec, point 2): the daily check (8 am IST, with the Odoo daily cron). Every paid record that
// should get an invoice is listed when it is paid (invpending, by its paid time); one paid over 2 hours ago with no
// finished invoice is issued now (the queue may have failed, or Odoo stayed down past the retries). issue() alerts
// Shubhang on any hold or failure; a record leaves the list once its invoice is done, or it was refunded.
const PENDING = 'invpending';
const SWEEP_DAYS = 5;
async function sweep() {
  const ids = await store.zdueBefore(PENDING, Date.now() - 2 * 3600 * 1000);
  const out = { checked: ids.length, issued: 0, done: 0, held: 0, failed: 0 };
  for (const id of ids) {
    const rec = await store.get('pay:' + id).catch(() => null);
    if (!rec || rec.status !== 'paid' || !rec.paymentId || !enabled(rec) || await store.get('invdone:' + rec.paymentId).catch(() => null)) {
      await store.zrem(PENDING, id).catch(() => {});
      out.done++;
      continue;
    }
    const r = await issue(id, 'daily check').catch(() => 'failed');
    if (r === 'issued' || r === 'refunded' || r === 'late:alerted' || String(r).startsWith('exists')) {
      await store.zrem(PENDING, id).catch(() => {});
      if (r === 'issued') { out.issued++; console.log('🧾 [GST invoice]: issued by the daily check (it had been missed)'); } else out.done++;
      continue;
    }
    if (String(r).startsWith('held')) out.held++; else out.failed++;
    // Fee flow 17 (6 Dec): a held or failing invoice is not checked (and alerted) every day with no end: after
    // SWEEP_DAYS daily checks it leaves the list with one last alert
    const n = await store.incr('invsweeps:' + id, 40 * 86400).catch(() => 0);
    if (n >= SWEEP_DAYS) {
      await store.zrem(PENDING, id).catch(() => {});
      await alerts.send('A GST invoice is still not done: daily checks stopped',
        `The GST invoice for ${rec.name}'s ${feeText(rec)} fee is still not finished after ${n} daily checks (last result: ${r}), so our system has stopped trying. Please finish it in Odoo by hand (Invoices, reference ${rec.paymentId}).\n\nName: ${rec.name}\nEmail: ${rec.email}`,
        'invsweepstop:' + rec.paymentId, { backup: false }).catch(() => {});
      out.stopped = (out.stopped || 0) + 1;
    }
  }
  return out;
}
async function listPending(id, rec) {
  if (enabled(rec)) await store.zadd(PENDING, Number(rec.paidAt) || Date.now(), id).catch(() => {});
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
    `${rec.email} is on TEST_EMAILS but paid ${feeText(rec)} for real on the live site (Razorpay ${rec.paymentId}). Test payments get no GST invoice, so please make one in Odoo by hand, or refund it if it was a test.\n\nName: ${rec.name}`,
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
  const amountPaise = Number(rec.refundPaise || (refund && refund.amount) || rzp.amountOf(rec));
  if (await store.get('creditdone:' + rec.paymentId).catch(() => null)) return 'credited';
  // Fee flow 17 (6 Dec): the in-flight lock lasts 10 minutes (a killed run never blocks the credit note for good);
  // creditdone marks it finished
  if (!(await store.set('credit:' + rec.paymentId, { id, refundId, at: Date.now() }, { nx: true, ttl: 10 * 60 }))) return 'claimed';
  // Fee flow 11 (Shubhang, 6 Dec, point 4): never left undone silently. No invoice yet, or a credit note that fails:
  // Shubhang is told once (per refund), and pay-credit is queued again (every 30 minutes, up to 12 more tries)
  const tryAgain = async (alertTitle, alertText) => {
    await store.del('credit:' + rec.paymentId).catch(() => {});
    await alerts.send(alertTitle, alertText, 'creditalert:' + refundId, { backup: false }).catch(() => {});
    const n = await store.incr('credittries:' + rec.paymentId, 3 * 86400).catch(() => 99);
    if (n <= CREDIT_TRIES) await require('./scheduler').schedule('pay-credit', { key: id }, Date.now() + 30 * 60 * 1000).catch(() => {});
  };
  try {
    const inv = await invoiceOf(rec.paymentId);
    if (!inv || inv.state !== 'posted') {
      await store.del('credit:' + rec.paymentId);
      if (await store.get('inv:' + rec.paymentId).catch(() => null)) {
        await require('./scheduler').schedule('pay-credit', { key: id }, Date.now() + 3 * 60 * 1000).catch(() => {});
        return 'retry';
      }
      // Refunded before a posted invoice exists. If none is ever posted, no credit note is needed (a refund before the
      // invoice stops it being posted); if one appears, the next try makes the credit note
      await tryAgain('A refund came before its GST invoice',
        `${rec.name}'s ${feeText(rec)} fee was refunded before its GST invoice was posted in Odoo, so no credit note was made. Our system will look again every 30 minutes for the next 6 hours and make the credit note if a posted invoice appears. If you post one by hand later, please make its credit note too.\n\nName: ${rec.name}\nEmail: ${rec.email}\nInvoice reference: ${rec.paymentId}\nRefund: ${refundId}`);
      return 'skipped:no-invoice';
    }
    let cn = await creditOf(inv.id);
    // Fee flow 17 (7 Dec, point 12): only a PAID invoice gets a credit note. Refunded between posting the invoice and
    // registering its payment: a paid credit note against an unpaid invoice would leave the books wrong. Held: the
    // invoice's own run (still going) registers the payment, then pay-credit (3 minutes) makes the credit note; with no
    // run going, Shubhang is told once and it is looked at again every 30 minutes.
    if (!cn && !['paid', 'in_payment'].includes(inv.payment_state)) {
      await store.del('credit:' + rec.paymentId).catch(() => {});
      if (await store.get('inv:' + rec.paymentId).catch(() => null)) {
        await require('./scheduler').schedule('pay-credit', { key: id }, Date.now() + 3 * 60 * 1000).catch(() => {});
        return 'retry';
      }
      await tryAgain('A credit note is waiting: its invoice is not paid in Odoo',
        `${rec.name}'s ${feeText(rec)} fee was refunded, but its GST invoice ${inv.name || ''} is posted and not marked paid in Odoo (payment state: ${inv.payment_state || 'unknown'}). A credit note is made only against a paid invoice, so none was made yet. Please register the Razorpay payment on the invoice (or check it); our system looks again every 30 minutes for the next 6 hours and makes the credit note once it is paid.\n\nName: ${rec.name}\nEmail: ${rec.email}\nInvoice reference: ${rec.paymentId}\nRefund: ${refundId}`);
      return 'held:unpaid-invoice';
    }
    if (!cn) {
      try {
        // 17 Dec live test: Odoo refused the wizard without a journal, so the invoice and its own journal are named
        const rev = { reason: 'Refund ' + refundId, move_ids: [[6, 0, [inv.id]]] };
        if (Array.isArray(inv.journal_id) && inv.journal_id[0]) rev.journal_id = inv.journal_id[0];
        await wizard('account.move.reversal', [inv.id], rev, 'refund_moves');
      } catch (err) {
        // Point 1 (6 Dec): never two credit notes: Odoo may have made it before the error
        await sleep(rereadWaitMs);
        if (!(await creditOf(inv.id).catch(() => null))) throw err;
      }
      cn = await creditOf(inv.id);
      if (!cn) throw new Error('the credit note was not found after making it');
    }
    if (cn.state === 'draft') await odoo.call('account.move', 'action_post', { ids: [cn.id] });
    if (!['paid', 'in_payment', 'reversed'].includes(cn.payment_state)) {
      const journal = await journalId();
      await payOnce('creditpressed:' + rec.paymentId + ':' + refundId, 'Razorpay refund ' + refundId,
        async () => { await sleep(rereadWaitMs); const now = await creditOf(inv.id).catch(() => null); return !!now && ['paid', 'in_payment', 'reversed'].includes(now.payment_state); },
        () => registerPayment(cn.id, amountPaise / 100, journal, 'Razorpay refund ' + refundId, Date.now()));
    }
    await store.set('creditdone:' + rec.paymentId, { at: Date.now(), refundId }, { ttl: TTL }).catch(() => {});
    console.log('🧾 [Credit note]: made for a refund');
    return 'credited';
  } catch (err) {
    if (err instanceof LaterError) {
      // Odoo may still be registering the refund: looked at again in 5 minutes, never a second refund payment
      await store.del('credit:' + rec.paymentId).catch(() => {});
      await require('./scheduler').schedule('pay-credit', { key: id }, Date.now() + SETTLE_MS + 15 * 1000).catch(() => {});
      return 'later:odoo-finishing';
    }
    if (err instanceof HeldError) {
      await store.del('credit:' + rec.paymentId).catch(() => {});
      await alerts.send('A credit note needs a check', `The credit note for ${rec.name}'s refund was not finished: ${err.message}. Please check it in Odoo (invoice reference ${rec.paymentId}).`, err.key, { backup: false }).catch(() => {});
      return 'held:' + err.kind;
    }
    console.error('❌ [Credit note]:', logsafe.safe(err.message));
    await tryAgain('A credit note could not be made',
      `A ${feeText(rec)} fee was refunded, but the Odoo credit note could not be finished. Our system will try again every 30 minutes for the next 6 hours; if it still can't, please make it from the invoice (reference ${rec.paymentId}).\n\nOdoo said: ${err.message}`);
    return 'failed';
  }
}
const CREDIT_TRIES = 12;

module.exports = { enabled, issue, creditNote, billTo, billSig, checkTestPaidLive, sweep, listPending, PRODUCT, JOURNAL, _setRereadWaitMs: (ms) => { rereadWaitMs = ms; }, _setActionTimeoutMs: (ms) => { actionTimeoutMs = ms; }, _SETTLE_MS: SETTLE_MS };
