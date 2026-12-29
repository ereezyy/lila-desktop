#!/usr/bin/env python3
"""Test Sherpa-ONNX streaming ASR with a known audio file to verify transcription, endpoint detection, and silence handling."""
import os
os.environ["LISA_PTT"] = "0"
os.environ["LISA_NO_AEC"] = "1"
os.environ["OLLAMA_HOST"] = "http://127.0.0.1:11434"

import sys
sys.path.insert(0, r"D:/hermes-work/lisa-companion/src")
sys.path.insert(0, r"D:/hermes-work/lisa-companion")

import numpy as np
import soundfile as sf
from lisa_companion.audio_pipeline import StreamingASR, DuplexBus

def test_asr_with_audio_file():
    print("=" * 60)
    print("STREAMING ASR TEST WITH AUDIO FILE")
    print("=" * 60)
    
    # Check for test wavs in model directory
    test_wav_dir = "models/sherpa/sherpa-onnx-streaming-zipformer-en-20M-2023-02-17/test_wavs"
    import os
    if os.path.exists(test_wav_dir):
        wav_files = [f for f in os.listdir(test_wav_dir) if f.endswith('.wav')]
        print(f"Found test wavs: {wav_files}")
        if wav_files:
            test_file = os.path.join(test_wav_dir, wav_files[0])
            print(f"Using: {test_file}")
        else:
            print("No test wavs found, creating synthetic speech...")
            test_file = None
    else:
        test_file = None
    
    bus = DuplexBus()
    asr = StreamingASR(sample_rate=16000, bus=bus)
    
    if asr._rec is None:
        print("ERROR: ASR model failed to load")
        return False
    
    print("ASR model loaded successfully")
    
    if test_file:
        # Load and resample to 16kHz if needed
        audio, sr = sf.read(test_file)
        print(f"Loaded audio: {len(audio)} samples at {sr}Hz")
        
        if sr != 16000:
            # Resample
            from scipy import signal
            audio = signal.resample(audio, int(len(audio) * 16000 / sr))
            print(f"Resampled to 16kHz: {len(audio)} samples")
        
        if audio.ndim > 1:
            audio = audio[:, 0]  # Take first channel
        
        audio = audio.astype(np.float32)
        
        # Feed in chunks to simulate streaming
        chunk_size = 320  # 20ms at 16kHz
        partials = []
        finals = []
        
        def on_partial(text):
            if text and (not partials or text != partials[-1]):
                partials.append(text)
                print(f"[PARTIAL] {text}")
        
        def on_final(text):
            if text:
                finals.append(text)
                print(f"[FINAL]   {text}")
        
        asr.set_callbacks(on_partial=on_partial, on_final=on_final)
        
        print("\n--- Streaming audio to ASR ---")
        for i in range(0, len(audio), chunk_size):
            chunk = audio[i:i+chunk_size]
            if len(chunk) < chunk_size:
                chunk = np.pad(chunk, (0, chunk_size - len(chunk)))
            asr.accept_pcm(chunk)
            
            # Check for partial
            partial = asr.get_partial()
            if partial:
                on_partial(partial)
            
            # Check for endpoint
            if asr.is_endpoint():
                final = asr.get_result()
                if final:
                    on_final(final)
                asr.reset()
        
        # Flush any remaining
        final = asr.get_result()
        if final:
            on_final(final)
        
        print(f"\n--- Summary ---")
        print(f"Partials: {len(partials)}")
        print(f"Finals: {len(finals)}")
        for i, t in enumerate(finals):
            print(f"  {i+1}. {t}")
        
        return len(finals) > 0
    else:
        print("No test audio file available")
        return False

