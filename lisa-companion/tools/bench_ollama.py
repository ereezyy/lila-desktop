#!/usr/bin/env python3
"""bench_ollama.py — Checkpoint 004 compliant. think at top-level, monotonic, raw+report.
Fixes: digest via /api/tags, throughput via eval_count/eval_duration, cold/warm/cached, thinking vs content tokens,
first streamed event vs first content vs first phrase vs first audio vs first playback, prompt vs generation throughput,
peak dedicated/shared VRAM, paging, cancellation, model residency. Config locked to lisa-uncensored 4096 think=false warm.
"""
import json, time, os, re, threading
from pathlib import Path
import httpx
from tools.monitor_resources import snapshot

OLLAMA = os.getenv("OLLAMA_HOST", "http://127.0.0.1:11434")
if not OLLAMA.startswith("http"): OLLAMA = "http://" + OLLAMA
OLLAMA = OLLAMA.replace("0.0.0.0", "127.0.0.1")
OUT_RAW = Path("perf/raw"); OUT_RAW.mkdir(parents=True, exist_ok=True)
OUT_REPORTS = Path("perf/reports"); OUT_REPORTS.mkdir(parents=True, exist_ok=True)

def ollama_version():
    try: return httpx.get(f"{OLLAMA}/api/version", timeout=5).json().get("version")
    except: return None

def model_digest(model):
    """Retrieve digest via /api/tags (not /api/show which may return license text)."""
    try:
        data = httpx.get(f"{OLLAMA}/api/tags", timeout=10).json()
        for m in data.get("models", []):
            name = m.get("name","")
            # match exact or base name (e.g. lisa-uncensored:latest vs lisa-uncensored)
            if name == model or name.split(":")[0] == model.split(":")[0]:
                return {"digest": m.get("digest"), "details": m.get("details"), "model_entry": m}
        return {"digest": None, "details": None, "note": "model not in /api/tags"}
    except Exception as e:
        return {"error": str(e)}

def model_residency(model):
    """Check if model is currently resident via /api/ps."""
    try:
        data = httpx.get(f"{OLLAMA}/api/ps", timeout=5).json()
        for m in data.get("models", []):
            if m.get("name","").split(":")[0] == model.split(":")[0]:
                return {"resident": True, "details": m}
        return {"resident": False}
    except Exception as e:
        return {"resident": None, "error": str(e)}

def _compute_throughput(eval_count, eval_duration_ns):
    """tokens_per_second = eval_count / (eval_duration/1e9) — None if missing/zero."""
    if eval_count is None or eval_duration_ns is None or eval_duration_ns == 0:
        return None
    return round(eval_count / (eval_duration_ns / 1e9), 2)

