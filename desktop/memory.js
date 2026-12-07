// memory.js — Kim's long-term memory + consolidation engine.
// Pure Node (no Electron) so it's testable standalone.
// Storage under brain/:  memory.json (structured) + log.ndjson (conversation).
const fs = require('fs');
const path = require('path');
const { embed, cosine } = require('./local');

// Hard sensitivity filter: never persist fabricated/harmful/illegal content as memory.
// Conservative on purpose — over-blocking is safer than storing a poisoned "fact".
const SENSITIVE = /\b(minor|underage|under[- ]?age|pedophil|child porn|\bcp\b|13[- ]?year[- ]?old|14[- ]?year[- ]?old|15[- ]?year[- ]?old|16[- ]?year[- ]?old|17[- ]?year[- ]?old|nitrous|meth|heroin|cocaine|fentanyl|rape|sexual assault|self[- ]?harm|suicid)\b/i;
function isSensitive(text) {
  return SENSITIVE.test(String(text || ''));
}

function defaultMemory() {
  return {
    version: 2,
    meta: { turnsSinceConsolidation: 0 },
    user: { name: null, notes: [], likes: [], dislikes: [], corrections: [] },
    memories: [],   // { text, ts } — durable facts (general + relationship)
    lessons: [],    // { text, ts } — behavioral lessons about being a good companion
    self: { notes: [], lastConsolidatedAt: null },
  };
}

function dedupe(arr) {
  const seen = new Set();
  const out = [];
  for (const e of arr) {
    const k = String(e && e.text || '').toLowerCase().trim();
    if (!k || seen.has(k)) continue;
    seen.add(k);
    out.push(e);
  }
  return out;
}

class Memory {
  constructor(brainDir) {
    this.dir = brainDir;
    this.file = path.join(brainDir, 'memory.json');
    this.logFile = path.join(brainDir, 'log.ndjson');
    this._m = null;
  }

  load() {
    if (this._m) return this._m;
    try {
      const raw = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      if (Array.isArray(raw)) {
        // migrate v1 flat-array memory -> v2 structured
        this._m = { ...defaultMemory(), memories: raw };
      } else {
        this._m = { ...defaultMemory(), ...raw };
      }
    } catch {
      this._m = defaultMemory();
    }
    return this._m;
  }

  save() {
    fs.mkdirSync(this.dir, { recursive: true });
    fs.writeFileSync(this.file, JSON.stringify(this._m, null, 2));
  }

  // ---- immediate memory ops -----------------------------------------------
  async remember(text, meta = {}) {
    const m = this.load();
    const t = String(text).trim();
    if (!t) return { ok: true, stored: '' };
    if (isSensitive(t)) return { ok: false, rejected: 'sensitive', stored: '' };
    const entry = { text: t, ts: Date.now(), vec: null };
    try { entry.vec = (await embed([t]))[0] || null; } catch (_) {}
    m.memories.push(entry);
    if (m.memories.length > 500) m.memories = m.memories.slice(-500);
    this.save();
    return { ok: true, stored: t };
  }

  recall(query, k = 15) {
    return this._recall(query, k, false);
  }

  async _recall(query, k, withScores) {
    const m = this.load();
    if (!query || !String(query).trim()) {
      const list = m.memories.slice(-k).map(e => e.text);
      return withScores ? list.map(t => ({ text: t, score: 0 })) : list;
    }
    try {
      const qv = (await embed([String(query)]))[0];
      if (qv) {
        const scored = m.memories
          .map(e => ({ text: e.text, score: e.vec ? cosine(qv, e.vec) : 0 }))
          .filter(x => x.score > 0.2)
          .sort((a, b) => b.score - a.score)
          .slice(0, k);
        if (scored.length) return withScores ? scored : scored.map(x => x.text);
      }
    } catch (_) {}
    const q = String(query).toLowerCase();
    const fallback = m.memories.filter(e => e.text.toLowerCase().includes(q)).slice(-k).map(e => e.text);
    return withScores ? fallback.map(t => ({ text: t, score: 0 })) : fallback;
  }

  // top-k relevant memories with scores (for per-turn context injection)
  relevant(query, k = 6) {
    return this._recall(query, k, true);
  }

  forget(text) {
    const m = this.load();
    const q = String(text).toLowerCase();
    const before = m.memories.length;
    m.memories = m.memories.filter(e => !e.text.toLowerCase().includes(q));
    this.save();
    return before - m.memories.length;
  }

