"""run_lisa.py — the real full-duplex entry point.

Starts the ConversationRuntime with the MIC enabled (device 15, WASAPI) and
continuous listening: mic -> sherpa ASR -> lisa-uncensored (with read-only
Eddyverse injection on intent) -> Kokoro TTS -> speakers (device 12).

This is the thing the PTT acceptance test bypassed. Talk to her; Ctrl+C quits.

Env:
  LISA_PTT=1      push-to-talk text loop instead of the mic (diagnostic only)
  LISA_NO_AEC=1   disable echo cancellation (isolated acoustic measurement)
  OLLAMA_HOST     override the Ollama base URL (default http://127.0.0.1:11434)
"""
import logging
import time

from lisa_companion.conversation_runtime import ConversationRuntime, MIC_DEVICE, SPEAKER_DEVICE

log = logging.getLogger("lisa.main")


def _print_devices(rt: ConversationRuntime) -> None:
    """Print the selected audio devices without ever taking down the process.

    A transient PortAudio/WASAPI query failure here used to raise straight out
    of ``main()`` (no handler) and exit the process with code 1 before the loop
    even started. Now it degrades to a warning and the loop keeps running.
    """
    try:
        import sounddevice as sd
        print("=" * 60)
        print(f"LISA LIVE — listening on device {MIC_DEVICE} ({sd.query_devices(MIC_DEVICE)['name']})")
        print(f"           speaking  on device {SPEAKER_DEVICE} ({sd.query_devices(SPEAKER_DEVICE)['name']})")
        print("  Talk to her. Ask 'what's our current Eddyverse work queue?' to exercise")
        print("  the verified Eddyverse read. Ctrl+C to quit.")
        print("=" * 60)
    except Exception as e:
        log.warning("Could not query audio devices: %s", e)


def main() -> int:
    logging.basicConfig(
        level=logging.INFO,
        format="%(asctime)s %(name)s %(levelname)s %(message)s",
        datefmt="%H:%M:%S",
    )
    import faulthandler
    faulthandler.enable()

    rt = ConversationRuntime()
    try:
        rt.start_capture()
    except Exception:
        log.exception("start_capture() raised; runtime failed to start")
        return 1

    _print_devices(rt)

    # The main thread is the process's only non-daemon thread. Any unhandled
    # exception here used to escape main() -> SystemExit -> exit code 1 after a
    # few minutes of runtime. Guard the loop so transient main-thread errors are
    # logged and survived; only Ctrl+C (KeyboardInterrupt) stops cleanly.
    try:
        while True:
            try:
                time.sleep(0.2)
            except KeyboardInterrupt:
                print("\nShutting down…")
                break
            except Exception:
                log.exception("Unexpected main-loop error (surviving)")
                time.sleep(1.0)
    finally:
        try:
            rt.stop()
        except Exception:
            log.exception("rt.stop() raised during shutdown")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