def stream_once(model, num_ctx=4096, think=False, num_predict=128, prompt="Tell me something interesting in two conversational sentences.", keep_alive="10m", label="warm"):
    snap_before = snapshot()
    residency_before = model_residency(model)
    t0 = time.monotonic()
    # distinct timing points
    tt_first_event_s = None          # first streamed SSE event (any)
    tt_first_content_s = None        # first non-empty content token
    tt_first_thinking_s = None       # first thinking token (if thinking)
    tt_first_phrase_s = None         # first phrase boundary (sentence punctuation)
    tt_first_audio_s = None          # first audio chunk (None — placeholder, TTS not in scope)
    tt_first_playback_s = None       # first playback start (None — placeholder)

    content = ""
    thinking_content = ""
    thinking_tokens = 0
    content_tokens = 0
    eval_count = None
    eval_duration = None
    prompt_eval_count = None
    prompt_eval_duration = None

    # peak VRAM polling thread
    peak_dedicated = None
    stop_poll = threading.Event()
    peak_vals = []
    def poll_vram():
        from tools.monitor_resources import HAS_NVML, pynvml
        if not HAS_NVML:
            return
        try:
            h = pynvml.nvmlDeviceGetHandleByIndex(0)
            while not stop_poll.is_set():
                mem = pynvml.nvmlDeviceGetMemoryInfo(h)
                peak_vals.append(mem.used // 1024 // 1024)
                time.sleep(0.05)
        except Exception:
            pass
    poller = threading.Thread(target=poll_vram, daemon=True)
    poller.start()

    payload = {"model": model, "messages": [{"role": "user", "content": prompt}], "stream": True, "think": think, "keep_alive": keep_alive, "options": {"num_ctx": num_ctx, "num_predict": num_predict}}
    url = f"{OLLAMA}/api/chat"
    phrase_re = re.compile(r'[.!?]\s')
    try:
        with httpx.Client(timeout=httpx.Timeout(120, read=120)) as client:
            with client.stream("POST", url, json=payload) as resp:
                resp.raise_for_status()
                for line in resp.iter_lines():
                    if not line:
                        continue
                    now = time.monotonic()
                    if tt_first_event_s is None:
                        tt_first_event_s = round(now - t0, 4)
                    data = json.loads(line)
                    if "message" in data:
                        msg = data["message"]
                        if msg.get("thinking"):
                            if tt_first_thinking_s is None:
                                tt_first_thinking_s = round(now - t0, 4)
                            thinking_content += msg["thinking"]
                            thinking_tokens += 1
                        if msg.get("content"):
                            if tt_first_content_s is None:
                                tt_first_content_s = round(now - t0, 4)
                            content += msg["content"]
                            content_tokens += 1
                            if tt_first_phrase_s is None and phrase_re.search(content):
                                tt_first_phrase_s = round(now - t0, 4)
                    if data.get("done"):
                        stop_poll.set()
                        snap_after = snapshot()
                        if peak_vals:
                            peak_dedicated = max(peak_vals)
                        eval_count = data.get("eval_count")
                        eval_duration = data.get("eval_duration")
                        prompt_eval_count = data.get("prompt_eval_count")
                        prompt_eval_duration = data.get("prompt_eval_duration")
                        # throughput metrics
                        generation_tps = _compute_throughput(eval_count, eval_duration)
                        prompt_tps = _compute_throughput(prompt_eval_count, prompt_eval_duration)
                        residency_after = model_residency(model)
                        return {
                            "label": label,
                            "tt_first_event_s": tt_first_event_s,
                            "tt_first_content_s": tt_first_content_s,
                            "tt_first_thinking_s": tt_first_thinking_s,
                            "tt_first_phrase_s": tt_first_phrase_s,
                            "tt_first_audio_s": tt_first_audio_s,
                            "tt_first_playback_s": tt_first_playback_s,
                            # legacy aliases
                            "ttft_s": tt_first_event_s,
                            "tt_content_s": tt_first_content_s,
                            "total_s": round(now - t0, 4),
                            "content": content[:400],
                            "thinking_content": thinking_content[:400],
                            "thinking_tokens": thinking_tokens,
                            "content_tokens": content_tokens,
                            "tokens": content_tokens,
                            "eval_count": eval_count,
                            "eval_duration_ns": eval_duration,
                            "prompt_eval_count": prompt_eval_count,
                            "prompt_eval_duration_ns": prompt_eval_duration,
                            "tokens_per_second": generation_tps,
                            "generation_throughput_tps": generation_tps,
                            "prompt_throughput_tps": prompt_tps,
                            "prompt_eval_throughput_tps": prompt_tps,
                            "snap_before": snap_before,
                            "snap_after": snap_after,
                            "peak_vram_dedicated_mb": peak_dedicated,
                            "peak_vram_shared_mb": None,
                            "residency_before": residency_before,
                            "residency_after": residency_after,
                        }
    except httpx.HTTPStatusError as e:
        stop_poll.set()
        return {"label": label, "error": f"HTTP {e.response.status_code}: {e.response.text[:500]}", "snap_before": snap_before, "tt_first_event_s": tt_first_event_s}
    except Exception as e:
        stop_poll.set()
        return {"label": label, "error": str(e), "snap_before": snap_before, "tt_first_event_s": tt_first_event_s}
    stop_poll.set()
    return {"label": label, "error": "no done", "content": content}

def cold_load(model, num_ctx=4096, think=False):
    """Cold: evict model (keep_alive=0) then measure load + first token."""
    try: httpx.post(f"{OLLAMA}/api/generate", json={"model": model, "prompt": "", "keep_alive": 0}, timeout=10)
    except: pass
    time.sleep(1)
    t0 = time.monotonic()
    r = stream_once(model, num_ctx=num_ctx, think=think, num_predict=1, prompt="hi", keep_alive="10m", label="cold")
    r["cold_load_s"] = round(time.monotonic()-t0, 4)
    return r

def cancel_test(model, num_ctx=4096, think=False):
    """Measure cancellation behavior: start long generation, abort client, check latency."""
    import httpx as _httpx
    t0 = time.monotonic()
    cancelled = False
    cancel_latency_s = None
    try:
        # Use httpx streaming with early close to simulate cancellation
        payload = {"model": model, "messages": [{"role": "user", "content": "Write a long story of 500 words."}], "stream": True, "think": think, "keep_alive": "10m", "options": {"num_ctx": num_ctx, "num_predict": 512}}
        with _httpx.Client(timeout=_httpx.Timeout(30, read=30)) as client:
            with client.stream("POST", f"{OLLAMA}/api/chat", json=payload) as resp:
                for i, line in enumerate(resp.iter_lines()):
                    if i >= 2:
                        t_cancel = time.monotonic()
                        break
                cancel_latency_s = round(time.monotonic() - t_cancel, 4) if 't_cancel' in locals() else None
                cancelled = True
    except Exception as e:
        cancelled = False
        cancel_latency_s = round(time.monotonic() - t0, 4)
    return {"cancelled": cancelled, "cancel_latency_s": cancel_latency_s, "cancel_total_s": round(time.monotonic()-t0, 4)}

if __name__ == "__main__":
    import argparse, tomllib
    ap = argparse.ArgumentParser(); ap.add_argument("--profiles", default="config/benchmark_profiles.toml"); ap.add_argument("--reps", type=int, default=2)
    args = ap.parse_args()
    profiles = tomllib.load(open(args.profiles, "rb")).get("profiles", {})
    version = ollama_version()
    print(f"Ollama {version} @ {OLLAMA}")
    all_results = []
    for name, cfg in profiles.items():
        model = cfg["model"]; ctx = cfg["ctx"]; think = cfg.get("thinking", False)
        keep_alive = cfg.get("keep_alive", "10m")
        print(f"\n=== {name}: {model} ctx={ctx} think={think} keep_alive={keep_alive} ===")
        digest = model_digest(model)
        print(f" digest {str(digest.get('digest','?'))[:16]}")
        residency = model_residency(model)
        print(f" residency before: {residency}")
        for rep in range(args.reps):
            if rep == 0:
                res = cold_load(model, num_ctx=ctx, think=think)
            elif rep == 1:
                res = stream_once(model, num_ctx=ctx, think=think, num_predict=128, prompt="Tell me something interesting in two conversational sentences.", keep_alive=keep_alive, label="warm")
            else:
                # cached: immediate repeat hits KV cache
                res = stream_once(model, num_ctx=ctx, think=think, num_predict=128, prompt="Tell me something interesting in two conversational sentences.", keep_alive=keep_alive, label="cached")
            res.update({"profile": name, "rep": rep, "model": model, "num_ctx": ctx, "think": think, "ollama_version": version, "digest": digest.get("digest"), "ts": time.time()})
            print(f"  rep{rep} [{res.get('label')}]: tt_event={res.get('tt_first_event_s')} tt_content={res.get('tt_first_content_s')} tt_phrase={res.get('tt_first_phrase_s')} total={res.get('total_s')} tok={res.get('tokens')} gen_tps={res.get('tokens_per_second')} prompt_tps={res.get('prompt_throughput_tps')} vram={res.get('snap_after',{}).get('vram_used_mb')} err={str(res.get('error',''))[:60]}")
            all_results.append(res)
            time.sleep(0.5)
    # cancellation behavior
    print("\n=== cancellation behavior ===")
    # use first profile for cancel test
    first_cfg = next(iter(profiles.values())) if profiles else {"model": "lisa-uncensored:latest", "ctx": 4096, "thinking": False}
    cancel_res = cancel_test(first_cfg["model"], num_ctx=first_cfg.get("ctx", 4096), think=first_cfg.get("thinking", False))
    print(f" cancel: {cancel_res}")
    all_results.append({"profile": "_cancel", "cancel": cancel_res, "ts": time.time()})

    ts = time.strftime("%Y%m%d_%H%M%S")
    raw_path = OUT_RAW / f"bench_{ts}.json"
    raw_path.write_text(json.dumps(all_results, indent=2))
    print(f"Wrote {raw_path}")
    report = OUT_REPORTS / f"report_{ts}.md"
    lines = [f"# Benchmark {ts}", f"Ollama {version}", "", "| profile | rep | label | tt_event_s | tt_content_s | tt_phrase_s | total_s | tokens | gen_tps | prompt_tps | vram_mb | peak_vram_mb |", "|---|---|---|---|---|---|---|---|---|---|---|---|"]
    for r in all_results:
        if "cancel" in r:
            continue
        lines.append(f"| {r['profile']} | {r['rep']} | {r.get('label','')} | {r.get('tt_first_event_s','')} | {r.get('tt_first_content_s','')} | {r.get('tt_first_phrase_s','')} | {r.get('total_s','')} | {r.get('tokens','')} | {r.get('tokens_per_second','')} | {r.get('prompt_throughput_tps','')} | {r.get('snap_after',{}).get('vram_used_mb','')} | {r.get('peak_vram_dedicated_mb','')} |")
    # paging & residency summary
    lines += ["", "## Paging & Residency", ""]
    for r in all_results:
        if "snap_after" in r:
            lines.append(f"- {r['profile']} rep{r['rep']} paging={r['snap_after'].get('page_used_mb')}MB commit={r['snap_after'].get('commit_percent')}% residency_after={r.get('residency_after')}")
    lines += ["", f"## Cancellation", f"- {cancel_res}"]
    report.write_text("\n".join(lines))
    print(f"Wrote {report}")
