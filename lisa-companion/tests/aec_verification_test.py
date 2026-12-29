#!/usr/bin/env python3
"""
Deterministic AEC verification — no hardware required.

Simulates an echo path (speaker -> room -> mic) as a short FIR filter with a
delay, feeds a known reference through the production AECProcessor, and measures
Echo Return Loss Enhancement (ERLE) to prove the NLMS adaptive filter actually
cancels the echo.

ERLE = 10*log10(echo_energy / residual_energy). A working AEC should exceed
~10 dB after convergence; 15-30 dB is typical for a linear path.

Run: PYTHONPATH=. .venv/Scripts/python.exe tests/aec_verification_test.py
"""
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).parent.parent / "src"))
import numpy as np
import soundfile as sf
from lisa_companion.audio_pipeline import AECProcessor, resample_linear

SR = 16000
CHUNK = 320
TEST_WAV = Path("models/sherpa/sherpa-onnx-streaming-zipformer-en-20M-2023-02-17/test_wavs/0.wav")


def erle_db(signal, residual, skip_s=0.5):
    s = signal[int(SR * skip_s):]
    r = residual[int(SR * skip_s):]
    if s.size == 0 or np.mean(s ** 2) == 0:
        return float("inf")
    if np.mean(r ** 2) == 0:
        return float("inf")
    return 10 * np.log10(np.mean(s ** 2) / np.mean(r ** 2))


def main():
    print("=" * 70)
    print("DETERMINISTIC AEC VERIFICATION (NLMS adaptive filter)")
    print("=" * 70)

    rng = np.random.default_rng(42)
    duration = 3.0
    n = int(SR * duration)

    # Far-end reference: speech-like colored noise
    ref = rng.standard_normal(n)
    # simple low-pass to make it speech-ish
    kernel = np.ones(8) / 8.0
    ref = np.convolve(ref, kernel, mode="same").astype(np.float32)
    ref = 0.3 * ref / (np.sqrt(np.mean(ref ** 2)) + 1e-9)

    # Echo path: delay + a few taps of attenuation
    delay = 160  # 10ms speaker->mic delay
    echo_path = np.zeros(128, np.float32)
    echo_path[0] = 0.6
    echo_path[12] = 0.25
    echo_path[30] = 0.12
    echo_path[64] = 0.06

    # Mic signal = echo only (no near-end speech). Build a CAUSAL echo:
    # mic[i] = sum_k echo_path[k] * ref[i - delay - k]  (zero-padded, no wraparound)
    mic = np.zeros(n, np.float32)
    for k in range(len(echo_path)):
        shifted = np.zeros(n, np.float32)
        if n - delay - k > 0:
            shifted[delay + k:] = ref[:n - delay - k]
        mic += echo_path[k] * shifted

    # Run production AEC in lockstep chunks (as the runtime does)
    aec = AECProcessor(sample_rate=SR, filter_ms=64, step=0.3)
    residual = np.zeros(n, np.float32)
    for i in range(0, n, CHUNK):
        aec.feed_farend(ref[i:i + CHUNK])
        residual[i:i + CHUNK] = aec.process_capture(mic[i:i + CHUNK])

    full_erle = erle_db(mic, residual, skip_s=0.0)
    conv_erle = erle_db(mic, residual, skip_s=1.0)

    print(f"  echo energy  : {np.mean(mic**2):.6f}")
    print(f"  residual (skip 1s) : {np.mean(residual[int(SR):]**2):.6f}")
    print(f"  ERLE full    : {full_erle:.1f} dB")
    print(f"  ERLE converged: {conv_erle:.1f} dB")

    # Also verify near-end speech is NOT cancelled (double-talk pass-through)
    # Use REAL speech (bundled test WAV) so the ASR can actually recognize it.
    near_wav, wsr = sf.read(str(TEST_WAV))
    if near_wav.ndim > 1:
        near_wav = near_wav[:, 0]
    if wsr != SR:
        near_wav = resample_linear(near_wav.astype(np.float32), wsr, SR)
    # scale to speech-like amplitude and pad/truncate to n samples
    near_wav = near_wav / (np.sqrt(np.mean(near_wav ** 2)) + 1e-9)
    near_end = np.zeros(n, np.float32)
    m = min(n, len(near_wav))
    near_end[:m] = 0.2 * near_wav[:m]
    aec2 = AECProcessor(sample_rate=SR, filter_ms=64, step=0.3)
    mic_dt = mic + near_end  # echo + user speech
    residual_dt = np.zeros(n, np.float32)
    for i in range(0, n, CHUNK):
        aec2.feed_farend(ref[i:i + CHUNK])
        residual_dt[i:i + CHUNK] = aec2.process_capture(mic_dt[i:i + CHUNK])
    # The residual during double-talk should retain the near-end speech energy
    dt_resid_energy = np.mean(residual_dt[int(SR):] ** 2)
    ne_energy = np.mean(near_end[int(SR):] ** 2)
    retained_ratio = dt_resid_energy / (ne_energy + 1e-9)
    print(f"  near-end energy           : {ne_energy:.6f}")
    print(f"  double-talk residual      : {dt_resid_energy:.6f}")
    print(f"  near-end retained ratio   : {retained_ratio:.2f} (want ~0.3-1.0, not ~0)")

    print("-" * 70)
    ok = conv_erle > 10.0 and 0.2 < retained_ratio < 3.0

    # ---- End-to-end self-speech rejection check ----
    # Feed the AEC residual (echo-only, no user speech) through the production
    # StreamingASR. It must produce NO transcript (LISA's own voice rejected).
    # Then feed echo + near-end speech: the ASR must produce output (interruption).
    from lisa_companion.audio_pipeline import StreamingASR, DuplexBus
    asr_echo = StreamingASR(sample_rate=16000, bus=DuplexBus())
    asr_dt = StreamingASR(sample_rate=16000, bus=DuplexBus())
    for i in range(0, n, CHUNK):
        asr_echo.accept_pcm(residual[i:i + CHUNK].astype(np.float32))
        asr_dt.accept_pcm(residual_dt[i:i + CHUNK].astype(np.float32))
    echo_final = asr_echo.get_result()
    dt_final = asr_dt.get_result()
    echo_rejected = len(echo_final.strip()) == 0
    dt_present = len(dt_final.strip()) > 0
    print(f"  self-speech (echo-only) ASR output: {echo_final!r}  -> rejected={echo_rejected}")
    print(f"  double-talk (echo+user)  ASR output: {dt_final[:40]!r}... -> present={dt_present}")
    ok = ok and echo_rejected and dt_present

    if ok:
        print(f"VERDICT: PASS — ERLE {conv_erle:.1f}dB, near-end preserved, self-speech rejected")
    else:
        print(f"VERDICT: FAIL — ERLE {conv_erle:.1f}dB, retained {retained_ratio:.2f}, echo_rejected={echo_rejected}, dt_present={dt_present}")
    print("=" * 70)
    sys.exit(0 if ok else 1)


if __name__ == "__main__":
    main()
