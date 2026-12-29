"""LISA TTS — Kokoro CPU-first via kokoro-onnx + interruptible playback via sounddevice.

Directive: CPU-first. Model ~300MB ONNX (onnxruntime CPU).
Features: phrase-level synthesis (split on punctuation), thinking never spoken,
interruptible playback via sounddevice OutputStream with generation IDs, stale
audio invalidation, DuplexBus integration.
"""
from __future__ import annotations
import re
import time
import queue
import threading
import uuid
from pathlib import Path
from typing import Optional

import numpy as np

from .lipsync_emitter import LipsyncEmitter, phrase_duration, energy_envelope

# ---------------------------------------------------------------------------
# Constants
# ---------------------------------------------------------------------------
SAMPLE_RATE = 24000           # Kokoro native
DEVICE_SR = 48000             # Realtek WASAPI on this host only accepts 48k
DEFAULT_VOICE = "af_bella"
DEFAULT_SPEED = 1.0
MODEL_PATH = Path("models/kokoro/kokoro-v1.0.onnx")
VOICES_PATH = Path("models/kokoro/voices.bin")

_THINK_RE = re.compile(r"<think>.*?</think>", re.DOTALL | re.IGNORECASE)
_SENT_RE = re.compile(r"([.!?\u2026]+)(?:\s+|$)")


def strip_thinking(text: str) -> str:
    if not text:
        return ""
    return _THINK_RE.sub("", text).strip()


def clean_for_speech(text: str) -> str:
    """Strip things espeak/kokoro cannot phonemize: markdown, smart punctuation.

    The log shows 'phonemizer WARNING words count mismatch on 100.0% of the lines'
    every single phrase, because the LLM emits *asterisk emphasis*, em dashes and
    curly quotes. That misalignment is also why the lipsync cue count is off.
    """
    if not text:
        return ""
    t = text
    t = t.replace("\u2014", ", ").replace("\u2013", ", ")   # em/en dash -> pause
    t = t.replace("\u2019", "'").replace("\u2018", "'")
    t = t.replace("\u201c", '"').replace("\u201d", '"')
    t = t.replace("\u2026", "...")
    t = t.replace("`", "").replace("**", "").replace("__", "")
    t = re.sub(r"(?<!\w)[*_]|[*_](?!\w)", "", t)            # leftover emphasis marks
    t = re.sub(r"^\s*#+\s*", "", t, flags=re.M)             # headings
    t = re.sub(r"^\s*[-•]\s+", "", t, flags=re.M)           # bullets
    t = re.sub(r"\n+", " ", t)
    t = re.sub(r"\s+", " ", t)
    t = re.sub(r"([?!])\.", r"\1", t)          # "right?." -> "right?"
    t = re.sub(r"\.{2,}", ".", t)              # ".." -> "."
    t = re.sub(r",\s*,", ",", t)
    t = re.sub(r"\s+([,.;:!?])", r"\1", t)
    return t.strip()


def split_phrases(text: str) -> list[str]:
    """Split text on punctuation for phrase-level synthesis; thinking stripped."""
    text = clean_for_speech(strip_thinking(text))
    if not text:
        return []
    phrases: list[str] = []
    buf = text
    while True:
        m = _SENT_RE.search(buf)
        if not m:
            break
        cut = m.end()
        sent = buf[:cut].strip()
        buf = buf[cut:]
        if sent:
            phrases.append(sent)
    tail = buf.strip()
    if tail:
        phrases.append(tail)
    return [p for p in phrases if p]


def resample_linear(pcm: np.ndarray, src_sr: int, dst_sr: int) -> np.ndarray:
    if src_sr == dst_sr or len(pcm) == 0:
        return pcm
    new_len = int(len(pcm) * dst_sr / src_sr)
    if new_len <= 0:
        return pcm
    idx = np.linspace(0, len(pcm) - 1, new_len)
    lo = idx.astype(int)
    hi = np.clip(lo + 1, 0, len(pcm) - 1)
    frac = idx - lo
    return ((1 - frac) * pcm[lo] + frac * pcm[hi]).astype(np.float32)


