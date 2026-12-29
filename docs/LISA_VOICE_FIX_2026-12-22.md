# Lisa voice — local host fix (littlepig, 2026-12-22)

SSH: `ssh -i ~/.ssh/codex_littlepig_ed25519 eddy@littlepig` (littlepig = 100.126.145.55, tailscale).
Server: C:\Users\Eddy\projects\lisa\voice\server.py on :8765, started by _boot\lisa_keeper.ps1 (task LisaVoiceKeeper, 5 min).

## What was broken
- Ollama (the local LLM host, http://127.0.0.1:11434/v1) was NOT running -> /api/chat fell through
  Ollama -> DeepInfra -> xAI -> Groq and returned "chat backends hiccupped".
  The "Lisa PC Ollama Tunnel" task (scripts\pc_ollama_tunnel.ps1) only started ollama once at the top,
  then sat in an infinite ssh-retry to the dead Linode (172.236.112.52) — no restart if ollama died.
- Public host was still https://lisa.waveforge.net (Linode suspended) in active_url.txt, twilio_voice_url.txt,
  .env LISA_OLLAMA_PUBLIC_URL (stale trycloudflare), Twilio number (320) 338-7666 voice_url, and the hourly
  _boot\start_lisa_voice_boot.ps1 which rewrote the SoT files back to lisa.waveforge.net.

## Fixed
1. Started `ollama serve` (lisa-dolphin:8b loaded). Patched pc_ollama_tunnel.ps1 loop to check + restart ollama
   every iteration; restarted the task (new PID running patched script).
2. `tailscale funnel --bg 8765` on littlepig -> https://littlepig.tail408068.ts.net -> 127.0.0.1:8765 (incl. /ollama proxy).
3. active_url.txt (voice + _boot) = https://littlepig.tail408068.ts.net ; twilio_voice_url.txt = .../twiml ;
   .env LISA_OLLAMA_PUBLIC_URL = https://littlepig.tail408068.ts.net/ollama.
4. Patched _boot\start_lisa_voice_boot.ps1 SoT to the funnel URL (it runs hourly and would revert).
5. Restarted server.py (new PID). Twilio (320) 338-7666 voice_url = https://littlepig.tail408068.ts.net/twiml (POST).

## Verified
- https://littlepig.tail408068.ts.net/health -> 200 {"status":"ok"} (0.04s)
- POST /api/chat "say hi in five words" -> "Hello Eddy! How can I assist you today?" (11 s)
- GET /twiml -> <Stream url="wss://littlepig.tail408068.ts.net/media-stream">
- Twilio API shows the new voice_url.

## Open risk
- The funnel exposes ALL of :8765 to the public internet (dashboard, /api/chat, /api/autonomy/tick, /api/pipeline...).
  Consider restricting to /twiml + /media-stream + /ollama paths or putting a token in front.
- pc_ollama_tunnel.ps1 still tries ssh to the dead Linode every ~15 s (harmless; can be removed).


## Follow-up (same day) — "application error" on a call
- Server had hung again (port 8765 listening, requests stuck in SYN_SENT, /health 000) -> Twilio call at 14:21:38 UTC
  ended 'busy' (duration 0) = the "An application error has occurred" the caller hears.
- Keeper had killed 9716 and tried to start a new server but got winerror 10048 (port still held / TIME_WAIT) and
  gave up after 60 s. Triggered LisaVoiceKeeper again once the port freed -> server up (PID 12208, Console session 1).
- Patched _boot\lisa_keeper.ps1: on restart it now retries Start-Process up to 4 times (20 s probe + 30 s wait each).
- Verified end-to-end with a real Twilio test call (from +1 844 978 4128 to +1 320 338 7666, caller leg = hold music):
  call in-progress, then completed, duration 22 s, no error_code; /health 200 in 0.05 s right after.
- /twiml POST via funnel: 200, 4.5 s (first call after restart is slow). /ui 200.
- Root cause of the event-loop hang NOT found yet (no blocking calls in server.py itself; suspect a sync call inside
  an imported module / the autonomy loop). Keeper is the backstop: 5-min task, health 3x -> kill -> start (retrying).
