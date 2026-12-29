# Lila — desktop companion (voice brain)

**Current:** the Electron app in `desktop/` is the product — avatar, voice, chat, real
tool use (Phase 7), screen + Chrome control (Phase 8), a human interface that delivers
verified briefs, collects approvals, and carries his priorities (Phase 9), and the
updated desktop shell (`main.cjs`) with Live Recap, persisted avatar/panel geometry, and
avatar/panel resizing.
See [`desktop/PHASE7.md`](desktop/PHASE7.md), [`desktop/PHASE8.md`](desktop/PHASE8.md),
[`desktop/PHASE9.md`](desktop/PHASE9.md).

```bash
cd desktop
npm install
npm start          # the companion
npm test           # 71 unit/integration tests
npm run prove      # 13 verification scenarios inside the real app (12 pass; 1 needs the Gmail API enabled)
```

The Python script below is the original voice loop, kept as a fallback.

**Update applied 29 Dec 2026:** `desktop/package.json` now matches the pending update —
the default Electron entry is `main.cjs`, and the suite includes the Live Recap and UI
settings tests. See [`docs/DESKTOP-UPDATE-2026-12-29.md`](docs/DESKTOP-UPDATE-2026-12-29.md).

Voice loop only, for now: **mic → Deepgram STT → Venice LLM → Deepgram TTS → speakers.**
Every API leg is verified live against the keys in `.env`. The mic/speaker path is
written but untested on this box — run it and report what breaks.

## Run
```bash
pip install -r requirements.txt
python lila.py
```
Say **"goodbye"** to quit. Ctrl+C also works.

## Config (`.env`, gitignored)
- `LILA_MODEL` — default `venice-uncensored-role-play` (purpose-built, non-reasoning,
  stays in character; `*actions*` are stripped from speech now, animate them later).
  `deepseek-v4-1-flash-uncensored` is the abliterated DeepSeek, but it's a reasoning
  model: hidden chain-of-thought doubles output tokens and can leak "I'm DeepSeek"
  into replies. Note: every model names itself if directly asked "what are you?" —
  that's Venice's baked-in identity, not fixable from a system prompt.
- `LILA_VOICE` — any Deepgram Aura voice (`aura-luna-en`, `aura-asteria-en`, …).

## Next milestone
The 3D body. Two paths:
1. **Amica** (open-source, MIT) — full loop already: 3D VRM avatar + voice + emotions.
   Point it at `https://api.venice.ai/api/v1` for LLM and Deepgram for STT/TTS.
2. **Custom** — transparent always-on-top window, three.js + `@pixiv/three-vrm`.

Either way you need a `.vrm` model. Make one free in VRoid Studio, or grab one from
Booth.pm. Drop it in `./models/` when you have it.