# ---------------------------------------------------------------------------
# Kokoro wrapper (lazy-loaded)
# ---------------------------------------------------------------------------
class _KokoroWrapper:
    def __init__(self, model_path: str | Path = MODEL_PATH, voices_path: str | Path = VOICES_PATH):
        self.model_path = Path(model_path)
        self.voices_path = Path(voices_path)
        self._kokoro = None
        self._lock = threading.Lock()

    def _ensure(self):
        if self._kokoro is not None:
            return
        with self._lock:
            if self._kokoro is not None:
                return
            from kokoro_onnx import Kokoro
            self._kokoro = Kokoro(str(self.model_path), str(self.voices_path))

    def synth(self, text: str, voice: str = DEFAULT_VOICE, speed: float = DEFAULT_SPEED) -> tuple[np.ndarray, int]:
        text = strip_thinking(text)
        if not text:
            return np.zeros(0, dtype=np.float32), SAMPLE_RATE
        self._ensure()
        samples, sr = self._kokoro.create(text, voice=voice, speed=speed, is_phonemes=False)
        return np.asarray(samples, dtype=np.float32), int(sr)


# ---------------------------------------------------------------------------
# PlaybackEngine — interruptible via OutputStream + generation IDs
# ---------------------------------------------------------------------------
class PlaybackEngine:
    """Interruptible speaker playback. Stale generation audio is discarded."""

    def __init__(self, bus=None, device: int = 12, src_sr: int = SAMPLE_RATE, device_sr: int = DEVICE_SR):
        self.bus = bus
        self.device = device
        self.src_sr = src_sr
        self.device_sr = device_sr
        self._q: queue.Queue = queue.Queue(maxsize=16)
        self._active_gen: Optional[str] = None
        self._generation: int = 0
        self._stop_evt = threading.Event()
        self._thread: Optional[threading.Thread] = None
        self._lock = threading.Lock()
        self._stream = None
        self._start_time: Optional[float] = None

    def is_playing(self) -> bool:
        return self._thread is not None and self._thread.is_alive()

    def play(self, pcm: np.ndarray, gen_id: str, playback_id: str | None = None) -> bool:
        """Enqueue PCM for playback if gen_id matches active generation; starts thread."""
        with self._lock:
            if self._active_gen is None:
                self._active_gen = gen_id
                self._generation += 1
            if gen_id != self._active_gen:
                return False  # stale
            gen = self._generation
        try:
            self._q.put_nowait((gen, gen_id, playback_id or gen_id, pcm))
        except queue.Full:
            return False
        self._ensure_thread()
        return True

    def _ensure_thread(self):
        if self._thread and self._thread.is_alive():
            return
        self._stop_evt.clear()
        self._thread = threading.Thread(target=self._run, daemon=True)
        self._thread.start()

    def _run(self):
        import sounddevice as sd
        have_stream = False
        try:
            self._stream = sd.OutputStream(
                samplerate=self.device_sr, channels=1, dtype="float32", device=self.device, latency="low"
            )
            self._stream.start()
            have_stream = True
        except Exception:
            have_stream = False
        while not self._stop_evt.is_set():
            try:
                gen, gen_id, playback_id, pcm = self._q.get(timeout=0.08)
            except queue.Empty:
                break
            with self._lock:
                if gen != self._generation or gen_id != self._active_gen:
                    continue  # stale
            if self._stop_evt.is_set():
                break
            # resample to device rate
            if self.src_sr != self.device_sr:
                pcm = resample_linear(pcm.astype(np.float32), self.src_sr, self.device_sr)
            else:
                pcm = pcm.astype(np.float32)
            if have_stream and not self._stop_evt.is_set():
                try:
                    self._stream.write(pcm.reshape(-1, 1))
                except Exception:
                    pass
            if self._start_time is None:
                self._start_time = time.monotonic()
                if self.bus:
                    try:
                        from .audio_pipeline import EventType
                        self.bus.emit(EventType.AGENT_SPEECH_STARTED, gen_id=gen_id, playback_id=playback_id, payload={"t": self._start_time})
                    except Exception:
                        pass
        if have_stream and self._stream:
            try:
                self._stream.stop(); self._stream.close()
            except Exception:
                pass
            self._stream = None
        # completed naturally?
        if not self._stop_evt.is_set():
            with self._lock:
                gid = self._active_gen
            if gid and self.bus:
                try:
                    from .audio_pipeline import EventType
                    self.bus.emit(EventType.AGENT_SPEECH_COMPLETED, gen_id=gid, playback_id=gid)
                except Exception:
                    pass
            with self._lock:
                if gid and self._active_gen == gid:
                    self._active_gen = None
        self._start_time = None

    def stop(self, gen_id: Optional[str] = None) -> float:
        t0 = time.monotonic()
        self._stop_evt.set()
        # bump generation to invalidate queued items
        with self._lock:
            self._generation += 1
            stale = self._active_gen
            self._active_gen = None
        drained = 0
        while True:
            try:
                self._q.get_nowait(); drained += 1
            except queue.Empty:
                break
        if self._stream:
            try:
                self._stream.abort(); self._stream.close()
            except Exception:
                pass
            self._stream = None
        if self._thread:
            self._thread.join(timeout=0.12)
            self._thread = None
        self._start_time = None
        self._stop_evt.clear()
        if self.bus:
            try:
                from .audio_pipeline import EventType
                self.bus.emit(EventType.AGENT_SPEECH_INTERRUPTED, gen_id=gen_id or stale, payload={"drained": drained, "interrupt_latency_ms": round((time.monotonic() - t0) * 1000, 1)})
            except Exception:
                pass
        return (time.monotonic() - t0) * 1000


