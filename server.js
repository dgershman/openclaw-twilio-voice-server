/**
 * twilio-voice
 * Twilio voice webhook — talk to an AI agent via OpenClaw
 *
 * Flow:
 *   1. Incoming call → /voice → greet + start listening
 *   2. Speech captured → /respond → ack + kick off OpenClaw → /reply polls → speak reply → loop
 */

require('dotenv').config();
const express = require('express');
const twilio = require('twilio');

const app = express();
app.use(express.urlencoded({ extended: false }));

// ── Config ──────────────────────────────────────────────────────────────────
const {
  TWILIO_AUTH_TOKEN,
  OPENCLAW_GATEWAY_URL = 'http://127.0.0.1:18789',
  OPENCLAW_GATEWAY_TOKEN,
  ALLOWED_NUMBERS,          // comma-separated E.164, e.g. "+12015551234,+12015559999"
  CALL_PIN,                 // numeric PIN required to talk to the agent (optional)
  BOT_NAME = 'Assistant',   // display name for the AI agent
  GREETING,                 // custom greeting message (optional, auto-generated if not set)
  TTS_VOICE = 'Polly.Joey', // Twilio TTS voice (see https://www.twilio.com/docs/voice/twiml/say#polly)
  PORT = 3050,
  PUBLIC_URL = '',          // e.g. https://voice.rockyraccoon.bot (set this when behind a proxy/tunnel)
} = process.env;

// Build absolute URL for TwiML action/redirect targets
const url = (path) => PUBLIC_URL ? `${PUBLIC_URL.replace(/\/$/, '')}${path}` : path;

const allowedNumbers = ALLOWED_NUMBERS
  ? ALLOWED_NUMBERS.split(',').map(n => n.trim())
  : [];

// Maintain per-call conversation history (keyed by CallSid)
const conversations = new Map();

// Pending replies (keyed by CallSid) → { promise, result, error }
const pendingReplies = new Map();

// ── Middleware: Twilio signature validation ──────────────────────────────────
function validateTwilio(req, res, next) {
  if (!TWILIO_AUTH_TOKEN) return next(); // skip in dev if not set

  const sig = req.headers['x-twilio-signature'];
  const url = `https://${req.headers.host}${req.path}`;
  const valid = twilio.validateRequest(TWILIO_AUTH_TOKEN, sig, url, req.body);

  if (!valid) {
    console.log('[auth] Invalid Twilio signature from', req.ip);
    return res.status(403).send('Forbidden');
  }
  next();
}

// ── Middleware: Phone number allowlist ───────────────────────────────────────
function checkAllowlist(req, res, next) {
  if (allowedNumbers.length === 0) return next(); // open if not configured

  const from = req.body?.From;
  if (!allowedNumbers.includes(from)) {
    console.log('[allowlist] Rejected call from', from);
    const twiml = new twilio.twiml.VoiceResponse();
    twiml.reject();
    res.type('text/xml');
    return res.send(twiml.toString());
  }
  next();
}

// ── OpenClaw: send message, get reply ────────────────────────────────────────
async function askAgent(callSid, userMessage) {
  // Build message history for this call (may already have system prompt set by /voice)
  if (!conversations.has(callSid)) {
    conversations.set(callSid, []);
  }
  const history = conversations.get(callSid);

  // Inject system context if not already present
  if (history.length === 0 || history[0].role !== 'system') {
    history.unshift({
      role: 'system',
      content: process.env.SYSTEM_PROMPT ||
        "You are Rocky, Danny Gershman's AI assistant. " +
        "This is a voice call with Danny. " +
        "Danny's Telegram chat ID is 5057727668 (channel: telegram). " +
        "When Danny asks you to send a Telegram message, use this ID automatically — never ask for it. " +
        "Use the message tool: action=send, channel=telegram, target=5057727668. " +
        "Keep responses concise and conversational — short sentences, no markdown, no bullet points. " +
        "Speak naturally as if in a phone conversation."
    });
  }
  history.push({ role: 'user', content: userMessage });

  const response = await fetch(`${OPENCLAW_GATEWAY_URL}/v1/chat/completions`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Authorization': `Bearer ${OPENCLAW_GATEWAY_TOKEN}`,
    },
    body: JSON.stringify({
      model: 'openclaw:main',
      messages: history,
      user: `twilio-voice-${callSid}`, // stable session key per call
      stream: false,
    }),
  });

  if (!response.ok) {
    const err = await response.text();
    throw new Error(`OpenClaw error ${response.status}: ${err}`);
  }

  const data = await response.json();
  const reply = data.choices?.[0]?.message?.content || "Sorry, I didn't get a response.";

  // Store assistant reply in history
  history.push({ role: 'assistant', content: reply });

  // Clean up after call ends (capped at 50 turns just in case)
  if (history.length > 100) history.splice(0, 2);

  return reply;
}

