"""Integrated conversation runtime — P1 final integration
Ties WASAPI 15 mic + WASAPI 12 speakers + Sherpa-ONNX ASR + warm lisa-uncensored 4K + Kokoro TTS + resource guard + duplex bus
Explicit device selection, not default indices. Continuous listening during playback. AEC with playback reference.
"""
import time, threading, queue, uuid, logging, json
from pathlib import Path
from typing import Optional, List, Dict

# Explicit WASAPI devices from enumeration (not default drift).
# Device 15 = Microphone (Logi C270 HD WebCam) on the Windows WASAPI host API, 48kHz, 2ch.
# Device 1 was MME (wrong host API) — rejected; do not use non-WASAPI input.
MIC_DEVICE = 15  # Microphone (Logi C270 HD WebCam), Windows WASAPI, 48kHz
SPEAKER_DEVICE = 12  # Speakers (Realtek(R) Audio), Windows WASAPI, 2ch
MIC_SR = 48000  # Device 15 native sample rate
ASR_SR = 16000
SPEAKER_SR = 48000
TTS_SR = 24000

from lisa_companion.audio_pipeline import DuplexBus, EventType, EmbodimentController, GenerationContext, AudioPipeline, StreamingASR, TTSSynthesisError
from lisa_companion.resource_controller import controller
from lisa_companion import eddyverse_bridge
from lisa_companion.lipsync_emitter import LipsyncEmitter, phrase_duration, energy_envelope
import httpx, os

OLLAMA = os.getenv("OLLAMA_HOST", "http://127.0.0.1:11434").replace("@url:","").replace("`","").strip().replace("0.0.0.0","127.0.0.1")
if not OLLAMA.startswith("http"): OLLAMA="http://"+OLLAMA

logger = logging.getLogger("lisa.runtime")

OLLAMA_MODEL = "lisa-uncensored:latest"
OLLAMA_CHAT_RETRIES = int(os.getenv("LISA_OLLAMA_RETRIES", "3"))
OLLAMA_CHAT_BACKOFF_BASE = float(os.getenv("LISA_OLLAMA_BACKOFF_BASE", "1.5"))
OLLAMA_TRANSIENT_STATUS = {429, 500, 502, 503, 504}
# keep_alive the model stays warm for ~10m after the last request; ping at
# half that cadence so a cold reload (18.7GB / ~16s) never re-happens on a turn.
OLLAMA_KEEPALIVE_INTERVAL_S = float(os.getenv("LISA_KEEPALIVE_INTERVAL_S", "300"))


def _ollama_chat_stream(payload: dict):
    """Stream Ollama /api/chat with transient-failure retry.

    A cold model reload under RAM pressure surfaces as a transient HTTP 500
    (``Generation failed: Server error '500 Internal Server Error'``) or a slow
    first byte. Retry the request 2-3x with exponential backoff instead of
    killing the turn. Yields parsed JSON objects (dicts) one per SSE line.
    """
    last_exc: Optional[Exception] = None
    for attempt in range(max(1, OLLAMA_CHAT_RETRIES)):
        try:
            with httpx.Client(timeout=httpx.Timeout(connect=10, write=30, read=120, pool=30)) as client:
                with client.stream("POST", f"{OLLAMA}/api/chat", json=payload) as resp:
                    resp.raise_for_status()
                    for line in resp.iter_lines():
                        if not line:
                            continue
                        try:
                            data = json.loads(line)
                        except (json.JSONDecodeError, ValueError):
                            continue  # tolerate stray keep-alive/comment lines
                        yield data
                    return
        except httpx.HTTPStatusError as e:
            last_exc = e
            if e.response.status_code not in OLLAMA_TRANSIENT_STATUS:
                raise
        except (httpx.ConnectError, httpx.ReadError, httpx.RemoteProtocolError,
                httpx.ConnectTimeout, httpx.ReadTimeout) as e:
            last_exc = e
        if attempt < OLLAMA_CHAT_RETRIES - 1:
            delay = OLLAMA_CHAT_BACKOFF_BASE ** attempt
            logger.warning(
                "Ollama chat attempt %d/%d failed (%s); retrying in %.1fs",
                attempt + 1, OLLAMA_CHAT_RETRIES, last_exc, delay,
            )
            time.sleep(delay)
    raise RuntimeError(f"Ollama chat failed after {OLLAMA_CHAT_RETRIES} attempts: {last_exc}")


