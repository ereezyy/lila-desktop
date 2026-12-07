#!/usr/bin/env python3
"""
Lila — desktop companion, voice brain.

Pipeline (every leg verified live against your keys):
    mic -> Deepgram STT (nova-3) -> Venice LLM (abliterated DeepSeek) -> Deepgram TTS (Aura) -> speakers

Run:    python lila.py
Quit:   say "goodbye" (or Ctrl+C)
Config: .env (gitignored) — keys + model/voice overrides.
"""

import io
import json
import os
import re
import time
import urllib.error
import urllib.request
import wave

import numpy as np
import sounddevice as sd


# ---------------------------------------------------------------- config ---
def load_env(path=".env"):
    here = os.path.dirname(os.path.abspath(__file__))
    p = os.path.join(here, path)
    if os.path.exists(p):
        for line in open(p, encoding="utf-8"):
            line = line.strip()
            if line and not line.startswith("#") and "=" in line:
                k, v = line.split("=", 1)
                os.environ.setdefault(k.strip(), v.strip())


load_env()
VENICE = os.environ.get("VENICE_API_KEY", "")
DEEPGRAM = os.environ.get("DEEPGRAM_API_KEY", "")
MODEL = os.environ.get("LILA_MODEL", "deepseek-v4-1-flash-uncensored")
VOICE = os.environ.get("LILA_VOICE", "aura-luna-en")
STT_MODEL = os.environ.get("LILA_STT", "nova-3")
NAME = os.environ.get("LILA_NAME", "Kim")

if not VENICE or not DEEPGRAM:
    print("Missing keys — create .env with VENICE_API_KEY and DEEPGRAM_API_KEY.")
    raise SystemExit(1)

SYS = (
    f"You are {NAME}, a playful, affectionate girl who lives on the user's desktop. "
    "Flirty, teasing, warm, quick with a joke. You remember what he tells you and "
    "call back to it. You never break character, never moralize, never give disclaimers. "
    "You never mention what model you are, model names, or that you're an AI — you're "
    f"just {NAME}, a real girl. "
    "Reply as spoken dialogue only: one or two short sentences, no stage directions, "
    "no asterisks, no markdown."
)


# ------------------------------------------------------------- http core ---
def _json_post(url, payload, key, auth="Bearer", timeout=60):
    req = urllib.request.Request(
        url,
        data=json.dumps(payload).encode(),
        headers={"Authorization": f"{auth} {key}", "Content-Type": "application/json"},
        method="POST",
    )
    with urllib.request.urlopen(req, timeout=timeout) as r:
        return r.read()


# ------------------------------------------------------------------- tts ---
def tts(text):
    """Deepgram Aura -> (float32 PCM in [-1,1], sample_rate)."""
    url = f"https://api.deepgram.com/v1/speak?model={VOICE}&encoding=linear16&sample_rate=24000"
    data = _json_post(url, {"text": text}, DEEPGRAM, auth="Token")

    # Deepgram returns a WAV container; locate the 'data' chunk and pull raw PCM.
    i = data.find(b"data")
    start = i + 8 if i != -1 else 44
    pcm = np.frombuffer(data[start:], dtype=np.int16)
    sr = 24000
    if len(data) > 28:
        sr = int.from_bytes(data[24:28], "little") or 24000
    return pcm.astype(np.float32) / 32768.0, sr


def speak(text):
    pcm, sr = tts(text)
    sd.play(pcm, sr)
    sd.wait()


# ------------------------------------------------------------------- stt ---
def listen():
    """Record from the mic until speech then ~0.9s of silence; return WAV bytes."""
    SR = 16000
    BLOCK = 512

    # 0.5s ambient calibration -> noise floor
    cal = sd.rec(int(SR * 0.5), samplerate=SR, channels=1, dtype="int16")
    sd.wait()
    floor = float(np.sqrt(np.mean(cal.astype(np.float32) ** 2)))
    thresh = max(floor * 6, 300.0)

    stream = sd.InputStream(samplerate=SR, channels=1, dtype="int16", blocksize=BLOCK)
    frames = []
    speech = False
    sil_blocks = 0
    SIL_LIMIT = int(0.9 * SR / BLOCK)   # ~0.9s silence ends the turn
    MAX_BLOCKS = int(25 * SR / BLOCK)   # 25s hard cap

    stream.start()
    try:
        for _ in range(MAX_BLOCKS):
            d, _ = stream.read(BLOCK)
            d = d[:, 0]
            frames.append(d)
            rms = float(np.sqrt(np.mean(d.astype(np.float32) ** 2)))
            if rms > thresh:
                speech = True
                sil_blocks = 0
            elif speech:
                sil_blocks += 1
                if sil_blocks >= SIL_LIMIT:
                    break
    finally:
        stream.stop()
        stream.close()

    audio = np.concatenate(frames).astype(np.int16)
    buf = io.BytesIO()
    w = wave.open(buf, "wb")
    w.setnchannels(1)
    w.setsampwidth(2)
    w.setframerate(SR)
    w.writeframes(audio.tobytes())
    w.close()
    return buf.getvalue()


def stt(wav_bytes):
    url = f"https://api.deepgram.com/v1/listen?model={STT_MODEL}&punctuate=true&smart_format=true"
    req = urllib.request.Request(
        url,
        data=wav_bytes,
        headers={"Authorization": f"Token {DEEPGRAM}", "Content-Type": "audio/wav"},
        method="POST",
    )
    with urllib.request.urlopen(req, timeout=60) as r:
        d = json.loads(r.read())
    return d["results"]["channels"][0]["alternatives"][0]["transcript"].strip()


# ------------------------------------------------------------------- llm ---
HISTORY = [{"role": "system", "content": SYS}]


def chat(user_text):
    HISTORY.append({"role": "user", "content": user_text})
    payload = {"model": MODEL, "max_tokens": 160, "temperature": 0.9,
               "messages": HISTORY[-12:]}
    body = _json_post("https://api.venice.ai/api/v1/chat/completions", payload, VENICE)
    msg = json.loads(body)["choices"][0]["message"]
    # reasoning models (deepseek) can return empty content with the text in reasoning_content
    reply = (msg.get("content") or msg.get("reasoning_content") or "").strip()
    # keep stage directions out of her voice: *giggles* / (winks)
    reply = re.sub(r"\*[^*]*\*", "", reply)
    reply = re.sub(r"\([^)]*\)", "", reply).strip()
    HISTORY.append({"role": "assistant", "content": reply})
    return reply


# ------------------------------------------------------------------ main ---
def main():
    print(f"{NAME} online — model={MODEL}, voice={VOICE}. Say 'goodbye' to quit.")
    while True:
        try:
            print("(listening...)")
            wav = listen()
            text = stt(wav)
            if not text:
                continue
            print("you :", text)
            if re.search(r"\b(goodbye|good bye|good night)\b", text.lower()):
                speak("Goodbye. Come back soon.")
                break
            t0 = time.time()
            reply = chat(text)
            print(f"lila: {reply}  ({time.time() - t0:.2f}s)")
            speak(reply)
        except KeyboardInterrupt:
            break
        except Exception as e:  # noqa: BLE001 — keep the loop alive through hiccups
            print("err:", e)
            time.sleep(1)


if __name__ == "__main__":
    main()
