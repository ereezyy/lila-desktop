#!/usr/bin/env python3
"""
ACOUSTIC LOOPBACK TEST — speaker -> physical microphone -> production ASR.

This is the decisive voice-interface evidence: play a KNOWN speech recording
through the Realtek speakers, record it through the C270 webcam microphone,
and feed the CAPTURED recording through the production StreamingASR path.
Compare recognized words against the known transcript.

Also runs a silence control (record with no playback) to confirm the ASR does
not hallucinate output from ambient noise.

AEC and automatic replies are DISABLED for this isolated test. Unity gain by
default; a gain sweep is optional via --gain.

Run:
  PYTHONPATH=. .venv/Scripts/python.exe tests/acoustic_loopback_test.py [--gain 1.0] [--skip-silence]
"""
import sys, os, time, json, argparse, wave
from pathlib import Path

sys.path.insert(0, str(Path(__file__).parent.parent / "src"))
os.environ["LISA_NO_AEC"] = "1"  # AEC off for isolated acoustic measurement
os.environ["LISA_PTT"] = "0"

import numpy as np
import sounddevice as sd
import soundfile as sf

from lisa_companion.audio_pipeline import StreamingASR, DuplexBus, resample_linear

MODEL_DIR = Path("models/sherpa/sherpa-onnx-streaming-zipformer-en-20M-2023-02-17")
TEST_WAV = MODEL_DIR / "test_wavs" / "0.wav"
# Ground truth from test_wavs/trans.txt (authoritative reference transcript)
EXPECTED = "AFTER EARLY NIGHTFALL THE YELLOW LAMPS WOULD LIGHT UP HERE AND THERE THE SQUALID QUARTER OF THE BROTHELS"

MIC_DEVICE = 15   # Logi C270 on WASAPI
SPEAKER_DEVICE = 12  # Realtek speakers on WASAPI
RESULTS_DIR = Path("perf/acoustic")


def device_info(index, kind):
    d = sd.query_devices(index, kind)
    api = sd.query_hostapis(d["hostapi"])["name"]
    return {
        "index": index,
        "name": d["name"],
        "hostapi": api,
        "hostapi_index": d["hostapi"],
        "default_samplerate": d["default_samplerate"],
        "channels": d["max_input_channels"] if kind == "input" else d["max_output_channels"],
    }


def measure_clipping(pcm):
    pcm = np.asarray(pcm)
    if pcm.size == 0:
        return 0.0, 0
    clipped = int(np.sum(np.abs(pcm) > 0.99))
    return clipped / pcm.size * 100.0, clipped


def run_asr(pcm_16k, asr):
    """Feed captured 16k PCM through the production ASR, return (partial, final, endpoint)."""
    partial = ""
    final = ""
    endpoint = False
    # Feed in the same 320-sample chunks the runtime uses
    chunk = 320
    for i in range(0, len(pcm_16k), chunk):
        asr.accept_pcm(pcm_16k[i:i+chunk].astype(np.float32))
        p = asr.get_partial()
        if p:
            partial = p
    final = asr.get_result()
    endpoint = asr.is_endpoint()
    return partial, final, endpoint


def record_with_playback(wav_path, gain, speak_sr=48000):
    """Play wav_path through speakers while recording from mic. Returns (recording_16k, meta)."""
    audio, src_sr = sf.read(str(wav_path))
    if audio.ndim > 1:
        audio = audio[:, 0]
    # Resample source to speaker playback rate
    play = resample_linear(audio.astype(np.float32), src_sr, speak_sr)
    # Pad with lead-in and tail silence so capture covers the full utterance
    pad = int(speak_sr * 0.5)
    play_padded = np.concatenate([np.zeros(pad, np.float32), play, np.zeros(pad, np.float32)])

    rec_48k = []
    def cb(indata, frames, t, status):
        rec_48k.append(indata[:, 0].copy() if indata.ndim > 1 else indata.copy())

    with sd.InputStream(device=MIC_DEVICE, samplerate=speak_sr, channels=1, dtype="float32", blocksize=int(speak_sr*0.02), latency="low", callback=cb) as instream:
        with sd.OutputStream(device=SPEAKER_DEVICE, samplerate=speak_sr, channels=1, dtype="float32", latency="low") as outstream:
            outstream.write(play_padded)
            # drain capture callback
            time.sleep(0.3)

    if not rec_48k:
        raise RuntimeError("No capture frames recorded")
    rec = np.concatenate(rec_48k)
    rec = rec * gain  # apply gain (unity by default)
    rms = float(np.sqrt(np.mean(rec**2))) if rec.size else 0.0
    peak = float(np.max(np.abs(rec))) if rec.size else 0.0
    clip_pct, clip_n = measure_clipping(rec)
    rec_16k = resample_linear(rec, speak_sr, 16000)
    meta = {
        "src_sr": src_sr,
        "playback_sr": speak_sr,
        "capture_sr": speak_sr,
        "gain": gain,
        "captured_samples_48k": int(rec.size),
        "rms": rms,
        "peak": peak,
        "clip_pct": clip_pct,
        "clip_samples": clip_n,
    }
    return rec_16k, rec, meta


