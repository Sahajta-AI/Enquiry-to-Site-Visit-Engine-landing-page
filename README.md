# Enquiry-to-Site-Visit Engine — Sahajta AI Solutions

> **High-Converting Lead Intake, Automated Qualification, Live Cal.com Booking & Relational Odoo CRM Pipeline for Residential Developers.**

---

## 🌟 Overview

The **Enquiry-to-Site-Visit Engine** is an end-to-end conversion funnel built for real estate developers and sales teams. It captures high-intent buyers, qualifies them through an interactive 4-step intake wizard, embeds live strategy call scheduling via Cal.com, syncs relational lead cards into Odoo CRM, and tracks full-funnel conversion drop-offs on Meta Pixel.

---

## ✨ Key Features

- **Interactive 4-Step Intake Wizard**:
  - Step 1: Project Situation Assessment (Q1)
  - Step 2: Implementation Urgency & Timeline (Q2)
  - Step 3: Prospect Contact Details & Verification
  - Step 4: Live Cal.com Strategy Call Scheduling
- **Relational Odoo CRM Integration (`res.partner` & `crm.lead`)**:
  - 100% relational: Checks existing contacts by email in `res.partner` (Read-only).
  - Creates new Contact records when needed and links `partner_id` to `crm.lead`.
  - Posts clean HTML Log Notes to the right-side Chatter feed.
- **5-Stage Meta Pixel Conversion Funnel**:
  - Tracks `PageView`, `InitiateCheckout`, `IntakeStep1Completed`, `IntakeStep2Completed`, `Lead`, and `Schedule`.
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
