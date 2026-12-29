# Enquiry-to-Site-Visit Engine — Sahajta AI Solutions

> **High-Converting Lead Intake, Automated Qualification, Live Cal.com Booking & Relational Odoo CRM Pipeline for Residential Developers.**

---

## 🌟 Overview

The **Enquiry-to-Site-Visit Engine** is the booking site for Sahajta AI's Lead Conversion Clarity Call. A visitor
gives their details, pays the application fee (₹299, GST included) through Razorpay, picks a time (Cal.com, booked
by our server only after a confirmed payment), and can add company details. Every step lands in Odoo CRM and on Meta
(Pixel + Conversions API, one event ID each), with automatic emails from Shubhang's Gmail.

The flow, end to end:

1. **Step 1** (pop-up): name, work email, WhatsApp, the tick box → Razorpay checkout (email and number filled in and locked).
2. **Payment** checked on the server (signature + Razorpay's own record: captured, its order's own amount, INR, our order), counted
   once whether the page, the redirect or the webhook reports it first.
3. **Step 2**: pick a time (7 days) → the server books Cal.com with `paid = yes` in the booking's metadata.
4. **Step 3** (required; GSTIN is the only optional field; since 28 Dec one form for the pop-up and the thank-you page,
   `public/js/details-form.js`, on two screens): company, what they do, city, business state, leads a month (a number),
   GSTIN; then where leads come from, CRM, first call time → Odoo lead details and the GST invoice. The number is put in
   Odoo's old ranges (stars, the Studio field); the number itself is in the note. A page still open with the form before
   that (role, leads range, problem) still saves, by the old rules. The state box (under the city) is
   filled from a city we know (`public/js/gst-states.js`, the browser's copy of `lib/gststates.js`; a test checks they
   match) and can be changed; for a city we don't know (e.g. "Delhi NCR") it is empty and must be picked; it is hidden
   while there is no city yet, or a whole GSTIN gives the state. Place of supply: the GSTIN's state, else the chosen state, else (older records)
   the city's, else the invoice is held for Shubhang. The city is never written as the customer's address.
5. **/thank-you**: "Payment received", confirm on WhatsApp; moving the call is limited to 2 moves,
   counted on our server.

Not paid 15 minutes after step 1: four follow-up emails (+15 min, +8 h, +24 h, +48 h; stop on payment, booking,
reply or bounce). Paid but no time picked: "Pick your time" emails at +5 min and +24 h. A real payment on Production
gets a posted GST invoice from Odoo (step 3's GSTIN and state; Karnataka when step 3 is skipped), and a refund gets a
credit note.

---

## ✨ Key Features

- **3-Step Booking Pop-up with the ₹299 Application Fee (Fee flow 05 to 08)**:
  - Step 1: name, work email, WhatsApp, the tick box, then Razorpay (test keys on previews and local copies, live keys on Production only)
  - Step 2: pick a time (7 days); only with a payment the server has checked with Razorpay
  - Step 3: company details (required to finish: it can't be closed; if the save fails twice they go on to `/thank-you`,
    whose top box asks again, and the details emails remind them), then `/thank-you`
- **Emails (Shubhang's words, in `lib/emails.js`)**: booking email (with "We’ve received your ₹299 (incl. GST) application fee"
  and "not a free consultation"), unpaid follow-up #1–#4 (`NUDGES_ENABLED`), paid-but-no-time #1–#2 (two separate
  emails, the second is not a reply), the GST invoice email (sent by Odoo with the PDF)
- **Reschedule limit (Fee flow 13)**: 2 moves per paid booking, the lead's moves only (a move Shubhang makes himself in
  Cal.com, rescheduledBy = the host, isn't counted). Each counted move takes a numbered slot on our server at once, so
  two quick moves can't both pass; our picker refuses the third; a move through Cal.com's own link past the limit alerts
  Shubhang; a host cancel or a no-show (a new booking) starts the count again
