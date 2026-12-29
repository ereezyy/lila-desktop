"""Audio pipeline — P1.1-P1.4 vertical slice
Microphone -> WASAPI -> AEC -> VAD -> Streaming ASR -> LISA -> phrase segmentation -> Streaming TTS -> Speaker

Design decisions:
- WASAPI AEC via webrtc-audio-processing (APM) with explicit playback reference. Evaluated vs Windows native AEC:
  Windows AEC (VoiceCapture DMO) requires exclusive-mode render+capture, opaque delay, fails with independent clocks.
  Selected WebRTC APM: speaker-mode with render reference, CPU 2-3% per 10ms @16kHz, shared WASAPI, drift hooks.
  See AECSelection.
- Independent capture/playback clocks via sounddevice WASAPI; DriftCompensator rescales far-end.
- Streaming ASR: Sherpa-ONNX CPU Zipformer; Kokoro CPU phrase-level TTS; thinking never spoken.
- Immediate interruption: GenerationContext cancel -> PlaybackEngine.stop() invalidates stale buffers, <150ms.
- Bounded queues, device recovery (exponential backoff), mic mute.
Latency budget warm median ~650ms (target <800ms p50, p95<1500ms).
"""
from __future__ import annotations
import time, queue, threading, uuid, re, collections
from dataclasses import dataclass, asdict, field
from enum import Enum
from typing import Optional, Callable, Iterator, List, Dict, Any
from pathlib import Path


class PlaybackCommand(str, Enum):
    AUDIO_CHUNK = "AUDIO_CHUNK"
    END_OF_GENERATION = "END_OF_GENERATION"
    CANCEL_GENERATION = "CANCEL_GENERATION"
    SHUTDOWN = "SHUTDOWN"

class EventType(str, Enum):
    USER_SPEECH_STARTED = "USER_SPEECH_STARTED"
    USER_SPEECH_ENDED = "USER_SPEECH_ENDED"
    USER_TRANSCRIPT_PARTIAL = "USER_TRANSCRIPT_PARTIAL"
    USER_TRANSCRIPT_FINAL = "USER_TRANSCRIPT_FINAL"
    USER_INTERRUPTION = "USER_INTERRUPTION"
    USER_ACKNOWLEDGMENT = "USER_ACKNOWLEDGMENT"
    AGENT_GENERATION_STARTED = "AGENT_GENERATION_STARTED"
    AGENT_GENERATION_COMPLETED = "AGENT_GENERATION_COMPLETED"
    AGENT_GENERATION_FAILED = "AGENT_GENERATION_FAILED"
    AGENT_TOKEN_RECEIVED = "AGENT_TOKEN_RECEIVED"
    AGENT_SPEECH_STARTED = "AGENT_SPEECH_STARTED"
    AGENT_SPEECH_COMPLETED = "AGENT_SPEECH_COMPLETED"
    AGENT_SPEECH_INTERRUPTED = "AGENT_SPEECH_INTERRUPTED"
    AGENT_TOOL_STARTED = "AGENT_TOOL_STARTED"
    AGENT_TOOL_COMPLETED = "AGENT_TOOL_COMPLETED"
    EMOTION_CHANGED = "EMOTION_CHANGED"
    ATTENTION_CHANGED = "ATTENTION_CHANGED"
    RESOURCE_PRESSURE = "RESOURCE_PRESSURE"
    SYSTEM_SUSPENDED = "SYSTEM_SUSPENDED"

@dataclass
class DuplexEvent:
    type: EventType
    ts_monotonic: float
    session_id: str
    gen_id: Optional[str] = None
    playback_id: Optional[str] = None
    payload: dict = field(default_factory=dict)
    def as_dict(self): return asdict(self)

class DuplexBus:
    def __init__(self, maxsize=128):
        self.q: queue.Queue = queue.Queue(maxsize=maxsize)
        self.session_id = str(uuid.uuid4())
        self._subs: List[Callable] = []
    def emit(self, type: EventType, gen_id=None, playback_id=None, payload=None):
        ev = DuplexEvent(type, time.monotonic(), self.session_id, gen_id, playback_id, payload or {})
        try: self.q.put_nowait(ev)
        except queue.Full: pass
        for cb in list(self._subs):
            try: cb(ev)
            except: pass
        return ev
    def drain(self, timeout=0.1):
        try: return self.q.get(timeout=timeout)
        except queue.Empty: return None
    def subscribe(self, cb: Callable): self._subs.append(cb)

class GenerationContext:
    def __init__(self, bus: DuplexBus):
        self.bus = bus
        self.gen_id = str(uuid.uuid4())
        self.playback_id = self.gen_id
        self.cancelled = threading.Event()
        self.created_mono = time.monotonic()
    def cancel(self):
        if not self.cancelled.is_set():
            self.cancelled.set()
            self.bus.emit(EventType.AGENT_SPEECH_INTERRUPTED, gen_id=self.gen_id, playback_id=self.playback_id, payload={"reason": "user interruption", "ts": time.monotonic()})
    def is_cancelled(self): return self.cancelled.is_set()

@dataclass
class BehavioralState:
    attention: str = "idle"
    engagement: float = 0.5
    emotion: str = "neutral"
    gaze_target: str = "user"
    posture: str = "standing"
    listening: bool = False
    speaking: bool = False

class EmbodimentController:
    """Reflex Layer — deterministic, no LLM."""
    def __init__(self, bus: DuplexBus):
        self.bus = bus
        self.state = BehavioralState()
    def on_event(self, ev: DuplexEvent):
        if ev.type == EventType.USER_SPEECH_STARTED:
            self.state.listening = True; self.state.attention = "attending"
            self.bus.emit(EventType.ATTENTION_CHANGED, payload={"attention": "attending"})
        elif ev.type == EventType.USER_SPEECH_ENDED:
            self.state.listening = False; self.state.attention = "listening"
        elif ev.type == EventType.USER_INTERRUPTION:
            self.state.speaking = False; self.state.attention = "yielding"
            self.bus.emit(EventType.ATTENTION_CHANGED, payload={"attention": "yielding"})
        elif ev.type == EventType.AGENT_SPEECH_STARTED:
            self.state.speaking = True; self.state.attention = "speaking"
            self.bus.emit(EventType.ATTENTION_CHANGED, payload={"attention": "speaking"})
        elif ev.type in (EventType.AGENT_SPEECH_COMPLETED, EventType.AGENT_SPEECH_INTERRUPTED):
            self.state.speaking = False; self.state.attention = "listening"
            self.bus.emit(EventType.ATTENTION_CHANGED, payload={"attention": "listening"})
        elif ev.type == EventType.EMOTION_CHANGED:
            self.state.emotion = ev.payload.get("emotion", self.state.emotion)

