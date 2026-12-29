import sounddevice as sd, numpy as np, wave, time

sr = 48000; device = 15; threshold = 0.01; chunk = 960

def rms(x):
    a = x[:, 0] if x.ndim > 1 else x
    return float(np.sqrt(np.mean(np.square(a))))

print("LISTENING for speech (say a sentence) ...", flush=True)
with sd.InputStream(device=device, samplerate=sr, channels=1, dtype='float32', blocksize=chunk) as stream:
    t0 = time.time()
    while time.time() - t0 < 45:
        data, _ = stream.read(chunk)
        if rms(data) >= threshold:
            break
    else:
        print("NO SPEECH DETECTED in 45s", flush=True)
        raise SystemExit

    print("SPEECH DETECTED — recording until silence ...", flush=True)
    frames = [data]
    silence = 0
    while True:
        data, _ = stream.read(chunk)
        frames.append(data)
        if rms(data) < threshold:
            silence += 1
        else:
            silence = 0
        if silence >= 100:  # ~2s trailing silence
            break
        if len(frames) * chunk >= sr * 30:  # 30s max
            break

audio = np.concatenate([f[:, 0] if f.ndim > 1 else f for f in frames])
print(f"CAPTURED {len(audio)/sr:.2f}s rms={rms(audio):.5f} peak={float(np.max(np.abs(audio))):.5f}", flush=True)
with wave.open('perf/diag_mic_speech.wav', 'wb') as w:
    w.setnchannels(1); w.setsampwidth(2); w.setframerate(sr)
    w.writeframes((np.clip(audio, -1, 1) * 32767).astype(np.int16).tobytes())
print("SAVED perf/diag_mic_speech.wav", flush=True)