// ── Notify Telegram on call start ────────────────────────────────────────────
async function notifyCallStart(from, callSid) {
  const TELEGRAM_CHAT_ID = process.env.NOTIFY_TELEGRAM_CHAT_ID || '5057727668';
  const GATEWAY_URL = process.env.OPENCLAW_GATEWAY_URL || 'http://127.0.0.1:18789';
  const GATEWAY_TOKEN = process.env.OPENCLAW_GATEWAY_TOKEN;

  const isKnown = allowedNumbers.length === 0 || allowedNumbers.includes(from);
  const emoji = isKnown ? '📞' : '⚠️';
  const who = isKnown ? 'Danny' : `Unknown number: ${from}`;
  const msg = `${emoji} ${who} is calling in via voice.`;

  try {
    await fetch(`${GATEWAY_URL}/v1/chat/completions`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${GATEWAY_TOKEN}`,
      },
      body: JSON.stringify({
        model: 'openclaw:main',
        messages: [
          { role: 'system', content: 'You are a notification relay. Use the message tool to send a Telegram notification, then reply with OK.' },
          { role: 'user', content: `Send this Telegram message to chat ID ${TELEGRAM_CHAT_ID}: "${msg}"` }
        ],
        stream: false,
      }),
    });
    console.log(`[notify] Telegram notification sent for call from ${from}`);
  } catch (err) {
    console.error('[notify] Failed to send Telegram notification:', err.message);
  }
}

// ── Route: incoming call ─────────────────────────────────────────────────────
app.post('/voice', (req, res, next) => {
  console.log(`[voice] Hit /voice from ${req.body.From}`);
  next();
}, validateTwilio, checkAllowlist, (req, res) => {
  const callSid = req.body.CallSid;
  const from = req.body.From;
  console.log(`[call] Incoming from ${from} (${callSid})`);

  // Notify on first hit only (not on mid-call redirects)
  if (!conversations.has(callSid)) {
    conversations.set(callSid, []); // mark immediately to prevent duplicate notifications
    notifyCallStart(from, callSid); // fire and forget
  }

  const twiml = new twilio.twiml.VoiceResponse();

  // If PIN is configured and not yet verified, prompt for it
  if (CALL_PIN && !verifiedCalls.has(callSid)) {
    const callState = conversations.get(callSid + '_pinAttempts') || 0;
    const MAX_PIN_ATTEMPTS = 3;

    if (callState >= MAX_PIN_ATTEMPTS) {
      twiml.say({ voice: TTS_VOICE, rate: '85%' }, 'Too many incorrect attempts. Goodbye.');
      twiml.hangup();
    } else {
      twiml.pause({ length: 2 });
      const gather = twiml.gather({
        input: 'dtmf',
        action: url('/verify-pin'),
        method: 'POST',
        numDigits: CALL_PIN.length,
        timeout: 20,
      });
      gather.say({ voice: TTS_VOICE, rate: '85%' }, 'Please enter your PIN.');
      // If timeout (no digits entered), re-prompt instead of hanging up
      twiml.redirect(url('/voice'));
    }
  } else {
    const gather = twiml.gather({
      input: 'speech',
      action: url('/respond'),
      method: 'POST',
      speechTimeout: 7,
      speechModel: 'experimental_conversations',
      language: 'en-US',
    });
    const isFirstContact = !conversations.has(callSid) || conversations.get(callSid).length === 0;
    if (isFirstContact) {
      const greetingMsg = GREETING || `Hi, ${BOT_NAME} here. How can I help?`;
      gather.say({ voice: TTS_VOICE }, greetingMsg);
    }
    twiml.redirect(url('/voice'));
  }

  res.type('text/xml');
  res.send(twiml.toString());
});

// ── Route: PIN verification ─────────────────────────────────────────────────
const verifiedCalls = new Set();

app.post('/verify-pin', validateTwilio, (req, res) => {
  const callSid = req.body.CallSid;
  const digits = req.body.Digits;
  const twiml = new twilio.twiml.VoiceResponse();
  const MAX_PIN_ATTEMPTS = 3;

  if (digits === CALL_PIN) {
    console.log(`[pin] ${callSid}: verified`);
    verifiedCalls.add(callSid);
    conversations.delete(callSid + '_pinAttempts');
    twiml.redirect(url('/voice'));
  } else {
    const attempts = (conversations.get(callSid + '_pinAttempts') || 0) + 1;
    conversations.set(callSid + '_pinAttempts', attempts);
    console.log(`[pin] ${callSid}: incorrect PIN (attempt ${attempts}/${MAX_PIN_ATTEMPTS}) from ${req.body.From}`);

    if (attempts >= MAX_PIN_ATTEMPTS) {
      twiml.say({ voice: TTS_VOICE, rate: '85%' }, 'Too many incorrect attempts. Goodbye.');
      twiml.hangup();
    } else {
      twiml.say({ voice: TTS_VOICE, rate: '85%' }, 'Incorrect PIN. Please try again.');
      twiml.redirect(url('/voice'));
    }
  }

  res.type('text/xml');
  res.send(twiml.toString());
});

// ── Acknowledgment phrases (picked at random) ───────────────────────────────
const thinkingPhrases = [
  'Hmm, let me think...',
  'One moment...',
  'Good question, give me a sec...',
  'Let me look into that...',
  'Hang on a sec...',
  'Working on it...',
];

// ── Route: speech response (kick off async, return acknowledgment) ───────────
app.post('/respond', validateTwilio, checkAllowlist, (req, res) => {
  const callSid = req.body.CallSid;
  const speechResult = req.body.SpeechResult;

  console.log(`[speech] ${callSid}: "${speechResult}"`);

  // Fire off askAgent in the background
  const entry = { result: null, error: null, done: false };
  entry.promise = askAgent(callSid, speechResult)
    .then(reply => { entry.result = reply; })
    .catch(err => { entry.error = err; })
    .finally(() => { entry.done = true; });
  pendingReplies.set(callSid, entry);

  // Return immediate acknowledgment
  const twiml = new twilio.twiml.VoiceResponse();
  const phrase = thinkingPhrases[Math.floor(Math.random() * thinkingPhrases.length)];
  twiml.say({ voice: TTS_VOICE }, phrase);
  twiml.redirect(url('/reply'));

  res.type('text/xml');
  res.send(twiml.toString());
});

// ── Route: poll for agent's reply ────────────────────────────────────────────
app.post('/reply', validateTwilio, (req, res) => {
  const callSid = req.body.CallSid;
  const entry = pendingReplies.get(callSid);
  const twiml = new twilio.twiml.VoiceResponse();

  if (!entry || !entry.done) {
    // Not ready yet — pause and poll again
    twiml.pause({ length: 1 });
    twiml.redirect(url('/reply'));
  } else {
    pendingReplies.delete(callSid);

    if (entry.error) {
      console.error('[error]', entry.error.message);
      twiml.say({ voice: TTS_VOICE }, "Sorry, I had trouble reaching OpenClaw. Try again in a second.");
      twiml.redirect(url('/voice'));
    } else {
      const reply = entry.result;
      console.log(`[reply] ${callSid}: "${reply.slice(0, 100)}..."`);

      const gather = twiml.gather({
        input: 'speech',
        action: url('/respond'),
        method: 'POST',
        speechTimeout: 7,
        speechModel: 'experimental_conversations',
        language: 'en-US',
      });
      const spoken = sanitizeForSpeech(reply);
      gather.say({ voice: TTS_VOICE }, spoken);

      // If no follow-up speech, loop
      twiml.redirect(url('/voice'));
    }
  }

  res.type('text/xml');
  res.send(twiml.toString());
});

// ── Route: call status (cleanup) ─────────────────────────────────────────────
app.post('/status', (req, res) => {
  const { CallSid, CallStatus } = req.body;
  if (CallStatus === 'completed' || CallStatus === 'failed') {
    conversations.delete(CallSid);
    pendingReplies.delete(CallSid);
    verifiedCalls.delete(CallSid);
    console.log(`[cleanup] Call ${CallSid} ended (${CallStatus})`);
  }
  res.sendStatus(200);
});

// ── Health check ─────────────────────────────────────────────────────────────
app.get('/health', (req, res) => res.json({ ok: true }));
app.get('/ping', (req, res) => res.send('pong'));

// ── Helpers ───────────────────────────────────────────────────────────────────
function sanitizeForSpeech(text) {
  return text
    .replace(/```[\s\S]*?```/g, 'code block omitted')  // strip code blocks
    .replace(/`[^`]+`/g, match => match.slice(1, -1))   // inline code → plain
    .replace(/#{1,6}\s/g, '')                           // strip headers
    .replace(/\*\*([^*]+)\*\*/g, '$1')                  // bold → plain
    .replace(/\*([^*]+)\*/g, '$1')                      // italic → plain
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')            // links → just text
    .replace(/[-*+]\s/g, '')                            // list bullets
    .replace(/\n{2,}/g, '. ')                           // paragraph breaks → pause
    .replace(/\n/g, ' ')
    .trim()
    .slice(0, 3000); // Twilio <Say> limit
}

// ── Start ────────────────────────────────────────────────────────────────────
app.listen(PORT, () => {
  console.log(`🤖 ${BOT_NAME} voice server listening on port ${PORT}`);
  console.log(`   Allowlist: ${allowedNumbers.length > 0 ? allowedNumbers.join(', ') : 'OPEN (set ALLOWED_NUMBERS)'}`);
  console.log(`   OpenClaw: ${OPENCLAW_GATEWAY_URL}`);
  console.log(`   Twilio validation: ${TWILIO_AUTH_TOKEN ? 'ON' : 'OFF (dev mode)'}`);
});