def test_silence_handling():
    """Test ASR behavior with silence (should not produce false positives)"""
    print("\n" + "=" * 60)
    print("SILENCE HANDLING TEST")
    print("=" * 60)
    
    bus = DuplexBus()
    asr = StreamingASR(sample_rate=16000, bus=bus)
    
    if asr._rec is None:
        print("ERROR: ASR model failed to load")
        return False
    
    # Feed silence
    silence = np.zeros(16000, dtype=np.float32)  # 1 second of silence
    chunk_size = 320
    
    partials = []
    finals = []
    
    def on_partial(text):
        if text:
            partials.append(text)
    
    def on_final(text):
        if text:
            finals.append(text)
    
    asr.set_callbacks(on_partial=on_partial, on_final=on_final)
    
    print("Feeding 1 second of silence...")
    for i in range(0, len(silence), chunk_size):
        chunk = silence[i:i+chunk_size]
        asr.accept_pcm(chunk)
        if asr.is_endpoint():
            final = asr.get_result()
            if final:
                on_final(final)
            asr.reset()
    
    print(f"Partials during silence: {len(partials)}")
    print(f"Finals during silence: {len(finals)}")
    
    if len(finals) == 0 and len(partials) == 0:
        print("PASS: No false positives on silence")
        return True
    else:
        print("FAIL: False positives detected on silence")
        return False

def test_repeated_utterances():
    """Test ASR with repeated similar utterances"""
    print("\n" + "=" * 60)
    print("REPEATED UTTERANCES TEST")
    print("=" * 60)
    
    # Create synthetic "hello" like audio (simple tone pattern)
    # This is a basic test - real test would use actual recordings
    bus = DuplexBus()
    asr = StreamingASR(sample_rate=16000, bus=bus)
    
    if asr._rec is None:
        print("ERROR: ASR model failed to load")
        return False
    
    # Generate a simple test pattern (not real speech, but tests the pipeline)
    duration = 2.0  # 2 seconds
    t = np.arange(int(16000 * duration)) / 16000
    # Simple modulated tone to simulate speech-like energy
    audio = 0.1 * np.sin(2 * np.pi * 200 * t) * (0.5 + 0.5 * np.sin(2 * np.pi * 3 * t))
    audio = audio.astype(np.float32)
    
    chunk_size = 320
    partials = []
    finals = []
    
    def on_partial(text):
        if text and (not partials or text != partials[-1]):
            partials.append(text)
            print(f"[PARTIAL] {text}")
    
    def on_final(text):
        if text:
            finals.append(text)
            print(f"[FINAL]   {text}")
    
    asr.set_callbacks(on_partial=on_partial, on_final=on_final)
    
    print("Feeding synthetic speech-like audio (2 seconds)...")
    for i in range(0, len(audio), chunk_size):
        chunk = audio[i:i+chunk_size]
        if len(chunk) < chunk_size:
            chunk = np.pad(chunk, (0, chunk_size - len(chunk)))
        asr.accept_pcm(chunk)
        if asr.is_endpoint():
            final = asr.get_result()
            if final:
                on_final(final)
            asr.reset()
    
    # Test reset and new utterance
    print("\n--- Testing reset and new utterance ---")
    asr.reset()
    
    # Feed again
    for i in range(0, len(audio), chunk_size):
        chunk = audio[i:i+chunk_size]
        if len(chunk) < chunk_size:
            chunk = np.pad(chunk, (0, chunk_size - len(chunk)))
        asr.accept_pcm(chunk)
        if asr.is_endpoint():
            final = asr.get_result()
            if final:
                on_final(final)
            asr.reset()
    
    print(f"\nTotal partials: {len(partials)}")
    print(f"Total finals: {len(finals)}")
    
    return True  # Pipeline test passes if no errors

if __name__ == "__main__":
    results = []
    results.append(("Audio file transcription", test_asr_with_audio_file()))
    results.append(("Silence handling", test_silence_handling()))
    results.append(("Repeated utterances", test_repeated_utterances()))
    
    print("\n" + "=" * 60)
    print("TEST SUMMARY")
    print("=" * 60)
    for name, result in results:
        status = "PASS" if result else "FAIL"
        print(f"  {name}: {status}")
