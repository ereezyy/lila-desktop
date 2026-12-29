#!/usr/bin/env python3
"""
Bounded ASR comparison: does the opening-word omission reproduce, and is it a
cold-start/buffering/decode/collection issue rather than a mic issue?

Feeds the complete 0.wav TWICE through the SAME loaded recognizer, each with a
fresh stream, and records:
  - samples delivered
  - first non-empty partial wall-clock time
  - final transcript after properly draining the decoder

Also compares chunked feeding (320-sample frames, as the runtime does) against
a single whole-file accept_waveform, to separate input-handling from decoding.

Run: PYTHONPATH=. .venv/Scripts/python.exe tests/asr_opening_diagnostic.py
"""
import sys, time
from pathlib import Path
sys.path.insert(0, str(Path(__file__).parent.parent / "src"))
import numpy as np
import soundfile as sf
from lisa_companion.audio_pipeline import StreamingASR, DuplexBus

WAV = Path("models/sherpa/sherpa-onnx-streaming-zipformer-en-20M-2023-02-17/test_wavs/0.wav")
TRUTH = "AFTER EARLY NIGHTFALL THE YELLOW LAMPS WOULD LIGHT UP HERE AND THERE THE SQUALID QUARTER OF THE BROTHELS"


def feed_and_collect(rec, audio, chunk_size):
    """Feed audio, return (samples_delivered, first_output_s, partials, final)."""
    stream = rec.create_stream()
    t0 = time.perf_counter()
    samples = 0
    first_out = None
    partials = []
    for i in range(0, len(audio), chunk_size):
        seg = audio[i:i+chunk_size].astype(np.float32)
        stream.accept_waveform(16000, seg)
        samples += len(seg)
        while rec.is_ready(stream):
            rec.decode_stream(stream)
        p = rec.get_result(stream)
        if p and first_out is None:
            first_out = time.perf_counter() - t0
        if p:
            partials.append((samples / 16000.0, p))
    # final drain (decode any remaining full chunks)
    while rec.is_ready(stream):
        rec.decode_stream(stream)
    final = rec.get_result(stream)
    return samples, first_out, partials, final


def main():
    print("=" * 70)
    print("ASR OPENING-WORD DIAGNOSTIC (same recognizer, fresh streams)")
    print("=" * 70)
    print(f"truth: {TRUTH}")
    audio, sr = sf.read(str(WAV))
    if audio.ndim > 1:
        audio = audio[:, 0]
    if sr != 16000:
        from lisa_companion.audio_pipeline import resample_linear
        audio = resample_linear(audio.astype(np.float32), sr, 16000)
    print(f"audio: {len(audio)} samples @ 16kHz = {len(audio)/16000:.2f}s")

    asr = StreamingASR(sample_rate=16000, bus=DuplexBus())
    rec = asr._rec
    assert rec is not None, "recognizer not loaded"

    # Run 1 & 2: fresh streams, chunked feeding (runtime-style)
    for run in (1, 2):
        samples, first_out, partials, final = feed_and_collect(rec, audio, 320)
        print(f"\n[chunked run {run}] samples={samples} first_output={first_out:.3f}s" if first_out else f"\n[chunked run {run}] samples={samples} first_output=None")
        print(f"  first partial at ~{partials[0][0]:.2f}s: {partials[0][1]!r}" if partials else "  (no partials)")
        print(f"  final: {final!r}")

    # Run 3: whole-file accept_waveform (single input, then drain)
    samples, first_out, partials, final = feed_and_collect(rec, audio, len(audio))
    print(f"\n[whole-file run] samples={samples} first_output={first_out:.3f}s" if first_out else f"\n[whole-file run] samples={samples} first_output=None")
    print(f"  final: {final!r}")

    # Run 4: stream prewarm — feed 2.5s of SILENCE, then the WAV, chunked.
    # Tests whether priming the decoder's left-context buffer recovers the opening.
    silence = np.zeros(int(16000 * 2.5), np.float32)
    padded = np.concatenate([silence, audio.astype(np.float32)])
    samples, first_out, partials, final = feed_and_collect(rec, padded, 320)
    print(f"\n[silence-prewarm run] samples={samples} first_output={first_out:.3f}s" if first_out else f"\n[silence-prewarm run] samples={samples} first_output=None")
    print(f"  final: {final!r}")
    print(f"  (recovers opening? {'AFTER EARLY NIGHTFALL' in final.upper()})")

    print("\n" + "=" * 70)
    print("NOTE: if all runs omit 'AFTER EARLY NIGHTFALL', the omission is")
    print("      recognizer left-context/chunk behavior, NOT mic or cold-start-reload.")
    print("=" * 70)


if __name__ == "__main__":
    main()