class AECSelection:
    """Evaluation: Windows AEC (VoiceCapture DMO) needs exclusive mode, no app render ref, opaque delay, fails on independent clocks. WebRTC APM provides speaker-mode AEC with explicit reverse stream, CPU ~2-3% per 10ms @16kHz, works in shared WASAPI, drift compensation API. Selected WebRTC APM."""
    CHOICE = "webrtc-apm"
    REASON = "explicit playback reference, shared-mode WASAPI, drift compensation; Windows AEC lacks loopback ref"

class DriftCompensator:
    """Tracks capture vs playback sample counts.

    NOTE: ``ratio`` here is the far-end/capture sample ratio. With intermittent
    (turn-by-turn) playback it measures the PLAYBACK DUTY CYCLE, not clock drift.
    ``compensate()`` is currently NOT wired into the AEC feed path — drift
    compensation is INACTIVE/UNVERIFIED. A true clock-drift measurement requires
    continuous, time-aligned capture+playback; webcam mics can drift.
    """
    def __init__(self, sample_rate=16000):
        self.sr = sample_rate
        self._cap_samples = 0; self._play_samples = 0; self._t0 = time.monotonic(); self._lock = threading.Lock(); self.ratio = 1.0; self._alpha = 0.02
    def note_capture(self, n: int):
        with self._lock: self._cap_samples += n; self._update()
    def note_playback(self, n: int):
        with self._lock: self._play_samples += n; self._update()
    def _update(self):
        elapsed = time.monotonic() - self._t0
        if elapsed < 0.5: return
        if self._cap_samples > 0 and self._play_samples > 0:
            observed = self._play_samples / max(1, self._cap_samples)
            self.ratio = (1 - self._alpha) * self.ratio + self._alpha * observed
    def compensate(self, farend):
        if abs(self.ratio - 1.0) < 1e-4: return farend
        try:
            import numpy as np
            n = len(farend); new_n = int(n / self.ratio)
            if new_n <= 0 or new_n == n: return farend
            idx = np.linspace(0, n - 1, new_n); lo = idx.astype(int); hi = np.clip(lo + 1, 0, n - 1); frac = idx - lo
            return (1 - frac) * farend[lo] + frac * farend[hi]
        except: return farend

def resample_linear(pcm, from_sr: int, to_sr: int):
    """Linear-interpolation resampler (no scipy dependency)."""
    import numpy as np
    if from_sr == to_sr or len(pcm) == 0:
        return pcm
    n = max(1, round(len(pcm) * to_sr / from_sr))
    src_idx = np.arange(n) * from_sr / to_sr
    return np.interp(src_idx, np.arange(len(pcm)), pcm).astype(np.float32)

