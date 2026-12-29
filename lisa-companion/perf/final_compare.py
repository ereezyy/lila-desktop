"""Final before/after: run the diag WAV through (raw | current | new) DSP, then
segment with a coarse VAD (mirrors _asr_loop turn segmentation) and decode each
utterance with the streaming recognizer."""
import wave, numpy as np, sherpa_onnx
from lisa_companion.audio_pipeline import MicrophoneDSP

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

def to16(x, sr):
    n = round(len(x)*16000/sr)
    return np.interp(np.arange(n)*sr/16000, np.arange(len(x)), x).astype(np.float32)

def chain_raw(x, sr):
    return to16(x, sr)

def chain_current(x, sr):
    hp_in=0.0; hp_out=0.0; agc=None; out=[]
    for i in range(0, len(x), int(sr*0.02)):
        b = x[i:i+int(sr*0.02)]
        if len(b) < int(sr*0.02): b = np.pad(b, (0, int(sr*0.02)-len(b)))
        y=np.empty_like(b); li=hp_in; lo=hp_out
        for k in range(len(b)):
            xi=b[k]; y[k]=0.98*(lo+xi-li); li=xi; lo=y[k]
        hp_in=li; hp_out=lo; b=y
        frms=float(np.sqrt(np.mean(b**2))); fp=float(np.max(np.abs(b)))
        if fp < 0.015:
            b = b*0.0; agc = (agc if agc is not None else 0.01)*0.9
        else:
            if agc is None: agc = frms
            elif frms > agc: agc = frms*0.3+agc*0.7
            else: agc = frms*0.02+agc*0.98
            g = min(max(0.15/max(agc,0.005),1.0),30.0)
            b = np.clip(b*g,-1.0,1.0)
        out.append(to16(b, sr))
    return np.concatenate(out)

def chain_new(x, sr):
    dsp = MicrophoneDSP(sample_rate=sr, target_rms=0.15)
    out=[]
    for i in range(0, len(x), int(sr*0.02)):
        b = x[i:i+int(sr*0.02)]
        if len(b) < int(sr*0.02): b = np.pad(b, (0, int(sr*0.02)-len(b)))
        o,_ = dsp.process_block(b)
        out.append(to16(o, sr))
    return np.concatenate(out)

def segment_decode(x16, rec):
    fr=320
    rms=np.array([np.sqrt(np.mean(x16[i:i+fr]**2)) for i in range(0,len(x16)-fr+1,fr)])
    speech = rms > 0.02
    # hangover merge + min length
    merged=speech.copy(); run=0
    for i in range(len(speech)):
        if speech[i]: run=10
        elif run>0: merged[i]=True; run-=1
    segs=[]; start=None
    for i,v in enumerate(merged):
        if v and start is None: start=i
        if not v and start is not None:
            if i-start>=10: segs.append((start,i))
            start=None
    if start is not None and len(merged)-start>=10: segs.append((start,len(merged)))
    out=[]
    for a,b in segs:
        seg=x16[a*fr:b*fr]
        if len(seg)<1600: continue
        s=rec.create_stream()
        for i in range(0,len(seg),320):
            s.accept_waveform(16000,seg[i:i+320])
            while rec.is_ready(s): rec.decode_stream(s)
        s.accept_waveform(16000,np.zeros(1600,np.float32))
        while rec.is_ready(s): rec.decode_stream(s)
        t=rec.get_result(s).strip()
        if t: out.append(t)
    return " | ".join(out)

if __name__ == "__main__":
    x, sr = load()
    rec = make_rec()
    for name, fn in [("raw", chain_raw), ("current", chain_current), ("new", chain_new)]:
        x16 = fn(x, sr)
        print(f"{name:8s} rms={np.sqrt(np.mean(x16**2)):.5f} peak={np.max(np.abs(x16)):.4f} -> {segment_decode(x16, rec)!r}")
