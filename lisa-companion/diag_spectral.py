import wave, numpy as np

wav = wave.open('perf/diag_mic_speech.wav', 'rb')
sr = wav.getframerate()
pcm = np.frombuffer(wav.readframes(wav.getnframes()), dtype=np.int16).astype(np.float32)/32768.0
print(f"sr={sr} len={len(pcm)/sr:.2f}s")

print("\nper-second RMS / zero-crossing-rate:")
for i in range(0, len(pcm), sr):
    seg = pcm[i:i+sr]
    if len(seg) > sr*0.5:
        r = float(np.sqrt(np.mean(seg**2)))
        z = float(np.mean(np.abs(np.diff(np.sign(seg))))/2)
        print(f"  t={i//sr:2d}s  rms={r:.4f}  zcr={z:.3f}")

# loudest 1s segment spectral energy
loudest_i = max(range(0, len(pcm)-sr, sr), key=lambda i: float(np.sqrt(np.mean(pcm[i:i+sr]**2))))
seg = pcm[loudest_i:loudest_i+sr]
spec = np.abs(np.fft.rfft(seg))**2
freqs = np.fft.rfftfreq(len(seg), 1/sr)
def band(f1, f2):
    m = (freqs >= f1) & (freqs < f2)
    return float(np.sum(spec[m]))
tot = band(0, 8000)
print(f"\nloudest segment t={loudest_i//sr}s spectral energy:")
print(f"  0-300Hz (rumble):     {band(0,300)/tot*100:5.1f}%")
print(f"  300-3400Hz (speech):  {band(300,3400)/tot*100:5.1f}%")
print(f"  3400-8000Hz (hiss):   {band(3400,8000)/tot*100:5.1f}%")