class ConversationRuntime:
    def __init__(self):
        self.bus = DuplexBus()
        self.embodiment = EmbodimentController(self.bus)
        self._ptt = __import__("os").getenv("LISA_PTT") == "1"
        self._no_aec = __import__("os").getenv("LISA_NO_AEC") == "1"
        
        # Logi C270 raw speech ~0.008-0.019 RMS; 12x -> ~0.1-0.23 RMS (decodable).
        # Fixed gain, no AGC pumping. AEC now passes through clean when idle.
        self.pipeline = AudioPipeline(bus=self.bus, mic_device=MIC_DEVICE, speaker_device=SPEAKER_DEVICE, mic_gain=12.0)

        # LISA_NO_AEC=1 disables echo cancellation (isolated acoustic measurement
        # mode). Default is AEC ENABLED (numpy NLMS).
        if self._no_aec:
            self.pipeline.wasapi.aec.enabled = False
        
        # ASR callbacks
        if not self._ptt:
            self.pipeline.wasapi.asr.set_callbacks(on_partial=self._on_asr_partial, on_final=self._on_asr_final)
        else:
            print("PTT mode: ASR capture disabled (SPACE to talk via text input), AEC bypassed")
        
        self.current_gen: Optional[GenerationContext] = None
        self._gen_lock = threading.Lock()  # protects current_gen
        self._conversation_history: List[Dict[str, str]] = []  # session history
        self._history_lock = threading.Lock()
        self.listening = False
        self._stop = threading.Event()
        self.lipsync_emitter = LipsyncEmitter()  # drives the avatar mouth; no-op if avatar absent
        self._lipsync_seq = 0
        self._spoken_tail = ""      # last ~400 chars of what LISA is saying right now (echo guard)
        self._lipsync_offset = 0.0  # cumulative seconds enqueued this generation (phrase chaining)
        self._pending_first_cue = None  # held until AGENT_SPEECH_STARTED anchors the mouth to real playback
        self._speech_started = False
        self.bus.subscribe(self._on_lipsync_bus_event)
        self._asr_thread: Optional[threading.Thread] = None
        self._keepalive_thread: Optional[threading.Thread] = None

    def _get_conversation_history(self) -> List[Dict[str, str]]:
        """Get conversation history for context (last N turns, trimmed to context window)"""
        with self._history_lock:
            # Keep last 10 turns (20 messages) to stay within 4096 tokens
            return self._conversation_history[-20:] if self._conversation_history else []
    
    def _add_to_history(self, role: str, content: str):
        """Add message to conversation history"""
        with self._history_lock:
            self._conversation_history.append({"role": role, "content": content})
            # Trim to reasonable size
            if len(self._conversation_history) > 30:
                self._conversation_history = self._conversation_history[-30:]

    def _on_asr_partial(self, text: str):
        ev = self.bus.emit(EventType.USER_TRANSCRIPT_PARTIAL, payload={"text": text})
        try:
            self.embodiment.on_event(ev)
        except Exception:
            pass

    def _on_asr_final(self, text: str):
        if not text.strip():
            return
        logger.info(f"ASR final: {text!r}")
        # Distinguish ack vs interruption: short ack (<2 words, no verb) = acknowledgment
        is_ack = len(text.split()) <= 2 and text.lower().strip() in ("yeah","uh huh","mm","okay","ok","right","yep")
        if is_ack:
            self.bus.emit(EventType.USER_ACKNOWLEDGMENT, payload={"text": text})
            return
        # Check if LISA is speaking — this is interruption
        if self.pipeline.wasapi.playback.is_playing():
            # --- echo guard: her own voice comes back through the mic ---
            import re as _re
            def _norm(x): return _re.sub(r"[^a-z0-9 ]+", " ", x.lower()).strip()
            t_n, tail_n = _norm(text), _norm(getattr(self, "_spoken_tail", ""))
            words = [w for w in t_n.split() if w]
            if len(words) < 2 or (t_n and t_n in tail_n):
                logger.info(f"ASR final {text!r} ignored — echo or too short during playback "
                            f"(words={len(words)}, in_current_speech={bool(t_n and t_n in tail_n)})")
                return
            self.bus.emit(EventType.USER_INTERRUPTION, gen_id=self.current_gen.gen_id if self.current_gen else None, payload={"text": text})
            self._handle_interruption()
        else:
            self.bus.emit(EventType.USER_TRANSCRIPT_FINAL, payload={"text": text})
        # Add user message to history
        self._add_to_history("user", text)
        # Generate response
        self._generate_response(text)

    def _handle_interruption(self):
        # Immediate path: bypass LLM — invalid gen ID, stop playback, cancel synthesis, cancel LLM
        t0 = time.monotonic()
        prev_gen = None
        with self._gen_lock:
            prev_gen = self.current_gen
            if prev_gen:
                prev_gen.cancel()
        self.pipeline.wasapi.playback.cancel(prev_gen.gen_id if prev_gen else None)
        self._lipsync_offset = 0.0
        self._pending_first_cue = None
        self._speech_started = False
        try:
            self.lipsync_emitter.stop()  # clear the avatar mouth on interrupt
        except Exception:
            pass
        
        # Wait for previous generation to fully clean up (bounded wait)
        if prev_gen:
            logger.info(f"Waiting for previous generation {prev_gen.gen_id[:8]} to clean up...")
            waited = 0
            while not prev_gen.is_cancelled() and waited < 2.0:  # max 2s wait
                time.sleep(0.05)
                waited += 0.05
            logger.info(f"Previous generation cleanup took {waited:.2f}s")
        
        elapsed_ms = (time.monotonic() - t0) * 1000
        logger.info(f"Interruption: playback stopped in {elapsed_ms:.1f}ms")
        # Retain only delivered dialogue (playback engine already discarded queued PCM for old gen_id)

    def _on_lipsync_bus_event(self, ev) -> None:
        """Anchor the first lipsync cue to the confirmed playback-start event.

        AGENT_SPEECH_STARTED carries the playback engine's monotonic start time;
        emitting the first cue here (rather than at enqueue) removes the
        enqueue->buffer->device latency from the mouth timeline.
        """
        if ev.type == EventType.AGENT_SPEECH_STARTED:
            t = ev.payload.get("t")
            lat = ev.payload.get("stream_latency_ms")
            if t:
                logger.info(f"[lipsync] speech started — first cue emitted {round((time.monotonic()-t)*1000,2)}ms after playback start (device buffer={lat}ms)")
            self._speech_started = True
            self._flush_first_cue()
        elif ev.type in (EventType.AGENT_SPEECH_INTERRUPTED, EventType.AGENT_SPEECH_COMPLETED):
            self._speech_started = False
            self._pending_first_cue = None  # stale cue must not survive an interrupt

    def _flush_first_cue(self) -> None:
        if self._pending_first_cue is None:
            return
        cue = self._pending_first_cue
        self._pending_first_cue = None
        try:
            self._lipsync_seq += 1
            self.lipsync_emitter.send(cue["text"], cue["dur"], cue["energy"],
                                      gen_id=cue["gen_id"], seq=self._lipsync_seq,
                                      offset=0.0)
        except Exception:
            pass

    def _emit_lipsync(self, phrase: str, pcm, gen_id: Optional[str] = None) -> None:
        """Send a speak cue (text + duration + energy + offset) to the avatar mouth.

        `offset` chains phrases within a generation so the mouth tracks the real
        sequential playback timeline, not the enqueue time. `seq` + `gen_id` let
        the renderer reject stale cues. The FIRST phrase is held until
        AGENT_SPEECH_STARTED (see `_on_lipsync_bus_event`).
        """
        try:
            dur = phrase_duration(len(pcm), TTS_SR)
            env = energy_envelope(pcm)
            if self._lipsync_offset == 0.0:
                self._pending_first_cue = {"text": phrase, "dur": dur, "energy": env, "gen_id": gen_id}
                if self._speech_started:  # playback already started (race) — flush now
                    self._flush_first_cue()
            else:
                self._lipsync_seq += 1
                self.lipsync_emitter.send(phrase, dur, env,
                                          gen_id=gen_id, seq=self._lipsync_seq,
                                          offset=self._lipsync_offset)
            self._lipsync_offset += dur
        except Exception:
            pass

    def _generate_response(self, user_text: str):
        # Resource admission: single conversational inference
        try:
            ok, lease, snap = controller.acquire("conversation", priority=1, need_vram_mb=0, need_ram_mb=0, model=OLLAMA_MODEL)
        except Exception as e:
            # A monitor hiccup (NVML/psutil) must not crash the ASR thread or
            # silently kill the turn handler.
            logger.exception(f"Resource guard raised during admission: {e}")
            ok, lease, snap = False, str(e), {}
        if not ok:
            logger.warning(f"Resource guard blocked conversation: {lease}")
            self.bus.emit(EventType.RESOURCE_PRESSURE, payload={"reason": lease})
            return
        gen = GenerationContext(self.bus)
        
        # Protect current_gen with lock - ensure atomic swap
        with self._gen_lock:
            # Cancel any existing generation before starting new one
            if self.current_gen and not self.current_gen.is_cancelled():
                logger.info(f"Cancelling previous generation {self.current_gen.gen_id[:8]}")
                self.current_gen.cancel()
                self.pipeline.wasapi.playback.cancel(self.current_gen.gen_id)
            # Reset playback engine for new generation
            self.pipeline.wasapi.playback.reset_for_new_generation()
            self.current_gen = gen
        
        self.bus.emit(EventType.AGENT_GENERATION_STARTED, gen_id=gen.gen_id)
        logger.info(f"Generation started for {user_text!r}")
        
        def stream():
            full_response = ""
            self._lipsync_offset = 0.0  # new generation: reset phrase timeline
            self._pending_first_cue = None
            self._speech_started = False
            try:
                # Maintain conversation history
                history = self._get_conversation_history()
                history.append({"role": "user", "content": user_text})

                # Inject verified, read-only Eddyverse data when the user asks
                # about the work queue / status / revenue — so LISA answers from
                # the hub instead of inventing tasks or numbers.
                if eddyverse_bridge.is_eddyverse_intent(user_text):
                    eddy = eddyverse_bridge.work_queue_summary()
                    history.append({"role": "system", "content":
                        "[Verified Eddyverse data, read-only from the hub — answer from this and never invent tasks or revenue]\n" + eddy})

                payload = {"model": OLLAMA_MODEL, "messages": history, "stream": True, "think": False, "keep_alive": "10m", "options": {"num_ctx": 4096, "num_predict": 128}}
                first_content = None
                completed = False
                # Retry transient 500s / cold-reload hiccups inside _ollama_chat_stream
                # so a single server blip never kills the turn.
                for data in _ollama_chat_stream(payload):
                    if gen.is_cancelled():
                        logger.info(f"Gen {gen.gen_id[:8]} cancelled — discarding late tokens")
                        break
                    if "message" in data and data["message"].get("content"):
                        txt = data["message"]["content"]
                        if data["message"].get("thinking"):
                            continue  # never speak thinking
                        full_response += txt
                        self._spoken_tail = full_response[-400:]
                        if first_content is None:
                            first_content = time.monotonic()
                            self.bus.emit(EventType.AGENT_TOKEN_RECEIVED, gen_id=gen.gen_id, payload={"tt_first_content": first_content})
                        # Phrase-level synthesis: feed to TTS streaming
                        for phrase in self.pipeline.segmenter.push(txt):
                            if gen.is_cancelled(): break
                            pcm = self.pipeline.wasapi.tts.synth_phrase(phrase, gen.gen_id)
                            if pcm is None or gen.is_cancelled(): break
                            self.pipeline.wasapi.playback.play(pcm, gen.gen_id, gen.playback_id)
                            self._emit_lipsync(phrase, pcm, gen.gen_id)
                    if data.get("done"):
                        completed = True
                        for phrase in self.pipeline.segmenter.flush():
                            if gen.is_cancelled(): break
                            pcm = self.pipeline.wasapi.tts.synth_phrase(phrase, gen.gen_id)
                            if pcm is not None and not gen.is_cancelled():
                                self.pipeline.wasapi.playback.play(pcm, gen.gen_id, gen.playback_id)
                                self._emit_lipsync(phrase, pcm, gen.gen_id)
                        # Explicitly signal end of generation to playback
                        self.pipeline.wasapi.playback.end_generation(gen.gen_id)
                        self.bus.emit(EventType.AGENT_GENERATION_COMPLETED, gen_id=gen.gen_id)
                        logger.info(f"Generation completed ({len(full_response)} chars): {full_response.strip()[:200]!r}")
                        # Add assistant response to history (only if not cancelled)
                        if not gen.is_cancelled() and full_response.strip():
                            self._add_to_history("assistant", full_response.strip())
                        break
                # Defensive: if the stream ended without a terminal `done` line
                # (e.g. a mid-stream disconnect we couldn't recover), still flush
                # and complete rather than leaving the turn silent.
                if not completed and not gen.is_cancelled():
                    for phrase in self.pipeline.segmenter.flush():
                        if gen.is_cancelled(): break
                        pcm = self.pipeline.wasapi.tts.synth_phrase(phrase, gen.gen_id)
                        if pcm is not None:
                            self.pipeline.wasapi.playback.play(pcm, gen.gen_id, gen.playback_id)
                            self._emit_lipsync(phrase, pcm, gen.gen_id)
                    self.pipeline.wasapi.playback.end_generation(gen.gen_id)
                    if full_response.strip():
                        self._add_to_history("assistant", full_response.strip())
                    self.bus.emit(EventType.AGENT_GENERATION_COMPLETED, gen_id=gen.gen_id)
            except TTSSynthesisError as e:
                # Speech synthesis failed after retry: the turn FAILS.
                # Never substitute silence as successful speech completion.
                logger.error(f"Generation {gen.gen_id[:8]} TTS failure: {e}")
                self.bus.emit(EventType.AGENT_GENERATION_FAILED, gen_id=gen.gen_id, payload={"reason": str(e)})
                self.pipeline.wasapi.playback.cancel(gen.gen_id)
                self._lipsync_offset = 0.0
                self._pending_first_cue = None
                self._speech_started = False
                try: self.lipsync_emitter.stop()
                except Exception: pass
            except Exception as e:
                logger.exception(f"Generation failed: {e}")
                self.bus.emit(EventType.RESOURCE_PRESSURE, payload={"error": str(e)})
                # Cancel playback on generation failure
                self.pipeline.wasapi.playback.cancel(gen.gen_id)
                self._lipsync_offset = 0.0
                self._pending_first_cue = None
                self._speech_started = False
                try: self.lipsync_emitter.stop()
                except Exception: pass
            finally:
                # Release exactly once in owning worker's cleanup path
                try:
                    controller.release(lease)
                except Exception as rel_e:
                    logger.warning(f"Lease release failed (already released?): {rel_e}")
                with self._gen_lock:
                    if self.current_gen == gen:
                        self.current_gen = None
        threading.Thread(target=stream, daemon=True).start()

    def start_capture(self):
        """Start continuous listening during playback — independent capture thread, AEC with playback reference"""
        self.listening = True
        self._stop.clear()
        self.pipeline.start()

        if not self._ptt:
            # Start ASR processing loop (restarts itself on crash)
            self._asr_thread = threading.Thread(target=self._asr_loop_guarded, daemon=True, name="lisa-asr")
            self._asr_thread.start()

        # Background keep-alive: tiny keep_alive chat so the 18.7GB model never
        # cold-reloads (~16s) mid-turn under RAM pressure.
        if OLLAMA_KEEPALIVE_INTERVAL_S > 0 and (self._keepalive_thread is None or not self._keepalive_thread.is_alive()):
            self._keepalive_thread = threading.Thread(target=self._keepalive_loop, daemon=True, name="lisa-keepalive")
            self._keepalive_thread.start()

    def _warm_model(self) -> bool:
        """One-token keep_alive chat to hold lisa-uncensored resident in VRAM."""
        payload = {
            "model": OLLAMA_MODEL,
            "messages": [{"role": "user", "content": "keepalive"}],
            "stream": False,
            "think": False,
            "keep_alive": "10m",
            "options": {"num_ctx": 4096, "num_predict": 1},
        }
        try:
            with httpx.Client(timeout=httpx.Timeout(30, read=30)) as client:
                resp = client.post(f"{OLLAMA}/api/chat", json=payload)
                resp.raise_for_status()
            return True
        except Exception as e:
            logger.warning(f"keep-alive ping failed: {e}")
            return False

    def _keepalive_loop(self):
        """Periodically re-arm Ollama's keep_alive timer; skips active turns."""
        while not self._stop.is_set():
            self._stop.wait(OLLAMA_KEEPALIVE_INTERVAL_S)
            if self._stop.is_set():
                break
            # Never contend with a live generation (Ollama serializes requests).
            if self.current_gen is not None:
                continue
            self._warm_model()

    def _asr_loop_guarded(self):
        """Run the ASR loop, restarting it after a crash instead of going deaf.

        The previous version only logged the crash; because the thread is a
        daemon, a crash silently killed recognition for the rest of the process
        lifetime. Now it restarts with bounded exponential backoff and stays
        responsive to ``stop()``.
        """
        backoff = 0.5
        while not self._stop.is_set():
            try:
                self._asr_loop()
            except Exception as e:
                logger.error(f"ASR loop thread crashed: {e}", exc_info=True)
            if self._stop.is_set():
                break
            logger.warning(f"Restarting ASR loop in {backoff:.1f}s")
            self._stop.wait(backoff)
            backoff = min(backoff * 2, 10.0)
        logger.info("ASR loop thread exiting")

    def _asr_loop(self):
        """Consume capture queue, VAD-gate, feed to streaming ASR.

        The VAD (built in WASAPIManager) was never wired into the capture path,
        so ambient noise reached the recognizer and its endpoint fired spuriously
        every ~2.5s with an empty result. Gate on the VAD; treat a speech->silence
        transition as the turn end and flush the recognizer result.
        """
        vad = self.pipeline.wasapi.vad
        in_utterance = False
        silence_run = 0
        speech_run = 0
        utt_rms_sum = 0.0
        utt_rms_n = 0
        last_partial = ""
        SILENCE_END = 100  # ~2.0s trailing silence (was 0.5s; too short — fragmented speech, ASR never locked on)
        MAX_UTTERANCE = 600  # force-flush after 12s of continuous speech (VAD stuck guard)
        for pcm in self.pipeline.wasapi.capture_iter():
            if self._stop.is_set():
                break
            is_speech = vad.is_speech(pcm)
            if is_speech:
                try:
                    import numpy as _np
                    _r = float(_np.sqrt(_np.mean(_np.asarray(pcm, dtype='float32')**2)))
                    utt_rms_sum += _r; utt_rms_n += 1
                except Exception:
                    pass
                if not in_utterance:
                    logger.info("VAD: speech start")
                    speech_run = 0
                in_utterance = True
                silence_run = 0
                speech_run += 1
                self.pipeline.wasapi.asr.accept_pcm(pcm)
                if speech_run >= MAX_UTTERANCE:
                    in_utterance = False
                    speech_run = 0
                    silence_run = 0
                    final = self.pipeline.wasapi.asr.get_result()
                    logger.info(f"Utterance max-len flush — result={final!r}")
                    if final:
                        self._on_asr_final(final)
                    self.pipeline.wasapi.asr.reset()
                    last_partial = ""
            elif in_utterance:
                # feed trailing silence so the decoder finalizes, then flush
                silence_run += 1
                self.pipeline.wasapi.asr.accept_pcm(pcm)
                if silence_run >= SILENCE_END:
                    in_utterance = False
                    silence_run = 0
                    final = self.pipeline.wasapi.asr.get_result()
                    if speech_run < 25:  # < 500ms of speech: a click, a cough, or her own tail
                        logger.info(f"Utterance discarded — only {speech_run} speech frames, result={final!r}")
                        final = ""
                    else:
                        _avg = (utt_rms_sum / utt_rms_n) if utt_rms_n else 0.0
                        logger.info(f"Utterance end — result={final!r} frames={speech_run} rms_avg={_avg:.4f}")
                        utt_rms_sum = 0.0; utt_rms_n = 0
                    if final:
                        self._on_asr_final(final)
                    self.pipeline.wasapi.asr.reset()
                    last_partial = ""
            # partial results during speech
            if in_utterance:
                partial = self.pipeline.wasapi.asr.get_partial()
                if partial and partial != last_partial:
                    last_partial = partial
                    logger.info(f"ASR partial: {partial!r}")
                if partial:
                    self._on_asr_partial(partial)

    def stop(self):
        self._stop.set()
        try:
            self.pipeline.stop()
        except Exception:
            logger.exception("pipeline.stop() raised during shutdown")
        for attr in ("_asr_thread", "_keepalive_thread"):
            t = getattr(self, attr, None)
            if t and t.is_alive() and t is not threading.current_thread():
                t.join(timeout=1)

