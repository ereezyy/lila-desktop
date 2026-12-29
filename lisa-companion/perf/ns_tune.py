"""Tune spectral-subtraction / DSP params against the noisy diag WAV.
Segments with a coarse VAD (like _asr_loop) then decodes each segment.
"""
import wave, numpy as np, sherpa_onnx
from lisa_companion.audio_pipeline import SpectralSubtractor, MicrophoneDSP

WAV = "perf/diag_mic_speech.wav"
MODEL = "models/sherpa/sherpa-onnx-streaming-zipformer-en-2023-06-26"

def load():
    w = wave.open(WAV, "rb"); d = w.readframes(w.getnframes()); sr = w.getframerate(); w.close()
    x = np.frombuffer(d, dtype=np.int16).astype(np.float32)/32768.0
    return x, sr

def make_rec():
    return sherpa_onnx.OnlineRecognizer.from_transducer(
        tokens=f"{MODEL}/tokens.txt", encoder=f"{MODEL}/encoder-epoch-99-avg-1-chunk-16-left-128.int8.onnx",
        decoder=f"{MODEL}/decoder-epoch-99-avg-1-chunk-16-left-128.int8.onnx",
        joiner=f"{MODEL}/joiner-epoch-99-avg-1-chunk-16-left-128.int8.onnx",
        num_threads=4, decoding_method="greedy_search", enable_endpoint_detection=False,
        sample_rate=16000, feature_dim=80, model_type="zipformer2", modeling_unit="bpe",
        bpe_vocab=f"{MODEL}/bpe.model")

def rms_resample(x, sr):
    n = round(len(x)*16000/sr)
    return np.interp(np.arange(n)*sr/16000, np.arange(len(x)), x).astype(np.float32)

def segment_decode(x16, rec):
    fr = 320
    rms = np.array([np.sqrt(np.mean(x16[i:i+fr]**2)) for i in range(0, len(x16)-fr+1, fr)])
    speech = rms > 0.03
    # merge with hangover
    merged = speech.copy()
    run = 0
    for i in range(len(speech)):
        if speech[i]: run = 5
        elif run > 0: merged[i] = True; run -= 1
    run = 0
    for i in range(len(speech)-1, -1, -1):
        if speech[i]: run = 5
        elif run > 0: merged[i] = True; run -= 1
    segs = []; start = None
    for i, v in enumerate(merged):
        if v and start is None: start = i
        if not v and start is not None:
            if i-start >= 10: segs.append((start, i))
            start = None
    if start is not None: segs.append((start, len(merged)))
    out = []
    for a, b in segs:
        seg = x16[a*fr:b*fr]
        if len(seg) < 3200: continue
        s = rec.create_stream()
        for i in range(0, len(seg), 320):
            s.accept_waveform(16000, seg[i:i+320])
            while rec.is_ready(s): rec.decode_stream(s)
        s.accept_waveform(16000, np.zeros(1600, np.float32))
        while rec.is_ready(s): rec.decode_stream(s)
        t = rec.get_result(s)
        if t.strip(): out.append(t.strip())
    return " | ".join(out)

def chain_hp_norm(x, sr):
    hp_in=0.0; hp_out=0.0; blocks=[]
    for i in range(0, len(x), int(sr*0.02)):
        b = x[i:i+int(sr*0.02)]
        y=np.empty_like(b); li=hp_in; lo=hp_out
        for k in range(len(b)): 
            xi=b[k]; y[k]=0.98*(lo+xi-li); li=xi; lo=y[k]
        hp_in=li; hp_out=lo
        blocks.append(y)
    full = np.concatenate(blocks)
    full /= max(np.max(np.abs(full)), 1e-6)
    full *= 0.3
    return rms_resample(full, sr)

def chain_ns(x, sr, over_sub, floor):
    ns = SpectralSubtractor(sample_rate=sr, over_sub=over_sub, floor=floor)
    hp_in=0.0; hp_out=0.0; blocks=[]
    for i in range(0, len(x), int(sr*0.02)):
        b = x[i:i+int(sr*0.02)]
        if len(b) < int(sr*0.02): b = np.pad(b, (0, int(sr*0.02)-len(b)))
        y=np.empty_like(b); li=hp_in; lo=hp_out
        for k in range(len(b)): 
            xi=b[k]; y[k]=0.98*(lo+xi-li); li=xi; lo=y[k]
        hp_in=li; hp_out=lo
        b = ns.process(y)
        blocks.append(b)
    full = np.concatenate(blocks)
    full /= max(np.max(np.abs(full)), 1e-6)
    full *= 0.3
    return rms_resample(full, sr)

if __name__ == "__main__":
    x, sr = load()
    rec = make_rec()
    x16_raw = rms_resample(x, sr)
    print("raw            :", repr(segment_decode(x16_raw, rec)))
    print("hp+norm        :", repr(segment_decode(chain_hp_norm(x, sr), rec)))
    for over, floor in [(2.0, 0.05), (1.5, 0.1), (1.2, 0.1), (1.0, 0.15)]:
        print(f"ns over={over} floor={floor}:", repr(segment_decode(chain_ns(x, sr, over, floor), rec)))
