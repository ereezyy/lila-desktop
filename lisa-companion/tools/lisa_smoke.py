"""
DIAGNOSTIC_ONLY: local Ollama -> local Kokoro -> local WAV -> local WASAPI playback.
Bypasses resource_controller, conversation_runtime, AEC, ASR, event bus.
"""
import argparse
import os
import sys
import time
import wave
import traceback
import subprocess
from pathlib import Path
from datetime import datetime

import httpx

BASE = os.getenv("OLLAMA_HOST", "http://127.0.0.1:11434").replace("@url:","").replace("`","").strip().replace("0.0.0.0","127.0.0.1")
if not BASE.startswith("http"):
    BASE = "http://" + BASE
MODEL = "lisa-uncensored:latest"

def api(path, timeout=10):
    url = BASE + path
    r = httpx.get(url, timeout=timeout)
    r.raise_for_status()
    return r.json()

def chat(history, timeout=60):
    payload = {"model": MODEL, "messages": history, "stream": False, "think": False, "keep_alive": "10m", "options": {"num_ctx": 4096, "num_predict": 64}}
    r = httpx.post(BASE + "/api/chat", json=payload, timeout=timeout)
    r.raise_for_status()
    data = r.json()
    # Ollama non-stream returns message.content at top level
    if "message" in data and isinstance(data["message"], dict):
        return data["message"].get("content","").strip()
    return data.get("response","").strip()

def synth(args):
    import numpy as np
    from kokoro_onnx import Kokoro
    text = Path(args.text).read_text(encoding="utf-8").strip()
    # strip thinking
    import re
    text = re.sub(r"<think>.*?</think>", "", text, flags=re.DOTALL|re.IGNORECASE).strip()
    if not text:
        raise RuntimeError("Empty text for synthesis")
    kokoro = Kokoro("models/kokoro/kokoro-v1.0.onnx", "models/kokoro/voices.bin")
    audio, sr = kokoro.create(text, voice="af_bella", speed=1.0)
    audio = __import__("numpy").array(audio, dtype=__import__("numpy").float32)
    # to 16-bit PCM
    pcm = (audio * 32767).clip(-32768, 32767).astype("<i2")
    args.wav.parent.mkdir(parents=True, exist_ok=True)
    with wave.open(str(args.wav), "w") as w:
        w.setnchannels(1)
        w.setsampwidth(2)
        w.setframerate(int(sr))
        w.writeframes(pcm.tobytes())
    print(f"KOKORO_OK samples={len(audio)} sr={sr} peak={float(__import__('numpy').max(__import__('numpy').abs(audio))):.4f}", flush=True)

def playback(args):
    import numpy as np
    import sounddevice as sd
    device = sd.query_devices(args.speaker, "output")
    host = sd.query_hostapis(device["hostapi"])["name"]
    if "WASAPI" not in host.upper() or "REALTEK" not in device["name"].upper():
        raise RuntimeError(f"Unexpected speaker {args.speaker}: {device['name']} / {host}")
    with wave.open(str(args.wav), "rb") as w:
        if w.getnchannels() != 1 or w.getsampwidth() != 2:
            raise RuntimeError("Expected mono 16-bit PCM WAV")
        sr = w.getframerate()
        audio = np.frombuffer(w.readframes(w.getnframes()), dtype="<i2").astype(np.float32) / 32768
    if not audio.size or not np.any(audio):
        raise RuntimeError("WAV is empty or silent")
    target = 48000
    if sr != target:
        n = max(1, round(len(audio) * target / sr))
        audio = np.interp(np.arange(n) * sr / target, np.arange(len(audio)), audio).astype(np.float32)
    peak = float(np.max(np.abs(audio)))
    audio = np.ascontiguousarray(audio * min(1.0, 0.15 / peak), dtype=np.float32)
    sd.check_output_settings(device=args.speaker, channels=1, dtype="float32", samplerate=target)
    print(f"PLAYBACK_START device={device['name']} host={host} frames={len(audio)}", flush=True)
    sd.play(audio, target, device=args.speaker, blocking=True)
    status = sd.get_status()
    print(f"PLAYBACK_RETURNED status={status!s}; physical audibility not independently measured", flush=True)
    if status:
        raise RuntimeError(f"PortAudio reported status flags: {status}")