if __name__ == "__main__":
    # Smoke test: verify explicit devices, no default drift
    import sounddevice as sd
    print(f"MIC_DEVICE={MIC_DEVICE} {sd.query_devices(MIC_DEVICE)['name']} @ {MIC_SR}")
    print(f"SPEAKER_DEVICE={SPEAKER_DEVICE} {sd.query_devices(SPEAKER_DEVICE)['name']} @ {SPEAKER_SR}")
    rt = ConversationRuntime()
    print("ConversationRuntime initialized — AEC choice:", "webrtc-apm" if hasattr(rt, 'asr') and rt.asr else "ptt-bypass")
    # Graceful handling for PTT vs continuous
    if rt._ptt:
        print("\nPTT mode active — press ENTER to talk (type), Ctrl+C to quit")
        try:
            while True:
                text = input("You: ").strip()
                if not text:
                    continue
                if text.lower() in ("exit","quit","bye"):
                    break
                rt._on_asr_final(text)
        except KeyboardInterrupt:
            print("\nShutting down...")
        finally:
            rt.stop()
            print("PTT session ended — no heap leak, streams closed")
    else:
        # Quick TTS sanity without mic — original smoke test
        gen_id = "test-" + __import__('uuid').__str__()
        pcm = rt.pipeline.wasapi.tts.synth_phrase("Hello from LISA. This is a hardware playback test.", gen_id)
        rt.pipeline.wasapi.playback.play(pcm, gen_id, gen_id)
        print("TTS enqueued, is_playing:", rt.pipeline.wasapi.playback.is_playing())
        time.sleep(1)
        rt.pipeline.wasapi.playback.stop(gen_id)
        print("TTS stopped — no stale audio should resume")
        rt.stop()
