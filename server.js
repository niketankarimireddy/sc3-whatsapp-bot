const express = require("express");

const app = express();
app.use(express.urlencoded({ extended: false }));
app.use(express.json({ limit: "20kb" }));

// Security headers (checklist item 28)
app.use((req, res, next) => {
  res.set("X-Content-Type-Options", "nosniff");
  res.set("X-Frame-Options", "DENY");
  res.set("Referrer-Policy", "no-referrer");
  res.set(
    "Content-Security-Policy",
    "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; connect-src 'self'"
  );
  next();
});

// Simple in-memory rate limiter (checklist item 30) - caps abuse/cost on /chat and /whatsapp
const rateMap = new Map();
function rateLimit(maxPerMinute) {
  return (req, res, next) => {
    const key = req.ip || "unknown";
    const now = Date.now();
    const windowMs = 60000;
    const entry = rateMap.get(key) || { count: 0, resetAt: now + windowMs };
    if (now > entry.resetAt) {
      entry.count = 0;
      entry.resetAt = now + windowMs;
    }
    entry.count += 1;
    rateMap.set(key, entry);
    if (entry.count > maxPerMinute) {
      return res.status(429).json({ reply: "Too many messages - please wait a moment and try again." });
    }
    next();
  };
}

const PORT = process.env.PORT || 10000;
const GEMINI_API_KEY = process.env.GEMINI_API_KEY || "";
const BUSINESS_NAME = process.env.BUSINESS_NAME || "the business";

const TWILIO_ACCOUNT_SID = process.env.TWILIO_ACCOUNT_SID || "";
const TWILIO_API_KEY = process.env.TWILIO_API_KEY || "";
const TWILIO_API_SECRET = process.env.TWILIO_API_SECRET || "";
const TWILIO_FROM_NUMBER = process.env.TWILIO_FROM_NUMBER || "";
const TWILIO_SMS_FROM_NUMBER = process.env.TWILIO_SMS_FROM_NUMBER || "";
const OWNER_PHONE = process.env.OWNER_PHONE || "";
const GOOGLE_SHEET_WEBHOOK_URL = process.env.GOOGLE_SHEET_WEBHOOK_URL || "";
const ADMIN_KEY = process.env.ADMIN_KEY || "";

const GEMINI_MODEL = "gemini-3.5-flash-lite";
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

// Owner-set notice (e.g. "closed today, rain"). In-memory only - resets on redeploy/restart.
let currentNotice = "";