def worker(args, role, text, wav, log):
    cmd = [sys.executable, "-X", "faulthandler", "-u", str(Path(__file__).resolve()), "--root", str(args.root), "--speaker", str(args.speaker), "--worker", role, "--text", str(text), "--wav", str(wav)]
    env = dict(os.environ, PYTHONUTF8="1", ONNX_PROVIDER="CPUExecutionProvider")
    start = time.monotonic()
    print(f"{role.upper()}_BEGIN", flush=True)
    with log.open("w", encoding="utf-8") as f:
        p = subprocess.run(cmd, cwd=args.root, env=env, stdout=f, stderr=subprocess.STDOUT, timeout=120, check=False)
    print(log.read_text(encoding="utf-8", errors="replace"), end="", flush=True)
    print(f"{role.upper()}_EXIT={p.returncode} hex=0x{p.returncode & 0xffffffff:08x} elapsed={time.monotonic()-start:.3f}s", flush=True)
    if p.returncode:
        raise RuntimeError(f"{role} failed, exit={p.returncode}; see {log}")

def run(args):
    if not args.root.is_dir():
        raise FileNotFoundError(args.root)
    out = args.root / "perf" / "lisa_smoke" / datetime.now().strftime("%Y%m%d_%H%M%S_%f")
    out.mkdir(parents=True)
    print(f"DIAGNOSTIC_ONLY logs={out}", flush=True)
    print(f"Endpoint={BASE} Model={MODEL} Context=4096 No cloud fallback", flush=True)
    ps = api("/api/ps", timeout=10)
    resident = ps.get("models", [])
    names = [m.get("name", m.get("model")) for m in resident]
    print(f"Resident models={names}", flush=True)
    if any(n != MODEL for n in names):
        raise RuntimeError("Other resident models detected; not loading or evicting them.")
    if MODEL not in names:
        raise RuntimeError("LISA not warm; use the approved project warm-up first, then rerun.")
    # Note: model's native context_length (32768) != request num_ctx (4096); Ollama truncates per request.
    # We don't enforce resident context_length == 4096.
    history = []
    for i in range(1, args.turns + 1):
        prompt = f"Diagnostic turn {i}: say one short friendly sentence."
        history.append({"role": "user", "content": prompt})
        started = time.monotonic()
        print(f"TURN_{i} HTTP_BEGIN {prompt}", flush=True)
        reply = chat(history)
        print(f"TURN_{i} HTTP_OK elapsed={time.monotonic()-started:.3f}s reply={reply!r}", flush=True)
        history.append({"role": "assistant", "content": reply})
        text, wav = out / f"turn_{i}.txt", out / f"turn_{i}.wav"
        text.write_text(reply, encoding="utf-8")
        worker(args, "synth", text, wav, out / f"turn_{i}_synth.log")
        worker(args, "playback", text, wav, out / f"turn_{i}_playback.log")
        print(f"TURN_{i} SOFTWARE_PASS", flush=True)
    print(f"PASS: {args.turns} sequential text-to-local-speech turns; NOT a microphone, AEC, interruption, or physical-audibility pass.", flush=True)

def main():
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument("--root", type=Path, default=Path.cwd())
    p.add_argument("--speaker", type=int, default=12)
    p.add_argument("--turns", type=int, default=2, choices=range(1, 11))
    p.add_argument("--worker", choices=["synth", "playback"], help=argparse.SUPPRESS)
    p.add_argument("--text", type=Path, help=argparse.SUPPRESS)
    p.add_argument("--wav", type=Path, help=argparse.SUPPRESS)
    args = p.parse_args()
    args.root = args.root.resolve()
    try:
        if args.worker == "synth":
            synth(args)
        elif args.worker == "playback":
            playback(args)
        else:
            run(args)
    except Exception:
        traceback.print_exc()
        return 1
    return 0

if __name__ == "__main__":
    sys.exit(main())
