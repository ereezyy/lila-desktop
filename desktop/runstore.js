// runstore.js — durable task state. Every multi-step job is a run with steps,
// statuses, evidence and a resume point, persisted to brain/runs/<id>.json.
// Surviving a restart is the whole point: a run that was mid-flight when the app
// died comes back as `interrupted` with the unknown step called out.
const fs = require('fs');
const path = require('path');

const RUN_STATUS = ['running', 'waiting_input', 'waiting_approval', 'done', 'partial', 'interrupted', 'failed', 'cancelled'];
const STEP_STATUS = ['pending', 'running', 'ok', 'blocked', 'needs_input', 'error', 'unknown', 'cancelled', 'skipped'];

const iso = (ts) => new Date(ts).toISOString();

class RunStore {
  constructor(dir) {
    this.dir = path.join(dir, 'runs');
    fs.mkdirSync(this.dir, { recursive: true });
    this._run = null;
  }

  file(id) { return path.join(this.dir, `${id}.json`); }

  start({ goal, kind = 'task', domains = [] }) {
    const id = 'r' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
    const run = {
      id,
      goal: String(goal || ''),
      kind,
      domains,
      status: 'running',
      createdAt: Date.now(),
      updatedAt: Date.now(),
      steps: [],
      blocked_capabilities: [],
      evidence: [],
      question: null,
      spoken: null,
      summary: null,
    };
    this.save(run);
    this._run = run;
    return run;
  }

  save(run) {
    run.updatedAt = Date.now();
    fs.mkdirSync(this.dir, { recursive: true });
    fs.writeFileSync(this.file(run.id), JSON.stringify(run, null, 2));
    if (this._run && this._run.id === run.id) this._run = run;
    return run;
  }

  get(id) {
    if (this._run && this._run.id === id) return this._run;
    try { return JSON.parse(fs.readFileSync(this.file(id), 'utf8')); } catch { return null; }
  }

  list(limit = 10) {
    try {
      return fs.readdirSync(this.dir)
        .filter(f => f.endsWith('.json'))
        .map(f => { try { return JSON.parse(fs.readFileSync(path.join(this.dir, f), 'utf8')); } catch { return null; } })
        .filter(Boolean)
        .sort((a, b) => b.updatedAt - a.updatedAt)
        .slice(0, limit);
    } catch { return []; }
  }

  active() { return this.list(1).find(r => ['running', 'waiting_input', 'waiting_approval'].includes(r.status)) || null; }

  addStep(run, { tool, args = {}, mode = 'read', id = null }) {
    const step = {
      id: id || 's' + (run.steps.length + 1),
      tool,
      args,
      mode,
      status: 'pending',
      startedAt: null,
      endedAt: null,
      result: null,
      error: null,
      evidence: null,
      note: null,
    };
    run.steps.push(step);
    this.save(run);
    return step;
  }

  updateStep(run, stepId, patch) {
    const s = run.steps.find(x => x.id === stepId);
    if (!s) return null;
    Object.assign(s, patch);
    if (patch.status && ['ok', 'blocked', 'error', 'unknown', 'cancelled', 'needs_input'].includes(patch.status) && !s.endedAt) {
      s.endedAt = Date.now();
    }
    if (patch.evidence) {
      run.evidence = run.evidence.filter(e => e.step !== stepId).concat([{ step: stepId, tool: s.tool, ...patch.evidence }]);
    }
    this.save(run);
    return s;
  }

  finish(run, { status, spoken, summary }) {
    run.status = status;
    run.spoken = spoken != null ? spoken : run.spoken;
    run.summary = summary || run.summary;
    run.finishedAt = Date.now();
    return this.save(run);
  }

  // Called at startup. Anything that was `running` when the process died is not
  // still running now — mark it, keep the evidence, and hand back a resume view.
  reconcile() {
    const out = { interrupted: [], active: null };
    for (const run of this.list(50)) {
      if (run.status === 'running') {
        for (const s of run.steps) {
          if (s.status === 'running') {
            s.status = 'unknown';
            s.note = 'app restarted while this step was in flight — outcome must be checked with the provider';
            s.endedAt = Date.now();
          }
        }
        run.status = 'interrupted';
        run.updatedAt = Date.now();
        this.save(run);
        out.interrupted.push(run);
      } else if (['waiting_input', 'waiting_approval'].includes(run.status) && !out.active) {
        out.active = run;
      }
    }
    return out;
  }

  resumeView(run) {
    const done = run.steps.filter(s => ['ok', 'blocked', 'error', 'unknown', 'cancelled'].includes(s.status));
    const pending = run.steps.filter(s => ['pending', 'running'].includes(s.status));
    return {
      id: run.id,
      goal: run.goal,
      status: run.status,
      question: run.question,
      completed: done.map(s => ({ id: s.id, tool: s.tool, status: s.status, evidence: s.evidence })),
      remaining: pending.map(s => ({ id: s.id, tool: s.tool })),
      evidence: run.evidence,
      updatedAt: run.updatedAt,
      updated_iso: iso(run.updatedAt),
    };
  }
}

module.exports = { RunStore, RUN_STATUS, STEP_STATUS };
