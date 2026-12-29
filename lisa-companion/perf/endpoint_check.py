"""Empirical check: does the runtime's flush (feed 2.0s trailing silence then
get_result_all+reset) lose text when sherpa endpoint detection is ENABLED?
Replicates _asr_loop + StreamingASR.get_result/reset exactly."""
import wave
import numpy as np
import sherpa_onnx

MODEL = "models/sherpa/sherpa-onnx-streaming-zipformer-en-2023-06-26"

def make_rec(endpoint):
    return sherpa_onnx.OnlineRecognizer.from_transducer(
        tokens=f"{MODEL}/tokens.txt",
        encoder=f"{MODEL}/encoder-epoch-99-avg-1-chunk-16-left-128.int8.onnx",
        decoder=f"{MODEL}/decoder-epoch-99-avg-1-chunk-16-left-128.int8.onnx",
        joiner=f"{MODEL}/joiner-epoch-99-avg-1-chunk-16-left-128.int8.onnx",
        num_threads=4, decoding_method="greedy_search",
        enable_endpoint_detection=endpoint,
        sample_rate=16000, feature_dim=80, model_type="zipformer2", modeling_unit="bpe",
        bpe_vocab=f"{MODEL}/bpe.model",
        rule1_min_trailing_silence=2.4, rule2_min_trailing_silence=1.2,
        rule3_min_utterance_length=100,
    )

def load16(path):
    w = wave.open(path, "rb"); nch, sw, sr, nf = w.getnchannels(), w.getsampwidth(), w.getframerate(), w.getnframes()
    d = w.readframes(nf); w.close()
    x = np.frombuffer(d, dtype=np.int16).astype(np.float32)/32768.0
    if nch > 1: x = x.reshape(-1, nch).mean(axis=1)
    if sr != 16000:
        n = round(len(x)*16000/sr)
        x = np.interp(np.arange(n)*sr/16000, np.arange(len(x)), x).astype(np.float32)
    return x

def run(endpoint):
    rec = make_rec(endpoint)
    s = rec.create_stream()
    x = load16("perf/diag_mic_speech.wav")
    # feed in 20ms chunks, then 100 chunks (2.0s) of trailing silence like _asr_loop
    chunk = 320
    results = []
    for i in range(0, len(x), chunk):
        s.accept_waveform(16000, x[i:i+chunk])
        while rec.is_ready(s): rec.decode_stream(s)
    for _ in range(100):
        s.accept_waveform(16000, np.zeros(chunk, dtype=np.float32))
        while rec.is_ready(s): rec.decode_stream(s)
    partial = rec.get_result(s)
    full = rec.get_result_all(s).text
    ep = rec.is_endpoint(s)
    print(f"endpoint_enabled={endpoint}: partial={partial!r} get_result_all={full!r} is_endpoint={ep}")
    rec.reset(s)
    s2 = rec.create_stream()
    print(f"   after reset, get_result_all(new_stream)={rec.get_result_all(s2).text!r}")

run(True)
run(False)
