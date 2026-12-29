#!/usr/bin/env python3
"""
AEC OFF/ON COMPARISON — production playback + capture, real acoustic path.

Plays the SAME known speech recording through the Realtek speakers at a fixed
volume and captures through the C270 mic at unity gain, with AEC OFF and AEC ON.

Establish measurable echo in the OFF condition BEFORE claiming suppression in
the ON condition. A positive ASR recognition control runs on the AEC-off
capture, so a muted or disabled input cannot pass. If the echo is too close to
the noise floor, the measurement is labelled INCONCLUSIVE (per WebRTC ERLE
semantics: captured echo power vs AEC output power).

Saves to perf/aec_live/ (16 kHz):
  - reference.wav       : playback signal (what LISA "said")
  - raw_mic_aec_off.wav : AEC-off capture (echo + ambient)
  - cleaned_aec_on.wav  : AEC-on output (echo cancelled, production NLMS defaults)
  - ambient.wav         : noise floor (no playback)

Run: PYTHONPATH=. .venv/Scripts/python.exe tests/live_aec_test.py
"""
import sys, os, time, json
from pathlib import Path

sys.path.insert(0, str(Path(__file__).parent.parent / "src"))
os.environ["LISA_NO_AEC"] = "1"  # capture loop AEC off; we drive the AEC manually here

import numpy as np
import sounddevice as sd
import soundfile as sf

from lisa_companion.audio_pipeline import AECProcessor, StreamingASR, DuplexBus, resample_linear

SPEAKER_DEVICE = 12
MIC_DEVICE = 15
SR = 48000          # shared device rate for playback + capture
ASR_SR = 16000
MODEL_DIR = Path("models/sherpa/sherpa-onnx-streaming-zipformer-en-20M-2023-02-17")
LISA_WAV = MODEL_DIR / "test_wavs" / "0.wav"
EXPECTED = "AFTER EARLY NIGHTFALL THE YELLOW LAMPS WOULD LIGHT UP HERE AND THERE THE SQUALID QUARTER OF THE BROTHELS"
RESULTS_DIR = Path("perf/aec_live")

ERLE_THRESHOLD_DB = 6.0        # min echo suppression to claim cancellation
ECHO_NOISE_THRESHOLD_DB = 6.0  # echo must be >= this above noise floor to be measurable


def load_16k(path):
    audio, sr = sf.read(str(path))
    if audio.ndim > 1:
        audio = audio[:, 0]
    if sr != ASR_SR:
        audio = resample_linear(audio.astype(np.float32), sr, ASR_SR)
    return audio.astype(np.float32)


def rms(x):
    x = np.asarray(x, dtype=np.float32)
    return float(np.sqrt(np.mean(x**2))) if x.size else 0.0


def record_capture(duration_s):
    """Record mic for duration_s (no playback). Returns 48k float32."""
    buf = []
    def cb(indata, frames, t, status):
        buf.append(indata[:, 0].copy() if indata.ndim > 1 else indata.copy())
    with sd.InputStream(device=MIC_DEVICE, samplerate=SR, channels=1, dtype="float32",
                        blocksize=int(SR*0.02), latency="low", callback=cb):
        time.sleep(duration_s + 0.3)
    if not buf:
        return np.zeros(0, np.float32)
    return np.concatenate(buf)


def record_while_playing(play_48k):
    """Play play_48k through speakers, record mic at 48kHz, return mic_48k."""
    buf = []
    def cb(indata, frames, t, status):
        buf.append(indata[:, 0].copy() if indata.ndim > 1 else indata.copy())
    with sd.InputStream(device=MIC_DEVICE, samplerate=SR, channels=1, dtype="float32",
                        blocksize=int(SR*0.02), latency="low", callback=cb):
        with sd.OutputStream(device=SPEAKER_DEVICE, samplerate=SR, channels=1, dtype="float32", latency="low") as out:
            out.write(play_48k)
            time.sleep(0.4)  # drain capture callback through tail silence
    if not buf:
        return np.zeros(0, np.float32)
    return np.concatenate(buf)


