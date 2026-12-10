/**
 * SC3 WhatsApp auto-bot
 * ----------------------------------------------------------------
 * Tiny, low-memory webhook server (fits Render's free 512MB tier,
 * unlike n8n which needs ~1GB+ and crashes there).
 *
 * Flow:
 *   1. Twilio WhatsApp Sandbox sends an inbound message webhook (POST,
 *      form-encoded) to /whatsapp whenever a customer texts the
 *      sandbox number.
 *   2. We send the message text to Google Gemini (free tier, no card)
 *      with a short system prompt describing the business + asking
 *      it to flag emergencies.
 *   3. We reply using TwiML directly in the HTTP response, Twilio
 *      sends that straight back to the customer. No outbound Twilio
 *      API call/credentials needed for the basic reply path.
 *   4. If Gemini flags the message as an emergency, we also fire a
 *      plain SMS alert to the business owner via the Twilio REST API
 *      (only used for this one case, so it stays within free trial
 *      usage).
 *
 * Required environment variables (set these in Render):
 *   GEMINI_API_KEY        - Google AI Studio API key (free tier)
 *   BUSINESS_NAME         - e.g. "Rapid Plumbing Co"
 *   OWNER_PHONE           - owner's mobile, e.g. +919999999999
 *                           (only used if TWILIO_* vars are also set)
 *   TWILIO_ACCOUNT_SID    - optional, only needed for owner SMS alert
 *   TWILIO_AUTH_TOKEN     - optional, only needed for owner SMS alert
 *   TWILIO_FROM_NUMBER    - optional, Twilio number to send alert from
 */

const express = require("express");

const app = express();
app.use(express.urlencoded({ extended: false }));
app.use(express.json());

const PORT = process.env.PORT || 10000;
const GEMINI_API_KEY = process.env.GEMINI_API_KEY || "";
const BUSINESS_NAME = process.env.BUSINESS_NAME || "the business";
const OWNER_PHONE = process.env.OWNER_PHONE || "";
const TWILIO_ACCOUNT_SID = process.env.TWILIO_ACCOUNT_SID || "";
const TWILIO_AUTH_TOKEN = process.env.TWILIO_AUTH_TOKEN || "";
const TWILIO_FROM_NUMBER = process.env.TWILIO_FROM_NUMBER || "";

const GEMINI_MODEL = "gemini-2.0-flash";
const GEMINI_URL = `https://generativelanguage.googleapis.com/v1beta/models/${GEMINI_MODEL}:generateContent?key=${GEMINI_API_KEY}`;

function xmlEscape(str) {
  return String(str)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

function twiml(message) {
  return `<?xml version="1.0" encoding="UTF-8"?><Response><Message>${xmlEscape(
    message
  )}</Message></Response>`;
}

async function askGemini(customerMessage) {
  const systemPrompt = `You are the virtual WhatsApp receptionist for ${BUSINESS_NAME}, a home-services trade business (plumbing/HVAC/electrical).
Reply in under 50 words, friendly and plain.
If the message describes an emergency (flooding, burst pipe, gas smell, no power/heat in freezing weather, electrical sparks/fire risk), start your reply with "EMERGENCY:" and tell them help is being alerted now.
Otherwise just confirm you got their request and say someone will follow up shortly to schedule it, and ask for their address if not given.`;

  const body = {
    contents: [
      {
        role: "user",
        parts: [{ text: `${systemPrompt}\n\nCustomer message: """${customerMessage}"""` }],
      },
    ],
    generationConfig: { temperature: 0.4, maxOutputTokens: 200 },
  };

  const resp = await fetch(GEMINI_URL, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });

  if (!resp.ok) {
    const errText = await resp.text().catch(() => "");
    console.error("Gemini error", resp.status, errText);
    return "Thanks for your message! Someone from our team will get back to you shortly.";
  }

  const data = await resp.json();
  const text =
    data &&
    data.candidates &&
    data.candidates[0] &&
    data.candidates[0].content &&
    data.candidates[0].content.parts &&
    data.candidates[0].content.parts[0] &&
    data.candidates[0].content.parts[0].text;

  return (text || "Thanks for your message! Someone from our team will get back to you shortly.").trim();
}

async function alertOwnerSMS(customerPhone, customerMessage) {
  if (!OWNER_PHONE || !TWILIO_ACCOUNT_SID || !TWILIO_AUTH_TOKEN || !TWILIO_FROM_NUMBER) {
    console.log("Owner SMS alert skipped (Twilio/owner env vars not fully set)");
    return;
  }
  const url = `https://api.twilio.com/2010-04-01/Accounts/${TWILIO_ACCOUNT_SID}/Messages.json`;
  const params = new URLSearchParams({
    To: OWNER_PHONE,
    From: TWILIO_FROM_NUMBER,
    Body: `EMERGENCY lead from ${customerPhone}: ${customerMessage}`.slice(0, 300),
  });
  const auth = Buffer.from(`${TWILIO_ACCOUNT_SID}:${TWILIO_AUTH_TOKEN}`).toString("base64");

  try {
    const resp = await fetch(url, {
      method: "POST",
      headers: {
        Authorization: `Basic ${auth}`,
        "Content-Type": "application/x-www-form-urlencoded",
      },
      body: params.toString(),
    });
    if (!resp.ok) {
      console.error("Owner SMS alert failed", resp.status, await resp.text().catch(() => ""));
    }
  } catch (err) {
    console.error("Owner SMS alert error", err);
  }
}

app.get("/", (req, res) => {
  res.send("SC3 WhatsApp bot is up.");
});

app.post("/whatsapp", async (req, res) => {
  const customerMessage = (req.body.Body || "").toString();
  const customerPhone = (req.body.From || "").toString();

  console.log(`Inbound from ${customerPhone}: ${customerMessage}`);

  let reply;
  try {
    reply = await askGemini(customerMessage);
  } catch (err) {
    console.error("askGemini failed", err);
    reply = "Thanks for your message! Someone from our team will get back to you shortly.";
  }

  if (/^EMERGENCY:/i.test(reply)) {
    alertOwnerSMS(customerPhone, customerMessage).catch((e) =>
      console.error("alertOwnerSMS unhandled", e)
    );
  }

  res.set("Content-Type", "text/xml");
  res.send(twiml(reply));
});

app.listen(PORT, () => {
  console.log(`SC3 WhatsApp bot listening on port ${PORT}`);
});
