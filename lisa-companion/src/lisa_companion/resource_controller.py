"""Resource arbitration controller — P0.8 Full Guard (BRING HER ONLINE)
Maintain warm lisa-uncensored@4096 residency, prevent context churn, enforce single-request, reject dual-model load.
Uses NVML + psutil + Windows paging, with hysteresis to avoid flapping.
Workload admission controller, lease manager, priority scheduler, residency tracker,
pressure state machine (NORMAL/CONSTRAINED/CRITICAL/RECOVERY), cancellation manager,
recovery controller, telemetry recorder, hysteresis, protect unrelated processes.
Configurable headroom from measured workload (21.7GB VRAM, 2.3GB free).
"""
from __future__ import annotations
import time, threading, collections, uuid
from dataclasses import dataclass, field, asdict
from enum import Enum
from typing import Optional, Dict, Any, List, Callable
from tools.monitor_resources import snapshot

class PressureState(str, Enum):
    NORMAL = "NORMAL"
    CONSTRAINED = "CONSTRAINED"
    CRITICAL = "CRITICAL"
    RECOVERY = "RECOVERY"

@dataclass
class HeadroomConfig:
    vram_total_mb: int = 24576
    vram_workload_mb: int = 22200
    vram_free_measured_mb: int = 2376
    vram_headroom_mb: int = 1500
    ram_headroom_mb: int = 1536
    hysteresis_s: float = 5.0
    constrained_vram_free_pct: float = 8.0
    critical_vram_free_pct: float = 4.0
    constrained_ram_pct: float = 85.0
    critical_ram_pct: float = 92.0
    recovery_hold_s: float = 10.0
    warm_model: str = "lisa-uncensored:latest"
    warm_ctx: int = 4096

@dataclass
class Lease:
    id: str
    workload: str
    priority: int
    need_vram_mb: int = 0
    ttl_s: float = 60
    created_monotonic: float = field(default_factory=time.monotonic)
    expires_monotonic: float = field(default_factory=lambda: time.monotonic()+60)
    expires: float = 0  # compat alias
    owner_pid: Optional[int] = None
    cancel_token: Optional[str] = None
    def is_expired(self, now=None):
        return (now or time.monotonic()) > self.expires_monotonic
    def __post_init__(self):
        if self.expires == 0:
            self.expires = self.expires_monotonic

@dataclass
class TelemetryEvent:
    ts_wall: float
    ts_mono: float
    state: str
    workload: str
    action: str
    vram_used_mb: Optional[int]
    vram_free_mb: Optional[int]
    ram_percent: Optional[float]
    detail: str = ""

class TelemetryRecorder:
    def __init__(self, maxlen=1000):
        self.events = collections.deque(maxlen=maxlen)
        self._lock = threading.Lock()
    def record(self, state, workload, action, snap, detail=""):
        ev = TelemetryEvent(time.time(), time.monotonic(), state, workload, action, snap.get("vram_used_mb"), snap.get("vram_free_mb"), snap.get("ram_percent"), detail)
        with self._lock: self.events.append(ev)
        return ev
    def recent(self, n=20):
        with self._lock: return [asdict(e) for e in list(self.events)[-n:]]
    def export(self):
        with self._lock: return [asdict(e) for e in self.events]

class CancellationManager:
    def __init__(self):
        self._tokens: Dict[str, threading.Event] = {}
        self._lock = threading.Lock()
    def create_token(self, lease_id: str) -> str:
        tid = f"cancel-{lease_id}-{uuid.uuid4().hex[:6]}"
        with self._lock: self._tokens[tid] = threading.Event()
        return tid
    def cancel(self, token: str) -> bool:
        with self._lock:
            ev = self._tokens.get(token)
            if ev: ev.set(); return True
        return False
    def is_cancelled(self, token: str) -> bool:
        with self._lock:
            ev = self._tokens.get(token)
            return ev.is_set() if ev else False
    def discard(self, token: str):
        with self._lock: self._tokens.pop(token, None)