- **Relational Odoo CRM Integration (`res.partner` & `crm.lead`)**:
  - 100% relational: Checks existing contacts by email in `res.partner` (Read-only).
  - Creates new Contact records when needed and links `partner_id` to `crm.lead`.
  - Posts clean HTML Log Notes to the right-side Chatter feed (also: paid, refunded, company details, paid but no time picked).
- **Meta events (Fee flow 08; names exactly as listed)**:
  - Browser + server, one event ID: `Lead` ({lead_event_id}, "Step 1: details"), `InitiateCheckout` ({id}-checkout, ₹299), `PaymentFailed` ({id}-fail-{n}), `Purchase` ({id}-pay, what they paid: ₹299, "Application fee"), `Schedule` ("Clarity Call booked"), `CompanyFormDone` ({id}-company)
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
live fallback: a `rzp_live_` key on a preview is refused, and a `rzp_test_` key on Production is refused too: nobody can pay there until the live key is set). Keys come from Shubhang through 1Password, never chat or email.

- `RAZORPAY_KEY_ID`, `RAZORPAY_KEY_SECRET`, `RAZORPAY_WEBHOOK_SECRET`
- `APPLICATION_FEE_PAISE` (optional, default `29900` = ₹299, GST included; leave it unset). Before 26 Dec 2026 the fee was ₹352.82: each order and pay record keeps its own `amount`, and one without an amount means ₹352.82 (it keeps the old Odoo product, and its emails name no amount). An unpaid ₹352.82 order is never opened again: Razorpay is asked if it was paid, and if not a new ₹299 order is made

Razorpay dashboard:

1. **Webhook**: `{SITE_URL}/api/razorpay-webhook` with the events `payment.captured`, `payment.failed`,
   `payment.authorized` (a payment still authorised after 10 minutes alerts Shubhang), `order.paid`, `refund.processed`
   and the same secret as `RAZORPAY_WEBHOOK_SECRET`. Live webhook: Production only. Test-mode
   webhook: a stable preview address with the Vercel bypass secret (as for QStash).
2. **Payment capture**: automatic (a payment only counts once it is captured).
3. **Email**: Razorpay's checkout requires it, so the page fills in the step-1 email and number and locks them
   (Shubhang, 2 Dec). Razorpay's receipt may go out; our GST invoice from Odoo goes too. If Razorpay support makes
   the email optional, it goes back to sending no email.

Cal.com: make the Lead Conversion Clarity Call event **hidden**, so only our booking API can book it. Any booking without
`paid = yes` in its metadata alerts Shubhang and gets an "Unpaid booking" note in Odoo.

What the server keeps (90 days): `pay:{lead_event_id}` (the payment and the booking it made), `order:{order_id}`,
`paidonce:{payment_id}` (whoever sets it sends Purchase, the Odoo note and the recovery email, once),
`paidemail:` / `paidphone:` (who has an unused payment: a new step 1 by the same email OR number gets no order, "You've
already paid", and the "Pick your time" link at once by email to the payer; it never lets the new visit book; it also
stops the unpaid follow-up),
`paycode:` (the "Pick your time" link, 30 days), `payorderlock:` (one Razorpay order per visit, even from two tabs).

