"""Test loading the larger zipformer-en-2023-06-26 (BPE) model."""
import sys, sherpa_onnx
D = "models/sherpa/sherpa-onnx-streaming-zipformer-en-2023-06-26"

try:
    rec = sherpa_onnx.OnlineRecognizer.from_transducer(
        tokens=f"{D}/tokens.txt",
        encoder=f"{D}/encoder-epoch-99-avg-1-chunk-16-left-128.onnx",
        decoder=f"{D}/decoder-epoch-99-avg-1-chunk-16-left-128.onnx",
        joiner=f"{D}/joiner-epoch-99-avg-1-chunk-16-left-128.onnx",
        num_threads=2,
        sample_rate=16000,
        feature_dim=80,
        decoding_method="greedy_search",
        enable_endpoint_detection=True,
        model_type="zipformer2",
        modeling_unit="bpe",
        bpe_vocab=f"{D}/bpe.model",
    )
    print("LOADED OK (zipformer + bpe + bpe_vocab)")
    s = rec.create_stream()
    print("stream created")
except Exception as e:
    print(f"FAIL: {type(e).__name__}: {e}")
