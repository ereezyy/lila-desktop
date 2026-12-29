#!/usr/bin/env python3
"""
PRODUCTION ACCEPTANCE — ten sequential turns through the real ConversationRuntime.

Each turn exercises the full production path: resource guard -> Ollama streaming
(lisa-uncensored:latest) -> phrase segmentation -> Kokoro TTS -> WASAPI playback
-> event bus. Asserts each turn reaches AGENT_GENERATION_COMPLETED and
AGENT_SPEECH_COMPLETED, records per-turn latency, and verifies zero leaked
conversation leases on exit.

This is NOT the diagnostic bypass (tools/lisa_smoke.py); it runs the merged runtime.

Run: PYTHONPATH=. .venv/Scripts/python.exe tests/acceptance_ten_turns.py [--turns 10]
"""
import sys, os, time, argparse, json
from pathlib import Path

sys.path.insert(0, str(Path(__file__).parent.parent / "src"))
os.environ["LISA_PTT"] = "1"  # text-input path (no mic required for turn acceptance)

from lisa_companion.conversation_runtime import ConversationRuntime
from lisa_companion.audio_pipeline import EventType
from lisa_companion.resource_controller import controller

RESULTS_DIR = Path("perf/acceptance")


def wait_for(predicate, timeout_s, interval_s=0.1):
    deadline = time.monotonic() + timeout_s
    while time.monotonic() < deadline:
        if predicate():
            return True
        time.sleep(interval_s)
    return False


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--turns", type=int, default=10)
    args = ap.parse_args()

    RESULTS_DIR.mkdir(parents=True, exist_ok=True)
    print("=" * 70)
    print(f"PRODUCTION ACCEPTANCE: {args.turns} sequential turns (ConversationRuntime)")
    print("=" * 70)

    rt = ConversationRuntime()
    events = []
    rt.bus.subscribe(events.append)

    results = []
    all_ok = True

    for i in range(args.turns):
        events.clear()
        prompt = f"Turn {i+1}: say one short friendly sentence."
        t0 = time.monotonic()

        # Before starting, ensure no stale conversation lease is blocking
        rt._generate_response(prompt)

        gen_ok = wait_for(
            lambda: any(e.type == EventType.AGENT_GENERATION_COMPLETED for e in list(events)),
            45,
        )
        speech_ok = wait_for(
            lambda: any(e.type == EventType.AGENT_SPEECH_COMPLETED for e in list(events)),
            45,
        )
        # Lease must be released before the next turn (single-request guard)
        lease_released = wait_for(
            lambda: not any(l.workload == "conversation" for l in list(controller.leases.values())),
            15,
        )

        elapsed = time.monotonic() - t0
        gen_events = len([e for e in events if e.type == EventType.AGENT_GENERATION_COMPLETED])
        speech_events = len([e for e in events if e.type == EventType.AGENT_SPEECH_COMPLETED])
        turn_ok = gen_ok and speech_ok and lease_released

        results.append({
            "turn": i + 1,
            "gen_completed": gen_ok,
            "speech_completed": speech_ok,
            "lease_released": lease_released,
            "elapsed_s": round(elapsed, 2),
            "gen_events": gen_events,
            "speech_events": speech_events,
        })
        status = "PASS" if turn_ok else "FAIL"
        print(f"  turn {i+1:2d}/{args.turns}: gen={gen_ok} speech={speech_ok} lease_free={lease_released} {elapsed:.1f}s [{status}]")
        if not turn_ok:
            all_ok = False
            # Don't spin forever on a stuck turn; but continue to next for diagnostics

    # ---- final lease audit ----
    outstanding = list(controller.leases.values())
    rt.stop()
    leaked = [l for l in outstanding if l.workload == "conversation"]

    print("-" * 70)
    total = sum(r["elapsed_s"] for r in results)
    print(f"turns: {len(results)}, total {total:.1f}s, avg {total/max(1,len(results)):.1f}s/turn")
    print(f"outstanding leases at exit: {len(outstanding)} (conversation: {len(leaked)})")

    passed = sum(1 for r in results if r["gen_completed"] and r["speech_completed"] and r["lease_released"])
    verdict = all_ok and not leaked

    ts = time.strftime("%Y%m%dT%H%M%S")
    summary = {
        "turns_requested": args.turns,
        "turns_passed": passed,
        "turns_failed": len(results) - passed,
        "avg_turn_s": round(total / max(1, len(results)), 2),
        "leaked_conversation_leases": len(leaked),
        "results": results,
        "verdict": "PASS" if verdict else "FAIL",
    }
    out = RESULTS_DIR / f"acceptance_{ts}.json"
    out.write_text(json.dumps(summary, indent=2))
    print(f"evidence saved: {out}")

    print("=" * 70)
    if verdict:
        print(f"VERDICT: PASS — {passed}/{args.turns} turns, zero leaked leases")
    else:
        print(f"VERDICT: FAIL — {passed}/{args.turns} turns passed, {len(leaked)} leaked leases")
    print("=" * 70)
    sys.exit(0 if verdict else 1)


if __name__ == "__main__":
    main()
