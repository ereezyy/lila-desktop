// comms/priorities.js — his standing intent, in one small file.
// Priorities do two jobs: they steer what the agent leads with, and they appear
// in every brief so a result arrives attached to the reason it matters.
// Scopes keep YMCA work and personal projects from bleeding into each other.
const fs = require('fs');
const path = require('path');

const SCOPES = ['work', 'personal', 'all'];

class Priorities {
  constructor(brainDir) {
    this.file = path.join(brainDir, 'priorities.json');
    this._p = null;
  }

  load() {
    if (this._p) return this._p;
    try {
      const raw = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      this._p = Array.isArray(raw) ? raw : (raw.priorities || []);
    } catch { this._p = []; }
    if (!Array.isArray(this._p)) this._p = [];
    return this._p;
  }

  save() {
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    fs.writeFileSync(this.file, JSON.stringify({ priorities: this._p }, null, 2));
    return this._p;
  }

  list(scope = null) {
    const all = this.load();
    return scope ? all.filter(p => p.scope === scope || p.scope === 'all') : all;
  }

  add(text, { weight = 1, scope = 'all', source = 'user' } = {}) {
    const t = String(text || '').trim();
    if (!t) return { ok: false, error: 'empty priority' };
    if (!SCOPES.includes(scope)) return { ok: false, error: `scope must be one of ${SCOPES.join(', ')}` };
    const p = this.load();
    const dupe = p.find(x => x.text.toLowerCase() === t.toLowerCase());
    if (dupe) return { ok: true, priority: dupe, duplicate: true };
    const item = { id: 'p' + Date.now().toString(36) + Math.random().toString(36).slice(2, 5), text: t, weight: Number(weight) || 1, scope, source, createdAt: Date.now() };
    p.push(item);
    this.save();
    return { ok: true, priority: item };
  }

  remove(id) {
    const p = this.load();
    const i = p.findIndex(x => x.id === id);
    if (i === -1) return { ok: false, error: 'not found' };
    const [gone] = p.splice(i, 1);
    this.save();
    return { ok: true, removed: gone };
  }

  // the line the agent sees in its system prompt
  promptLine(scope = null) {
    const list = this.list(scope).slice(0, 6);
    if (!list.length) return '';
    return 'HIS STANDING PRIORITIES: ' + list.map(p => `${p.text}${p.scope !== 'all' ? ` [${p.scope}]` : ''}`).join('; ') +
      '. When a request serves one of these, say so in one clause. Never invent a new priority.';
  }
}

module.exports = { Priorities, SCOPES };
