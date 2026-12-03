# Enquiry-to-Site-Visit Engine — Sahajta AI Solutions

> **High-Converting Lead Intake, Automated Qualification, Live Cal.com Booking & Relational Odoo CRM Pipeline for Residential Developers.**

---

## 🌟 Overview

The **Enquiry-to-Site-Visit Engine** is an end-to-end conversion funnel built for real estate developers and sales teams. It captures high-intent buyers, qualifies them through an interactive 4-step intake wizard, embeds live strategy call scheduling via Cal.com, syncs relational lead cards into Odoo CRM, and tracks full-funnel conversion drop-offs on Meta Pixel.

---

## ✨ Key Features

- **3-Step Booking Pop-up with the ₹299 Application Fee (Fee flow 05 to 08)**:
  - Step 1: name, work email, WhatsApp, the tick box, then Razorpay (test keys on previews and local copies, live keys on Production only)
  - Step 2: pick a time (7 days); only with a payment the server has checked with Razorpay
  - Step 3: company details (optional; skipping keeps the booking), then `/thank-you`
- **Relational Odoo CRM Integration (`res.partner` & `crm.lead`)**:
  - 100% relational: Checks existing contacts by email in `res.partner` (Read-only).
  - Creates new Contact records when needed and links `partner_id` to `crm.lead`.
  - Posts clean HTML Log Notes to the right-side Chatter feed (also: paid, refunded, company details, paid but no time picked).
- **Meta events (Fee flow 08; names exactly as listed)**:
  - Browser + server, one event ID: `Lead` ({lead_event_id}, "Step 1: details"), `InitiateCheckout` ({id}-checkout, ₹352.82), `PaymentFailed` ({id}-fail-{n}), `Purchase` ({id}-pay, ₹352.82 = ₹299 + GST, "Application fee"), `Schedule` ("Clarity Call booked"), `CompanyFormDone` ({id}-company)
  - Browser only: `PageView`, `VSLStart`, `VSLProgress`, `TestimonialPlay`, `BookMyCallClick`, `PopupOpen`, `CalendarView`, `FollowUpPayClick`, `FollowUpSlotClick`, `ConfirmWhatsApp`, `PreCallVideoStart`, `PreCallVideo90`, `RescheduleOpen`, `Rescheduled`, `DemoTap`
  - Server only (from Odoo): `QualifiedAfterCall` ({id}-qualified), `DealClosed` ({id}-won; was "Purchase", an old "Purchase" mark counts as sent)
  - Removed: `FormStep`, `QualifiedBooking`
- **Widescreen Video & Screenshot Testimonials**:
  - High-performance 2-column video player grid with full native controls (Seek bar, Volume, Fullscreen).
  - 12-card verified review screenshot proof gallery.
- **Complete Legal Suite**:
  - Privacy Policy, Terms & Conditions, Cookie Policy, Disclaimer, Support & Contact, Data Request & Deletion.

---

## 💻 Local Development Setup

1. **Clone Repository**:
   ```bash
   git clone https://github.com/saiyash07/SahajtaLandingPage.git
   cd SahajtaLandingPage
   ```

2. **Install Dependencies**:
   ```bash
   npm install
   ```

3. **Start Local Server**:
   ```bash
   npm start
   # or node server.js
   ```
   Open `http://localhost:3000` in your browser.

---

## ☁️ Deploying to Vercel

1. Import this repository into **Vercel** (`https://vercel.com/new`).
2. Add your **Environment Variables** in the Vercel dashboard under **Project Settings > Environment Variables**.
3. Deploy! `vercel.json` will automatically configure Serverless Express API routes (`/api/*`) and static page serving.

---

## 💳 The ₹299 fee: setup (Fee flow 06 and 07)

Environment variables (Vercel, per environment; test keys on Preview and local, live keys on Production only, never a
live fallback: a `rzp_live_` key on a preview is refused). Keys come from Shubhang through 1Password, never chat or email.

- `RAZORPAY_KEY_ID`, `RAZORPAY_KEY_SECRET`, `RAZORPAY_WEBHOOK_SECRET`
- `APPLICATION_FEE_PAISE` (optional, default `35282` = ₹299 + 18% GST = ₹352.82; leave it unset, or set it to 35282)

Razorpay dashboard:

1. **Webhook**: `{SITE_URL}/api/razorpay-webhook` with the events `payment.captured`, `payment.failed`, `order.paid`,
   `refund.processed` and the same secret as `RAZORPAY_WEBHOOK_SECRET`. Live webhook: Production only. Test-mode
   webhook: a stable preview address with the Vercel bypass secret (as for QStash).
2. **Payment capture**: automatic (a payment only counts once it is captured).
3. **Email**: Razorpay's checkout requires it, so the page fills in the step-1 email and number and locks them
   (Shubhang, 2 Dec). Razorpay's receipt may go out; our GST invoice from Odoo goes too. If Razorpay support makes
   the email optional, it goes back to sending no email.

Cal.com: make the Lead Conversion Clarity Call event **hidden**, so only our booking API can book it. Any booking without
`paid = yes` in its metadata alerts Shubhang and gets an "Unpaid booking" note in Odoo.

What the server keeps (90 days): `pay:{lead_event_id}` (the payment and the booking it made), `order:{order_id}`,
`paidonce:{payment_id}` (whoever sets it sends Purchase, the Odoo note and the recovery email, once),
`paidemail:` / `paidphone:` (an unused payment carries over to a new visit by the same email OR WhatsApp number),
`paycode:` (the "Pick your time" link, 30 days).

---

## ↩️ Switching back to the free call (no ₹299 fee)

The fee flow is built on the `fee-flow` branch. The last free-call version (no fee) is the git tag **`free-call-v1`**
(commit `e88f6c4`, live on warmchain.sahajta.com on 30 Nov 2026). There is no on/off switch in the code: the tag is the switch.

To go back to the free call:

1. **Vercel:** Project → Deployments, find the production deployment of commit `e88f6c4` (tag `free-call-v1`) and use
   **Instant Rollback** (or "Promote to Production"). If it is no longer listed, deploy the tag:
   `git checkout free-call-v1` and redeploy that commit to production.
2. **Cal.com:** set the Lead Conversion Clarity Call event back to **public** (the fee flow hides it so nobody can book
   around the payment).
3. **Razorpay:** Dashboard → Settings → Webhooks → **pause** (disable) the webhook to our site, so no payment events
   reach the free-call version.
4. Check warmchain.sahajta.com: the buttons say "Check if you qualify" and a test booking goes through without payment.

To go forward again: promote the latest `fee-flow`/`main` production deployment, make the Cal.com event hidden again,
and turn the Razorpay webhook back on.

---

## 🛡️ License & Contact

Developed for **Sahajta AI Solution Pvt Ltd**. All rights reserved.
- Owner: Shubhang Sethi (`shubhang@sahajta.com`)
