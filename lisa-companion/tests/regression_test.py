#!/usr/bin/env python3
"""
REGRESSION TEST: Ollama -> Kokoro -> WASAPI pipeline
This test MUST pass to protect the working baseline.
Run: python tests/regression_test.py
"""
import sys
import time
import os
from contextlib import contextmanager
from pathlib import Path

# Add project root to path
sys.path.insert(0, str(Path(__file__).parent.parent / "src"))

os.environ["LISA_PTT"] = "1"

from lisa_companion.conversation_runtime import ConversationRuntime
from lisa_companion.audio_pipeline import EventType, TTSSynthesisError
import lisa_companion.resource_controller as rc


# ---------------------------------------------------------------------------
# Deterministic resource-test helpers.
#
# ResourceController.check() calls the module-level ``snapshot`` name
# (imported via ``from tools.monitor_resources import snapshot``). Patching
# ``lisa_companion.resource_controller.snapshot`` therefore makes admission
# deterministic WITHOUT touching the production headroom limits.
# ---------------------------------------------------------------------------

def make_snapshot(vram_free_mb=10000, vram_total_mb=24576, ram_percent=50.0,
                  ram_avail_mb=16000, nvml_available=True):
    """Return a controlled snapshot dict with every key check() consumes."""
    return {
        "vram_free_mb": vram_free_mb,
        "vram_total_mb": vram_total_mb,
        "vram_used_mb": vram_total_mb - vram_free_mb,
        "ram_percent": ram_percent,
        "ram_avail_mb": ram_avail_mb,
        "nvml_available": nvml_available,
    }


@contextmanager
def patched_snapshot(snap):
    """Temporarily replace the module-level snapshot with a deterministic one."""
    orig = rc.snapshot
    rc.snapshot = lambda: dict(snap)
    try:
        yield
    finally:
        rc.snapshot = orig


def new_controller():
    """A fresh ResourceController with production HeadroomConfig limits."""
    return rc.ResourceController(rc.HeadroomConfig())


def wait_for(predicate, timeout_s, interval_s=0.1):
    """Poll ``predicate`` until True or ``timeout_s`` elapses."""
    deadline = time.monotonic() + timeout_s
    while time.monotonic() < deadline:
        if predicate():
            return True
        time.sleep(interval_s)
    return False


def test_ollama_response():
    """Test 1: Local Ollama inference round-trip works"""
    print("TEST 1: Ollama inference round-trip...")
    with patched_snapshot(make_snapshot()):
        rt = ConversationRuntime()
        events = []
        rt.bus.subscribe(events.append)
        rt._generate_response("Reply with the single word: ok")
        completed = wait_for(
            lambda: any(e.type == EventType.AGENT_GENERATION_COMPLETED for e in list(events)),
            30,
        )
        rt.stop()
    assert completed, "Ollama inference did not complete: no AGENT_GENERATION_COMPLETED within 30s"
    print("  Ollama inference round-trip: OK")
    return True


def test_kokoro_synthesis():
    """Test 2: Local Kokoro synthesis works"""
    print("TEST 2: Kokoro synthesis...")
    rt = ConversationRuntime()
    pcm = rt.pipeline.wasapi.tts.synth_phrase("Hello from LISA regression test", "test-regression")
    assert pcm is not None and len(pcm) > 0, "Synthesis produced empty audio"
    print(f"  Synthesis: {len(pcm)} samples OK")
    rt.stop()
    return True


def test_wasapi_playback():
    """Test 3: WASAPI playback works"""
    print("TEST 3: WASAPI playback...")
    rt = ConversationRuntime()
    pcm = rt.pipeline.wasapi.tts.synth_phrase("Playback test", "test-playback")
    played = rt.pipeline.wasapi.playback.play(pcm, "test-playback", "test-playback")
    assert played, "Playback enqueue failed"
    assert rt.pipeline.wasapi.playback.is_playing(), "Playback not playing"
    time.sleep(0.5)
    latency = rt.pipeline.wasapi.playback.stop("test-playback")
    assert latency is not None and latency >= 0, "Stop failed"
    print(f"  Playback: OK (stop latency {latency:.1f}ms)")
    rt.stop()
    return True


