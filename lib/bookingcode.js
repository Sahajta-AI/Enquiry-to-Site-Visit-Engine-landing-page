// The booking code (Notion "Add a booking code to the WhatsApp confirm message", Shubhang 29 Nov; format agreed with
// Pranamya): 5 capital letters and numbers with no look-alikes (no 0/O, 1/I/L), e.g. UD7K2. It goes in the Cal.com
// booking's metadata as booking_code and as the last line "Ref UD7K2" of the WhatsApp confirm message, so Pranamya's
// WhatsApp flow can match a confirm to its booking, even from another number. A moved call keeps it: Cal.com copies
// the metadata to the new booking.
const crypto = require('crypto');

const ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789'; // 31 characters: no 0, O, 1, I, L
const LENGTH = 5;
const PATTERN = /^[ABCDEFGHJKMNPQRSTUVWXYZ23456789]{5}$/;

function newCode() {
  let s = '';
  for (let i = 0; i < LENGTH; i++) s += ALPHABET[crypto.randomInt(ALPHABET.length)];
  return s;
}

const isCode = (c) => PATTERN.test(String(c || ''));

module.exports = { newCode, isCode, ALPHABET };
