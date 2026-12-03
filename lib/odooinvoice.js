// The automatic GST invoice for the ₹299 + GST (₹352.82) application fee (Fee flow 11), and its credit note on a refund.
// Production only, with a live Razorpay key, with ODOO_V2 on: previews, local copies and test payments write the same
// real Odoo, so they never make an invoice. Every step checks Odoo's state first, so a retry never doubles anything:
//   1. claim inv:{payment_id} for 10 minutes (the step-3 submit and the 1-hour fallback share it); invdone:{payment_id}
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

// Who the invoice is for. With a GSTIN: the business. Without: the step-3 company (or the person, if step 3 was skipped)
// as an unregistered buyer. An existing Odoo partner is reused only when it is surely the same buyer (Shubhang, 3 Dec):
// a GSTIN match also needs the same email or the same name (a typed GSTIN that belongs to another customer must never
// bill them or email them a stranger's invoice); otherwise a new partner is made. A reused partner (e.g. the contact
// made from the lead) gets the state, GST treatment and GSTIN it is missing, so the right tax applies.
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
  const vals = {
    name,
    is_company: !!c.company,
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
  if (gstin) {
    const rows = await odoo.searchRead('res.partner', [['vat', '=', gstin]], fields, { limit: 20 });
    found = (rows || []).find(p => vals.email && low(p.email) === vals.email) || (rows || []).find(p => low(p.name) === low(name)) || null;
  } else {
    const rows = await odoo.searchRead('res.partner', [['name', '=', name], ['email', '=ilike', vals.email]], fields, { limit: 1 });
    found = (rows && rows[0]) || null;
  }
  let id;
  if (found) {
    id = found.id;
    const fix = {};
    if (sid && (!m2o(found.state_id) || (fromStep3 && m2o(found.state_id) !== sid))) fix.state_id = sid;
    if (vals.country_id && !m2o(found.country_id)) fix.country_id = vals.country_id;
    if (!found.l10n_in_gst_treatment || (gstin && found.l10n_in_gst_treatment !== 'regular')) fix.l10n_in_gst_treatment = vals.l10n_in_gst_treatment;
    if (gstin && !found.vat) fix.vat = gstin;
    if (Object.keys(fix).length) await odoo.write('res.partner', [id], fix);
  } else {
    id = await odoo.create('res.partner', vals, gstin ? ['vat', 'email'] : ['name', 'email']);
  }
  return { id, state, stateKnown: !!sid && (!!fromStep3 || !rec.company) };
}

