import wave, numpy as np, sys
sys.path.insert(0, 'src')
from lisa_companion.audio_pipeline import StreamingASR

wav = wave.open('perf/diag_mic_speech.wav', 'rb')
sr = wav.getframerate()
pcm48 = np.frombuffer(wav.readframes(wav.getnframes()), dtype=np.int16).astype(np.float32)/32768.0
n = max(1, round(len(pcm48) * 16000 / sr))
pcm16 = np.interp(np.arange(n) * sr / 16000, np.arange(len(pcm48)), pcm48).astype(np.float32)
print(f"raw16 rms={float(np.sqrt(np.mean(pcm16**2))):.5f} peak={float(np.max(np.abs(pcm16))):.5f}")

for gain in [1.0, 4.0, 8.0, 16.0, 32.0]:
    asr = StreamingASR(16000)
    pcm = np.clip(pcm16 * gain, -1, 1)
    for i in range(0, len(pcm), 320):
        asr.accept_pcm(pcm[i:i+320])
    print(f"gain {gain:5.1f}x  ->  {repr(asr.get_result())}")
