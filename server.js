const express = require("express");

const app = express();
app.use(express.urlencoded({ extended: false }));
app.use(express.json());

const PORT = process.env.PORT || 10000;
const GEMINI_API_KEY = process.env.GEMINI_API_KEY || "";
const BUSINESS_NAME = process.env.BUSINESS_NAME || "the business";

const TWILIO_ACCOUNT_SID = process.env.TWILIO_ACCOUNT_SID || "";
const TWILIO_API_KEY = process.env.TWILIO_API_KEY || "";
const TWILIO_API_SECRET = process.env.TWILIO_API_SECRET || "";
const TWILIO_FROM_NUMBER = process.env.TWILIO_FROM_NUMBER || "";

const GEMINI_MODEL = "gemini-2.0-flash";
const GEMINI_URL = `https://generativelanguage.googleapis.com/v1beta/models/${GEMINI_MODEL}:generateContent?key=${GEMINI_API_KEY}`;

const TWILIO_AUTH_HEADER =
  "Basic " + Buffer.from(`${TWILIO_API_KEY}:${TWILIO_API_SECRET}`).toString("base64");

function xmlEscape(str) {
  return String(str)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

function twiml(message) {
  return `<?xml version="1.0" encoding="UTF-8"?><Response><Message>${xmlEscape(message)}</Message></Response>`;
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

async function sendWhatsApp(toNumber, body) {
  const url = `https://api.twilio.com/2010-04-01/Accounts/${TWILIO_ACCOUNT_SID}/Messages.json`;
  const params = new URLSearchParams({
    To: toNumber,
    From: TWILIO_FROM_NUMBER,
    Body: body,
  });

  const resp = await fetch(url, {
    method: "POST",
    headers: {
      Authorization: TWILIO_AUTH_HEADER,
      "Content-Type": "application/x-www-form-urlencoded",
    },
    body: params.toString(),
  });
  const text = await resp.text().catch(() => "");
  if (!resp.ok) {
    throw new Error(`Twilio send failed (${resp.status}): ${text}`);
  }
  return JSON.parse(text);
}

const processedSids = new Set();
let pollingStarted = false;

async function pollInbound() {
  if (!TWILIO_ACCOUNT_SID || !TWILIO_API_KEY || !TWILIO_API_SECRET || !TWILIO_FROM_NUMBER) {
    return;
  }
  try {
    const url = `https://api.twilio.com/2010-04-01/Accounts/${TWILIO_ACCOUNT_SID}/Messages.json?To=${encodeURIComponent(TWILIO_FROM_NUMBER)}&PageSize=10`;
    const resp = await fetch(url, { headers: { Authorization: TWILIO_AUTH_HEADER } });
    if (!resp.ok) {
      console.error("Twilio poll failed", resp.status, await resp.text().catch(() => ""));
      return;
    }
    const data = await resp.json();
    const inboundMsgs = (data.messages || [])
      .filter((m) => m.direction === "inbound" && !processedSids.has(m.sid))
      .reverse();

    for (const msg of inboundMsgs) {
      processedSids.add(msg.sid);
      const customerPhone = msg.from;
      const customerMessage = msg.body || "";
      console.log(`Inbound from ${customerPhone}: ${customerMessage}`);

      let reply;
      try {
        reply = await askGemini(customerMessage);
      } catch (err) {
        console.error("askGemini failed", err);
        reply = "Thanks for your message! Someone from our team will get back to you shortly.";
      }

      try {
        await sendWhatsApp(customerPhone, reply);
        console.log(`Replied to ${customerPhone}: ${reply}`);
      } catch (err) {
        console.error("Failed to send reply", err.message);
      }
    }
  } catch (err) {
    console.error("Poll error", err.message);
  }
}

function startPolling() {
  if (pollingStarted) return;
  pollingStarted = true;
  setInterval(pollInbound, 5000);
  console.log("Started polling Twilio for inbound WhatsApp messages (every 5s).");
}

app.get("/", (req, res) => {
  res.send("SC3 WhatsApp bot is up (polling mode).");
});

app.get("/debug-send", async (req, res) => {
  const to = req.query.to || "whatsapp:+919059300593";
  const text = req.query.text || "debug test message";
  try {
    const result = await sendWhatsApp(to, text);
    res.json({ ok: true, result });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

app.post("/whatsapp", async (req, res) => {
  const customerMessage = (req.body.Body || "").toString();
  let reply;
  try {
    reply = await askGemini(customerMessage);
  } catch (err) {
    reply = "Thanks for your message! Someone from our team will get back to you shortly.";
  }
  res.set("Content-Type", "text/xml");
  res.send(twiml(reply));
});

app.listen(PORT, () => {
  console.log(`SC3 WhatsApp bot listening on port ${PORT}`);
  startPolling();
});