async function invoiceOf(paymentId) {
  const rows = await odoo.searchRead('account.move', [['move_type', '=', 'out_invoice'], ['ref', '=', paymentId]],
    ['id', 'name', 'state', 'payment_state', 'partner_id', 'amount_total'], { limit: 1 });
  return rows && rows[0] ? rows[0] : null;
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
class HeldError extends Error {}

// id: the pay record (lead_event_id). Returns 'issued' | 'exists' | 'late:alerted' | 'held:amount' | 'skipped:…' |
// 'claimed' | 'failed'.
async function issue(id, why) {
  const rec = await store.get('pay:' + id);
  if (!rec || rec.status !== 'paid' || !rec.paymentId) return 'skipped:not-paid';
  if (!enabled(rec)) return 'skipped:off';
  const pid = rec.paymentId;
  const done = await store.get('invdone:' + pid);
  if (done) return lateDetails(id, rec, done);
  if (!(await store.set('inv:' + pid, { id, why, at: Date.now() }, { nx: true, ttl: CLAIM_TTL }))) {
    // Another run is making it right now (e.g. the 1-hour job while step 3 is sent): look again in 3 minutes, so step
    // 3's details are compared with what that run billed
    if (why === 'step 3') await require('./scheduler').schedule('pay-invoice', { key: id }, Date.now() + 3 * 60 * 1000).catch(() => {});
    return 'claimed';
  }
  let step = 'find';
  try {
    let inv = await invoiceOf(pid);
    let partner = null;
    let billed = (await store.get('invbill:' + pid).catch(() => null)) || null;
    // Still a draft: it must be billed with today's details (step 3 may have come since): else it is made again
    if (inv && inv.state === 'draft') {
      step = 'customer';
      partner = await billTo(rec);
      if (m2o(inv.partner_id) !== partner.id || (billed && billed.sig !== billSig(rec))) {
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
      billed = { sig: billSig(rec) };
      await store.set('invbill:' + pid, billed, { ttl: TTL });
      await odoo.create('account.move', {
        move_type: 'out_invoice', partner_id: partner.id, ref: pid, invoice_date: istDate(rec.paidAt),
        invoice_line_ids: [[0, 0, { product_id: product, quantity: 1 }]]
      }, ['ref']);
      inv = await invoiceOf(pid);
      if (!inv) throw new Error('the invoice was not found after creating it');
    }
    // The total must be exactly the fee (APPLICATION_FEE_PAISE, ₹352.82) before it is posted or paid (Shubhang, 3 Dec):
    // a wrong price or tax in Odoo stays a draft, and Shubhang is told
    if (!['paid', 'in_payment'].includes(inv.payment_state) && paise(inv.amount_total) !== rzp.feePaise()) {
      step = 'amount';
      throw new HeldError(`the invoice total is ₹${Number(inv.amount_total || 0).toFixed(2)}, not ₹${(rzp.feePaise() / 100).toFixed(2)} (the fee paid)`);
    }
    if (inv.state === 'draft') { step = 'post'; await odoo.call('account.move', 'action_post', { ids: [inv.id] }); inv = await invoiceOf(pid); }
    if (inv.state !== 'posted') throw new Error('the invoice is ' + inv.state);
    if (!['paid', 'in_payment'].includes(inv.payment_state)) {
      step = 'payment';
      const journal = await journalId();
      if (!journal) throw new Error(`the "${JOURNAL}" journal was not found`);
      await registerPayment(inv.id, rzp.feePaise() / 100, journal, 'Razorpay ' + pid, rec.paidAt);
    }
    if (!(await store.get('invsent:' + pid))) {
      step = 'email';
      // Shubhang's words for this email (3 Dec); Odoo still attaches the invoice PDF from its own template
      const mail = require('./emails').invoiceEmail({ first: String(rec.name || '').trim().split(/\s+/)[0] });
      await wizard('account.move.send.wizard', [inv.id], { subject: mail.subject, body: mail.html }, 'action_send_and_print');
      await store.set('invsent:' + pid, { at: Date.now() }, { ttl: TTL });
    }
    const finished = { id: inv.id, name: inv.name, sig: (billed && billed.sig) || billSig(rec), at: Date.now() };
    await store.set('invdone:' + pid, finished, { ttl: TTL });
    await store.update('pay:' + id, { invoice: { id: inv.id, name: inv.name, at: finished.at } });
    const lead = await require('./odooleads').leadOfPerson({ email: rec.email, phone: rec.phone, test: false }).catch(() => null);
    if (lead) {
      const stateLine = partner && !partner.stateKnown ? ' · state not known from the city: check the place of supply' : '';
      await odoo.note(lead.id, `GST invoice ${odoo.esc(inv.name)} sent to ${odoo.esc(rec.email)}${rec.company && rec.company.gstin ? ' (GSTIN ' + odoo.esc(rec.company.gstin) + ')' : ''}${stateLine}`).catch(() => {});
    }
    console.log(`🧾 [GST invoice]: ${inv.name} issued (${why})`);
    await store.del('inv:' + pid).catch(() => {});
    // Step 3 may have come while it was being made: if the details changed, Shubhang is told
    const now = await store.get('pay:' + id).catch(() => null);
    if (now && billSig(now) !== finished.sig) await lateDetails(id, now, finished);
    return 'issued';
  } catch (err) {
    console.error(`❌ [GST invoice ${step}]:`, logsafe.safe(err.message));
    await store.del('inv:' + pid).catch(() => {}); // the next try (a retry job, or step 3) picks it up
    if (err instanceof HeldError) {
      await alerts.send('A GST invoice was left in draft',
        `The GST invoice for ${rec.name}'s ₹299 + GST fee was NOT posted: ${err.message}. Please check the product's price and taxes and the customer's state in Odoo (Invoices, reference ${pid}), then post it, register the Razorpay payment and send it by hand.\n\nName: ${rec.name}\nEmail: ${rec.email}`,
        'invamount:' + pid, { backup: false }).catch(() => {});
      return 'held:amount';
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
// (which reconciles it). Once per refund. Returns 'credited' | 'skipped:…' | 'claimed' | 'failed'.
async function creditNote(id, refund) {
  const rec = await store.get('pay:' + id);
  if (!rec || !rec.paymentId) return 'skipped:no-record';
  if (!enabled(Object.assign({}, rec, { test: rec.test }))) return 'skipped:off';
  const refundId = String((refund && refund.id) || rec.refundId || 'refund');
  if (!(await store.set('credit:' + refundId, { id, at: Date.now() }, { nx: true, ttl: TTL }))) return 'claimed';
  try {
    const inv = await invoiceOf(rec.paymentId);
    if (!inv) { await store.del('credit:' + refundId); return 'skipped:no-invoice'; }
    const found = await odoo.searchRead('account.move', [['move_type', '=', 'out_refund'], ['reversed_entry_id', '=', inv.id]], ['id', 'state', 'payment_state'], { limit: 1 });
    let cn = found && found[0];
    if (!cn) {
      await wizard('account.move.reversal', [inv.id], { reason: 'Refund ' + refundId }, 'refund_moves');
      cn = (await odoo.searchRead('account.move', [['move_type', '=', 'out_refund'], ['reversed_entry_id', '=', inv.id]], ['id', 'state', 'payment_state'], { limit: 1 }))[0];
      if (!cn) throw new Error('the credit note was not found after making it');
    }
    if (cn.state === 'draft') await odoo.call('account.move', 'action_post', { ids: [cn.id] });
    if (!['paid', 'in_payment', 'reversed'].includes(cn.payment_state)) {
      await registerPayment(cn.id, Number((refund && refund.amount) || rzp.feePaise()) / 100, await journalId(), 'Razorpay refund ' + refundId, Date.now());
    }
    console.log('🧾 [Credit note]: made for a refund');
    return 'credited';
  } catch (err) {
    console.error('❌ [Credit note]:', logsafe.safe(err.message));
    await store.del('credit:' + refundId).catch(() => {});
    await alerts.send('A credit note could not be made',
      `A ₹299 + GST fee was refunded, but the Odoo credit note could not be finished. Please make it from the invoice (reference ${rec.paymentId}).\n\nOdoo said: ${err.message}`,
      'credit:' + refundId, { backup: false }).catch(() => {});
    return 'failed';
  }
}

module.exports = { enabled, issue, creditNote, billTo, billSig, checkTestPaidLive, PRODUCT, JOURNAL };