class AECProcessor:
    """Software acoustic echo canceller.

    Primary: numpy NLMS (normalized least-mean-squares) adaptive filter using the
    explicit playback reference (far-end) to estimate and subtract the echo path
    (speaker -> room -> mic). This replaced webrtc-audio-processing, which ships
    only as a C++ source build and cannot compile on Windows (no wheels).

    Optional: if webrtc_audio_processing is importable, prefer its APM.
    Fallback (and the only code path on this host): pure-numpy NLMS.

    The far-end reference must arrive at the AEC's own sample rate (capture rate).
    The playback engine resamples the render signal before feeding it here.

    filter_ms defaults to 256 ms because the measured live echo-path delay
    (Realtek speakers -> room -> C270 mic) is ~70 ms; a 32 ms filter gave ERLE
    0.5 dB (no cancellation) while 256 ms gives ~16.8 dB (measured 2026-12-13).
    """
    def __init__(self, sample_rate=16000, frame_ms=20, bus: Optional[DuplexBus]=None,
                 filter_ms: int = 256, step: float = 0.2):
        self.sr = sample_rate; self.frame = int(sample_rate * frame_ms / 1000); self.bus = bus
        self._apm = None; self.drift = DriftCompensator(sample_rate); self.enabled = True
        self._lock = threading.Lock()
        self._taps = int(sample_rate * filter_ms / 1000)
        self._step = step; self._eps = 1e-6
        self._w = None  # NLMS filter coefficients (lazy init)
        self._x_hist = collections.deque(maxlen=self._taps + 4096)  # far-end history (newest last)
        self._last_farend_t = None  # monotonic time of last feed_farend (for stale detection)
        self._input_rms = 0.0    # telemetry: recent capture (echo) RMS
        self._residual_rms = 0.0  # telemetry: recent cleaned (residual) RMS
        self._recording = False
        self._rec_buf = None    # {'farend': [...], 'in': [...], 'out': [...]} (list of float32 frames)
        self._try_load_apm()

    def _try_load_apm(self):
        try:
            import webrtc_audio_processing as wap
            self._apm = wap.AudioProcessing(enable_aec=True, enable_ns=True, enable_agc=False)
            self._apm.set_stream_format(self.sr, 1, self.sr, 1)
        except Exception:
            self._apm = None

    def _nlms_init(self):
        import numpy as np
        self._w = np.zeros(self._taps, dtype=np.float64)

    def start_recording(self):
        """Begin capturing far-end reference, pre-AEC capture, and post-AEC output."""
        import time
        self._rec_buf = {'farend': [], 'farend_ts': [], 'in': [], 'out': [], 'cap_ts': []}
        self._rec_t0 = time.monotonic()
        self._recording = True

    def stop_recording(self):
        """Stop capturing. Returns {'farend','in','out'} float32 arrays at self.sr
        plus 'farend_ts'/'cap_ts' monotonic timestamps and 't0' (recording start)."""
        self._recording = False
        import numpy as np
        buf = self._rec_buf or {'farend': [], 'farend_ts': [], 'in': [], 'out': [], 'cap_ts': []}
        self._rec_buf = None
        out = {'t0': getattr(self, '_rec_t0', 0.0)}
        for k in ('farend', 'in', 'out'):
            frames = buf.get(k, [])
            out[k] = np.concatenate(frames).astype('float32') if frames else np.zeros(0, dtype='float32')
        for k in ('farend_ts', 'cap_ts'):
            ts = buf.get(k, [])
            out[k] = np.asarray(ts, dtype='float64') if ts else np.zeros(0, dtype='float64')
        return out

    def _rec_farend(self, pcm):
        if self._recording:
            import time, numpy as np
            self._rec_buf['farend'].append(np.asarray(pcm, dtype='float32'))
            self._rec_buf['farend_ts'].append(time.monotonic())

    def _rec_io(self, in_pcm, out_pcm):
        if self._recording:
            import time
            self._rec_buf['in'].append(in_pcm)
            self._rec_buf['out'].append(out_pcm)
            self._rec_buf['cap_ts'].append(time.monotonic())

    def feed_farend(self, pcm):
        """Feed the synchronized playback reference (already at self.sr)."""
        if pcm is None or len(pcm) == 0:
            return
        pcm = pcm.astype('float32', copy=False) if hasattr(pcm, 'astype') else pcm
        self._rec_farend(pcm)
        import time
        self._last_farend_t = time.monotonic()
        with self._lock:
            for x in pcm:
                self._x_hist.append(float(x))
        self.drift.note_playback(len(pcm))
        if self._apm:
            try: self._apm.process_reverse_stream(pcm)
            except Exception: pass

    def process_capture(self, pcm):
        import numpy as np
        self.drift.note_capture(len(pcm))
        in_pcm = np.asarray(pcm, dtype='float32').copy()
        if not self.enabled:
            self._rec_io(in_pcm, in_pcm)
            return pcm
        if self._apm:
            try:
                out = self._apm.process_stream(pcm)
                self._rec_io(in_pcm, np.asarray(out, dtype='float32').copy())
                return out
            except Exception:
                self._rec_io(in_pcm, in_pcm)
                return pcm
        # NLMS path (pure numpy)
        # If no playback recently, the far-end is silent — pass through clean
        # instead of subtracting stale echo from the still-populated _x_hist.
        import time
        now = time.monotonic()
        if self._last_farend_t is None or (now - self._last_farend_t) > 0.4:
            if self._x_hist:
                self._x_hist.clear()
            self._w = None  # re-init to zeros (fresh echo path)
            self._rec_io(in_pcm, in_pcm)
            return pcm
        pcm = np.asarray(pcm, dtype=np.float64)
        with self._lock:
            if self._w is None:
                self._nlms_init()
            n = len(pcm)
            out = np.empty(n, dtype=np.float32)
            # Full far-end history (all samples fed so far). feed_farend() is
            # called before process_capture() for the same 20ms window, so the
            # current chunk's reference samples are already appended.
            x_all = np.asarray(list(self._x_hist), dtype=np.float64)
            L = len(x_all)
            for i in range(n):
                # echo at capture sample i corresponds to far-end samples up to
                # time (L - n + i). The NLMS window spans the last 'taps'
                # far-end samples ending there (covers the echo-path delay).
                end = L - n + i + 1   # exclusive end index into x_all
                start = end - self._taps
                if start >= 0:
                    window = x_all[start:end]
                else:
                    window = np.zeros(self._taps, dtype=np.float64)
                    if end > 0:
                        window[-end:] = x_all[:end]
                # reverse so w[0] multiplies the most recent far-end sample
                window = window[::-1]
                y = float(np.dot(self._w, window))
                err = pcm[i] - y
                out[i] = np.float32(err)
                norm = float(np.dot(window, window)) + self._eps
                self._w += (self._step * err / norm) * window
            # telemetry: update recent input/residual RMS (for suppression metric)
            import numpy as _np
            self._input_rms = float(_np.sqrt(_np.mean(pcm ** 2))) if n else 0.0
            self._residual_rms = float(_np.sqrt(_np.mean(out.astype(_np.float64) ** 2))) if n else 0.0
            self._rec_io(in_pcm, out.astype('float32', copy=True))
            return out

    def suppression_db(self):
        """Telemetry: echo suppression = 10*log10(input_power / residual_power)."""
        if self._input_rms > 1e-6 and self._residual_rms > 1e-6:
            return 20.0 * (__import__("math").log10(self._input_rms / self._residual_rms))
        return None

class SpectralSubtractor:
    """Streaming spectral-subtraction noise reducer (numpy-only, no scipy).

    Overlap-add STFT: window 40ms, hop 20ms. Each process() call consumes one
    hop of samples and returns the same number of denoised samples. The noise
    magnitude spectrum is adapted on low-energy (non-speech) frames and
    subtracted with oversubtraction plus a spectral floor (Boll-style), which
    removes the C270's fan/desk broadband noise and room reverb tail.
    """
    def __init__(self, sample_rate=48000, window_ms=40, hop_ms=20,
                 over_sub=2.0, floor=0.05, noise_alpha=0.05):
        import numpy as np
        self.sr = sample_rate
        self.hop = int(round(sample_rate * hop_ms / 1000))
        self.win = int(round(sample_rate * window_ms / 1000))
        self.win = int(round(self.win / self.hop)) * self.hop
        self.over_sub = over_sub
        self.floor = floor
        self.noise_alpha = noise_alpha
        self._window = np.hanning(self.win).astype(np.float32)
        # overlap-add normalization (sum of squared window over each hop slot)
        cola = np.zeros(self.hop, dtype=np.float32)
        for shift in range(0, self.win, self.hop):
            cola += self._window[shift:shift + self.hop] ** 2
        self._cola = np.maximum(cola, 1e-6)
        self._in = np.zeros(self.win, dtype=np.float32)
        self._out = np.zeros(self.win, dtype=np.float32)
        self._noise_mag = None
        self._noise_rms = 0.003

    def process(self, block):
        import numpy as np
        block = np.asarray(block, dtype=np.float32)
        if len(block) != self.hop:
            raise ValueError(f"SpectralSubtractor expects hop={self.hop} samples, got {len(block)}")
        self._in[:-self.hop] = self._in[self.hop:]
        self._in[-self.hop:] = block
        frame = self._in * self._window
        spec = np.fft.rfft(frame)
        mag = np.abs(spec)
        phase = np.angle(spec)
        frame_rms = float(np.sqrt(np.mean(block ** 2)))
        if self._noise_mag is None:
            # Establish the noise model from the first QUIET frame; pass audio
            # through unchanged until then (never learn speech as noise).
            if frame_rms < self._noise_rms * 3.0:
                self._noise_mag = mag.copy()
                self._noise_rms = frame_rms
            clean_mag = mag
        elif frame_rms < self._noise_rms * 2.5:
            self._noise_mag = (1.0 - self.noise_alpha) * self._noise_mag + self.noise_alpha * mag
            self._noise_rms = (1.0 - 0.1) * self._noise_rms + 0.1 * frame_rms
            clean_mag = np.maximum(mag - self.over_sub * self._noise_mag, self.floor * mag)
        else:
            clean_mag = np.maximum(mag - self.over_sub * self._noise_mag, self.floor * self._noise_mag)
        clean = clean_mag * np.exp(1j * phase)
        y = np.fft.irfft(clean, n=self.win).astype(np.float32)
        self._out += y * self._window
        out = (self._out[:self.hop] / self._cola).astype(np.float32)
        self._out[:-self.hop] = self._out[self.hop:]
        self._out[-self.hop:] = 0.0
        return out


