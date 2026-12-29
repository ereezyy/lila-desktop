import sounddevice as sd, numpy as np, wave, sys
sys.path.insert(0, 'src')
from lisa_companion.audio_pipeline import StreamingASR

# 1. list input devices
print("=== INPUT DEVICES ===")
for i, d in enumerate(sd.query_devices()):
    if d['max_input_channels'] > 0:
        print(f"  [{i}] {d['name']}  (default_sr={d['default_samplerate']})")

# 2. decode the captured speech wav (48k -> 16k -> ASR)
print("\n=== DECODE captured speech ===")
wav = wave.open('perf/diag_mic_speech.wav', 'rb')
sr = wav.getframerate()
pcm48 = np.frombuffer(wav.readframes(wav.getnframes()), dtype=np.int16).astype(np.float32)/32768.0
print(f"captured: sr={sr} len={len(pcm48)} rms={float(np.sqrt(np.mean(pcm48**2))):.5f}")
n = max(1, round(len(pcm48) * 16000 / sr))
pcm16 = np.interp(np.arange(n) * sr / 16000, np.arange(len(pcm48)), pcm48).astype(np.float32)
asr = StreamingASR(16000)
for i in range(0, len(pcm16), 320):
    asr.accept_pcm(pcm16[i:i+320])
print("ASR RESULT:", repr(asr.get_result()))
