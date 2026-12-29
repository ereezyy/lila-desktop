"""Verify AEC passes through clean capture when far-end is stale (no playback)."""
import sys, time, numpy as np
sys.path.insert(0, "src")
from lisa_companion.audio_pipeline import AECProcessor

aec = AECProcessor(sample_rate=16000, filter_ms=256)

# Simulate a greeting: feed far-end + adapt the filter to a fake echo.
farend = (np.random.randn(16000) * 0.1).astype('float32')
aec.feed_farend(farend)
echo = farend * 0.3  # fake echo path (linear, gain 0.3)
for i in range(0, 16000, 320):
    aec.process_capture(echo[i:i+320])

# Now > 0.4s of silence (no playback), then Eddy's voice arrives.
time.sleep(0.5)
voice = (np.random.randn(320) * 0.1).astype('float32')
out = aec.process_capture(voice)

corr = float(np.corrcoef(voice, out)[0, 1])
print(f"corr(voice, out) = {corr:.4f}  (want ~1.0 = pass-through)")
print(f"rms in={float(np.sqrt(np.mean(voice**2))):.4f} out={float(np.sqrt(np.mean(out**2))):.4f}")
print("PASS" if corr > 0.99 else "FAIL")