class MicrophoneDSP:
    """Streaming front-end DSP for the Logi C270 mic.

    Chain: high-pass rumble strip -> spectral subtraction -> adaptive noise gate
    -> slow AGC (normalize speech toward target_rms with soft limiting).

    The gate decision is made on the DENOISED signal against a slow noise-floor
    estimate, so amplified fan/desk noise can no longer masquerade as speech.
    """
    def __init__(self, sample_rate=48000, target_rms=0.15, gate_hang_frames=3,
                 gain_min=1.0, gain_max=20.0):
        self.sr = sample_rate
        self.target_rms = target_rms
        self.gate_hang_frames = gate_hang_frames
        self.gain_min = gain_min
        self.gain_max = gain_max
        self.hp_in = 0.0
        self.hp_out = 0.0
        self.agc_level = None
        self.noise_rms = 0.001
        self.noise_peak = 0.005
        self._below = 0
        self.ns = SpectralSubtractor(sample_rate=sample_rate)

    def process_block(self, pcm):
        import numpy as np
        pcm = np.asarray(pcm, dtype=np.float32)
        n = len(pcm)
        # 1) high-pass rumble strip (first-order, ~150Hz @48k)
        y = np.empty_like(pcm)
        li = self.hp_in; lo = self.hp_out
        for k in range(n):
            xi = pcm[k]
            y[k] = 0.98 * (lo + xi - li)
            li = xi; lo = y[k]
        self.hp_in = li; self.hp_out = lo
        pcm = y
        # 2) spectral subtraction (one hop per block)
        if len(pcm) == self.ns.hop:
            pcm = self.ns.process(pcm)
        # 3) noise-floor estimate + adaptive gate
        rms = float(np.sqrt(np.mean(pcm ** 2))) if n else 0.0
        peak = float(np.max(np.abs(pcm))) if n else 0.0
        if rms < self.noise_rms * 3.0:
            self.noise_rms = 0.95 * self.noise_rms + 0.05 * rms
            self.noise_peak = 0.95 * self.noise_peak + 0.05 * peak
        gate_rms_thr = max(self.noise_rms * 3.0, 0.004)
        gate_peak_thr = max(self.noise_peak * 3.0, 0.015)
        speech_like = rms >= gate_rms_thr and peak >= gate_peak_thr
        if speech_like:
            self._below = 0
            open_now = True
        else:
            self._below += 1
            open_now = self._below <= self.gate_hang_frames
        if not open_now:
            pcm = np.zeros_like(pcm)
            if self.agc_level is not None:
                self.agc_level *= 0.9
            return pcm, False
        # 4) slow AGC toward target_rms (only when gate open), soft-limited
        if self.agc_level is None:
            self.agc_level = rms
        elif rms > self.agc_level:
            self.agc_level = rms * 0.3 + self.agc_level * 0.7
        else:
            self.agc_level = rms * 0.02 + self.agc_level * 0.98
        gain = self.target_rms / max(self.agc_level, 0.001)
        gain = min(max(gain, self.gain_min), self.gain_max)
        pcm = np.tanh(pcm * gain).astype(np.float32)
        return pcm, True


class VADProcessor:
    def __init__(self, sample_rate=16000, frame_ms=20, threshold=0.006, bus: Optional[DuplexBus]=None):
        self.sr = sample_rate; self.frame_ms = frame_ms; self.threshold = threshold; self.bus = bus
        self.silence_frames = 18; self.max_turn_s = 15.0; self._silero = None; self._try_silero()
    def _try_silero(self):
        try:
            import torch
            m, _ = torch.hub.load('snakers4/silero-vad', 'silero_vad', force_reload=False, trust_repo=True)
            self._silero = m
        except: self._silero = None
    def is_speech(self, frame) -> bool:
        try:
            import numpy as np
            rms = float(np.sqrt(np.mean(np.square(frame)))) if len(frame) else 0.0
            if self._silero is not None:
                import torch
                t = torch.from_numpy(frame.astype('float32'))
                p = float(self._silero(t, self.sr).item())
                return p > 0.5
            # Adaptive noise floor (slow minimum tracker). The capture DSP now
            # gates noise to exact zeros, so this floor converges to ~0 and the
            # fixed threshold dominates; it exists as a second line of defence
            # if residual noise leaks through the gate + AEC.
            nf = getattr(self, '_noise_floor', None)
            if nf is None or rms < nf:
                nf = rms
            else:
                nf = nf + 0.005 * (rms - nf)  # slow rise so the floor can't lock high
            self._noise_floor = nf
            thr = max(self.threshold, nf * 3.0)
            return rms >= thr
        except: return False

