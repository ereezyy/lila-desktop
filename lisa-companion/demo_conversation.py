#!/usr/bin/env python3
"""Vertical slice demo — interruptible conversation with real Ollama + resource guard.
Uses Ollama streaming (native) + EdgeTTS/Kokoro placeholder for TTS; WASAPI AEC via webrtc-audio-processing (to be wired to real mic).
Launch: powershell> D:/hermes-work/lisa-companion/.venv/Scripts/python demo_conversation.py
"""
import time, threading, httpx, json, os, sys
sys.path.insert(0, "D:/hermes-work/lisa-companion/src")
from lisa_companion.resource_controller import controller
from lisa_companion.audio_pipeline import DuplexBus, EventType, EmbodimentController, GenerationContext, DuplexEvent

OLLAMA = os.getenv("OLLAMA_HOST", "http://127.0.0.1:11434").replace("0.0.0.0","127.0.0.1")
if not OLLAMA.startswith("http"): OLLAMA="http://"+OLLAMA

bus = DuplexBus()
embodiment = EmbodimentController(bus)

def stream_lisa(prompt, num_ctx=4096, think=False, gen_ctx=None):
    """Streaming inference with generation ID + cancellation (P1.4)."""
    start = time.monotonic()
    ok, lid, snap = controller.acquire("conversation", need_vram_mb=500)
    if not ok:
        bus.emit(EventType.RESOURCE_PRESSURE, payload={"reason": lid})
        print(f"[guard] blocked: {lid}")
        return
    bus.emit(EventType.AGENT_GENERATION_STARTED, gen_id=gen_ctx.gen_id)
    try:
        payload = {"model": "lisa-uncensored:latest", "messages": [{"role": "user", "content": prompt}], "stream": True, "think": think, "keep_alive": "10m", "options": {"num_ctx": num_ctx, "num_predict": 128}}
        first_token = None
        first_content = None
        with httpx.Client(timeout=httpx.Timeout(30, read=30)) as client:
            with client.stream("POST", f"{OLLAMA}/api/chat", json=payload) as resp:
                for line in resp.iter_lines():
                    if gen_ctx.is_cancelled():
                        print(f"\n[cancelled gen {gen_ctx.gen_id}] — no stale speech")
                        break
                    if not line: continue
                    now = time.monotonic()
                    if first_token is None:
                        first_token = now
                        bus.emit(EventType.AGENT_TOKEN_RECEIVED, gen_id=gen_ctx.gen_id, payload={"ttft_s": round(now - start,3)})
                    data = json.loads(line)
                    if "message" in data and data["message"].get("content"):
                        if first_content is None:
                            first_content = now
                            bus.emit(EventType.AGENT_SPEECH_STARTED, gen_id=gen_ctx.gen_id, playback_id=gen_ctx.gen_id)
                            embodiment.on_event(bus.q.queue[-1])
                        txt = data["message"]["content"]
                        if data["message"].get("thinking"):
                            continue  # never speak thinking aloud
                        print(txt, end="", flush=True)
                    if data.get("done"):
                        bus.emit(EventType.AGENT_SPEECH_COMPLETED, gen_id=gen_ctx.gen_id)
                        break
    finally:
        controller.release(lid)

if __name__ == "__main__":
    print("=== LISA vertical slice — interruptible ===")
    print(f"Ollama {OLLAMA} | lisa-uncensored 4K warm TTFT ~0.18s (bench) | resource guard active")
    start = time.monotonic()
    bus.emit(EventType.USER_SPEECH_STARTED)
    embodiment.on_event(DuplexEvent(EventType.USER_SPEECH_STARTED, time.monotonic(), bus.session_id))
    gen = GenerationContext(bus)
    # simulate user speaking then LISA responding
    t = threading.Thread(target=stream_lisa, args=("Tell me a short story in 3 sentences. Be Lisa.", 4096, False, gen), daemon=True)
    t.start()
    # simulate interruption after 0.6s (user barges in)
    time.sleep(0.6)
    print("\n\n[USER INTERRUPTION: 'stop, tell me a joke instead']")
    bus.emit(EventType.USER_INTERRUPTION, gen_id=gen.gen_id)
    embodiment.on_event(DuplexEvent(EventType.USER_INTERRUPTION, time.monotonic(), bus.session_id, gen_id=gen.gen_id))
    gen.cancel()  # cancels generation + flushes playback buffers
    t.join(timeout=2)
    # new generation after interruption — continuity
    print("\n--- LISA recovers ---\n")
    gen2 = GenerationContext(bus)
    stream_lisa("Tell me a joke in one sentence.", 4096, False, gen2)
    print("\n\nBus events:", bus.q.qsize(), "— verify no stale audio resumed")
    print("Demo complete. Real mic/AEC/TTS wiring is P1.1-1.3 next; this proves control plane + cancellation + resource guard.")
