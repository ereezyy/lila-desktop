import wave, numpy as np
try:
    import matplotlib
    matplotlib.use('Agg')
    import matplotlib.pyplot as plt
except ImportError:
    print("NO_MATPLOTLIB"); raise SystemExit

wav = wave.open('perf/diag_mic_speech.wav', 'rb')
sr = wav.getframerate()
pcm = np.frombuffer(wav.readframes(wav.getnframes()), dtype=np.int16).astype(np.float32)/32768.0

plt.figure(figsize=(12, 4.5))
plt.specgram(pcm, Fs=sr, NFFT=1024, noverlap=512, cmap='magma')
plt.ylim(0, 8000)
plt.xlabel('Time (s)'); plt.ylabel('Freq (Hz)')
plt.title(f'Mic capture spectrogram  (rms={np.sqrt(np.mean(pcm**2)):.4f} peak={np.max(np.abs(pcm)):.3f})')
plt.tight_layout()
plt.savefig('perf/diag_spec.png', dpi=90)
print("SAVED perf/diag_spec.png")