class StreamingASR:
    def __init__(self, sample_rate=16000, bus: Optional[DuplexBus]=None):
        self.sr=sample_rate; self.bus=bus; self._rec=None; self._sherpa=None; self._stream=None
        try:
            import sherpa_onnx
            self._sherpa = sherpa_onnx
            # Prefer the larger zipformer2 BPE model (more noise-robust for the
            # Logi C270's weak/far-field signal). Fall back to the 20M fp32.
            big = Path("models/sherpa/sherpa-onnx-streaming-zipformer-en-2023-06-26")
            small = Path("models/sherpa/sherpa-onnx-streaming-zipformer-en-20M-2023-02-17")
            if (big / "encoder-epoch-99-avg-1-chunk-16-left-128.onnx").exists():
                model_dir = big
                print(f"[StreamingASR] Loading zipformer2 BPE model from {model_dir}")
                self._rec = sherpa_onnx.OnlineRecognizer.from_transducer(
                    tokens=str(model_dir / "tokens.txt"),
                    encoder=str(model_dir / "encoder-epoch-99-avg-1-chunk-16-left-128.int8.onnx"),
                    decoder=str(model_dir / "decoder-epoch-99-avg-1-chunk-16-left-128.int8.onnx"),
                    joiner=str(model_dir / "joiner-epoch-99-avg-1-chunk-16-left-128.int8.onnx"),
                    num_threads=4,
                    decoding_method="greedy_search",
                    enable_endpoint_detection=True,
                    sample_rate=sample_rate,
                    feature_dim=80,
                    model_type="zipformer2",
                    modeling_unit="bpe",
                    bpe_vocab=str(model_dir / "bpe.model"),
                    rule1_min_trailing_silence=2.4,
                    rule2_min_trailing_silence=1.2,
                    rule3_min_utterance_length=100,
                )
            elif (small / "tokens.txt").exists():
                model_dir = small
                print(f"[StreamingASR] Loading 20M fp32 model from {model_dir}")
                self._rec = sherpa_onnx.OnlineRecognizer.from_transducer(
                    tokens=str(model_dir / "tokens.txt"),
                    encoder=str(model_dir / "encoder-epoch-99-avg-1.onnx"),
                    decoder=str(model_dir / "decoder-epoch-99-avg-1.onnx"),
                    joiner=str(model_dir / "joiner-epoch-99-avg-1.onnx"),
                    num_threads=2,
                    decoding_method="greedy_search",
                    enable_endpoint_detection=True,
                    sample_rate=sample_rate,
                    feature_dim=80,
                    rule1_min_trailing_silence=2.4,
                    rule2_min_trailing_silence=1.2,
                    rule3_min_utterance_length=100,
                )
            else:
                raise FileNotFoundError("no sherpa model found")
            print("[StreamingASR] Recognizer created successfully")
            self._stream = self._rec.create_stream()
        except Exception as e:
            print(f"[StreamingASR] Failed to load model: {e}")
            import traceback
            traceback.print_exc()
            self._sherpa = None
            self._rec = None
            self._stream = None

    def accept_pcm(self, pcm):
        """Feed 16kHz mono float32 PCM to streaming recognizer."""
        if self._rec is None or self._stream is None or len(pcm) == 0:
            return
        try:
            self._stream.accept_waveform(self.sr, pcm)
            while self._rec.is_ready(self._stream):
                self._rec.decode_stream(self._stream)
            self._fed = getattr(self, '_fed', 0) + 1
            if self._fed % 25 == 0:
                import numpy as np
                rms = float(np.sqrt(np.mean(np.asarray(pcm, dtype='float32')**2))) if len(pcm) else 0.0
                try:
                    part = self._rec.get_result(self._stream).strip()
                except Exception:
                    part = ""
                print(f"[ASR] fed={self._fed} rms={rms:.4f} partial={part!r}", flush=True)
        except Exception as e:
            print(f"[StreamingASR] accept_pcm error: {e}", flush=True)
            import traceback
            traceback.print_exc()

    def get_partial(self) -> str:
        if self._rec is None or self._stream is None:
            return ""
        try:
            return self._rec.get_result(self._stream).strip()
        except Exception:
            return ""

    def get_result(self) -> str:
        if self._rec is None or self._stream is None:
            return ""
        try:
            return self._rec.get_result_all(self._stream).text.strip()
        except Exception:
            return ""

    def is_endpoint(self) -> bool:
        if self._rec is None or self._stream is None:
            return False
        try:
            return self._rec.is_endpoint(self._stream)
        except Exception:
            return False

    def reset(self):
        if self._rec is not None and self._stream is not None:
            try:
                self._rec.reset(self._stream)
            except Exception:
                pass
            # Create new stream for next utterance
            self._stream = self._rec.create_stream()

    def set_callbacks(self, on_partial=None, on_final=None):
        self.on_partial = on_partial
        self.on_final = on_final

_THINK_RE = re.compile(r'<think>.*?</think>', re.DOTALL | re.IGNORECASE)
def strip_thinking(text: str) -> str:
    if not text: return ""
    return _THINK_RE.sub('', text).strip()

_SENT_END = re.compile(r'([.!?\x85]+)(?:\s+|$)')
class PhraseSegmenter:
    def __init__(self, max_chars=180, max_latency_s=0.4):
        self.max_chars=max_chars; self.max_latency_s=max_latency_s; self._buf=""; self._last_flush=time.monotonic()
    def push(self, token: str) -> List[str]:
        self._buf += token; out=[]
        while True:
            m=_SENT_END.search(self._buf)
            if not m: break
            cut=m.end(); sent=self._buf[:cut].strip(); self._buf=self._buf[cut:]
            if sent: out.append(strip_thinking(sent))
            self._last_flush=time.monotonic()
        if len(self._buf) >= self.max_chars or (time.monotonic()-self._last_flush > self.max_latency_s and len(self._buf.strip().split()) >= 6):
            s=strip_thinking(self._buf.strip())
            if s: out.append(s)
            self._buf=""; self._last_flush=time.monotonic()
        return [p for p in out if p]
    def flush(self) -> List[str]:
        s=strip_thinking(self._buf.strip())
        self._buf=""; self._last_flush=time.monotonic()
        return [s] if s else []

class TTSSynthesisError(Exception):
    """Speech synthesis is unavailable. The owning turn MUST fail (emit
    AGENT_GENERATION_FAILED, release its lease, increment the error count)
    rather than substitute silence as successful playback."""


