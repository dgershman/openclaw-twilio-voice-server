# Rocky Voice Server

Talk to Rocky (OpenClaw) via a Twilio phone call.

## How it works

```
You call your Twilio number
  → Twilio hits /voice webhook
  → Greets you, starts listening
  → Your speech → Twilio STT → text
  → Text → OpenClaw /v1/chat/completions
  → Rocky's reply → Twilio Polly TTS
  → Spoken back to you
  → Loop
```

## Setup

### 1. Install deps
```bash
npm install
```

### 2. Enable OpenAI-compatible endpoint in OpenClaw
```bash
openclaw config set gateway.http.endpoints.chatCompletions.enabled true
openclaw gateway restart
```

### 3. Create `.env`
```bash
cp .env.example .env
# fill in your values
```

### 4. Expose publicly (Cloudflare tunnel or ngrok)
```bash
# Quick test with ngrok:
ngrok http 3050

# Or add to your existing cloudflared config:
# voice.rockyraccoon.bot → localhost:3050
```

### 5. Configure Twilio
- Go to your Twilio number settings
- Voice webhook: `POST https://voice.rockyraccoon.bot/voice`
- Status callback: `POST https://voice.rockyraccoon.bot/status`

### 6. Start the server
```bash
npm start
```

## Environment Variables

| Variable | Required | Description |
|---|---|---|
| `TWILIO_AUTH_TOKEN` | Yes (prod) | From Twilio console — used for signature validation |
| `OPENCLAW_GATEWAY_TOKEN` | Yes | Your OpenClaw gateway token |
| `OPENCLAW_GATEWAY_URL` | No | Default: `http://127.0.0.1:18789` |
| `ALLOWED_NUMBERS` | Recommended | Comma-separated E.164 numbers, e.g. `+12015551234` |
| `PUBLIC_URL` | Yes | Your public webhook URL, e.g. `https://voice.rockyraccoon.bot` |
| `PORT` | No | Default: `3050` |

## Security

Two layers active by default:
1. **Twilio signature validation** — every request verified against your auth token
2. **Phone number allowlist** — only your numbers get through; others hear a rejection tone

## Notes

- Conversation history is kept in-memory per call (cleared on hangup)
- Replies are sanitized for speech (markdown/code stripped)
- Uses Amazon Polly `Joanna` voice via Twilio — swap to `Matthew`, `Amy`, etc. as preferred
