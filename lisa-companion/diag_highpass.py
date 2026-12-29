import wave, numpy as np, sys
sys.path.insert(0, 'src')
from lisa_companion.audio_pipeline import StreamingASR

wav = wave.open('perf/diag_mic_speech.wav', 'rb')
sr = wav.getframerate()
pcm = np.frombuffer(wav.readframes(wav.getnframes()), dtype=np.int16).astype(np.float32)/32768.0
n = max(1, round(len(pcm) * 16000 / sr))
pcm16 = np.interp(np.arange(n) * sr / 16000, np.arange(len(pcm)), pcm).astype(np.float32)

def highpass(x, alpha):
    y = np.empty_like(x)
    y[0] = x[0]
    for i in range(1, len(x)):
        y[i] = alpha * (y[i-1] + x[i] - x[i-1])
    return y

# baseline (no filter)
asr = StreamingASR(16000)
for i in range(0, len(pcm16), 320):
    asr.accept_pcm(pcm16[i:i+320])
print(f"no filter          : {repr(asr.get_result())}")

for alpha in [0.90, 0.95, 0.98, 0.99]:
    hp = highpass(pcm16, alpha)
    asr = StreamingASR(16000)
    for i in range(0, len(hp), 320):
        asr.accept_pcm(hp[i:i+320])
    print(f"highpass alpha={alpha}: {repr(asr.get_result())}")
