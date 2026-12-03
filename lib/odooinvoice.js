// The automatic GST invoice for the ₹299 + GST (₹352.82) application fee (Fee flow 11), and its credit note on a refund.
// Production only, with a live Razorpay key, with ODOO_V2 on: previews, local copies and test payments write the same
// real Odoo, so they never make an invoice. Every step checks Odoo's state first, so a retry never doubles anything:
//   1. claim inv:{payment_id} (the step-3 submit and the 1-hour fallback share it)
//   2. find the invoice by ref = payment ID, else create it (customer invoice, product "Warm-Chain System Application
//      Fee", billed to the step-3 company / GSTIN / state, or the person's name if step 3 was skipped)
//   3. post it (draft only), 4. register the Razorpay payment (only while unpaid), 5. email it from Odoo (once).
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

// Who the invoice is for. With a GSTIN: the business, found by GSTIN, else made. Without: the step-3 company (or the
// person, if step 3 was skipped) as an unregistered buyer, found by name and email, else made.
async function billTo(rec) {
  const c = rec.company || {};
  // Place of supply: the GSTIN's state, else the city's; step 3 skipped (or a city we don't know): Karnataka, CGST + SGST
  // (Shubhang, 3 Dec). An unknown city still gets the "check the place of supply" line in the Odoo note.
  const fromStep3 = gst.stateFor({ gstin: c.gstin, city: c.city });
  const state = fromStep3 || "Karnataka";
  const vals = {
    name: tidy(c.company) || tidy(rec.name),
    is_company: !!c.company,
    email: String(rec.email || '').trim().toLowerCase(),
    city: tidy(c.city) || false,
    country_id: await indiaId(),
    l10n_in_gst_treatment: c.gstin ? 'regular' : (c.company ? 'unregistered' : 'consumer')
  };
  if (c.gstin) vals.vat = c.gstin;
  const sid = state ? await stateIdOf(state) : null;
  if (sid) vals.state_id = sid;
  Object.keys(vals).forEach(k => { if (vals[k] === false || vals[k] == null) delete vals[k]; });
  const domain = c.gstin ? [['vat', '=', c.gstin]] : [['name', '=', vals.name], ['email', '=', vals.email]];
  const found = await odoo.searchRead('res.partner', domain, ['id'], { limit: 1 });
  const id = found && found[0] ? found[0].id : await odoo.create('res.partner', vals, c.gstin ? ['vat'] : ['name', 'email']);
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

// id: the pay record (lead_event_id). Returns 'issued' | 'exists' | 'skipped:…' | 'claimed' | 'failed'.
async function issue(id, why) {
  const store_ = store;
  const rec = await store_.get('pay:' + id);
  if (!rec || rec.status !== 'paid' || !rec.paymentId) return 'skipped:not-paid';
  if (!enabled(rec)) return 'skipped:off';
  if (!(await store_.set('inv:' + rec.paymentId, { id, why, at: Date.now() }, { nx: true, ttl: TTL }))) return 'claimed';
  let step = 'find';
  try {
    let inv = await invoiceOf(rec.paymentId);
    let partner = null;
    if (!inv) {
      step = 'customer';
      partner = await billTo(rec);
      const product = await productId();
      if (!product) throw new Error(`the product "${PRODUCT}" was not found`);
      step = 'create';
      await odoo.create('account.move', {
        move_type: 'out_invoice', partner_id: partner.id, ref: rec.paymentId, invoice_date: istDate(rec.paidAt),
        invoice_line_ids: [[0, 0, { product_id: product, quantity: 1 }]]
      }, ['ref']);
      inv = await invoiceOf(rec.paymentId);
      if (!inv) throw new Error('the invoice was not found after creating it');
    }
    if (inv.state === 'draft') { step = 'post'; await odoo.call('account.move', 'action_post', { ids: [inv.id] }); inv = await invoiceOf(rec.paymentId); }
    if (inv.state !== 'posted') throw new Error('the invoice is ' + inv.state);
    if (!['paid', 'in_payment'].includes(inv.payment_state)) {
      step = 'payment';
      const journal = await journalId();
      if (!journal) throw new Error(`the "${JOURNAL}" journal was not found`);
      await registerPayment(inv.id, rzp.feePaise() / 100, journal, 'Razorpay ' + rec.paymentId, rec.paidAt);
    }
    if (!(await store_.get('invsent:' + rec.paymentId))) {
      step = 'email';
      // Shubhang's words for this email (3 Dec); Odoo still attaches the invoice PDF from its own template
      const mail = require('./emails').invoiceEmail({ first: String(rec.name || '').trim().split(/\s+/)[0] });
      await wizard('account.move.send.wizard', [inv.id], { subject: mail.subject, body: mail.html }, 'action_send_and_print');
      await store_.set('invsent:' + rec.paymentId, { at: Date.now() }, { ttl: TTL });
    }
    await store_.update('pay:' + id, { invoice: { id: inv.id, name: inv.name, at: Date.now() } });
    const lead = await require('./odooleads').leadOfPerson({ email: rec.email, phone: rec.phone, test: false }).catch(() => null);
    if (lead) {
      const stateLine = partner && !partner.stateKnown ? ' · state not known from the city: check the place of supply' : '';
      await odoo.note(lead.id, `GST invoice ${odoo.esc(inv.name)} sent to ${odoo.esc(rec.email)}${rec.company && rec.company.gstin ? ' (GSTIN ' + odoo.esc(rec.company.gstin) + ')' : ''}${stateLine}`).catch(() => {});
    }
    console.log(`🧾 [GST invoice]: ${inv.name} issued (${why})`);
    return 'issued';
  } catch (err) {
    console.error(`❌ [GST invoice ${step}]:`, logsafe.safe(err.message));
    await store_.del('inv:' + rec.paymentId).catch(() => {}); // the next try (a retry job, or the fallback) picks it up
    await alerts.rateLimited('invoice:' + rec.paymentId, 6 * 3600, 'A GST invoice could not be made',
      `The GST invoice for a ₹299 + GST fee could not be finished (step: ${step}). Please check Odoo (Invoices, reference ${rec.paymentId}).\n\nOdoo said: ${err.message}\n\nName: ${rec.name}\nEmail: ${rec.email}`, { backup: false }).catch(() => {});
    return 'failed';
  }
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
      await wizard('account.move.reversal', [inv.id], { reason: 'Refund ' + refundId, journal_id: false }, 'refund_moves');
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

module.exports = { enabled, issue, creditNote, billTo, PRODUCT, JOURNAL };
