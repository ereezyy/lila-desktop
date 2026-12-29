"""lipsync_emitter.py — Phase 3: send {text, duration} lipsync cues to the avatar.

The avatar (Electron) hosts a localhost TCP server; this emitter connects and
writes newline-delimited JSON so the avatar can drive its VRM mouth. One cue
per synthesized phrase.

Usage:
  from lisa_companion.lipsync_emitter import LipsyncEmitter
  em = LipsyncEmitter()
  em.send("Hey there!", 2.3)     # cue = text + audio duration (seconds)
  em.stop()                      # clear the mouth immediately
  em.close()
"""
from __future__ import annotations
import json
import math
import socket
import threading
import time

DEFAULT_HOST = "127.0.0.1"
DEFAULT_PORT = 8799
DEFAULT_SAMPLE_RATE = 24000  # Kokoro native


def phrase_duration(pcm_len: int, sample_rate: int = DEFAULT_SAMPLE_RATE) -> float:
    """Audio duration in seconds for a PCM buffer length."""
    if sample_rate <= 0:
        return 0.0
    return round(pcm_len / sample_rate, 3)


def energy_envelope(pcm, bins: int = 24) -> list[float]:
    """Normalized RMS energy envelope (0..1) across a PCM buffer.

    Drives mouth openness in sync with the actual audio: quiet speech -> near
    closed, loud syllables -> wide. The sqrt compresses dynamic range so soft
    phones still open the mouth visibly.
    """
    if pcm is None or len(pcm) == 0:
        return []
    n = len(pcm)
    env: list[float] = []
    for i in range(bins):
        s = int(i * n / bins)
        e = int((i + 1) * n / bins)
        seg = pcm[s:e]
        if len(seg) == 0:
            env.append(0.0)
            continue
        rms = math.sqrt(sum(float(x) * float(x) for x in seg) / len(seg))
        env.append(rms)
    mx = max(env) or 1.0
    return [round(min(1.0, (v / mx) ** 0.5), 3) for v in env]


class LipsyncEmitter:
    """Lazy-connecting TCP client; drops cues silently if the avatar is down."""

    def __init__(self, host: str = DEFAULT_HOST, port: int = DEFAULT_PORT):
        self.host = host
        self.port = port
        self._sock: socket.socket | None = None
        self._lock = threading.Lock()
        self._retry_after = 0.0  # backoff so a dead avatar never stalls the voice engine

    def _connect(self) -> bool:
        if self._sock is not None:
            return True
        now = time.monotonic()
        if now < self._retry_after:
            return False
        try:
            self._sock = socket.create_connection((self.host, self.port), timeout=0.25)
            return True
        except OSError:
            self._retry_after = now + 5.0  # back off 5s before retrying
            return False

    def _write(self, obj: dict) -> bool:
        line = (json.dumps(obj) + "\n").encode("utf-8")
        with self._lock:
            if not self._connect():
                return False
            try:
                self._sock.sendall(line)
                return True
            except OSError:
                self._sock = None
                return False

    def send(self, text: str, duration: float, energy: list[float] | None = None,
             gen_id: str | None = None, seq: int | None = None, offset: float = 0.0) -> bool:
        """Queue a speak cue.

        `energy` = 0..1 RMS envelope; `gen_id` + `seq` = generation/sequence for
        stale-cue rejection; `offset` = seconds from generation start (chaining).
        """
        msg: dict = {"type": "speak", "text": str(text), "duration": float(duration),
                     "offset": float(offset)}
        if energy:
            msg["energy"] = [round(float(x), 3) for x in energy]
        if gen_id:
            msg["gen_id"] = str(gen_id)
        if seq is not None:
            msg["seq"] = int(seq)
        return self._write(msg)

    def stop(self) -> bool:
        """Clear the mouth immediately (interrupt)."""
        return self._write({"type": "stop"})

    def screenshot(self, name: str | None = None, delay: int | None = None) -> bool:
        """Ask the avatar to save a frame (optionally after `delay` ms)."""
        msg: dict = {"type": "screenshot"}
        if name:
            msg["name"] = name
        if delay is not None:
            msg["delay"] = int(delay)
        return self._write(msg)

    def close(self) -> None:
        with self._lock:
            if self._sock is not None:
                try:
                    self._sock.close()
                except OSError:
                    pass
                self._sock = None