Coming back after paying (Shubhang, 4 Dec: once someone has paid, every path brings them to step 2, and nobody pays
twice): the browser keeps the visit id and a "paying" flag in localStorage for 24 hours as well as sessionStorage (a UPI
app often returns as a reloaded or new tab), and asks /api/pay/status on load, on returning to the tab (visibility,
pageshow, focus) and whenever the pop-up opens: paid -> step 2 (booked -> /thank-you); a payment still going on ->
"Confirming your payment". Closing Razorpay's window never says "no money was taken" until Razorpay shows no payment
or only a failed one on the order (status `attempt`: none / failed / pending); before checkout opens again the order
is always checked with Razorpay. /api/pay/order has no bot check (a fast real person is never refused a payment);
/api/lead still has one (Fee flow 05 point 11): a filled trap field or a form sent in under 1.5 seconds marks the lead
"possible bot" (it is still saved, but gets no server Meta Lead until they pay and no unpaid follow-up emails).
"Pick your time" emails at 5 minutes and 24 hours (two separate emails).
Rule for all payment work (Shubhang, 4 Dec night): never miss a payer. A payment is refused only for "already paid"
(this person's recorded unused payment) or "already booked" (an upcoming call); in every other doubt they can pay (a
second payment elsewhere just raises "They may have paid twice"). "Checking your payment…" shows "We're still
checking. We'll email you as soon as it's confirmed" with "Try again" after 30 seconds and keeps checking in the
background (a payment that lands goes to step 2). A refunded visit gets a new order. "Already paid" emails the link
first, then says "We've just emailed you…" (or "Check your email…" when the hourly cap skipped it), with "Didn't get
the email? WhatsApp us"; a different typed email alerts Shubhang with both emails and the link. The email check warns
once and never blocks, and Pay never waits for it (an answer that isn't here yet is used at the next tap). Pay doesn't
wait for /api/lead either: /api/pay/order saves the same lead after its reply when /api/lead didn't arrive (or came with
other details), and Lead goes to Meta once for the same details (`leadevent:`). Razorpay's script gets 10 seconds and one
more try. Someone who comes back unpaid within 24 hours in the same browser, with step 1's details gone (an in-app
browser was closed), gets "Welcome back" and pays with the saved details (`follow_code: 'saved'`): the page shows
only the first name (/api/pay/followup), Razorpay's window opens with the saved email and number (they come with
/api/pay/order's reply, as for the emailed pay links), and nothing personal stays on the phone once the tab is closed:
only the visit id (step 1's details are kept in that tab's sessionStorage alone). /api/lead keeps every lead (a trap or a very fast form is marked "possible bot" in Odoo, with
no Meta Lead and no unpaid follow-up; more than 20 forms from one address in 10 minutes are still saved, with no unpaid
follow-up and one alert to Shubhang). Every payment that can't start (Razorpay refuses the order, keys not
set, the store fails) alerts Shubhang per person. "Try again" on the visit's own order doesn't count toward the IP limit
(100 orders in 10 minutes), and a request without an IP isn't limited by IP. A payer Shubhang books by hand in Cal.com
(same email or number) has their unused payment used for that booking. A no-show (Odoo Lost reason "No-show") is matched
by email or WhatsApp number.