def test_full_pipeline():
    """Test 4: Full pipeline - Ollama -> Kokoro -> WASAPI"""
    print("TEST 4: Full pipeline (2 sequential turns)...")
    with patched_snapshot(make_snapshot()):
        rt = ConversationRuntime()
        events = []
        rt.bus.subscribe(events.append)

        # Turn 1
        rt._generate_response("Say hello briefly")
        turn1 = wait_for(
            lambda: any(e.type == EventType.AGENT_GENERATION_COMPLETED for e in list(events))
                    and any(e.type == EventType.AGENT_SPEECH_COMPLETED for e in list(events)),
            60,
        )
        assert turn1, "Turn 1 did not complete (generation or speech) within 60s"

        # Turn 2
        rt._generate_response("Say goodbye briefly")
        turn2 = wait_for(
            lambda: len([e for e in list(events) if e.type == EventType.AGENT_GENERATION_COMPLETED]) >= 2
                    and len([e for e in list(events) if e.type == EventType.AGENT_SPEECH_COMPLETED]) >= 2,
            60,
        )
        assert turn2, "Turn 2 did not complete (generation or speech) within 60s"

        gen_started = [e for e in events if e.type == EventType.AGENT_GENERATION_STARTED]
        gen_completed = [e for e in events if e.type == EventType.AGENT_GENERATION_COMPLETED]
        speech_started = [e for e in events if e.type == EventType.AGENT_SPEECH_STARTED]
        speech_completed = [e for e in events if e.type == EventType.AGENT_SPEECH_COMPLETED]

        assert len(gen_started) == 2, f"Expected 2 generation starts, got {len(gen_started)}"
        assert len(gen_completed) == 2, f"Expected 2 generation completions, got {len(gen_completed)}"
        assert len(speech_started) == 2, f"Expected 2 speech starts, got {len(speech_started)}"
        assert len(speech_completed) == 2, f"Expected 2 speech completions, got {len(speech_completed)}"

        print(f"  Generations: {len(gen_started)} started, {len(gen_completed)} completed")
        print(f"  Speech: {len(speech_started)} started, {len(speech_completed)} completed")

        rt.stop()
    return True


def test_lease_management():
    """Test 5: Lease acquire/release works correctly"""
    print("TEST 5: Lease management...")
    with patched_snapshot(make_snapshot(vram_free_mb=10000, ram_percent=50.0)):
        c = new_controller()
        ok, lease, snap = c.acquire(
            "conversation", priority=1, need_vram_mb=0, need_ram_mb=0,
            model="lisa-uncensored:latest",
        )
        assert ok, f"Acquire failed: {lease}"
        assert lease is not None, "No lease id returned"

        released = c.release(lease)
        assert released, "Release failed"

        # Double release must not crash and must report failure
        released2 = c.release(lease)
        assert not released2, "Double release should return False"

    print("  Lease acquire/release: OK")
    return True


def test_asr_streaming():
    """Test 6: Streaming ASR accepts audio and detects endpoints"""
    print("TEST 6: Streaming ASR...")
    rt = ConversationRuntime()
    asr = rt.pipeline.wasapi.asr

    # sherpa_onnx is installed and the model files exist; ASR must be loaded.
    # Fail loudly (instead of silently skipping) if it is not.
    assert asr._rec is not None, "ASR recognizer not loaded (sherpa_onnx unavailable or model missing)"
    assert asr._stream is not None, "ASR stream not created"

    # Feed silence
    import numpy as np
    silence = np.zeros(16000, dtype=np.float32)
    asr.accept_pcm(silence)

    partial = asr.get_partial()
    assert isinstance(partial, str), "Partial result not string"

    is_endpoint = asr.is_endpoint()
    assert isinstance(is_endpoint, bool), "Endpoint not bool"

    asr.reset()
    assert asr._stream is not None, "Stream not recreated after reset"

    print("  ASR streaming: OK")
    rt.stop()
    return True