# ---------------------------------------------------------------------------
# StreamingTTS — public API
# ---------------------------------------------------------------------------
class StreamingTTS:
    """CPU-first Kokoro TTS with phrase-level synthesis, interruptible playback.

    Usage:
        tts = StreamingTTS(bus=duplex_bus)
        tts.say("Hello! How are you?")              # blocking-ish (enqueues phrases)
        tts.say_stream(token_iterator, gen_id=...)   # streaming tokens
        tts.stop()                                   # interrupt (<150 ms)
    """

    def __init__(
        self,
        bus=None,
        model_path: str | Path = MODEL_PATH,
        voices_path: str | Path = VOICES_PATH,
        voice: str = DEFAULT_VOICE,
        speed: float = DEFAULT_SPEED,
        device: int = 12,
        max_queue: int = 8,
        lipsync_emitter: Optional[LipsyncEmitter] = None,
    ):
        self.bus = bus
        self.voice = voice
        self.speed = speed
        self.sample_rate = SAMPLE_RATE
        self.device_sr = DEVICE_SR
        self.kokoro = _KokoroWrapper(model_path, voices_path)
        self.playback = PlaybackEngine(bus=bus, device=device, src_sr=SAMPLE_RATE, device_sr=DEVICE_SR)
        self.lipsync_emitter = lipsync_emitter
        self._gen_id: Optional[str] = None
        self._gen_lock = threading.Lock()
        self.q: queue.Queue = queue.Queue(maxsize=max_queue)  # exposed for compat
        self._segmenter_buf = ""
        self._last_flush = time.monotonic()
        self._max_chars = 180
        self._max_latency = 0.4

    # ---- low-level --------------------------------------------------------
    def synth_phrase(self, text: str, gen_id: str) -> Optional[np.ndarray]:
        """Synthesize one phrase to PCM (float32 @ SAMPLE_RATE). Checks cancellation."""
        if not text:
            return None
        text = strip_thinking(text)
        if not text:
            return None
        text = clean_for_speech(text)
        if not text:
            return None
        # check cancellation via bus/generation context hook (best-effort)
        with self._gen_lock:
            if self._gen_id and gen_id != self._gen_id:
                return None
        pcm, _ = self.kokoro.synth(text, voice=self.voice, speed=self.speed)
        with self._gen_lock:
            if self._gen_id and gen_id != self._gen_id:
                return None  # became stale during synthesis
        return pcm

    def enqueue(self, text: str, gen_id: str):
        try:
            self.q.put_nowait((gen_id, text))
        except queue.Full:
            pass

    def _emit_lipsync(self, phrase: str, pcm) -> None:
        """Send a speak cue (text + audio duration + energy envelope) to the avatar."""
        if self.lipsync_emitter is None:
            return
        try:
            dur = phrase_duration(len(pcm), self.sample_rate)
            self.lipsync_emitter.send(phrase, dur, energy_envelope(pcm))
        except Exception:
            pass

    # ---- high-level -------------------------------------------------------
    def say(self, text: str, gen_id: Optional[str] = None) -> str:
        """Split on punctuation, synthesize phrase-by-phrase, enqueue to PlaybackEngine."""
        text = strip_thinking(text)
        if not text:
            return gen_id or ""
        gid = gen_id or str(uuid.uuid4())
        with self._gen_lock:
            self._gen_id = gid
            self._generation_before = self.playback._generation
        if self.bus:
            try:
                from .audio_pipeline import EventType
                self.bus.emit(EventType.AGENT_GENERATION_STARTED, gen_id=gid, payload={"text": text[:120]})
            except Exception:
                pass
        for phrase in split_phrases(text):
            with self._gen_lock:
                if gid != self._gen_id:
                    break
            pcm = self.synth_phrase(phrase, gid)
            if pcm is None:
                continue
            with self._gen_lock:
                if gid != self._gen_id:
                    break
            self.playback.play(pcm, gid, gid)
            self._emit_lipsync(phrase, pcm)
        return gid

    def say_stream(self, token_iter, gen_id: Optional[str] = None) -> str:
        """Consume token iterator incrementally, flushing phrase segments."""
        gid = gen_id or str(uuid.uuid4())
        with self._gen_lock:
            self._gen_id = gid
        buf = ""
        last = time.monotonic()
        for tok in token_iter:
            with self._gen_lock:
                if gid != self._gen_id:
                    break
            tok = strip_thinking(tok)
            if not tok:
                continue
            buf += tok
            # try to extract complete sentences
            while True:
                m = _SENT_RE.search(buf)
                if not m:
                    break
                cut = m.end()
                sent = buf[:cut].strip(); buf = buf[cut:]
                if sent:
                    pcm = self.synth_phrase(sent, gid)
                    if pcm is not None:
                        self.playback.play(pcm, gid, gid)
                        self._emit_lipsync(sent, pcm)
                last = time.monotonic()
            if len(buf) >= self._max_chars or (time.monotonic() - last > self._max_latency and len(buf.strip().split()) >= 6):
                s = buf.strip()
                buf = ""; last = time.monotonic()
                if s:
                    pcm = self.synth_phrase(s, gid)
                    if pcm is not None:
                        self.playback.play(pcm, gid, gid)
                        self._emit_lipsync(s, pcm)
            if self.bus and gid:
                try:
                    from .audio_pipeline import EventType
                    self.bus.emit(EventType.AGENT_TOKEN_RECEIVED, gen_id=gid)
                except Exception:
                    pass
        tail = buf.strip()
        if tail:
            with self._gen_lock:
                if gid == self._gen_id:
                    pcm = self.synth_phrase(tail, gid)
                    if pcm is not None:
                        self.playback.play(pcm, gid, gid)
                        self._emit_lipsync(tail, pcm)
        return gid

    def stop(self, gen_id: Optional[str] = None) -> float:
        with self._gen_lock:
            self._gen_id = None
            self._segmenter_buf = ""
        if self.lipsync_emitter is not None:
            try:
                self.lipsync_emitter.stop()
            except Exception:
                pass
        return self.playback.stop(gen_id=gen_id)

    def interrupt(self) -> float:
        return self.stop()

    def is_playing(self) -> bool:
        return self.playback.is_playing()

    # DuplexBus convenience
    def attach_bus(self, bus):
        self.bus = bus
        self.playback.bus = bus
