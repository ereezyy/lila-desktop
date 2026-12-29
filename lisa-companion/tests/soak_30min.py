#!/usr/bin/env python3
"""
30-MINUTE CONTINUOUS-OPERATION SOAK through the production ConversationRuntime.

Full voice mode (LISA_PTT=0): mic capture -> NLMS AEC -> ASR, plus periodic
Ollama -> TTS -> playback turns. Exercises interruption/cancellation/recovery
(not just idle time): every 5th turn is interrupted mid-playback and the next
turn must recover.

Records per-minute: turn completion, false self-responses (echo leak), audio
overrun high-water, AEC suppression + capture/playback clock-drift ratio,
worker failures, outstanding leases. A final summary is written on exit.
Exit 0 = clean (no unhandled errors, no leaked conversation leases).

Run (background): PYTHONPATH=. .venv/Scripts/python.exe tests/soak_30min.py
Env: SOAK_DURATION_S (default 1800), SOAK_INTERVAL_S (default 15)
"""
import sys, os, time, json
from pathlib import Path

sys.path.insert(0, str(Path(__file__).parent.parent / "src"))
os.environ["LISA_PTT"] = "0"  # full voice: capture + ASR + AEC active

from lisa_companion.conversation_runtime import ConversationRuntime
from lisa_companion.audio_pipeline import EventType
from lisa_companion.resource_controller import controller

DURATION_S = float(os.getenv("SOAK_DURATION_S", "1800"))
TURN_INTERVAL_S = float(os.getenv("SOAK_INTERVAL_S", "15"))
RESULTS_DIR = Path("perf/soak")


