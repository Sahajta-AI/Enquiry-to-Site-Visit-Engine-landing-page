# Fee flow 17: end-to-end QA (local, no real money)

Runs every booking journey in headless Chrome against a local copy of the site with all outside services faked
(Razorpay, Cal.com, Meta, Gmail, the WhatsApp inbox): nothing is charged, booked, emailed, messaged or sent to Meta.

    node scripts/qa/harness.js "$PWD" &       # the site on http://localhost:3456 (no .env used)
    node scripts/qa/journeys.js /tmp/qa-shots # prints PASS/FAIL per check, screenshots + results.json in the folder

Journeys: desktop happy path (Pixel + server events, same IDs), phone with step 3 skipped, failed then paid,
checkout closed, UPI pending, tab closed after paying (webhook + recovery email), a paid person coming back (another
tab -> step 2; another device, same email or number -> "already paid" + the link by email, no second order), a UPI
app returning in a new tab and a reload on "Confirming your payment", Razorpay's window closed during UPI ("Checking
your payment…"), a double tap on Pay (one order), Razorpay's "order already paid" error, back on the page after
paying (step 2) or booking (/thank-you), the 7-day picker, step 3 closed -> "Complete your details" -> step 3,
the "Pick your time" link (/?p=) end to end (another device -> "already paid" + the link by email -> pick a time ->
step 3 -> thank-you, one payment), time taken after paying, already booked before paying, reschedule limit, Facebook in-app
browser (redirect mode), unpaid follow-up emails, an unpaid booking straight on Cal.com (alert), step 3 half filled
(one answer, the page closed, WhatsApp sends the rest -> step 3 is done; the same on the thank-you page).

Needs Google Chrome at /Applications/Google Chrome.app (macOS) and Node 22+.
Real phones, the Facebook/Instagram apps and real UPI apps still need a hand test on the preview.

If a run hangs, stop leftover headless Chrome first: `pkill -f "qa/prof"` (they use the QA profile folder only).