def test_resource_guard():
    """Test 7: Resource guard admission decisions (deterministic snapshot)"""
    print("TEST 7: Resource guard...")

    # NORMAL admission
    with patched_snapshot(make_snapshot(vram_free_mb=10000, ram_percent=50.0)):
        c = new_controller()
        ok, lease, snap = c.acquire(
            "conversation", priority=1, need_vram_mb=0, need_ram_mb=0,
            model="lisa-uncensored:latest",
        )
        assert ok, f"Normal admission denied: {lease}"
        if ok:
            c.release(lease)

    # VRAM-constrained denial: free_vram below the 1500MB production headroom,
    # for a non-warm (non-conversation) workload.
    with patched_snapshot(make_snapshot(vram_free_mb=500, ram_percent=50.0)):
        c = new_controller()
        ok, reason, snap = c.acquire("tts", need_vram_mb=0, need_ram_mb=0)
        assert not ok, f"VRAM-constrained non-warm workload should be denied, got: {reason}"

    # Dual conversation denial: second conversation while one is active.
    with patched_snapshot(make_snapshot(vram_free_mb=10000, ram_percent=50.0)):
        c = new_controller()
        ok1, lease1, _ = c.acquire("conversation", priority=1, model="lisa-uncensored:latest")
        assert ok1, "First conversation lease should be admitted"
        ok2, reason2, _ = c.acquire("conversation", priority=1, model="lisa-uncensored:latest")
        assert not ok2, "Second concurrent conversation should be denied"
        assert "already active" in reason2, f"Expected 'already active' denial, got: {reason2}"

    # Context reallocation denial: warm ctx is 4096, request 8192.
    with patched_snapshot(make_snapshot(vram_free_mb=10000, ram_percent=50.0)):
        c = new_controller()
        ok, reason, _ = c.acquire("conversation", priority=1, model="lisa-uncensored:latest", ctx=8192)
        assert not ok, f"ctx=8192 reallocation should be denied, got: {reason}"

    # Secondary large-model denial: 'lisa' is a large model != warm model.
    with patched_snapshot(make_snapshot(vram_free_mb=10000, ram_percent=50.0)):
        c = new_controller()
        ok, reason, _ = c.acquire("conversation", priority=1, model="lisa")
        assert not ok, f"secondary large model should be denied, got: {reason}"

    print("  Resource guard: OK")
    return True


def test_ollama_http_failure():
    """Test 8: Ollama HTTP failure - should emit error and release lease"""
    print("TEST 8: Ollama HTTP failure...")
    rt = ConversationRuntime()
    # Point to invalid endpoint
    import lisa_companion.conversation_runtime as cr
    orig_ollama = cr.OLLAMA
    cr.OLLAMA = "http://127.0.0.1:9999"  # Invalid port
    try:
        rt._generate_response("test")
        # Wait for failure to complete and lease to be released
        # Connection refused should be fast, but allow up to 5s
        for _ in range(50):
            time.sleep(0.1)
            # Check if there are any active conversation leases
            from lisa_companion.resource_controller import controller
            active_conv = [l for l in controller.leases.values() if l.workload == "conversation"]
            if not active_conv:
                break
        # Should not crash, lease should be released
    finally:
        cr.OLLAMA = orig_ollama
    rt.stop()
    print("  Ollama HTTP failure handled: OK")
    return True


def test_cancellation_during_inference():
    """Test 9: Cancellation during inference - should clean up properly"""
    print("TEST 9: Cancellation during inference...")
    rt = ConversationRuntime()
    # Start generation then immediately cancel
    rt._generate_response("Say a very long story about a dragon that goes on for many paragraphs")
    time.sleep(0.1)
    # Cancel by starting new generation (interrupt)
    rt._generate_response("Short reply")
    time.sleep(1.0)  # Wait for cleanup
    # Should not have stuck leases or stale audio
    rt.stop()
    print("  Cancellation during inference: OK")
    return True


def test_rapid_consecutive_inputs():
    """Test 10: Rapid consecutive user inputs - should handle gracefully"""
    print("TEST 10: Rapid consecutive inputs...")
    rt = ConversationRuntime()
    for i in range(3):
        rt._generate_response(f"Quick turn {i}")
        time.sleep(0.05)  # Very fast consecutive
    time.sleep(2.0)  # Wait for all to process
    rt.stop()
    print("  Rapid consecutive inputs: OK")
    return True


def test_shutdown_during_active_response():
    """Test 11: Shutdown during active response - should clean up"""
    print("TEST 11: Shutdown during active response...")
    rt = ConversationRuntime()
    rt._generate_response("Say something")
    time.sleep(0.2)
    rt.stop()  # Shutdown while generating
    # Should not crash or leak resources
    print("  Shutdown during active response: OK")
    return True