def record_silence(gain, speak_sr=48000, seconds=3.0):
    """Record ambient silence (no playback) for the same duration."""
    n = int(speak_sr * seconds)
    rec_48k = np.zeros(n, np.float32)
    def cb(indata, frames, t, status):
        pass
    buf = []
    def cb2(indata, frames, t, status):
        buf.append(indata[:, 0].copy() if indata.ndim > 1 else indata.copy())
    with sd.InputStream(device=MIC_DEVICE, samplerate=speak_sr, channels=1, dtype="float32", blocksize=int(speak_sr*0.02), latency="low", callback=cb2):
        time.sleep(seconds + 0.2)
    if buf:
        rec_48k = np.concatenate(buf)
    rec_48k = rec_48k * gain
    rms = float(np.sqrt(np.mean(rec_48k**2))) if rec_48k.size else 0.0
    rec_16k = resample_linear(rec_48k, speak_sr, 16000)
    return rec_16k, rec_48k, {"rms": rms, "gain": gain, "seconds": seconds}


def word_error_rate(reference, hypothesis):
    """Levenshtein distance on word sequences / len(reference). Returns (edits, n_ref, wer)."""
    ref = reference.lower().split()
    hyp = hypothesis.lower().split()
    m, n = len(ref), len(hyp)
    dp = [[0] * (n + 1) for _ in range(m + 1)]
    for i in range(m + 1):
        dp[i][0] = i
    for j in range(n + 1):
        dp[0][j] = j
    for i in range(1, m + 1):
        for j in range(1, n + 1):
            cost = 0 if ref[i - 1] == hyp[j - 1] else 1
            dp[i][j] = min(dp[i - 1][j] + 1, dp[i][j - 1] + 1, dp[i - 1][j - 1] + cost)
    edits = dp[m][n]
    wer = edits / max(m, 1)
    return edits, m, wer


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--gain", type=float, default=1.0, help="microphone gain multiplier (default unity)")
    ap.add_argument("--skip-silence", action="store_true")
    args = ap.parse_args()

    RESULTS_DIR.mkdir(parents=True, exist_ok=True)

    print("=" * 70)
    print("ACOUSTIC LOOPBACK TEST: speaker -> physical mic -> production ASR")
    print("=" * 70)
    mic = device_info(MIC_DEVICE, "input")
    spk = device_info(SPEAKER_DEVICE, "output")
    print(f"MIC     : [{mic['index']}] {mic['name']}  hostapi={mic['hostapi']}  sr={mic['default_samplerate']}  ch={mic['channels']}")
    print(f"SPEAKER : [{spk['index']}] {spk['name']}  hostapi={spk['hostapi']}  sr={spk['default_samplerate']}  ch={spk['channels']}")
    print(f"GAIN    : {args.gain}x")
    print(f"EXPECTED: {EXPECTED}")
    print("-" * 70)

    assert mic["hostapi"] == "Windows WASAPI", f"MIC not WASAPI (got {mic['hostapi']}) — wrong host API"
    print("[OK] mic host API is WASAPI")

    bus = DuplexBus()
    asr = StreamingASR(sample_rate=16000, bus=bus)
    if asr._rec is None:
        print("[FAIL] production StreamingASR failed to load — cannot continue")
        sys.exit(1)
    print("[OK] production StreamingASR loaded")

    # ---- baseline: score the CLEAN source WAV against the published reference ----
    # This isolates the recognizer's own errors from acoustic-path degradation.
    src_audio, src_sr = sf.read(str(TEST_WAV))
    if src_audio.ndim > 1:
        src_audio = src_audio[:, 0]
    if src_sr != 16000:
        src_audio = resample_linear(src_audio.astype(np.float32), src_sr, 16000)
    _, src_final, _ = run_asr(src_audio.astype(np.float32), asr)
    src_edits, src_nref, src_wer = word_error_rate(EXPECTED, src_final)
    print("\nBASELINE (clean source WAV -> ASR):")
    print(f"  final: {src_final!r}")
    print(f"  WER: {src_wer*100:.1f}% ({src_edits} edits / {src_nref} ref words)")

    # ---- loopback ----
    asr.reset()  # fresh stream after baseline scoring
    print("\nPlaying known speech through speakers and recording via mic...")
    t0 = time.monotonic()
    rec_16k, rec_48k, meta = record_with_playback(TEST_WAV, args.gain)
    elapsed = time.monotonic() - t0
    print(f"[OK] captured {meta['captured_samples_48k']} samples in {elapsed:.2f}s")
    print(f"     rms={meta['rms']:.5f}  peak={meta['peak']:.5f}  clip={meta['clip_pct']:.2f}% ({meta['clip_samples']} samples)")

    # save raw recording
    ts = time.strftime("%Y%m%dT%H%M%S")
    wav_path = RESULTS_DIR / f"loopback_gain{args.gain}_{ts}.wav"
    sf.write(str(wav_path), rec_48k, int(meta['capture_sr']))
    print(f"[OK] raw recording saved: {wav_path}")

    partial, final, endpoint = run_asr(rec_16k, asr)
    edits, n_ref, wer = word_error_rate(EXPECTED, final)
    acc = 1.0 - wer  # 1 - WER
    # Acoustic-path delta = mic WER - clean-source WER (acoustic degradation only)
    wer_delta = wer - src_wer
    print("\nASR RESULT (captured microphone recording):")
    print(f"  partial  : {partial!r}")
    print(f"  final    : {final!r}")
    print(f"  endpoint : {endpoint}")
    print(f"  WER      : {wer*100:.1f}% ({edits} edits / {n_ref} ref words)")
    print(f"  1-WER    : {acc*100:.1f}%")
    print(f"  acoustic-path WER delta (vs clean source): {wer_delta*100:+.1f}%")

    # ---- silence control (fresh ASR stream so prior audio cannot leak) ----
    silence_result = None
    if not args.skip_silence:
        asr.reset()  # discard loopback state before recording silence
        print("\nSilence control (no playback, recording ambient)...")
        sil_16k, sil_48k, sil_meta = record_silence(args.gain)
        sp, sf_, se = run_asr(sil_16k, asr)
        silence_result = {"rms": sil_meta["rms"], "partial": sp, "final": sf_, "endpoint": se}
        print(f"  ambient rms={sil_meta['rms']:.5f}")
        print(f"  silence ASR final: {sf_!r}  endpoint={se}")
        sil_path = RESULTS_DIR / f"silence_gain{args.gain}_{ts}.wav"
        sf.write(str(sil_path), sil_48k, 48000)
        print(f"[OK] silence recording saved: {sil_path}")

    # ---- verdict ----
    print("\n" + "=" * 70)
    result = {
        "mic": mic,
        "speaker": spk,
        "gain": args.gain,
        "expected": EXPECTED,
        "baseline_clean_src_final": src_final,
        "baseline_clean_src_wer": src_wer,
        "recognized": final,
        "partial": partial,
        "wer": wer,
        "wer_delta_vs_clean_src": wer_delta,
        "word_edits": edits,
        "ref_words": n_ref,
        "accuracy_1_minus_wer": acc,
        "endpoint": endpoint,
        "meta": meta,
        "silence_control": silence_result,
        "verdict": None,
    }
    if acc >= 0.5:
        result["verdict"] = "PASS"
        print(f"VERDICT: PASS — {acc*100:.0f}% (1-WER) through physical mic; acoustic delta {wer_delta*100:+.1f}%")
    else:
        result["verdict"] = "FAIL"
        print(f"VERDICT: FAIL — only {acc*100:.0f}% (1-WER) through physical mic")

    json_path = RESULTS_DIR / f"acoustic_result_{ts}.json"
    json_path.write_text(json.dumps(result, indent=2, default=str))
    print(f"Evidence saved: {json_path}")
    print("=" * 70)

    sys.exit(0 if result["verdict"] == "PASS" else 2)


if __name__ == "__main__":
    main()
