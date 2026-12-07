// tasks.js — the shared task queue (bounded autonomy).
// Each task: owner, purpose, risk, cost, allowed tools, sandbox, stop condition, status.
const fs = require('fs');
const path = require('path');

const TASK_STATUS = ['open', 'running', 'blocked', 'done', 'failed', 'cancelled'];

class TaskQueue {
  constructor(brainDir) {
    this.file = path.join(brainDir, 'tasks.json');
    this._t = null;
  }
  load() {
    if (this._t) return this._t;
    try { this._t = JSON.parse(fs.readFileSync(this.file, 'utf8')); }
    catch { this._t = []; }
    if (!Array.isArray(this._t)) this._t = [];
    return this._t;
  }
  save() {
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    fs.writeFileSync(this.file, JSON.stringify(this._t, null, 2));
  }
  add(task = {}) {
    const t = this.load();
    const item = {
      id: 't' + Date.now().toString(36) + Math.random().toString(36).slice(2, 5),
      owner: task.owner || 'kim',
      purpose: String(task.purpose || ''),
      risk: task.risk || 'read',
      cost: task.cost || 0,
      allowedTools: task.allowedTools || [],
      sandbox: task.sandbox || 'workspace',
      stopCondition: task.stopCondition || '',
      status: 'open',
      createdAt: Date.now(),
    };
    t.push(item);
    this.save();
    return item;
  }
  list() { return this.load(); }
  update(id, patch) {
    const t = this.load();
    const e = t.find(x => x.id === id);
    if (!e) return { ok: false, error: 'not found' };
    if (patch.status && !TASK_STATUS.includes(patch.status)) return { ok: false, error: 'bad status' };
    Object.assign(e, patch);
    this.save();
    return { ok: true, task: e };
  }
  complete(id) { return this.update(id, { status: 'done' }); }
}

module.exports = { TaskQueue, TASK_STATUS };