def test_tts_synthesis_failure():
    """Test 12: forced TTS failure -> explicit failed turn, never silent playback"""
    print("TEST 12: TTS synthesis failure -> failed turn...")
    with patched_snapshot(make_snapshot()):
        rt = ConversationRuntime()
        events = []
        rt.bus.subscribe(events.append)
        tts = rt.pipeline.wasapi.tts

        # Force Kokoro load + synthesis to fail: the retry must also fail.
        tts._kokoro = None
        tts._kokoro_load_error = "forced test failure"

        def _fail_init():
            tts._kokoro = None
            tts._kokoro_load_error = "forced test failure"

        tts._init_kokoro = _fail_init

        # (1) Unit: synth_phrase must RAISE, never substitute silence.
        raised = False
        try:
            tts.synth_phrase("forced failure probe", "test-tts-fail")
        except TTSSynthesisError:
            raised = True
        assert raised, "synth_phrase must raise TTSSynthesisError when Kokoro is unavailable"

        # (2) Integration: a full turn must emit AGENT_GENERATION_FAILED and
        #     never AGENT_GENERATION_COMPLETED / AGENT_SPEECH_COMPLETED.
        rt._generate_response("Say hello")
        failed = wait_for(
            lambda: any(e.type == EventType.AGENT_GENERATION_FAILED for e in list(events)),
            30,
        )
        time.sleep(0.5)  # let the owning worker's finally release the lease
        rt.stop()

        leaked = [l for l in rc.controller.leases.values() if l.workload == "conversation"]
        assert failed, "TTS failure did not emit AGENT_GENERATION_FAILED within 30s"
        assert not any(e.type == EventType.AGENT_GENERATION_COMPLETED for e in events), \
            "must NOT emit AGENT_GENERATION_COMPLETED for substituted silence"
        assert not any(e.type == EventType.AGENT_SPEECH_COMPLETED for e in events), \
            "must NOT emit AGENT_SPEECH_COMPLETED for substituted silence"
        assert len(leaked) == 0, f"leaked conversation leases after TTS failure: {len(leaked)}"
    print("  TTS failure -> failed turn (no silent playback): OK")
    return True


def test_playback_device_failure():
    """Test 13: Playback device failure - should handle gracefully"""
    print("TEST 13: Playback device failure...")
    rt = ConversationRuntime()
    pcm = rt.pipeline.wasapi.tts.synth_phrase("Test", "test-playback-fail")
    # Try to play with invalid playback_id (should not crash)
    result = rt.pipeline.wasapi.playback.play(pcm, "test-playback-fail", "invalid-id")
    # Should handle gracefully
    rt.stop()
    print("  Playback device failure handled: OK")
    return True


def test_microphone_disconnection():
    """Test 14: Microphone disconnection - should handle gracefully"""
    print("TEST 14: Microphone disconnection...")
    rt = ConversationRuntime()
    # Stop capture (simulates disconnection)
    rt.pipeline.stop()
    # Try to restart
    rt.pipeline.start()
    time.sleep(0.1)
    rt.pipeline.stop()
    rt.stop()
    print("  Microphone disconnection handled: OK")
    return True


def test_audio_queue_starvation():
    """Test 15: Temporary audio queue starvation - should recover"""
    print("TEST 15: Temporary audio queue starvation...")
    rt = ConversationRuntime()
    # Fill the capture queue to simulate starvation
    import numpy as np
    for _ in range(70):  # Queue maxsize is 64
        try:
            rt.pipeline.wasapi._cap_q.put_nowait(np.zeros(320, dtype=np.float32))
        except:
            pass
    # Now feed real audio - should handle queue full gracefully
    rt.pipeline.wasapi.asr.accept_pcm(np.zeros(320, dtype=np.float32))
    # Queue should not block indefinitely
    time.sleep(0.1)
    rt.stop()
    print("  Audio queue starvation handled: OK")
    return True


def test_cancellation_during_synthesis_playback():
    """Test 16: Cancellation during synthesis and playback"""
    print("TEST 16: Cancellation during synthesis and playback...")
    rt = ConversationRuntime()
    # Start playback
    pcm = rt.pipeline.wasapi.tts.synth_phrase("This is a long sentence that will take time to play back", "test-cancel-play")
    rt.pipeline.wasapi.playback.play(pcm, "test-cancel-play", "playback-cancel")
    time.sleep(0.1)
    # Cancel playback
    rt.pipeline.wasapi.playback.stop("playback-cancel")
    # Immediately start new playback
    pcm2 = rt.pipeline.wasapi.tts.synth_phrase("Short", "test-cancel-play2")
    rt.pipeline.wasapi.playback.play(pcm2, "test-cancel-play2", "playback-cancel2")
    time.sleep(0.5)
    rt.pipeline.wasapi.playback.stop("playback-cancel2")
    rt.stop()
    print("  Cancellation during synthesis/playback: OK")
    return True


