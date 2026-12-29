import sys, wave, numpy as np
sys.path.insert(0, 'src')
from lisa_companion.audio_pipeline import StreamingASR, AECProcessor

aec = AECProcessor(sample_rate=16000)
asr = StreamingASR(sample_rate=16000)

wav = wave.open('models/sherpa/sherpa-onnx-streaming-zipformer-en-20M-2023-02-17/test_wavs/0.wav', 'rb')
pcm = np.frombuffer(wav.readframes(wav.getnframes()), dtype=np.int16).astype(np.float32)/32768.0

print(f"AEC enabled={aec.enabled} apm_loaded={aec._apm is not None}")
out_rms = []
for i in range(0, len(pcm), 320):
    chunk = pcm[i:i+320]
    out = aec.process_capture(chunk)
    out_rms.append(float(np.sqrt(np.mean(np.asarray(out, dtype='float32')**2))))
    asr.accept_pcm(out)
print(f"in rms={float(np.sqrt(np.mean(pcm**2))):.5f}  out rms(mean)={float(np.mean(out_rms)):.5f}")
print("RESULT:", repr(asr.get_result()))