class ResidencyTracker:
    def __init__(self, cfg: HeadroomConfig):
        self.cfg=cfg; self.warm_model=cfg.warm_model; self.warm_ctx=cfg.warm_ctx
        self.resident=False; self.last_verified=0; self.evictions=0; self._lock=threading.Lock()
    def mark_resident(self, model: str, ctx: int):
        with self._lock:
            if model==self.warm_model and ctx!=self.warm_ctx:
                raise ValueError(f"Context reallocation denied: warm ctx={self.warm_ctx}, requested {ctx}")
            if model==self.warm_model and ctx==self.warm_ctx:
                self.resident=True; self.last_verified=time.monotonic()
    def mark_evicted(self):
        with self._lock: self.resident=False; self.evictions+=1
    def check_residency(self): 
        with self._lock: return {"warm_model":self.warm_model,"warm_ctx":self.warm_ctx,"resident":self.resident,"last_verified":self.last_verified,"evictions":self.evictions}
    def admission_guard(self, model: str, ctx=None):
        large={"lisa-uncensored","lisa-uncensored:latest","lisa","deliberative-llm"}
        if model!=self.warm_model and model in large:
            return False, f"deny secondary model load '{model}' — protect warm {self.warm_model}@{self.warm_ctx}"
        if ctx is not None and ctx!=self.warm_ctx and model==self.warm_model:
            return False, f"prevent context reallocation: warm ctx={self.warm_ctx}, requested {ctx}"
        return True, "residency ok"

class PressureStateMachine:
    def __init__(self, cfg: HeadroomConfig, telemetry: TelemetryRecorder):
        self.cfg=cfg; self.telemetry=telemetry; self.state=PressureState.NORMAL; self._last_transition=time.monotonic(); self._recovery_enter=None; self._consecutive_normal=0; self._lock=threading.Lock(); self.on_critical=None; self.on_recovery_complete=None
    def evaluate(self, snap: dict) -> PressureState:
        vram_free=snap.get("vram_free_mb"); vram_total=snap.get("vram_total_mb") or self.cfg.vram_total_mb; ram_pct=snap.get("ram_percent") or 0
        free_pct=(vram_free/vram_total*100) if vram_free is not None else 100
        if free_pct < self.cfg.critical_vram_free_pct or ram_pct >= self.cfg.critical_ram_pct: raw=PressureState.CRITICAL
        elif free_pct < self.cfg.constrained_vram_free_pct or ram_pct >= self.cfg.constrained_ram_pct: raw=PressureState.CONSTRAINED
        else: raw=PressureState.NORMAL
        now=time.monotonic()
        with self._lock:
            if raw!=self.state:
                if raw==PressureState.CRITICAL: return self._transition(PressureState.CRITICAL, snap, now)
                if now-self._last_transition < self.cfg.hysteresis_s: return self.state
                if self.state==PressureState.CRITICAL and raw in (PressureState.NORMAL, PressureState.CONSTRAINED): return self._transition(PressureState.RECOVERY, snap, now)
                return self._transition(raw, snap, now)
            else:
                if self.state==PressureState.RECOVERY:
                    if self._recovery_enter and (now-self._recovery_enter) >= self.cfg.recovery_hold_s:
                        if raw==PressureState.NORMAL:
                            self._consecutive_normal+=1
                            if self._consecutive_normal>=2:
                                nxt=self._transition(PressureState.NORMAL, snap, now)
                                if self.on_recovery_complete:
                                    try: self.on_recovery_complete(snap)
                                    except: pass
                                return nxt
                        else: self._consecutive_normal=0
                    if raw==PressureState.CONSTRAINED and self._recovery_enter and (now-self._recovery_enter) > self.cfg.hysteresis_s:
                        return self._transition(PressureState.CONSTRAINED, snap, now)
                else: self._consecutive_normal=0
                return self.state
    def _transition(self, new_state, snap, now):
        old=self.state; self.state=new_state; self._last_transition=now
        if new_state==PressureState.RECOVERY: self._recovery_enter=now; self._consecutive_normal=0
        elif new_state==PressureState.CRITICAL and self.on_critical:
            try: self.on_critical(snap)
            except: pass
        self.telemetry.record(old.value, "system", "pressure_change", snap, f"{old.value}->{new_state.value}")
        return new_state
    def force_recovery(self, snap):
        with self._lock: return self._transition(PressureState.RECOVERY, snap, time.monotonic())

PRIORITY_MAP={"audio":1,"conversation":2,"render":3,"bg":4,"nonessential":5,"asr":1,"tts":1,"deliberative":4}