Step 2 shows only the next 7 days. Step 3 has its own progress bar (it starts half full), "Next" and "Finish booking",
then "You are all set, {name}" with the call's time for 1.6 seconds, only after the server saved it. What they typed is
kept in the tab (`sv_form`) for a reload and for the thank-you page. It can't be closed (no ×, no tap outside, no Escape); a save that fails twice goes on
to the thank-you page and alerts Shubhang with the typed answers. After a booking every way back (reload, Back, the
buttons, a /?p= or /?d= link) lands on the thank-you page, where a box at the very top asks for step 3 and opens the form
right there (public/js/details-form.js) until it is filled ("✓ Details received."); the emailed link is
/thank-you?d=code. "Complete your details" emails (Shubhang's copy): "One small step before our call" 30 minutes after booking,
and "Your details are still missing" 24 hours before the call (3 hours if the call is sooner), each only while step 3 is
empty and the booking is on. A /?p= link still opens step 3 after its booking until step 3 is saved. A failed step-3
save stays on step 3 ("We couldn't save this. Please try again"). The browser stops treating a visit as booked once
the booking is cancelled or the call is over.

Step 3 and the WhatsApp inbox (`lib/inbox.js`; a separate app, sahajta-whatsapp-inbox.vercel.app, that messages people
before their call): step 3's answers go there, and what they answer on WhatsApp comes back, so nobody is asked twice.
- **Half filled:** the form saves the answers so far to `/api/company-partial` (after a tap, after leaving a box, when
  the page closes). They are kept in `answers.form` on the pay record, apart from `company` (= step 3 is finished).
- **Out:** each save, full or half filled, goes to the inbox's `/api/bookings/answers` after the reply, signed
  (`x-sahajta-signature`: hex HMAC-SHA256 of the body with `SITE_SHARED_SECRET`). Never the GSTIN or a payment detail.
  No answer, a 5xx or a 429: tried again after 2, 10, 30 and 120 minutes, then one alert. Any other refusal: one alert,
  no retry.
- **In:** `POST /api/whatsapp-answers`, signed the same way (wrong: 401; `SITE_SHARED_SECRET` not set: 503). The booking
  is found by `booking_uid` (also after a move), then the email, then the number; none: 200 with `matched: false`. Kept
  in `answers.whatsapp`. The form's answer always wins.
- **Step 3 is finished** by "Finish booking"; or when the form and WhatsApp together have every required answer (`NEW_FORM`, or
  `OLD_FORM` for the form before 28 Dec, in `lib/payments.js`); or
  when the inbox sends `complete: true`. Without the button it does the same as with it, once (emails stop, Odoo, the
  GST invoice, `CompanyFormDone` with the buyer's own IP and browser), and the Odoo note says what came from WhatsApp.
  All on the form but never pressed: finished 30 minutes later. Only some: Odoo gets those 30 minutes later, in one
  note ("not finished"), and the details emails go on.
- **A new form question** needs no server change: any extra field the form sends (up to 20, 300 characters each) is
  saved, sent to the inbox and written in the Odoo note.

Refunds: only a full refund of the payment the booking was made with marks it refunded (no booking with it, a credit
note in Odoo). Refunding a double charge, or a part of the fee, changes nothing: an Odoo note and an alert to Shubhang.
A captured payment that can't be matched to a visit alerts Shubhang once ("Money taken but not counted").

GST invoice safety (Fee flow 11 review): the draft is posted only if its total is exactly what they paid, else it stays a draft and Shubhang is alerted. A draft made before step 3 is made again with the step-3
company, GSTIN and state (only our own untouched draft is deleted; one edited by hand, or posted once and reset, is left
and Shubhang is alerted); once the invoice is sent, later step-3 details only alert Shubhang to re-issue it. A partner
is reused only when its email is the payer's (with a GSTIN: a company with that GSTIN; never a person, never by GSTIN
or name alone), and the invoice is emailed only if its customer's email is the payer's. An invoice posted by hand (e.g.
after a hold) is marked done and never emailed again. A refund while the invoice is being made stops the email, and the
credit note follows (for the total refunded). A TEST_EMAILS address paying for real on production gets no invoice, and
Shubhang is alerted.

---

## ✅ Go-live checklist (fee flow)

Before `fee-flow` is merged to `main` (only after the row 17 QA passes, Shubhang says go and the new VSL is up):

1. **Razorpay**: live `RAZORPAY_KEY_ID` / `RAZORPAY_KEY_SECRET` on Production only (previews keep the test keys; a
   `rzp_test_` key on Production is refused); a **live-mode** webhook to `https://warmchain.sahajta.com/api/razorpay-webhook`
   with `payment.captured`, `payment.failed`, `payment.authorized`, `order.paid`, `refund.processed` and the live
   `RAZORPAY_WEBHOOK_SECRET`; **auto-capture on in Live mode** (Settings → Payment capture). `APPLICATION_FEE_PAISE`
   unset.
2. **Cal.com**: the Lead Conversion Clarity Call event **hidden** (no booking around the payment); the test event's
   webhook pointed back at Production.
3. **Odoo**: `ODOO_V2` on; one real ₹299 payment end to end with Shubhang (invoice → email → refund → credit
   note), checking `res.users` `context_get` and the send wizard fields on the real Odoo.
4. **Emails**: `NUDGES_ENABLED=1` in Production. `NUDGE_DAILY_LIMIT` set for the expected ad traffic (Fee flow 12;
   unset means 200 new unpaid sequences a day; Gmail sends up to 2,000 a day). Raise it if the "daily limit reached"
   alert comes on a day with real traffic.
5. **Tracking**: `NEW_TRACKING=on` is **required** (Fee flow 17, 7 Dec): without it the server sends no Purchase to
   Meta and the browser fires none either, so ad spend can't be optimised on payments. Set it once the updated policy
   pages are live (they go live with this merge).
6. **Every Production variable set** in Vercel (Production scope), checked one by one:
   - `SITE_URL=https://warmchain.sahajta.com`
   - `CRON_SECRET` (Vercel Cron: the 15-minute Odoo signals and the 8 am daily job, which also runs the GST invoice check)
   - QStash (the delayed emails and jobs): `QSTASH_TOKEN`, `QSTASH_CURRENT_SIGNING_KEY`, `QSTASH_NEXT_SIGNING_KEY`.
     About 10 messages per lead (recovery check, 15-minute order check, unpaid emails, details emails, reminders,
     invoice and Odoo jobs, retries): QStash's free plan (1,000 a day) runs out near 100 leads a day, after which jobs
     are refused. Use **pay-as-you-go** ($1 per 100,000 messages, no daily cap) before ads start.
   - Upstash Redis (the store): `UPSTASH_REDIS_REST_URL`, `UPSTASH_REDIS_REST_TOKEN`.
     On Production, payments are **refused** without the store or QStash (Fee flow 17, 7 Dec): no silent fallback to
     one server's memory. The first person who tries makes Shubhang get "Payments are not set up right" with the
     missing variable.
   - Gmail (every email to leads): `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, `GOOGLE_REFRESH_TOKEN`, `GMAIL_SENDER`
   - Cal.com: `CAL_API_KEY`, `CAL_EVENT_TYPE_ID` (the live event), `CAL_WEBHOOK_SECRET` (the same secret as the live
     event's webhook)
   - Meta: `META_PIXEL_ID`, `META_CAPI_TOKEN` (and `META_GRAPH_VERSION` only to change the default); `META_TEST_EVENT_CODE`
     is used only by the test page's live check (real events never carry it). The Sandbox Pixel, used by previews,
     test payments and the test page: `META_SANDBOX_PIXEL_ID`, `META_SANDBOX_CAPI_TOKEN`, `META_SANDBOX_TEST_EVENT_CODE`
     (all environments)
   - The WhatsApp inbox: `SITE_SHARED_SECRET` (the same value as on the inbox's Vercel project; without it nothing is
     sent there and `/api/whatsapp-answers` answers 503)
   - The test page (/tracking-test): `TEST_PAGE_PASSWORD` (a long password; without it the page stays locked)
   - Odoo: `ODOO_URL`, `ODOO_DB`, `ODOO_API_KEY`, `ODOO_V2`
   - Alerts: `RESEND_API_KEY`, `ALERT_EMAIL` (where alerts go; default the Gmail sender), `ALERT_EMAIL_TO` (the backup
     copy); `TEST_EMAILS` for test bookings on the live site
   - The site: `WHATSAPP_NUMBER` (every WhatsApp button), `FROM_EMAIL` (the Resend backup alerts' sender), `CAL_BOOKING_PAGE`, `DEMO_WHATSAPP_NUMBER`
     (empty hides the demo), `CLARITY_PROJECT_ID` (Clarity loads only with it and `NEW_TRACKING=on`),
     `APPLICATION_FEE_PAISE` (leave it unset)
   - Videos: `SALES_VIDEO_URL` (unset = the Mux stream in `lib/config.js`; set it only to use another stream),
     `SALES_VIDEO_POSTER`, `SALES_VIDEO_CAPTIONS` (all unset = the files shipped with the site; an old value pointing at the old videos
     must be removed). `/booked` is the same page with the video for people who already booked: `BOOKED_VIDEO` in `lib/config.js`
7. Tag the commit that goes live (rollback: `free-call-v1`, below).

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