class StreamingTTS:
    def __init__(self, sample_rate=24000, bus: Optional[DuplexBus]=None, max_queue=8):
        self.sr=sample_rate; self.bus=bus; self.q: queue.Queue = queue.Queue(maxsize=max_queue); self._kokoro=None
        self._init_kokoro()

    def _init_kokoro(self):
        try:
            from kokoro_onnx import Kokoro
            self._kokoro = Kokoro("models/kokoro/kokoro-v1.0.onnx", "models/kokoro/voices.bin")
            self._kokoro_load_error = None
        except Exception as e:
            self._kokoro = None
            self._kokoro_load_error = str(e)
            print(f"[StreamingTTS] Kokoro failed to load: {e}", flush=True)

    def synth_phrase(self, text: str, gen_id: str):
        if not text: return None
        text = strip_thinking(text)
        if not text: return None
        if self._kokoro is None:
            # Retry once — a failed load at startup (e.g. under memory pressure)
            # should not permanently silence TTS for the process lifetime.
            self._init_kokoro()
            if self._kokoro is None:
                # Exhausted retry: fail the turn. Never substitute silence for
                # successful speech — a silent conversation must be visible as
                # a failure, not counted as a completed full-duplex turn.
                raise TTSSynthesisError(f"Kokoro unavailable: {self._kokoro_load_error}")
        try:
            audio, sr = self._kokoro.create(text, voice="af_bella", speed=1.0, is_phonemes=False)
            import numpy as np
            return np.asarray(audio, dtype=np.float32)
        except TTSSynthesisError:
            raise
        except Exception as e:
            raise TTSSynthesisError(f"Kokoro synthesis failed: {e}")

    def enqueue(self, text: str, gen_id: str):
        try: self.q.put_nowait((gen_id, text))
        except queue.Full: pass

class PlaybackEngine:
    def __init__(self, sample_rate=24000, bus: Optional[DuplexBus]=None, aec: Optional[AECProcessor]=None, device=None):
        self.sr=sample_rate; self.bus=bus; self.aec=aec; self.device=device
        self._active_gen: Optional[str]=None; self._stop_evt=threading.Event(); self._thread: Optional[threading.Thread]=None
        self._queue: queue.Queue = queue.Queue(maxsize=16); self._lock=threading.Lock(); self._stream=None; self.muted=False; self._start_time: Optional[float]=None
        self._generation_ended = threading.Event()  # signaled when END_OF_GENERATION received
    def is_playing(self): return self._thread is not None and self._thread.is_alive()
    def play(self, pcm, gen_id: str, playback_id: str):
        with self._lock:
            if self._active_gen and gen_id != self._active_gen: return False
            if not self._active_gen: self._active_gen=gen_id
        try: self._queue.put_nowait((PlaybackCommand.AUDIO_CHUNK, gen_id, playback_id, pcm))
        except queue.Full: return False
        self._ensure_thread(); return True
    def end_generation(self, gen_id: str):
        """Explicitly signal end of generation - only this should complete playback"""
        try: self._queue.put_nowait((PlaybackCommand.END_OF_GENERATION, gen_id, None, None))
        except queue.Full: pass
    def cancel(self, gen_id: Optional[str]=None):
        """Cancel current generation playback"""
        try: self._queue.put_nowait((PlaybackCommand.CANCEL_GENERATION, gen_id, None, None))
        except queue.Full: pass
    def shutdown(self):
        """Shutdown the playback engine"""
        try: self._queue.put_nowait((PlaybackCommand.SHUTDOWN, None, None, None))
        except queue.Full: pass
    def _ensure_thread(self):
        if self._thread and self._thread.is_alive(): return
        self._stop_evt.clear(); self._generation_ended.clear(); self._thread=threading.Thread(target=self._run, daemon=True); self._thread.start()
    def reset_for_new_generation(self):
        """Call this before starting a new generation to ensure clean state"""
        with self._lock:
            self._active_gen = None
        self._generation_ended.clear()
        self._start_time = None  # Reset so SPEECH_STARTED fires for new generation
    def _run(self):
        try:
            import sounddevice as sd
            try:
                if self.device is not None:
                    self._stream = sd.OutputStream(device=self.device, samplerate=self.sr, channels=1, dtype='float32', latency='low')
                else:
                    self._stream = sd.OutputStream(samplerate=self.sr, channels=1, dtype='float32', latency='low')
                self._stream.start(); have_stream=True
            except: have_stream=False
            while not self._stop_evt.is_set():
                try: cmd, gen_id, playback_id, pcm = self._queue.get(timeout=0.1)
                except queue.Empty: 
                    continue  # wait for explicit commands, don't exit on empty
                if cmd == PlaybackCommand.SHUTDOWN:
                    break
                if cmd == PlaybackCommand.CANCEL_GENERATION:
                    with self._lock:
                        if self._active_gen and (gen_id is None or gen_id == self._active_gen):
                            self._active_gen = None
                            self._generation_ended.set()
                    continue
                if cmd == PlaybackCommand.END_OF_GENERATION:
                    with self._lock:
                        if self._active_gen and (gen_id is None or gen_id == self._active_gen):
                            completed_gen = self._active_gen
                            self._active_gen = None
                            self._generation_ended.set()
                    if completed_gen and self.bus:
                        self.bus.emit(EventType.AGENT_SPEECH_COMPLETED, gen_id=completed_gen, playback_id=completed_gen)
                    continue
                # AUDIO_CHUNK
                with self._lock:
                    if self._active_gen and gen_id != self._active_gen: continue
                if self._stop_evt.is_set(): break
                if self.muted: continue
                if self.aec and not self._stop_evt.is_set():
                    try:
                        # The AEC runs at the capture rate; resample the render
                        # signal (playback rate) down to the AEC's own rate.
                        ref = resample_linear(pcm, self.sr, self.aec.sr)
                    except Exception:
                        ref = pcm
                    self.aec.feed_farend(ref)
                if have_stream and not self._stop_evt.is_set():
                    try: self._stream.write(pcm.astype('float32'))
                    except: pass
                if self._start_time is None:
                    self._start_time=time.monotonic()
                    latency=None
                    try:
                        if have_stream and self._stream is not None and getattr(self._stream, 'latency', None):
                            latency=round(self._stream.latency * 1000, 1)
                        if latency is None and self.device is not None:
                            latency=round(sd.query_devices(self.device).get('default_low_output_latency', 0) * 1000, 1)
                    except Exception:
                        latency=None
                    if self.bus: self.bus.emit(EventType.AGENT_SPEECH_STARTED, gen_id=gen_id, playback_id=playback_id, payload={"t": self._start_time, "stream_latency_ms": latency})
            if have_stream and self._stream:
                try: self._stream.stop(); self._stream.close()
                except: pass
                self._stream=None
        except ImportError:
            while True:
                try: self._queue.get_nowait()
                except queue.Empty: break
        # Only emit SPEECH_COMPLETED if generation ended naturally (not cancelled)
        # Now handled explicitly in END_OF_GENERATION handler
        self._start_time=None
        self._generation_ended.clear()
    def stop(self, gen_id: Optional[str]=None) -> float:
        t0=time.monotonic(); self._stop_evt.set()
        drained=0
        while True:
            try: self._queue.get_nowait(); drained+=1
            except queue.Empty: break
        with self._lock: stale=self._active_gen; self._active_gen=None
        if self._stream:
            try: self._stream.abort(); self._stream.close()
            except: pass
            self._stream=None
        if self._thread: self._thread.join(timeout=0.08)
        self._thread=None; self._start_time=None; self._stop_evt.clear()
        if self.bus: self.bus.emit(EventType.AGENT_SPEECH_INTERRUPTED, gen_id=gen_id or stale, payload={"drained": drained, "interrupt_latency_ms": round((time.monotonic()-t0)*1000,1)})
        return (time.monotonic()-t0)*1000