async function askGemini(customerMessage) {
  const noticeLine = currentNotice
    ? `\nIMPORTANT CURRENT NOTICE from the business owner, tell every customer this first before anything else: "${currentNotice}"`
    : "";

  const systemPrompt = `You are the virtual WhatsApp receptionist for ${BUSINESS_NAME}, a home-services trade business (plumbing/HVAC/electrical).
Reply in under 50 words, friendly and plain.${noticeLine}
If the message describes an emergency (flooding, burst pipe, gas smell, no power/heat in freezing weather, electrical sparks/fire risk), start your reply with "EMERGENCY:" and tell them help is being alerted now.
Otherwise just confirm you got their request and say someone will follow up shortly to schedule it, and ask for their address if not given.`;

  const body = {
    contents: [
      {
        role: "user",
        parts: [{ text: `${systemPrompt}\n\nCustomer message: """${customerMessage}"""` }],
      },
    ],
    generationConfig: { temperature: 0.4, maxOutputTokens: 400 },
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

// Plain SMS (not WhatsApp sandbox) - used for the instant owner alert, since the
// WhatsApp sandbox number can't free-send outbound without a template.
async function sendSms(toNumber, body) {
  const url = `https://api.twilio.com/2010-04-01/Accounts/${TWILIO_ACCOUNT_SID}/Messages.json`;
  const params = new URLSearchParams({
    To: toNumber,
    From: TWILIO_SMS_FROM_NUMBER,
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
    throw new Error(`Twilio SMS send failed (${resp.status}): ${text}`);
  }
  return JSON.parse(text);
}

// In-memory complaint/escalation log, visible at GET /owner/complaints for testing.
const complaintLog = [];

async function logAndNotify(complaint) {
  complaintLog.unshift(complaint);
  if (complaintLog.length > 200) complaintLog.length = 200;

  const alertText = `COMPLAINT - ${complaint.name}, ${complaint.contact}, "${complaint.issue}"`;

  if (TWILIO_ACCOUNT_SID && TWILIO_API_KEY && TWILIO_API_SECRET && TWILIO_SMS_FROM_NUMBER && OWNER_PHONE) {
    try {
      await sendSms(OWNER_PHONE, alertText);
    } catch (err) {
      console.error("Owner SMS alert failed:", err.message);
    }
  }

  if (GOOGLE_SHEET_WEBHOOK_URL) {
    try {
      await fetch(GOOGLE_SHEET_WEBHOOK_URL, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(complaint),
      });
    } catch (err) {
      console.error("Sheet webhook failed:", err.message);
    }
  }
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

      let reply;
      try {
        reply = await askGemini(customerMessage);
      } catch (err) {
        reply = "Thanks for your message! Someone from our team will get back to you shortly.";
      }

      try {
        await sendWhatsApp(customerPhone, reply);
      } catch (err) {
        // Sandbox requires a Content Template for outbound sends; this will fail
        // until a real (non-sandbox) WhatsApp number is used. Logged, not fatal.
        console.error("WhatsApp send skipped (sandbox template limit):", err.message);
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
}

const CHAT_PAGE = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8" />
<meta name="viewport" content="width=device-width, initial-scale=1.0" />
<title>${BUSINESS_NAME} - Chat with us</title>
<style>
  * { box-sizing: border-box; }
  body {
    margin: 0;
    font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Arial, sans-serif;
    background: #111b21;
    display: flex;
    justify-content: center;
    align-items: center;
    min-height: 100vh;
    padding: 16px;
  }
  .phone {
    width: 100%;
    max-width: 420px;
    height: 80vh;
    max-height: 700px;
    background: #0b141a;
    border-radius: 16px;
    box-shadow: 0 10px 40px rgba(0,0,0,0.5);
    display: flex;
    flex-direction: column;
    overflow: hidden;
  }
  .header {
    background: #202c33;
    color: #e9edef;
    padding: 14px 16px;
    font-weight: 600;
    font-size: 16px;
    display: flex;
    align-items: center;
    gap: 10px;
  }
  .header .avatar {
    width: 36px; height: 36px; border-radius: 50%;
    background: #25d366; color: #0b141a;
    display: flex; align-items: center; justify-content: center;
    font-weight: 700;
  }
  .header small { display: block; font-weight: 400; color: #8696a0; font-size: 12px; }
  .messages {
    flex: 1;
    overflow-y: auto;
    padding: 16px;
    display: flex;
    flex-direction: column;
    gap: 8px;
    background: #0b141a;
  }
  .bubble {
    max-width: 78%;
    padding: 8px 12px;
    border-radius: 8px;
    font-size: 14.5px;
    line-height: 1.4;
    white-space: pre-wrap;
  }
  .bot { align-self: flex-start; background: #202c33; color: #e9edef; border-top-left-radius: 2px; }
  .user { align-self: flex-end; background: #005c4b; color: #e9edef; border-top-right-radius: 2px; }
  .typing { align-self: flex-start; color: #8696a0; font-size: 13px; padding: 4px 12px; }
  .inputbar {
    display: flex;
    gap: 8px;
    padding: 10px;
    background: #202c33;
  }
  .inputbar input {
    flex: 1;
    border: none;
    outline: none;
    border-radius: 20px;
    padding: 10px 14px;
    background: #2a3942;
    color: #e9edef;
    font-size: 14.5px;
  }
  .inputbar button {
    background: #00a884;
    border: none;
    color: white;
    border-radius: 50%;
    width: 42px;
    height: 42px;
    font-size: 18px;
    cursor: pointer;
  }
</style>
</head>
<body>
  <div class="phone">
    <div class="header">
      <div class="avatar">R</div>
      <div>
        ${xmlEscape(BUSINESS_NAME)}
        <small>Online - AI receptionist demo</small>
      </div>
    </div>
    <div class="messages" id="messages">
      <div class="bubble bot">Hi! Thanks for reaching out to ${xmlEscape(BUSINESS_NAME)}. What can we help you with today?</div>
    </div>
    <div class="inputbar">
      <input id="input" type="text" placeholder="Type a message" />
      <button id="send">&#10148;</button>
    </div>
  </div>
<script>
  const messagesEl = document.getElementById("messages");
  const inputEl = document.getElementById("input");
  const sendBtn = document.getElementById("send");
  const sessionId = (crypto.randomUUID ? crypto.randomUUID() : String(Math.random()));

  function addBubble(text, who) {
    const div = document.createElement("div");
    div.className = "bubble " + who;
    div.textContent = text;
    messagesEl.appendChild(div);
    messagesEl.scrollTop = messagesEl.scrollHeight;
  }

  async function sendMessage() {
    const text = inputEl.value.trim();
    if (!text) return;
    addBubble(text, "user");
    inputEl.value = "";
    const typingEl = document.createElement("div");
    typingEl.className = "typing";
    typingEl.textContent = "typing...";
    messagesEl.appendChild(typingEl);
    messagesEl.scrollTop = messagesEl.scrollHeight;

    try {
      const resp = await fetch("/chat", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ message: text, sessionId }),
      });
      const data = await resp.json();
      typingEl.remove();
      addBubble(data.reply || "Sorry, something went wrong.", "bot");
    } catch (err) {
      typingEl.remove();
      addBubble("Sorry, something went wrong.", "bot");
    }
  }

  sendBtn.addEventListener("click", sendMessage);
  inputEl.addEventListener("keydown", (e) => {
    if (e.key === "Enter") sendMessage();
  });
</script>
</body>
</html>`;

app.get("/", (req, res) => {
  res.set("Content-Type", "text/html");
  res.send(CHAT_PAGE);
});

// Owner admin command handler. Real WhatsApp: check sender phone == owner's number.
// This demo chat has no phone number, so "ADMIN:" prefix simulates the owner channel.
function handleAdminCommand(raw) {
  const match = /^ADMIN:\s*(.*)$/is.exec(raw.trim());
  if (!match) return null;
  const cmd = match[1].trim();
  if (/^clear$/i.test(cmd)) {
    currentNotice = "";
    return "Notice cleared. Bot is back to normal replies.";
  }
  currentNotice = cmd;
  return `Got it - I'll tell every customer: "${cmd}". Send "ADMIN: CLEAR" to remove it.`;
}

// Escalation: customer wants a real human / has a complaint.
const ESCALATION_PATTERN = /\b(talk to (a |an )?(real )?(person|human)|real human|speak to someone|complaint|not working|broken|unresolved)\b/i;

// Per-conversation state for the hand-off flow (name -> contact -> issue -> done).
// In-memory only, keyed by sessionId (web demo) or caller phone (WhatsApp).
const sessions = new Map();
function getSession(id) {
  if (!sessions.has(id)) sessions.set(id, { stage: "normal" });
  return sessions.get(id);
}

// Runs the hand-off flow. Returns a reply string, or null if this message
// should instead go to the normal AI flow.
async function handleEscalationFlow(session, message) {
  if (session.stage === "normal") {
    if (!ESCALATION_PATTERN.test(message)) return null;
    session.stage = "awaiting_name";
    return "I'll get a real person to help with that. Can I get your name?";
  }

  if (session.stage === "awaiting_name") {
    session.name = message.trim().slice(0, 200);
    session.stage = "awaiting_contact";
    return `Thanks ${session.name}. What's the best phone number or email to reach you on?`;
  }

  if (session.stage === "awaiting_contact") {
    session.contact = message.trim().slice(0, 200);
    session.stage = "awaiting_issue";
    return "Got it. Can you describe the problem in your own words?";
  }

  if (session.stage === "awaiting_issue") {
    session.issue = message.trim().slice(0, 500);
    const complaint = {
      name: session.name || "(not given)",
      contact: session.contact || "(not given)",
      issue: session.issue,
      timestamp: new Date().toISOString(),
    };
    await logAndNotify(complaint);
    session.stage = "normal";
    delete session.name;
    delete session.contact;
    delete session.issue;
    return "Thanks - this has been sent straight to our team and they'll reach out to you directly. Anything else I can help with?";
  }

  return null;
}

// Simple read-only view of logged complaints, for testing/demo.
// Protect with ?key=... if ADMIN_KEY is set; open if not (test mode).
app.get("/owner/complaints", (req, res) => {
  if (ADMIN_KEY && req.query.key !== ADMIN_KEY) {
    return res.status(403).json({ error: "forbidden" });
  }
  res.json({ count: complaintLog.length, complaints: complaintLog });
});

app.post("/chat", rateLimit(20), async (req, res) => {
  const customerMessage = ((req.body && req.body.message) || "").toString().slice(0, 1000);
  const sessionId = ((req.body && req.body.sessionId) || "anon").toString().slice(0, 100);
  if (!customerMessage.trim()) {
    return res.json({ reply: "Sorry, I didn't get a message - can you try again?" });
  }

  const adminReply = handleAdminCommand(customerMessage);
  if (adminReply !== null) {
    return res.json({ reply: adminReply });
  }

  const session = getSession(sessionId);
  try {
    const escalationReply = await handleEscalationFlow(session, customerMessage);
    if (escalationReply !== null) {
      return res.json({ reply: escalationReply });
    }
  } catch (err) {
    console.error("Escalation flow error:", err.message);
  }

  let reply;
  try {
    reply = await askGemini(customerMessage);
  } catch (err) {
    reply = "Thanks for your message! Someone from our team will get back to you shortly.";
  }
  res.json({ reply });
});

app.post("/whatsapp", rateLimit(20), async (req, res) => {
  const customerMessage = (req.body.Body || "").toString().slice(0, 1000);
  const sessionId = (req.body.From || "anon").toString().slice(0, 100);

  const adminReply = handleAdminCommand(customerMessage);
  if (adminReply !== null) {
    res.set("Content-Type", "text/xml");
    return res.send(twiml(adminReply));
  }

  const session = getSession(sessionId);
  try {
    const escalationReply = await handleEscalationFlow(session, customerMessage);
    if (escalationReply !== null) {
      res.set("Content-Type", "text/xml");
      return res.send(twiml(escalationReply));
    }
  } catch (err) {
    console.error("Escalation flow error:", err.message);
  }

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