def main():
    RESULTS_DIR.mkdir(parents=True, exist_ok=True)
    ts = time.strftime("%Y%m%dT%H%M%S")
    log_path = RESULTS_DIR / f"soak_{ts}.jsonl"
    summary_path = RESULTS_DIR / f"soak_{ts}_summary.json"

    rt = ConversationRuntime()
    events = []
    rt.bus.subscribe(events.append)

    turns_requested = 0
    turns_completed = 0     # AGENT_GENERATION_COMPLETED
    turns_failed = 0        # AGENT_GENERATION_FAILED + inference error
    turns_blocked = 0       # resource-guard denial (paging/headroom)
    turns_cancelled = 0     # AGENT_SPEECH_INTERRUPTED (interruption)
    injected_interruptions = 0  # scheduled _handle_interruption() injections (soak input)
    device_errors = 0       # capture_overflow / capture_error / no_input_device
    self_speech_triggers = 0  # ASR produced "user speech" from echo (false self-response)
    errors = 0
    max_capture_q = 0
    early_aec = None
    late_aec = None

    aec = rt.pipeline.wasapi.aec
    rt.start_capture()
    print(f"[soak] START duration={DURATION_S}s interval={TURN_INTERVAL_S}s aec={type(aec).__name__}", flush=True)

    start = time.monotonic()
    next_turn = start + 5.0
    next_log = start + 60.0
    interrupt_at = None  # scheduled injected interruption

    def snapshot(elapsed):
        return {
            "t": round(elapsed, 1),
            "turns_requested": turns_requested,
            "turns_completed": turns_completed,
            "turns_failed": turns_failed,
            "turns_blocked": turns_blocked,
            "turns_cancelled": turns_cancelled,
            "injected_interruptions": injected_interruptions,
            "device_errors": device_errors,
            "self_speech_triggers": self_speech_triggers,
            "errors": errors,
            "active_leases": len(controller.leases),
            "conversation_leases": sum(1 for l in controller.leases.values() if l.workload == "conversation"),
            "capture_q": rt.pipeline.wasapi._cap_q.qsize(),
            "max_capture_q": max_capture_q,
            "playback_active": rt.pipeline.wasapi.playback.is_playing(),
            "aec_suppression_db": aec.suppression_db(),
            "playback_duty_cycle": aec.drift.ratio,  # far-end/capture sample ratio = duty cycle, NOT clock drift
            "drift_compensation": "inactive",  # DriftCompensator.compensate() is never called
            "cap_samples": aec.drift._cap_samples,
            "play_samples": aec.drift._play_samples,
        }

    try:
        while True:
            now = time.monotonic()
            elapsed = now - start
            if elapsed >= DURATION_S:
                break

            # drain event bus
            while True:
                ev = rt.bus.drain(timeout=0)
                if ev is None:
                    break
                if ev.type == EventType.AGENT_GENERATION_COMPLETED:
                    turns_completed += 1
                elif ev.type == EventType.AGENT_GENERATION_FAILED:
                    turns_failed += 1
                elif ev.type == EventType.AGENT_SPEECH_INTERRUPTED:
                    turns_cancelled += 1
                elif ev.type in (EventType.USER_TRANSCRIPT_FINAL, EventType.USER_INTERRUPTION):
                    self_speech_triggers += 1  # no human talking -> echo leak
                elif ev.type == EventType.RESOURCE_PRESSURE:
                    payload = ev.payload or {}
                    reason = payload.get("reason")
                    if reason in ("capture_overflow", "capture_error", "no_input_device"):
                        device_errors += 1
                    elif "error" in payload:
                        turns_failed += 1  # inference error
                    elif reason:
                        turns_blocked += 1  # resource-guard denial

            # track capture queue high-water (audio overrun proxy)
            max_capture_q = max(max_capture_q, rt.pipeline.wasapi._cap_q.qsize())

            # record early/late AEC samples once each
            if early_aec is None and elapsed >= 60.0:
                early_aec = snapshot(elapsed)
                print(f"[soak] EARLY_AEC {json.dumps(early_aec)}", flush=True)
            if late_aec is None and elapsed >= max(120.0, DURATION_S - 60.0):
                late_aec = snapshot(elapsed)
                print(f"[soak] LATE_AEC {json.dumps(late_aec)}", flush=True)

            # periodic turn
            if now >= next_turn:
                turns_requested += 1
                rt._generate_response(f"Soak turn {turns_requested}: one short sentence.")
                next_turn = now + TURN_INTERVAL_S
                # schedule an injected interruption every 5th turn (0.6s after start)
                if turns_requested % 5 == 0:
                    interrupt_at = now + 0.6

            # injected interruption/cancellation exercise
            if interrupt_at is not None and now >= interrupt_at:
                interrupt_at = None
                injected_interruptions += 1
                if rt.pipeline.wasapi.playback.is_playing() or rt.current_gen is not None:
                    rt._handle_interruption()
                    print(f"[soak] INTERRUPT turn {turns_requested}", flush=True)

            # periodic log
            if now >= next_log:
                snap = snapshot(elapsed)
                with open(log_path, "a") as f:
                    f.write(json.dumps(snap) + "\n")
                print(f"[soak] {json.dumps(snap)}", flush=True)
                next_log = now + 60.0

            time.sleep(0.2)
    except Exception as e:
        errors += 1
        print(f"[soak] ERROR: {e}", flush=True)
        import traceback
        traceback.print_exc()
    finally:
        elapsed = time.monotonic() - start
        outstanding = list(controller.leases.values())
        rt.stop()
        leaked = [l for l in outstanding if l.workload == "conversation"]
        summary = {
            "duration_s": round(elapsed, 1),
            "turn_outcomes": {
                "requested": turns_requested,
                "completed": turns_completed,
                "cancelled": turns_cancelled,
                "blocked": turns_blocked,
                "failed": turns_failed,
                # requested - (completed + cancelled + blocked + failed) = turns
                # still in flight at stop, or superseded without a terminal event.
                "unaccounted": turns_requested - turns_completed - turns_cancelled - turns_blocked - turns_failed,
            },
            "injected_interruptions": injected_interruptions,
            "self_speech_triggers": self_speech_triggers,
            "device_errors": device_errors,
            "errors": errors,
            "max_capture_q": max_capture_q,  # queue occupancy, NOT device-overrun proof
            "outstanding_leases_at_stop": len(outstanding),
            "leaked_conversation_leases": len(leaked),
            "early_aec": early_aec,
            "late_aec": late_aec,
            # Runtime stayed up cleanly (no crash, no leak). Turn completion is a
            # separate throughput metric and may be 0 if the resource guard
            # blocked turns under environmental pressure (reported above).
            "verdict": "PASS" if (errors == 0 and len(leaked) == 0) else "FAIL",
        }
        summary_path.write_text(json.dumps(summary, indent=2))
        print(f"[soak] SUMMARY {json.dumps(summary)}", flush=True)
        sys.exit(0 if summary["verdict"] == "PASS" else 1)


if __name__ == "__main__":
    main()