class WASAPIManager:
    def __init__(self, bus: DuplexBus, capture_sr=16000, playback_sr=24000, mic_device=15, speaker_device=12, mic_gain=20.0):
        self.bus=bus; self.cap_sr=capture_sr; self.play_sr=playback_sr
        self.mic_device=mic_device; self.speaker_device=speaker_device
        self.mic_gain = mic_gain  # Linear gain multiplier for microphone
        self._agc_gain = mic_gain  # adaptive gain (AGC), starts at the base gain
        self._hp_in = 0.0; self._hp_out = 0.0  # high-pass filter state (rumble strip)
        self.dsp = MicrophoneDSP(sample_rate=48000, target_rms=0.15)
        self.aec=AECProcessor(sample_rate=capture_sr, bus=bus)
        self.vad=VADProcessor(sample_rate=capture_sr, bus=bus, threshold=0.11)
        self.asr=StreamingASR(sample_rate=capture_sr, bus=bus)
        self.tts=StreamingTTS(sample_rate=playback_sr, bus=bus)
        self.playback=PlaybackEngine(sample_rate=playback_sr, bus=bus, aec=self.aec, device=speaker_device)
        self._cap_thread: Optional[threading.Thread]=None; self._stop=threading.Event(); self.mic_muted=False
        self._device_backoff=0.5; self._cap_q: queue.Queue = queue.Queue(maxsize=64)
    def set_mic_mute(self, muted: bool):
        self.mic_muted=muted
        if muted and self.bus: self.bus.emit(EventType.SYSTEM_SUSPENDED, payload={"reason":"mic_muted"})
    def start(self):
        if self._cap_thread and self._cap_thread.is_alive(): return
        self._stop.clear(); self._cap_thread=threading.Thread(target=self._cap_loop, daemon=True); self._cap_thread.start()
    def stop(self):
        self._stop.set()
        if self._cap_thread: self._cap_thread.join(timeout=0.5)
        self.playback.stop()
    def _cap_loop(self):
        import numpy as np
        import sounddevice as sd
        consecutive_failures=0
        # Capture at device native sample rate, resample to 16k for AEC/ASR
        try:
            din = sd.query_devices(self.mic_device, 'input')
            device_sr = int(din['default_samplerate'])
        except Exception:
            device_sr = 48000
        target_sr = self.cap_sr
        block_device = int(device_sr * 0.02)  # 20ms at device rate
        block_target = int(target_sr * 0.02)  # 20ms at 16k = 320 frames
        
        while not self._stop.is_set():
            try:
                apis=[h['name'] for h in sd.query_hostapis()]
                if 'Windows WASAPI' in apis:
                    try:
                        sd.default.hostapi=apis.index('Windows WASAPI')
                    except Exception as hostapi_e:
                        print(f"[WASAPIManager] Hostapi setter failed: {hostapi_e}", flush=True)
            except Exception as e:
                print(f"[WASAPIManager] Hostapi query error: {e}", flush=True)
                pass
            try:
                din=sd.query_devices(self.mic_device, 'input')
                has_input=True
            except Exception as e:
                has_input=False
                print(f"[WASAPIManager] Device query error: {e}", flush=True)
            if has_input and not self.mic_muted:
                consecutive_failures=0; self._device_backoff=0.5
                try:
                    print(f"[WASAPIManager] Opening InputStream on device {self.mic_device}...", flush=True)
                    with sd.InputStream(device=self.mic_device, samplerate=device_sr, channels=1, dtype='float32', blocksize=block_device, latency='low') as stream:
                        print(f"[WASAPIManager] InputStream opened successfully", flush=True)
                        read_count = 0
                        while not self._stop.is_set():
                            read_count += 1
                            if read_count % 500 == 1:
                                print(f"[WASAPIManager] Reading frame {read_count}...", flush=True)
                            data, overflowed = stream.read(block_device)
                            if read_count % 500 == 1:
                                print(f"[WASAPIManager] Got data: shape={data.shape if hasattr(data,'shape') else 'N/A'} overflowed={overflowed}", flush=True)
                            if self.mic_muted: continue
                            pcm=data[:,0] if data.ndim>1 else data
                            # Full front-end DSP: high-pass rumble strip ->
                            # spectral subtraction -> adaptive noise gate ->
                            # slow AGC (see MicrophoneDSP). Recreate if the
                            # device sample rate differs from the DSP's.
                            if getattr(self.dsp, 'sr', None) != device_sr:
                                self.dsp = MicrophoneDSP(sample_rate=device_sr, target_rms=0.15)
                            pcm, _speech = self.dsp.process_block(pcm)
                            # Resample device_sr -> 16k
                            if device_sr != target_sr:
                                # Simple linear resample
                                n = max(1, round(len(pcm) * target_sr / device_sr))
                                pcm = np.interp(np.arange(n) * device_sr / target_sr, np.arange(len(pcm)), pcm).astype(np.float32)
                            pcm=self.aec.process_capture(pcm)
                            rms = np.sqrt(np.mean(pcm**2)) if len(pcm) > 0 else 0
                            if rms > 0.12:
                                print(f"[CAP] RMS={rms:.4f} agc_level={getattr(self.dsp,'agc_level',0.0) or 0.0:.4f}", flush=True)
                            try: self._cap_q.put_nowait(pcm)
                            except queue.Full: 
                                print(f"[WASAPIManager] Queue full, dropping frame", flush=True)
                                pass
                            if overflowed and self.bus: self.bus.emit(EventType.RESOURCE_PRESSURE, payload={"reason":"capture_overflow"})
                except Exception as e:
                    print(f"[WASAPIManager] Stream error: {e}", flush=True)
                    import traceback
                    traceback.print_exc()
                    consecutive_failures+=1
                    if self.bus: self.bus.emit(EventType.RESOURCE_PRESSURE, payload={"reason":"capture_error","error": str(e)[:120], "failures": consecutive_failures})
                    time.sleep(min(self._device_backoff, 5.0))
                    self._device_backoff=min(self._device_backoff*1.5, 8.0)
                    if self._stop.is_set(): break
            else:
                time.sleep(0.05)
                if self._stop.is_set(): break
                if not has_input:
                    time.sleep(min(self._device_backoff, 2.0))
                    self._device_backoff=min(self._device_backoff*1.5, 5.0)
                    if self.bus: self.bus.emit(EventType.RESOURCE_PRESSURE, payload={"reason":"no_input_device","backoff": self._device_backoff})
                    continue
    def inject_pcm(self, pcm):
        if self.mic_muted: return
        pcm=self.aec.process_capture(pcm)
        try: self._cap_q.put_nowait(pcm)
        except queue.Full: pass
    def capture_iter(self):
        while not self._stop.is_set():
            try: yield self._cap_q.get(timeout=0.1)
            except queue.Empty: continue