def run_asr_transcribe(pcm_16k):
    """Feed captured 16k PCM through production StreamingASR, return final text."""
    bus = DuplexBus()
    asr = StreamingASR(sample_rate=ASR_SR, bus=bus)
    if asr._rec is None:
        return None
    chunk = 320
    for i in range(0, len(pcm_16k), chunk):
        asr.accept_pcm(pcm_16k[i:i+chunk].astype(np.float32))
    return asr.get_result()


def run_aec(reference_16k, mic_16k):
    """Feed reference (far-end) and mic (capture) through a production-default AEC in lockstep."""
    aec = AECProcessor(sample_rate=ASR_SR)  # production defaults: filter_ms=256, step=0.2
    n = max(len(reference_16k), len(mic_16k))
    chunk = 320
    cleaned = np.zeros(n, np.float32)
    for i in range(0, n, chunk):
        ref = reference_16k[i:i+chunk]
        mic = mic_16k[i:i+chunk]
        if len(ref) < chunk:
            ref = np.pad(ref, (0, chunk - len(ref)))
        if len(mic) < chunk:
            mic = np.pad(mic, (0, chunk - len(mic)))
        aec.feed_farend(ref)
        out = aec.process_capture(mic)
        m = min(chunk, n - i)
        cleaned[i:i+m] = out[:m]
    return cleaned, aec


