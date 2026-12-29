import wave, numpy as np, sys
sys.path.insert(0, 'src')
from lisa_companion.audio_pipeline import StreamingASR, AECProcessor

wav = wave.open('models/sherpa/sherpa-onnx-streaming-zipformer-en-20M-2023-02-17/test_wavs/0.wav', 'rb')
pcm16 = np.frombuffer(wav.readframes(wav.getnframes()), dtype=np.int16).astype(np.float32)/32768.0
print(f"clean16 rms={float(np.sqrt(np.mean(pcm16**2))):.5f} len={len(pcm16)}")

# upsample 16k -> 48k (simulate device capture)
n48 = round(len(pcm16) * 48000 / 16000)
pcm48 = np.interp(np.arange(n48) * 16000 / 48000, np.arange(len(pcm16)), pcm16).astype(np.float32)

# downsample 48k -> 16k using EXACT live resample code
device_sr = 48000; target_sr = 16000
n = max(1, round(len(pcm48) * target_sr / device_sr))
pcm_rs = np.interp(np.arange(n) * device_sr / target_sr, np.arange(len(pcm48)), pcm48).astype(np.float32)
print(f"resampled rms={float(np.sqrt(np.mean(pcm_rs**2))):.5f} len={len(pcm_rs)}")

# test 1: resample only -> ASR
asr1 = StreamingASR(16000)
for i in range(0, len(pcm_rs), 320):
    asr1.accept_pcm(pcm_rs[i:i+320])
print("RESAMPLE-ONLY  :", repr(asr1.get_result()))

# test 2: resample + AEC -> ASR
aec = AECProcessor(16000)
print(f"AEC enabled={aec.enabled} apm_loaded={aec._apm is not None}")
asr2 = StreamingASR(16000)
for i in range(0, len(pcm_rs), 320):
    out = aec.process_capture(pcm_rs[i:i+320])
    asr2.accept_pcm(out)
print("RESAMPLE+AEC   :", repr(asr2.get_result()))