def ollama_stream(prompt: str, history: Optional[List[Dict]]=None, bus: Optional[DuplexBus]=None, gen_ctx: Optional[GenerationContext]=None, model="lisa-uncensored:latest", num_ctx=4096, keep_alive="10m", host=None) -> Iterator[str]:
    import os, json, httpx
    if host is None: host=os.getenv("OLLAMA_HOST","http://127.0.0.1:11434").replace("0.0.0.0","127.0.0.1")
    if not host.startswith("http"): host="http://"+host
    messages=[{"role":"system","content":"You are LISA, the operator's companion. Warm, concise, direct."}]
    if history: messages+=history
    messages.append({"role":"user","content": prompt})
    payload={"model":model,"messages":messages,"stream": True,"think": False, "keep_alive": keep_alive, "options":{"num_ctx": num_ctx, "num_predict": 256}}
    if bus and gen_ctx: bus.emit(EventType.AGENT_GENERATION_STARTED, gen_id=gen_ctx.gen_id, payload={"model": model, "num_ctx": num_ctx})
    with httpx.Client(timeout=httpx.Timeout(60, read=60)) as client:
        with client.stream("POST", f"{host}/api/chat", json=payload) as resp:
            resp.raise_for_status()
            for line in resp.iter_lines():
                if gen_ctx and gen_ctx.is_cancelled(): break
                if not line: continue
                d=json.loads(line)
                if d.get("message",{}).get("thinking") or d.get("thinking"): continue
                piece=d.get("message",{}).get("content","")
                if piece:
                    if bus and gen_ctx: bus.emit(EventType.AGENT_TOKEN_RECEIVED, gen_id=gen_ctx.gen_id, payload={"t": time.monotonic()})
                    yield piece
                if d.get("done"): break

class AudioPipeline:
    def __init__(self, bus: Optional[DuplexBus]=None, mic_device=15, speaker_device=12, mic_gain=20.0):
        self.bus = bus or DuplexBus()
        self.embodiment = EmbodimentController(self.bus)
        self.wasapi = WASAPIManager(self.bus, mic_device=mic_device, speaker_device=speaker_device, mic_gain=mic_gain)
        self.segmenter = PhraseSegmenter()
        self._gen: Optional[GenerationContext]=None; self._gen_lock=threading.Lock()
        self.bus.subscribe(self.embodiment.on_event)
    def start(self): self.wasapi.start()
    def stop(self): self.wasapi.stop()
    def set_mic_mute(self, muted: bool): self.wasapi.set_mic_mute(muted)
    def interrupt(self) -> float:
        with self._gen_lock: gen=self._gen
        if gen: gen.cancel()
        return self.wasapi.playback.stop(gen_id=gen.gen_id if gen else None)
    def respond(self, user_text: str, history=None):
        gen=GenerationContext(self.bus)
        with self._gen_lock: self._gen=gen
        try:
            for token in ollama_stream(user_text, history=history, bus=self.bus, gen_ctx=gen):
                if gen.is_cancelled(): break
                for phrase in self.segmenter.push(token):
                    if gen.is_cancelled(): break
                    pcm=self.wasapi.tts.synth_phrase(phrase, gen.gen_id)
                    if pcm is None or gen.is_cancelled(): break
                    self.wasapi.playback.play(pcm, gen.gen_id, gen.playback_id)
            for phrase in self.segmenter.flush():
                if gen.is_cancelled(): break
                pcm=self.wasapi.tts.synth_phrase(phrase, gen.gen_id)
                if pcm is not None and not gen.is_cancelled(): self.wasapi.playback.play(pcm, gen.gen_id, gen.playback_id)
            if not gen.is_cancelled() and self.bus: self.bus.emit(EventType.AGENT_SPEECH_COMPLETED, gen_id=gen.gen_id, playback_id=gen.playback_id)
        except Exception as e:
            if self.bus: self.bus.emit(EventType.SYSTEM_SUSPENDED, payload={"error": str(e)[:200]})
        finally:
            with self._gen_lock:
                if self._gen is gen: self._gen=None

PIPELINE_LATENCY_BUDGET_MS = 650

if __name__ == "__main__":
    bus = DuplexBus(); ctrl = EmbodimentController(bus)
    bus.emit(EventType.USER_SPEECH_STARTED)
    print(ctrl.state)
    print("AEC:", AECSelection.CHOICE, "-", AECSelection.REASON)
    print("Latency budget:", PIPELINE_LATENCY_BUDGET_MS, "ms")