def main():
    print("=" * 72)
    print("AEC OFF/ON COMPARISON (production playback + capture, real echo)")
    print("=" * 72)
    RESULTS_DIR.mkdir(parents=True, exist_ok=True)

    lisa_16k = load_16k(LISA_WAV)
    print(f"playback speech: {LISA_WAV.name}  {len(lisa_16k)/ASR_SR:.2f}s @16k")
    print(f"expected: {EXPECTED}")

    # ---- 1. ambient noise floor (no playback) ----
    print("\n[1] ambient noise floor (no playback, 2s)...")
    ambient_48k = record_capture(2.0)
    ambient_16k = resample_linear(ambient_48k, SR, ASR_SR)
    noise_rms = rms(ambient_16k)
    print(f"    noise rms = {noise_rms:.6f}")

    # ---- 2. AEC OFF: play speech, record mic = echo + ambient ----
    print("\n[2] AEC OFF: playing speech, recording mic (echo + ambient)...")
    lisa_48k = resample_linear(lisa_16k, ASR_SR, SR)
    pad = int(SR * 0.5)
    play_48k = np.concatenate([np.zeros(pad, np.float32), lisa_48k, np.zeros(pad, np.float32)])
    mic_48k = record_while_playing(play_48k)

    ref_16k = resample_linear(play_48k, SR, ASR_SR)
    mic_16k = resample_linear(mic_48k, SR, ASR_SR)
    n = min(len(ref_16k), len(mic_16k))
    ref_16k = ref_16k[:n]
    mic_16k = mic_16k[:n]

    # Echo measurement: skip lead-in silence, measure during the speech region.
    skip = int(ASR_SR * 0.5)
    echo_rms = rms(mic_16k[skip:])
    echo_noise_db = 20.0 * np.log10(echo_rms / noise_rms) if noise_rms > 1e-9 else float("inf")
    print(f"    echo rms = {echo_rms:.6f}  (noise rms = {noise_rms:.6f})")
    print(f"    echo-to-noise = {echo_noise_db:.1f} dB")

    # ---- 3. positive ASR recognition control (AEC-off capture) ----
    print("\n[3] positive control: ASR on the AEC-off capture...")
    recognized = run_asr_transcribe(mic_16k[skip:])
    if recognized is None:
        print("    [FAIL] production StreamingASR failed to load")
        recognized = ""
    print(f"    recognized: {recognized!r}")
    positive_control_ok = bool(recognized and recognized.strip())
    if not positive_control_ok:
        print("    [FAIL] positive control: no speech recognized -> input muted/disabled")

    # ---- 4. AEC ON: process the same capture ----
    print("\n[4] AEC ON: processing capture through production NLMS AEC...")
    cleaned, aec = run_aec(ref_16k, mic_16k)
    residual_rms = rms(cleaned[skip:])
    if residual_rms > 1e-9 and echo_rms > 1e-9:
        erle_db = 10.0 * np.log10((echo_rms**2) / (residual_rms**2))
    else:
        erle_db = float("inf") if residual_rms == 0 else 0.0
    print(f"    residual rms = {residual_rms:.6f}")
    print(f"    ERLE = {erle_db:.1f} dB  (captured echo power vs AEC output power)")

    # ---- save artifacts ----
    ts = time.strftime("%Y%m%dT%H%M%S")
    sf.write(str(RESULTS_DIR / f"reference_{ts}.wav"), ref_16k, ASR_SR)
    sf.write(str(RESULTS_DIR / f"raw_mic_aec_off_{ts}.wav"), mic_16k, ASR_SR)
    sf.write(str(RESULTS_DIR / f"cleaned_aec_on_{ts}.wav"), cleaned, ASR_SR)
    sf.write(str(RESULTS_DIR / f"ambient_{ts}.wav"), ambient_16k, ASR_SR)
    print(f"\n[OK] saved reference / raw_mic_aec_off / cleaned_aec_on / ambient to {RESULTS_DIR}")

    # ---- verdict ----
    result = {
        "lisa_wav": LISA_WAV.name,
        "expected": EXPECTED,
        "recognized": recognized,
        "noise_rms": noise_rms,
        "echo_rms": echo_rms,
        "echo_to_noise_db": round(echo_noise_db, 1),
        "residual_rms": residual_rms,
        "erle_db": round(erle_db, 1),
        "erle_threshold_db": ERLE_THRESHOLD_DB,
        "echo_noise_threshold_db": ECHO_NOISE_THRESHOLD_DB,
        "positive_control_ok": positive_control_ok,
        "speaker_device": SPEAKER_DEVICE,
        "mic_device": MIC_DEVICE,
        "mic_gain": 1.0,
        "speaker_volume": "fixed (no gain applied)",
        "verdict": None,
    }

    print("\n" + "=" * 72)
    if echo_noise_db < ECHO_NOISE_THRESHOLD_DB:
        result["verdict"] = "INCONCLUSIVE"
        print("VERDICT: INCONCLUSIVE — echo not clearly above noise floor "
              f"({echo_noise_db:.1f} dB < {ECHO_NOISE_THRESHOLD_DB} dB). "
              "Cannot claim suppression (coupling too weak OR mic muted).")
    elif not positive_control_ok:
        result["verdict"] = "FAIL"
        print("VERDICT: FAIL — echo measurable but positive recognition control failed (input disabled).")
    elif erle_db >= ERLE_THRESHOLD_DB:
        result["verdict"] = "PASS"
        print(f"VERDICT: PASS — echo {echo_noise_db:.1f} dB above noise, ERLE {erle_db:.1f} dB, "
              f"positive control recognized {len(recognized.split())} words.")
    else:
        result["verdict"] = "FAIL"
        print(f"VERDICT: FAIL — echo measurable ({echo_noise_db:.1f} dB above noise) but "
              f"ERLE {erle_db:.1f} dB < {ERLE_THRESHOLD_DB} dB threshold.")

    json_path = RESULTS_DIR / f"aec_comparison_{ts}.json"
    json_path.write_text(json.dumps(result, indent=2, default=str))
    print(f"Evidence saved: {json_path}")
    print("=" * 72)

    # INCONCLUSIVE and FAIL both exit non-zero; PASS exits 0.
    sys.exit(0 if result["verdict"] == "PASS" else 1)


if __name__ == "__main__":
    main()
