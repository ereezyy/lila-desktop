import sys, wave, numpy as np
sys.path.insert(0, 'src')
from lisa_companion.audio_pipeline import StreamingASR

asr = StreamingASR(sample_rate=16000)
wav_path = 'models/sherpa/sherpa-onnx-streaming-zipformer-en-20M-2023-02-17/test_wavs/0.wav'
wav = wave.open(wav_path, 'rb')
sr = wav.getframerate()
print(f"wav sr={sr} ch={wav.getnchannels()} frames={wav.getnframes()}")
data = wav.readframes(wav.getnframes())
pcm = np.frombuffer(data, dtype=np.int16).astype(np.float32) / 32768.0
if wav.getnchannels() > 1:
    pcm = pcm.reshape(-1, wav.getnchannels()).mean(axis=1)
print(f"pcm len={len(pcm)} rms={float(np.sqrt(np.mean(pcm**2))):.5f}")
for i in range(0, len(pcm), 320):
    asr.accept_pcm(pcm[i:i+320])
print("PARTIAL:", repr(asr.get_partial()))
print("RESULT :", repr(asr.get_result()))
