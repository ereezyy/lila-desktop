"""Resource monitor — NVML via nvidia-ml-py + Windows counters + Ollama telemetry. WDDM-safe.
Uses nvidia-ml-py (import pynvml) — pynvml standalone package is deprecated.
"""
import time
import psutil

HAS_NVML = False
pynvml = None
try:
    import pynvml as _pynvml
    _pynvml.nvmlInit()
    pynvml = _pynvml
    HAS_NVML = True
except Exception:
    HAS_NVML = False

def _nvml_snapshot():
    out = {}
    if not HAS_NVML:
        out["vram_used_mb"] = None
        out["nvml_available"] = False
        return out
    try:
        h = pynvml.nvmlDeviceGetHandleByIndex(0)
        mem = pynvml.nvmlDeviceGetMemoryInfo(h)
        util = pynvml.nvmlDeviceGetUtilizationRates(h)
        out["vram_used_mb"] = mem.used // 1024 // 1024
        out["vram_total_mb"] = mem.total // 1024 // 1024
        out["vram_free_mb"] = mem.free // 1024 // 1024
        out["gpu_util_pct"] = util.gpu
        out["nvml_available"] = True
        try:
            out["gpu_temp_c"] = pynvml.nvmlDeviceGetTemperature(h, pynvml.NVML_TEMPERATURE_GPU)
        except Exception:
            out["gpu_temp_c"] = None
        # WDDM: dedicated vs shared — BAR1 as proxy for dedicated paging, peak sampled externally
        try:
            bar1 = pynvml.nvmlDeviceGetBAR1MemoryInfo(h)
            out["vram_bar1_used_mb"] = bar1.bar1Used // 1024 // 1024
        except Exception:
            out["vram_bar1_used_mb"] = None
        # peak placeholders filled by polling sampler
        out["vram_peak_dedicated_mb"] = None
        out["vram_peak_shared_mb"] = None
    except Exception as e:
        out["nvml_error"] = str(e)
        out["nvml_available"] = True
    return out

def snapshot():
    """Return dict with vram, ram, paging. Unavailable -> None, not 0."""
    out = {"ts_monotonic": time.monotonic(), "ts_wall": time.time()}
    out.update(_nvml_snapshot())
    vm = psutil.virtual_memory()
    out["ram_used_mb"] = (vm.total - vm.available) // 1024 // 1024
    out["ram_avail_mb"] = vm.available // 1024 // 1024
    out["ram_total_mb"] = vm.total // 1024 // 1024
    out["ram_percent"] = vm.percent
    try:
        swap = psutil.swap_memory()
        out["page_used_mb"] = swap.used // 1024 // 1024
        out["page_total_mb"] = swap.total // 1024 // 1024
        out["commit_percent"] = swap.percent
    except Exception:
        pass
    # paging pressure heuristic
    try:
        if out.get("commit_percent") is not None:
            out["paging_pressure"] = "high" if out["commit_percent"] > 80 else "normal"
    except Exception:
        pass
    out["cpu_percent"] = psutil.cpu_percent(interval=None)
    return out

def poll_peak(duration_s=2.0, interval_s=0.05):
    peak = None
    if not HAS_NVML:
        return None
    try:
        h = pynvml.nvmlDeviceGetHandleByIndex(0)
        end = time.monotonic() + duration_s
        while time.monotonic() < end:
            mem = pynvml.nvmlDeviceGetMemoryInfo(h)
            used = mem.used // 1024 // 1024
            peak = max(peak, used) if peak is not None else used
            time.sleep(interval_s)
    except Exception:
        pass
    return peak

if __name__ == "__main__":
    import json
    print(json.dumps(snapshot(), indent=2))
