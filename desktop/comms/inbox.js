// comms/inbox.js — the approval / question queue that survives restarts.
// One item = one decision he owes. Decisions are idempotent (a double click
// cannot send twice) and expire instead of hanging forever.
const fs = require('fs');
const path = require('path');

const OPEN = ['pending'];
const ITEM_TTL_MS = 24 * 60 * 60 * 1000;

class Inbox {
  constructor(brainDir, { onApprove, onDeny, ttlMs = ITEM_TTL_MS } = {}) {
    this.file = path.join(brainDir, 'inbox.json');
    this.ttlMs = ttlMs;
    this.onApprove = onApprove || (async () => ({}));
    this.onDeny = onDeny || (async () => ({}));
    this._items = null;
  }

  load() {
    if (this._items) return this._items;
    try {
      const raw = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      this._items = Array.isArray(raw) ? raw : (raw.items || []);
    } catch { this._items = []; }
    if (!Array.isArray(this._items)) this._items = [];
    return this._items;
  }

  save() {
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    fs.writeFileSync(this.file, JSON.stringify({ items: this._items }, null, 2));
    return this._items;
  }

  // kind: 'approval' | 'question' | 'result'
  add({ kind, runId, tool = null, effect = null, account = null, destination = null, content = null, question = null, brief = null }) {
    const items = this.load();
    const dup = items.find(i => i.status === 'pending' && i.kind === kind && i.runId === runId && i.tool === tool);
    if (dup) return dup;
    const item = {
      id: 'i' + Date.now().toString(36) + Math.random().toString(36).slice(2, 5),
      kind, runId, tool, effect, account, destination,
      content: content ? String(content).slice(0, 4000) : null,
      question: question || null,
      brief: brief ? { id: brief.id, text: brief.text } : null,
      status: 'pending',
      createdAt: Date.now(),
      expiresAt: Date.now() + this.ttlMs,
      decidedAt: null,
      note: null,
    };
    items.unshift(item);
    if (items.length > 200) items.length = 200;
    this.save();
    return item;
  }

  // expire anything past its window; called on every read
  sweep(now = Date.now()) {
    let changed = false;
    for (const i of this.load()) {
      if (i.status === 'pending' && i.expiresAt < now) { i.status = 'expired'; changed = true; }
    }
    if (changed) this.save();
    return this.load();
  }

  pending() { return this.sweep().filter(i => i.status === 'pending'); }
  all(limit = 30) { return this.sweep().slice(0, limit); }
  get(id) { return this.load().find(i => i.id === id) || null; }

  async decide(id, action, note = null) {
    const item = this.get(id);
    if (!item) return { ok: false, error: 'no such item' };
    if (!OPEN.includes(item.status)) {
      // already decided — report the first decision, never re-execute
      return { ok: true, alreadyDecided: true, status: item.status, decidedAt: item.decidedAt, item };
    }
    if (item.expiresAt < Date.now()) {
      item.status = 'expired';
      this.save();
      return { ok: false, error: 'expired', item };
    }
    if (!['approve', 'deny'].includes(action)) return { ok: false, error: 'action must be approve or deny' };

    item.status = action === 'approve' ? 'approved' : 'denied';
    item.decidedAt = Date.now();
    item.note = note;
    this.save();

    try {
      const result = action === 'approve'
        ? await this.onApprove(item)
        : await this.onDeny(item);
      item.result = result && typeof result === 'object' ? result : { value: result };
      this.save();
      return { ok: true, item, result };
    } catch (e) {
      item.status = 'failed';
      item.result = { error: e.message };
      this.save();
      return { ok: false, error: e.message, item };
    }
  }
}

module.exports = { Inbox, ITEM_TTL_MS };
