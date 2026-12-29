"""Sherpa-ONNX Streaming ASR — P1.3

Wraps sherpa_onnx.OnlineRecognizer (Zipformer transducer), handles 48k->16k resampling,
exposes on_partial/on_final callbacks, integrates DuplexBus events.

Model: models/sherpa/sherpa-onnx-streaming-zipformer-en-20M-2023-02-17 (int8)
Sample rate: recognizer expects 16000 Hz; mic is 48000 mono (Logi C270 WASAPI).
Resampling: simple linear interpolation (3:1), no scipy dependency.

DuplexBus events:
  USER_TRANSCRIPT_PARTIAL on incremental decode
  USER_TRANSCRIPT_FINAL   on endpoint / input_finished

Usage:
  from lisa_companion.asr import StreamingASR
  asr = StreamingASR(bus=bus, on_partial=..., on_final=...)
  asr.start()                  # background thread polling bus capture if needed
  asr.accept_pcm(mic_48k_float32)  # push live mic chunks
  text = asr.transcribe_file("perf/mic_test.wav")
"""
from __future__ import annotations
import time
import threading
import pathlib
import logging
from typing import Callable, Optional

log = logging.getLogger(__name__)

try:
    import numpy as np  # type: ignore
except ImportError:
    np = None  # type: ignore

# --- DuplexBus import (avoid circular) ---
try:
    from .audio_pipeline import DuplexBus, EventType
except ImportError:  # standalone test
    DuplexBus = None  # type: ignore
    EventType = None  # type: ignore

MODEL_DIR_CANDIDATES = [
    pathlib.Path(__file__).parents[2] / "models" / "sherpa" / "sherpa-onnx-streaming-zipformer-en-20M-2023-02-17",
    pathlib.Path("models/sherpa/sherpa-onnx-streaming-zipformer-en-20M-2023-02-17"),
    pathlib.Path("D:/hermes-work/lila/lisa-companion/models/sherpa/sherpa-onnx-streaming-zipformer-en-20M-2023-02-17"),
]

TARGET_SR = 16000

def _find_model_dir() -> pathlib.Path:
    for p in MODEL_DIR_CANDIDATES:
        if (p / "tokens.txt").exists():
            return p
    # fallback search under models/sherpa/*
    base = pathlib.Path(__file__).parents[2] / "models" / "sherpa"
    if base.exists():
        for child in base.iterdir():
            if (child / "tokens.txt").exists():
                return child
    raise FileNotFoundError(f"tokens.txt not found, searched {MODEL_DIR_CANDIDATES}")

def _resample_linear(x, src_sr: int, dst_sr: int):
    """Resample 1-D float32 array via linear interpolation. Pure numpy."""
    if src_sr == dst_sr or len(x) == 0:
        return x
    if np is None:
        # fallback: naive decimation for 48k->16k
        if src_sr == 48000 and dst_sr == 16000:
            return x[::3]
        return x
    # Use numpy interpolation
    import numpy as _np
    duration = len(x) / src_sr
    dst_len = int(round(duration * dst_sr))
    if dst_len <= 0:
        return _np.zeros(0, dtype=_np.float32)
    # linear index mapping
    src_idx = _np.linspace(0, len(x) - 1, dst_len)
    lo = src_idx.astype(int)
    hi = _np.clip(lo + 1, 0, len(x) - 1)
    frac = src_idx - lo
    out = (1 - frac) * x[lo] + frac * x[hi]
    return out.astype(_np.float32)