class ResourceController:
    def __init__(self, cfg=None, vram_headroom_mb=None, ram_headroom_mb=None, hysteresis_s=None):
        # compat: allow old constructor args
        if cfg is None:
            cfg=HeadroomConfig()
            if vram_headroom_mb is not None: cfg.vram_headroom_mb=vram_headroom_mb
            if ram_headroom_mb is not None: cfg.ram_headroom_mb=ram_headroom_mb
            if hysteresis_s is not None: cfg.hysteresis_s=hysteresis_s
        self.cfg=cfg
        self.vram_headroom_mb=cfg.vram_headroom_mb
        self.ram_headroom_mb=cfg.ram_headroom_mb
        self.hysteresis_s=cfg.hysteresis_s
        self.leases: Dict[str, Lease]={}
        self.lock=threading.RLock()
        self.history=collections.deque(maxlen=200)
        self.telemetry=TelemetryRecorder()
        self.residency=ResidencyTracker(cfg)
        self.state_machine=PressureStateMachine(cfg, self.telemetry)
        self.cancellation=CancellationManager()
        self.conversation_active=False
        self.last_pressure=0.0
        self._suspended: List[Lease]=[]
        self.state_machine.on_critical=self._on_critical
        self.state_machine.on_recovery_complete=self._on_recovery_complete
    def _on_critical(self, snap):
        with self.lock:
            candidates=sorted(self.leases.values(), key=lambda l: (-l.priority, l.expires_monotonic))
            for lease in candidates:
                if lease.priority>=4:
                    self._cancel_lease(lease.id, reason="CRITICAL pressure — low priority shed")
                    self._suspended.append(lease)
    def _on_recovery_complete(self, snap): pass
    def _cancel_lease(self, lease_id, reason):
        lease=self.leases.pop(lease_id, None)
        if lease:
            if lease.cancel_token: self.cancellation.cancel(lease.cancel_token)
            if lease.workload=="conversation": self.conversation_active=False
            try: snap=snapshot()
            except: snap={}
            self.telemetry.record(self.state_machine.state.value, lease.workload, "cancelled", snap, reason)
    def current_state(self): return self.state_machine.state.value
    def poll_pressure(self):
        snap=snapshot(); state=self.state_machine.evaluate(snap); return state, snap
    def check(self, workload="conversation", priority=None, need_vram_mb=0, need_ram_mb=0, model=None, ctx=None):
        snap=snapshot(); state=self.state_machine.evaluate(snap)
        if priority is None: priority=PRIORITY_MAP.get(workload, 3)
        if state==PressureState.CRITICAL and priority>1:
            return False, f"CRITICAL pressure — only audio admitted (state={state.value})", snap
        elif state==PressureState.CONSTRAINED and priority>=5:
            return False, f"CONSTRAINED — nonessential denied (state={state.value})", snap
        elif state==PressureState.RECOVERY and priority>=4:
            return False, "RECOVERY — throttled, bg denied until stable", snap
        free_vram=snap.get("vram_free_mb"); avail_ram=snap.get("ram_avail_mb")
        # VRAM headroom: allow conversation with already-resident model (no additional VRAM needed)
        vram_needed = self.cfg.vram_headroom_mb + need_vram_mb
        if free_vram is not None and free_vram < vram_needed:
            # Check if this is conversation with warm model - model already in VRAM, no additional allocation needed
            if workload == "conversation" and model == self.cfg.warm_model:
                # Model already resident, conversation only needs compute not additional VRAM
                pass  # allow
            else:
                return False, f"VRAM headroom: free {free_vram}MB < need {vram_needed}MB", snap
        # RAM headroom only for workloads that declare need_ram_mb > 0 (e.g. model loading)
        if need_ram_mb > 0 and avail_ram is not None and avail_ram < (self.cfg.ram_headroom_mb + need_ram_mb):
            return False, f"RAM headroom: avail {avail_ram}MB < need {self.cfg.ram_headroom_mb+need_ram_mb}MB", snap
        if model:
            ok, reason=self.residency.admission_guard(model, ctx)
            if not ok: return False, reason, snap
        if ctx is not None and ctx!=self.cfg.warm_ctx:
            if workload in ("conversation","deliberative"):
                return False, f"prevent context reallocation: warm {self.cfg.warm_ctx}, requested {ctx}", snap
        if workload=="conversation" and self.conversation_active:
            return False, "conversational inference already active (single-request)", snap
        if workload in ("conversation","deliberative"):
            with self.lock:
                if any(l.workload in ("conversation","deliberative") for l in self.leases.values()):
                    return False, "refuse dual large-model load — keep warm residency", snap
        with self.lock:
            if len(self.leases)>=4:
                lowest=max(self.leases.values(), key=lambda l: l.priority) if self.leases else None
                if lowest and priority < lowest.priority:
                    self._cancel_lease(lowest.id, reason=f"preempted by higher priority {workload} p={priority}")
                elif lowest:
                    return False, f"scheduler at capacity — priority {priority} not sufficient to preempt", snap
        ram_pct=snap.get("ram_percent",0)
        # Paging pressure applies to workloads that allocate host RAM (model
        # load / buffers). A warm-model conversation is compute-only: the model
        # is already resident in VRAM, so a transient RAM spike (idle baseline
        # ~88%, cold-reload spikes past 92%) must not permanently starve turns.
        if ram_pct > 92 and not (workload == "conversation" and model == self.cfg.warm_model):
            now=time.monotonic()
            if now-self.last_pressure > self.cfg.hysteresis_s:
                self.last_pressure=now
                return False, f"paging pressure: RAM {ram_pct}%", snap
        return True, "admitted", snap
    def acquire(self, workload, priority=None, ttl_s=60, need_vram_mb=0, need_ram_mb=0, model=None, ctx=None):
        if priority is None: priority=PRIORITY_MAP.get(workload, 3)
        ok, reason, snap=self.check(workload, priority, need_vram_mb, need_ram_mb, model=model, ctx=ctx)
        if not ok:
            self.telemetry.record(self.state_machine.state.value, workload, "denied", snap, reason)
            return ok, reason, snap
        with self.lock:
            lid=f"{workload}-{uuid.uuid4().hex[:8]}-{time.monotonic():.1f}"
            expires=time.monotonic()+ttl_s
            token=self.cancellation.create_token(lid)
            lease=Lease(id=lid, workload=workload, priority=priority, need_vram_mb=need_vram_mb, ttl_s=ttl_s, created_monotonic=time.monotonic(), expires_monotonic=expires, expires=expires, cancel_token=token)
            self.leases[lid]=lease
            if workload=="conversation": self.conversation_active=True
        self.history.append((time.time(), workload, "acquire", snap.get("vram_used_mb")))
        self.telemetry.record(self.state_machine.state.value, workload, "admitted", snap, lid)
        return True, lid, snap
    def release(self, lease_id):
        with self.lock:
            lease=self.leases.pop(lease_id, None)
            if lease:
                if lease.cancel_token: self.cancellation.discard(lease.cancel_token)
                if lease.workload=="conversation": self.conversation_active=False
                self.history.append((time.time(), lease.workload, "release", None))
                try: snap=snapshot()
                except: snap={}
                self.telemetry.record(self.state_machine.state.value, lease.workload, "released", snap, lease_id)
                return True
        return False
    def cancel(self, lease_id, reason="user cancellation"):
        with self.lock:
            if lease_id in self.leases: self._cancel_lease(lease_id, reason); return True
        return False
    def heartbeat(self):
        now=time.monotonic(); expired=[]
        with self.lock:
            for lid, lease in list(self.leases.items()):
                if lease.is_expired(now):
                    expired.append(lid)
                    if lease.cancel_token: self.cancellation.discard(lease.cancel_token)
                    if lease.workload=="conversation": self.conversation_active=False
            for lid in expired: self.leases.pop(lid, None)
        if expired:
            try: snap=snapshot()
            except: snap={}
            for lid in expired: self.telemetry.record(self.state_machine.state.value, "system", "expired", snap, lid)
        try: self.poll_pressure()
        except: pass
        return expired
    def protect_unrelated_processes(self): return "invariant: only lease cancellation tokens are signalled; no OS process termination"

controller=ResourceController()
if __name__=="__main__":
    import json; s=snapshot(); print(json.dumps(s,indent=2)); print(f"state={controller.current_state()} warm_ctx={controller.cfg.warm_ctx} headroom VRAM {controller.cfg.vram_headroom_mb}MB RAM {controller.cfg.ram_headroom_mb}MB")
    ok,lid,snap=controller.acquire("conversation", need_vram_mb=300); print(f"acquire conversation: {ok} {lid}")
    ok2,reason,_=controller.check("deliberative"); print(f"deliberative while conversing: {ok2} {reason}")
    ok3,reason3,_=controller.check("conversation", ctx=8192); print(f"ctx 8192 reallocation: {ok3} {reason3}")
    ok4,reason4,_=controller.check("conversation", model="lisa"); print(f"secondary large model: {ok4} {reason4}")
    controller.release(lid); print("released; telemetry", controller.telemetry.recent(3))
