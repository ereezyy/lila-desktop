"""Offline decode harness: run diag_mic_speech.wav through a DSP chain and the
sherpa streaming recognizer, printing the transcript.

Usage:
    PYTHONPATH= .venv/Scripts/python.exe perf/offline_decode.py [chain]
chains: raw | current | new
"""
import sys, wave
import numpy as np
import sherpa_onnx

WAV = "perf/diag_mic_speech.wav"
MODEL = "models/sherpa/sherpa-onnx-streaming-zipformer-en-2023-06-26"

def load_wav(path):
    w = wave.open(path, "rb")
    nch, sw, sr, nf = w.getnchannels(), w.getsampwidth(), w.getframerate(), w.getnframes()
    data = w.readframes(nf); w.close()
    x = np.frombuffer(data, dtype=np.int16).astype(np.float32) / 32768.0
    if nch > 1:
        x = x.reshape(-1, nch).mean(axis=1)
    return x, sr

def resample_linear(pcm, from_sr, to_sr):
    if from_sr == to_sr or len(pcm) == 0:
        return pcm
    n = max(1, round(len(pcm) * to_sr / from_sr))
    return np.interp(np.arange(n) * from_sr / to_sr, np.arange(len(pcm)), pcm).astype(np.float32)

def make_recognizer():
    return sherpa_onnx.OnlineRecognizer.from_transducer(
        tokens=f"{MODEL}/tokens.txt",
        encoder=f"{MODEL}/encoder-epoch-99-avg-1-chunk-16-left-128.int8.onnx",
        decoder=f"{MODEL}/decoder-epoch-99-avg-1-chunk-16-left-128.int8.onnx",
        joiner=f"{MODEL}/joiner-epoch-99-avg-1-chunk-16-left-128.int8.onnx",
        num_threads=4, decoding_method="greedy_search", enable_endpoint_detection=False,
        sample_rate=16000, feature_dim=80, model_type="zipformer2", modeling_unit="bpe",
        bpe_vocab=f"{MODEL}/bpe.model",
        rule1_min_trailing_silence=2.4, rule2_min_trailing_silence=1.2,
        rule3_min_utterance_length=100,
    )

def decode(x16, sr=16000, chunk=320, rec=None):
    if rec is None:
        rec = make_recognizer()
    s = rec.create_stream()
    for i in range(0, len(x16), chunk):
        s.accept_waveform(sr, x16[i:i+chunk])
        while rec.is_ready(s):
            rec.decode_stream(s)
    # finalize with a bit of trailing silence
    s.accept_waveform(sr, np.zeros(chunk * 5, dtype=np.float32))
    while rec.is_ready(s):
        rec.decode_stream(s)
    return rec.get_result_all(s).text.strip()

# ---- DSP chains ----
def chain_raw(x, sr):
    """Resample only, no DSP."""
    return resample_linear(x, sr, 16000)

def chain_current(x, sr):
    """Replicate WASAPIManager._cap_loop exactly (HP + gate + AGC + resample)."""
    hp_in = 0.0; hp_out = 0.0
    agc_level = None
    out_blocks = []
    for i in range(0, len(x), int(sr * 0.02)):
        pcm = x[i:i + int(sr * 0.02)]
        if len(pcm) == 0:
            continue
        # high-pass
        hp_y = np.empty_like(pcm); li = hp_in; lo = hp_out
        for k in range(len(pcm)):
            xi = pcm[k]
            hp_y[k] = 0.98 * (lo + xi - li)
            li = xi; lo = hp_y[k]
        hp_in = li; hp_out = lo
        pcm = hp_y
        # gate + AGC
        frame_rms = float(np.sqrt(np.mean(pcm**2)))
        frame_peak = float(np.max(np.abs(pcm)))
        if frame_peak < 0.015:
            pcm = pcm * 0.0
            agc_level = (agc_level if agc_level is not None else 0.01) * 0.9
        else:
            if agc_level is None:
                agc_level = frame_rms
            elif frame_rms > agc_level:
                agc_level = frame_rms * 0.3 + agc_level * 0.7
            else:
                agc_level = frame_rms * 0.02 + agc_level * 0.98
            gain = 0.15 / max(agc_level, 0.005)
            gain = min(max(gain, 1.0), 30.0)
            pcm = np.clip(pcm * gain, -1.0, 1.0)
        # resample 48k -> 16k
        n = max(1, round(len(pcm) * 16000 / sr))
        pcm16 = np.interp(np.arange(n) * sr / 16000, np.arange(len(pcm)), pcm).astype(np.float32)
        out_blocks.append(pcm16)
    return np.concatenate(out_blocks)

if __name__ == "__main__":
    chain = sys.argv[1] if len(sys.argv) > 1 else "raw"
    x, sr = load_wav(WAV)
    print(f"WAV: {WAV} sr={sr} len={len(x)} dur={len(x)/sr:.2f}s rms={float(np.sqrt(np.mean(x**2))):.5f} peak={float(np.max(np.abs(x))):.4f}")
    if chain == "raw":
        x16 = chain_raw(x, sr)
    elif chain == "current":
        x16 = chain_current(x, sr)
    elif chain == "new":
        from lisa_companion.audio_pipeline import MicrophoneDSP
        dsp = MicrophoneDSP(sample_rate=sr, target_rms=0.15)
        out_blocks = []
        for i in range(0, len(x), int(sr * 0.02)):
            blk = x[i:i + int(sr * 0.02)]
            if len(blk) == 0:
                continue
            if len(blk) < int(sr * 0.02):  # pad final partial block
                blk = np.pad(blk, (0, int(sr * 0.02) - len(blk)))
            pcm, _sp = dsp.process_block(blk)
            # resample 48k -> 16k (same as _cap_loop)
            n = max(1, round(len(pcm) * 16000 / sr))
            out_blocks.append(np.interp(np.arange(n) * sr / 16000, np.arange(len(pcm)), pcm).astype(np.float32))
        x16 = np.concatenate(out_blocks)
        print(f"  (noise_floor_rms={dsp.noise_rms:.5f} peak={dsp.noise_peak:.5f} agc_level={dsp.agc_level if dsp.agc_level is not None else 0:.5f})")
    else:
        raise SystemExit("unknown chain")
    print(f"post-DSP: len={len(x16)} rms={float(np.sqrt(np.mean(x16**2))):.5f} peak={float(np.max(np.abs(x16))):.4f}")
    txt = decode(x16)
    print(f"TRANSCRIPT[{chain}]: {txt!r}")
