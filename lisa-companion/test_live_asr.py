#!/usr/bin/env python3
"""Test live microphone streaming ASR with device 1 (Logi C270 @ 44.1kHz) and gain=50.
Run with: LISA_PTT=0 LISA_NO_AEC=1 python test_live_asr.py
"""
import os
os.environ["LISA_PTT"] = "0"
os.environ["LISA_NO_AEC"] = "1"
os.environ["OLLAMA_HOST"] = "http://127.0.0.1:11434"

import sys
sys.path.insert(0, r"D:/hermes-work/lisa-companion/src")
sys.path.insert(0, r"D:/hermes-work/lisa-companion")

from lisa_companion.conversation_runtime import ConversationRuntime
import time
import threading

def main():
    print("=" * 60)
    print("LIVE MICROPHONE STREAMING ASR TEST")
    print("Device: 1 (Logi C270 @ 44.1kHz), Gain: 50x")
    print("LISA_PTT=0, LISA_NO_AEC=1")
    print("=" * 60)
    
    rt = ConversationRuntime()
    print(f"Runtime initialized: MIC_DEVICE={rt.pipeline.wasapi.mic_device}, mic_gain={rt.pipeline.wasapi.mic_gain}")
    print(f"ASR model loaded: {rt.pipeline.wasapi.asr._rec is not None}")
    
    # Track ASR events
    partial_texts = []
    final_texts = []
    
    def on_partial(text):
        if text and text != partial_texts[-1] if partial_texts else True:
            partial_texts.append(text)
            print(f"[PARTIAL] {text}")
    
    def on_final(text):
        if text:
            final_texts.append(text)
            print(f"[FINAL]   {text}")
    
    # Override callbacks
    rt.pipeline.wasapi.asr.set_callbacks(on_partial=on_partial, on_final=on_final)
    
    rt.start_capture()
    print("\n*** LISTENING - Speak into the microphone ***")
    print("*** Press Ctrl+C to stop ***\n")
    
    try:
        while True:
            time.sleep(0.5)
            # Print status periodically
            if len(partial_texts) > 0 or len(final_texts) > 0:
                pass  # Events are printed in callbacks
    except KeyboardInterrupt:
        print("\n\nStopping...")
    finally:
        rt.stop()
        print(f"\n=== SUMMARY ===")
        print(f"Partials captured: {len(partial_texts)}")
        print(f"Finals captured:   {len(final_texts)}")
        for i, t in enumerate(final_texts):
            print(f"  {i+1}. {t}")

if __name__ == "__main__":
    main()