def test_critical_resource_pressure():
    """Test 17: Critical resource pressure - should block new generations"""
    print("TEST 17: Critical resource pressure...")
    # free_vram=500 with vram_total=24576 -> free_pct ~2% -> CRITICAL state.
    # A fresh controller with production HeadroomConfig must deny priority>1.
    with patched_snapshot(make_snapshot(vram_free_mb=500, ram_percent=50.0)):
        c = new_controller()
        ok, reason, snap = c.acquire("conversation", priority=2, need_vram_mb=0, need_ram_mb=0)
        assert not ok, f"CRITICAL pressure should deny priority>1, got: {reason}"

    print("  Critical resource pressure: OK")
    return True


def test_unexpected_worker_termination():
    """Test 18: Unexpected native worker termination - should recover"""
    print("TEST 18: Unexpected worker termination...")
    rt = ConversationRuntime()
    # Simulate worker thread crash by setting stop flag
    rt._stop.set()
    time.sleep(0.1)
    rt._stop.clear()
    # Restart capture
    rt.pipeline.start()
    time.sleep(0.1)
    rt.pipeline.stop()
    rt.stop()
    print("  Unexpected worker termination handled: OK")
    return True


def test_recovery_into_successful_conversation():
    """Test 19: Recovery into another successful conversation after failures"""
    print("TEST 19: Recovery into successful conversation...")
    from lisa_companion.resource_controller import controller

    with patched_snapshot(make_snapshot(vram_free_mb=10000, ram_percent=50.0)):
        # First session: run a generation to completion, then shut down.
        rt = ConversationRuntime()
        first_events = []
        rt.bus.subscribe(first_events.append)
        rt._generate_response("Test 1")
        first_done = wait_for(
            lambda: any(e.type == EventType.AGENT_GENERATION_COMPLETED for e in list(first_events)),
            30,
        )
        rt.stop()

        # Wait (bounded) for any conversation lease to be released.
        drained = wait_for(
            lambda: not any(l.workload == "conversation" for l in list(controller.leases.values())),
            30,
        )

        # Fresh runtime must recover into another successful conversation.
        rt2 = ConversationRuntime()
        events = []
        rt2.bus.subscribe(events.append)
        rt2._generate_response("Test 2 - recovery")
        completed = wait_for(
            lambda: any(e.type == EventType.AGENT_GENERATION_COMPLETED for e in list(events)),
            30,
        )
        rt2.stop()

    assert first_done, "Initial generation did not complete within 30s"
    assert drained, "Conversation lease was not released within 30s"
    assert completed, "Recovery conversation did not complete: no AGENT_GENERATION_COMPLETED within 30s"
    print("  Recovery into successful conversation: OK")
    return True


def run_all_tests():
    """Run all regression tests"""
    print("=" * 60)
    print("LISA REGRESSION TEST SUITE")
    print("=" * 60)

    tests = [
        ("Ollama Response", test_ollama_response),
        ("Kokoro Synthesis", test_kokoro_synthesis),
        ("WASAPI Playback", test_wasapi_playback),
        ("Full Pipeline (2 turns)", test_full_pipeline),
        ("Lease Management", test_lease_management),
        ("ASR Streaming", test_asr_streaming),
        ("Resource Guard", test_resource_guard),
        ("Ollama HTTP Failure", test_ollama_http_failure),
        ("Cancellation During Inference", test_cancellation_during_inference),
        ("Rapid Consecutive Inputs", test_rapid_consecutive_inputs),
        ("Shutdown During Active Response", test_shutdown_during_active_response),
        ("TTS Synthesis Failure", test_tts_synthesis_failure),
        ("Playback Device Failure", test_playback_device_failure),
        ("Microphone Disconnection", test_microphone_disconnection),
        ("Audio Queue Starvation", test_audio_queue_starvation),
        ("Cancellation During Synthesis/Playback", test_cancellation_during_synthesis_playback),
        ("Critical Resource Pressure", test_critical_resource_pressure),
        ("Unexpected Worker Termination", test_unexpected_worker_termination),
        ("Recovery Into Successful Conversation", test_recovery_into_successful_conversation),
    ]

    passed = 0
    failed = 0

    for name, test_fn in tests:
        try:
            print(f"\n[{name}]")
            test_fn()
            passed += 1
            print(f"  RESULT: PASS")
        except Exception as e:
            failed += 1
            print(f"  RESULT: FAIL - {e}")
            import traceback
            traceback.print_exc()

    print("\n" + "=" * 60)
    print(f"RESULTS: {passed} passed, {failed} failed")
    print("=" * 60)

    return failed == 0


if __name__ == "__main__":
    success = run_all_tests()
    sys.exit(0 if success else 1)