  // ---- conversation logging ----------------------------------------------
  appendTurn(userText, kimText) {
    const m = this.load();
    fs.mkdirSync(this.dir, { recursive: true });
    fs.appendFileSync(this.logFile, JSON.stringify({ ts: Date.now(), user: userText, kim: kimText }) + '\n');
    m.meta.turnsSinceConsolidation = (m.meta.turnsSinceConsolidation || 0) + 1;
    this.save();
    return m.meta.turnsSinceConsolidation;
  }

  recentTurns(limit = 40) {
    try {
      const lines = fs.readFileSync(this.logFile, 'utf8').trim().split(/\r?\n/).filter(Boolean);
      return lines.slice(-limit).map(l => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
    } catch {
      return [];
    }
  }

  needsConsolidation(threshold = 15) {
    return (this.load().meta.turnsSinceConsolidation || 0) >= threshold;
  }

  // ---- context injection --------------------------------------------------
  // Compact, token-cheap block for the system prompt.
  summary() {
    const m = this.load();
    const parts = [];
    if (m.user.name) parts.push(`User's name: ${m.user.name}`);
    if (m.user.notes.length) parts.push('About him: ' + m.user.notes.slice(-15).map(e => e.text).join(' | '));
    if (m.user.likes.length) parts.push('He likes: ' + m.user.likes.slice(-10).map(e => e.text).join(' | '));
    if (m.user.dislikes.length) parts.push('He dislikes: ' + m.user.dislikes.slice(-10).map(e => e.text).join(' | '));
    if (m.user.corrections.length) parts.push('His corrections (honor these): ' + m.user.corrections.slice(-10).map(e => e.text).join(' | '));
    if (m.lessons.length) parts.push('Lessons: ' + m.lessons.slice(-10).map(e => e.text).join(' | '));
    if (m.self.notes.length) parts.push('About yourself: ' + m.self.notes.slice(-8).map(e => e.text).join(' | '));
    return parts.length ? parts.join('\n') : '(nothing remembered yet — this is a fresh start)';
  }

  // ---- consolidation ------------------------------------------------------
  // Apply an LLM-returned consolidation result object.
  async applyConsolidation(result) {
    const m = this.load();
    const now = Date.now();
    const push = (arr, text) => {
      const t = String(text).trim();
      if (t && !isSensitive(t)) arr.push({ text: t, ts: now });
    };
    if (result.user) {
      if (result.user.name) m.user.name = String(result.user.name);
      (result.user.notes || []).forEach(t => push(m.user.notes, t));
      (result.user.likes || []).forEach(t => push(m.user.likes, t));
      (result.user.dislikes || []).forEach(t => push(m.user.dislikes, t));
      (result.user.corrections || []).forEach(t => push(m.user.corrections, t));
    }
    const newTexts = (result.memories || []).map(t => String(t).trim()).filter(t => t && !isSensitive(t));
    if (newTexts.length) {
      let vecs = [];
      try { vecs = await embed(newTexts); } catch (_) {}
      newTexts.forEach((t, i) => m.memories.push({ text: t, ts: now, vec: vecs[i] || null }));
    }
    (result.lessons || []).forEach(t => push(m.lessons, t));
    (result.selfNotes || []).forEach(t => push(m.self.notes, t));

    // forget: array of text snippets; memories containing any snippet are dropped
    if (Array.isArray(result.forgetMemories) && result.forgetMemories.length) {
      const qs = result.forgetMemories.map(s => String(s).toLowerCase()).filter(Boolean);
      m.memories = m.memories.filter(e => !qs.some(q => e.text.toLowerCase().includes(q)));
    }

    m.user.notes = dedupe(m.user.notes).slice(-50);
    m.user.likes = dedupe(m.user.likes).slice(-30);
    m.user.dislikes = dedupe(m.user.dislikes).slice(-30);
    m.user.corrections = dedupe(m.user.corrections).slice(-30);
    m.memories = dedupe(m.memories).slice(-500);
    m.lessons = dedupe(m.lessons).slice(-50);
    m.self.notes = dedupe(m.self.notes).slice(-30);

    m.self.lastConsolidatedAt = now;
    m.meta.turnsSinceConsolidation = 0;
    this.save();
    return m;
  }
}

module.exports = { Memory };