class StreamingASR:
    """Streaming ASR wrapper around sherpa_onnx.OnlineRecognizer.

    Handles 48k->16k resampling, exposes on_partial/on_final callbacks,
    integrates DuplexBus events.
    """

    def __init__(
        self,
        model_dir: Optional[str | pathlib.Path] = None,
        sample_rate: int = TARGET_SR,
        bus: Optional[object] = None,
        on_partial: Optional[Callable[[str], None]] = None,
        on_final: Optional[Callable[[str], None]] = None,
        num_threads: int = 2,
        decoding_method: str = "greedy_search",
        enable_endpoint: bool = True,
        use_int8: bool = True,
    ):
        self.target_sr = sample_rate
        self.bus = bus
        self.on_partial = on_partial
        self.on_final = on_final
        self._lock = threading.Lock()
        self._recognizer = None
        self._stream = None
        self._sherpa = None
        self._model_dir = pathlib.Path(model_dir) if model_dir else _find_model_dir()
        self._last_text = ""
        self._final_text = ""
        # lazy init recognizer
        self._init_recognizer(num_threads, decoding_method, enable_endpoint, use_int8)

    def _init_recognizer(self, num_threads, decoding_method, enable_endpoint, use_int8):
        try:
            import sherpa_onnx
            self._sherpa = sherpa_onnx
        except ImportError as e:
            raise ImportError("sherpa-onnx not installed. Run: uv pip install sherpa-onnx") from e

        tokens = str(self._model_dir / "tokens.txt")
        # Prefer int8 encoder/joiner for CPU
        if use_int8:
            enc = self._model_dir / "encoder-epoch-99-avg-1.int8.onnx"
            dec = self._model_dir / "decoder-epoch-99-avg-1.onnx"
            join = self._model_dir / "joiner-epoch-99-avg-1.int8.onnx"
        else:
            enc = self._model_dir / "encoder-epoch-99-avg-1.onnx"
            dec = self._model_dir / "decoder-epoch-99-avg-1.onnx"
            join = self._model_dir / "joiner-epoch-99-avg-1.onnx"
        # fallback if int8 missing
        if not enc.exists():
            enc = self._model_dir / "encoder-epoch-99-avg-1.onnx"
        if not join.exists():
            join = self._model_dir / "joiner-epoch-99-avg-1.onnx"

        self._recognizer = sherpa_onnx.OnlineRecognizer.from_transducer(
            tokens=tokens,
            encoder=str(enc),
            decoder=str(dec),
            joiner=str(join),
            num_threads=num_threads,
            sample_rate=self.target_sr,
            feature_dim=80,
            decoding_method=decoding_method,
            enable_endpoint_detection=enable_endpoint,
            rule1_min_trailing_silence=2.4,
            rule2_min_trailing_silence=1.2,
            rule3_min_utterance_length=20.0,
        )
        self._stream = self._recognizer.create_stream()

    @property
    def recognizer(self):
        return self._recognizer

    @property
    def stream(self):
        return self._stream

    def _emit(self, event_type, payload=None):
        if self.bus is None or EventType is None:
            return
        try:
            # DuplexBus.emit expects EventType enum
            self.bus.emit(event_type, payload=payload or {})
        except Exception:
            pass

    def _resample_if_needed(self, pcm, src_sr: int):
        if src_sr == self.target_sr:
            return pcm
        return _resample_linear(pcm, src_sr, self.target_sr)

    def accept_pcm(self, pcm, src_sr: int = 48000) -> str:
        """Accept PCM float32 chunk at src_sr (default 48000 mic). Resamples to 16k,
        feeds recognizer, decodes, fires callbacks + bus events. Returns current partial."""
        if np is not None:
            pcm = np.asarray(pcm, dtype=np.float32).reshape(-1)
        else:
            # assume already list-like
            pass
        if len(pcm) == 0:
            return self._last_text

        pcm16 = self._resample_if_needed(pcm, src_sr)
        # ensure float32 in [-1,1]
        if pcm16.dtype != np.float32 if np is not None else False:
            import numpy as _np
            pcm16 = pcm16.astype(_np.float32)

        with self._lock:
            self._stream.accept_waveform(self.target_sr, pcm16)
            while self._recognizer.is_ready(self._stream):
                self._recognizer.decode_stream(self._stream)
            text = self._recognizer.get_result(self._stream)
            is_endpoint = self._recognizer.is_endpoint(self._stream)

        # partial callback + bus event
        if text != self._last_text:
            self._last_text = text
            if self.on_partial:
                try:
                    self.on_partial(text)
                except Exception:
                    pass
            self._emit(EventType.USER_TRANSCRIPT_PARTIAL, {"text": text})

        if is_endpoint:
            # endpoint => treat as final segment
            final = text
            if final:
                self._final_text = final
                if self.on_final:
                    try:
                        self.on_final(final)
                    except Exception:
                        pass
                self._emit(EventType.USER_TRANSCRIPT_FINAL, {"text": final})
            with self._lock:
                self._recognizer.reset(self._stream)
            self._last_text = ""

        return text

    def finalize(self) -> str:
        """Signal end of utterance: add tail padding, decode, return final text."""
        with self._lock:
            # tail padding 0.5s
            if np is not None:
                tail = np.zeros(int(0.5 * self.target_sr), dtype=np.float32)
                self._stream.accept_waveform(self.target_sr, tail)
            self._stream.input_finished()
            while self._recognizer.is_ready(self._stream):
                self._recognizer.decode_stream(self._stream)
            text = self._recognizer.get_result_all(self._stream).text if hasattr(self._recognizer.get_result_all(self._stream), "text") else self._recognizer.get_result(self._stream)
            # also try get_result_all
            try:
                r = self._recognizer.get_result_all(self._stream)
                if hasattr(r, "text") and r.text:
                    text = r.text
            except Exception:
                pass

        if text:
            if self.on_final:
                try:
                    self.on_final(text)
                except Exception:
                    pass
            self._emit(EventType.USER_TRANSCRIPT_FINAL, {"text": text})
            self._final_text = text
        # reset for next utterance
        with self._lock:
            try:
                self._recognizer.reset(self._stream)
            except Exception:
                pass
            # Always recreate stream after input_finished to avoid AcceptWaveform after InputFinished
            self._stream = self._recognizer.create_stream()
        self._last_text = ""
        return text

    def reset(self):
        with self._lock:
            try:
                self._recognizer.reset(self._stream)
            except Exception:
                self._stream = self._recognizer.create_stream()
        self._last_text = ""
        self._final_text = ""

    def transcribe_file(self, wav_path: str | pathlib.Path, src_sr: Optional[int] = None) -> str:
        """Transcribe a wav file (any sample rate). Resamples 48k->16k if needed."""
        import soundfile as sf
        data, sr = sf.read(str(wav_path), dtype="float32", always_2d=False)
        if data.ndim > 1:
            # mono mix
            data = data.mean(axis=1)
        src = src_sr or sr
        # feed in chunks to simulate streaming
        chunk = int(src * 0.2)  # 200ms chunks
        if chunk <= 0:
            chunk = len(data)
        last = ""
        for i in range(0, len(data), chunk):
            part = data[i : i + chunk]
            last = self.accept_pcm(part, src_sr=src)
            # small streaming delay not needed for file
        final = self.finalize()
        # prefer final; fallback to last partial
        return final if final else last

    # Alias for audio_pipeline compatibility
    def transcribe(self, pcm, src_sr: int = 16000) -> str:
        """Compatibility method: transcribe single pcm array (assumed 16k unless src_sr given)."""
        return self.accept_pcm(pcm, src_sr=src_sr)

    def set_callbacks(self, on_partial=None, on_final=None):
        self.on_partial = on_partial
        self.on_final = on_final


__all__ = ["StreamingASR", "TARGET_SR", "_resample_linear"]
