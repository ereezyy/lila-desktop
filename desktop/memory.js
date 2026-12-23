// memory.js — Kim's long-term memory + consolidation engine.
// Pure Node (no Electron) so it's testable standalone.
// Storage under brain/:  memory.json (structured) + log.ndjson (conversation).
const fs = require('fs');
const path = require('path');
const { embed, cosine } = require('./local');

// Hard sensitivity filter: never persist fabricated/harmful/illegal content as memory.
const ILLEGAL = /\b(minor|underage|under[- ]?age|pedophil|child porn|\bcp\b|nitrous|meth|heroin|cocaine|fentanyl|rape|sexual assault|self[- ]?harm|suicid)\b|\b(?:1[0-7]|[0-9])\s*(?:[- ]?years?\s*[- ]?old|\s*yo)\b/i;
// Topics that require explicit consent before being retained (credentials/health/finance/intimate).
const PRIVATE = /\b(password|passwd|credential|api[ -]?key|secret|token|ssn|social security|bank (?:account|routing)|credit card|card number|medical|diagnos\w*|health|therap\w*|intimate|nude|private key|seed phrase)\b/i;

const CATEGORIES = ['general', 'profile', 'preference', 'project', 'goal', 'habit', 'routine', 'decision', 'correction', 'relationship', 'music', 'summary'];

function isIllegal(text) { return ILLEGAL.test(String(text || '')); }
function isPrivate(text) { return PRIVATE.test(String(text || '')); }
function isSensitive(text) { return isIllegal(text) || isPrivate(text); }

function makeEntry(text, opts = {}) {
  return {
    id: 'm' + Date.now().toString(36) + Math.random().toString(36).slice(2, 7),
    text: String(text).trim(),
    ts: Date.now(),
    vec: null,
    category: opts.category || 'general',
    source: opts.source || 'conversation',
    evidence: opts.evidence || null,   // where this fact came from (transcript quote)
    confidence: opts.confidence != null ? opts.confidence : 0.5,
    sensitivity: opts.sensitivity || 'normal',
    pinned: !!opts.pinned,
    editHistory: [],
  };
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
    this.pendingFile = path.join(brainDir, 'pending.json');
    this._m = null;
  }

  load() {
    if (this._m) return this._m;
    try {
      const raw = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      if (Array.isArray(raw)) {
        // v1 flat array -> structured
        this._m = { ...defaultMemory(), memories: raw.map(e => makeEntry(e.text || e)) };
      } else {
        this._m = { ...defaultMemory(), ...raw };
        // migrate any legacy entries to the full metadata shape
        this._m.memories = (this._m.memories || []).map(e => ({ ...makeEntry(e.text), ...e }));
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
    if (isIllegal(t)) return { ok: false, rejected: 'illegal', stored: '' };
    if (isPrivate(t) && meta.consent !== true) {
      // hold sensitive content pending explicit consent; never silently retain
      const pending = this._loadPending();
      pending.push({ text: t, ts: Date.now(), category: meta.category || 'general', source: meta.source || 'conversation' });
      this._savePending(pending);
      return { ok: false, rejected: 'needs_consent', stored: '' };
    }
    const entry = makeEntry(t, meta);
    try { entry.vec = (await embed([t]))[0] || null; } catch (_) {}
    m.memories.push(entry);
    if (m.memories.length > 500) m.memories = m.memories.slice(-500);
    this.save();
    return { ok: true, stored: t, id: entry.id };
  }

  recall(query, k = 15) {
    return this._recall(query, k, false);
  }

  async _recall(query, k, withScores) {
    const m = this.load();
    const now = Date.now();
    const DAY = 1000 * 60 * 60 * 24;
    const rank = (e, rel) => {
      const recency = 1 / (1 + (now - (e.ts || now)) / (DAY * 30)); // decay over ~30 days
      const conf = e.confidence != null ? e.confidence : 0.5;
      let score = rel * 0.5 + recency * 0.25 + conf * 0.25;
      if (e.pinned) score += 1.0; // pinned always surfaces
      return score;
    };
    if (!query || !String(query).trim()) {
      const list = m.memories.slice(-k).map(e => e.text);
      return withScores ? list.map(t => ({ text: t, score: 0 })) : list;
    }
    try {
      const qv = (await embed([String(query)]))[0];
      if (qv) {
        const scored = m.memories
          .map(e => ({ e, score: rank(e, e.vec ? cosine(qv, e.vec) : 0) }))
          .filter(x => x.score > 0.15)
          .sort((a, b) => b.score - a.score)
          .slice(0, k);
        if (scored.length) {
          return withScores ? scored.map(x => ({ text: x.e.text, score: Math.round(x.score * 1000) / 1000 })) : scored.map(x => x.e.text);
        }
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

  // ---- pending (consent) queue ----
  _loadPending() { try { return JSON.parse(fs.readFileSync(this.pendingFile, 'utf8')); } catch { return []; } }
  _savePending(p) { fs.mkdirSync(this.dir, { recursive: true }); fs.writeFileSync(this.pendingFile, JSON.stringify(p, null, 2)); }
  pendingList() { return this._loadPending(); }
  async consent(index) {
    const pending = this._loadPending();
    const item = pending[index];
    if (!item) return { ok: false, error: `no pending item at ${index}` };
    pending.splice(index, 1);
    this._savePending(pending);
    return await this.remember(item.text, { category: item.category, source: item.source, consent: true });
  }
  rejectPending(index) {
    const pending = this._loadPending();
    if (!pending[index]) return { ok: false, error: `no pending item at ${index}` };
    pending.splice(index, 1);
    this._savePending(pending);
    return { ok: true, removed: 1 };
  }

  // ---- editable memory ----
  edit(id, newText) {
    const m = this.load();
    const e = m.memories.find(x => x.id === id);
    if (!e) return { ok: false, error: 'not found' };
    if (isIllegal(newText)) return { ok: false, error: 'illegal' };
    e.editHistory = e.editHistory || [];
    e.editHistory.push({ prev: e.text, ts: Date.now() });
    e.text = String(newText).trim();
    e.ts = Date.now();
    this.save();
    return { ok: true, id, prev: e.editHistory[e.editHistory.length - 1].prev, now: e.text };
  }
  pin(id) { return this._setFlag(id, 'pinned', true); }
  unpin(id) { return this._setFlag(id, 'pinned', false); }
  _setFlag(id, key, val) {
    const m = this.load();
    const e = m.memories.find(x => x.id === id);
    if (!e) return { ok: false, error: 'not found' };
    e[key] = val;
    this.save();
    return { ok: true, id, [key]: val };
  }
  setMeta(id, meta) {
    const m = this.load();
    const e = m.memories.find(x => x.id === id);
    if (!e) return { ok: false, error: 'not found' };
    if (meta.category != null) e.category = CATEGORIES.includes(meta.category) ? meta.category : 'general';
    if (meta.confidence != null) e.confidence = Math.max(0, Math.min(1, Number(meta.confidence)));
    if (meta.sensitivity != null) e.sensitivity = meta.sensitivity;
    this.save();
    return { ok: true, id, category: e.category, confidence: e.confidence, sensitivity: e.sensitivity };
  }
  forgetById(id) {
    const m = this.load();
    const before = m.memories.length;
    m.memories = m.memories.filter(e => e.id !== id);
    this.save();
    return before - m.memories.length;
  }
  export() { return this.load(); }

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
    const ev = (result && result.evidence && typeof result.evidence === 'object') ? result.evidence : {};
    const push = (arr, text) => {
      const t = String(text).trim();
      if (t && !isSensitive(t)) arr.push({ text: t, ts: now, evidence: ev[t] || null });
    };
    if (result.user) {
      if (result.user.name) {
        m.user.name = String(result.user.name);
        if (ev['user.name']) m.user.nameEvidence = ev['user.name'];
      }
      (result.user.notes || []).forEach(t => push(m.user.notes, t));
      (result.user.likes || []).forEach(t => push(m.user.likes, t));
      (result.user.dislikes || []).forEach(t => push(m.user.dislikes, t));
      (result.user.corrections || []).forEach(t => push(m.user.corrections, t));
    }
    const newTexts = (result.memories || []).map(t => String(t).trim()).filter(t => t && !isSensitive(t));
    if (newTexts.length) {
      let vecs = [];
      try { vecs = await embed(newTexts); } catch (_) {}
      newTexts.forEach((t, i) => {
        const entry = makeEntry(t, { source: 'consolidation', confidence: 0.6, evidence: ev[t] || null });
        entry.vec = vecs[i] || null;
        m.memories.push(entry);
      });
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

// ---- consolidation prompt (pure; shared by the app and the witness script) ----
function buildConsolidationPrompt(turns, snapshot) {
  return [
    'You are the memory-consolidation engine for a personal companion. Review the recent conversation and extract ONLY durable facts the user EXPLICITLY stated about himself.',
    'HARD RULES:',
    '1. Only record a fact if the user DIRECTLY stated it as a statement about himself. If you cannot point to the exact words, do NOT record it.',
    '2. NEVER infer, embellish, or invent. Never convert roleplay, hypotheticals, jokes, or third-person stories into facts about the user.',
    '3. NEVER record anything illegal, harmful, or about minors, drugs, self-harm, or abuse — even if the user appears to say it. Return empty arrays instead.',
    '4. If the conversation contains nothing factual about the user, return empty arrays.',
    'CURRENT MEMORY (JSON):\n' + JSON.stringify(snapshot, null, 2),
    'RECENT CONVERSATION (oldest -> newest):\n' + (turns || []).map(t => `user: ${t.user}\nkim: ${t.kim}`).join('\n'),
    '',
    'Return EXACTLY one JSON object, no prose, no markdown, with this shape:',
    JSON.stringify({
      user: { name: 'string|null', notes: ['durable facts the user stated about himself'], likes: ['things he said he likes'], dislikes: ['things he said he dislikes'], corrections: ['things he corrected you on'] },
      memories: ['general durable facts he stated'],
      lessons: ['things you learned about how to be a good companion to him'],
      selfNotes: ['reflections on your own evolving identity or persona'],
      forgetMemories: ['text snippets of stale/wrong memories to remove'],
    }),
    'Keep every array short — only what actually changed. Empty arrays are preferred over uncertain ones.',
  ].join('\n\n');
}

// ---- grounding + provenance (pure) -----------------------------------------
// A fact is retained only if its distinctive words trace back to the user's
// own words; otherwise the model invented it and it is dropped. Every retained
// fact carries `evidence` = the exact user turn it came from, so memory records
// where each remembered fact originated.
function groundFacts(turns, result) {
  const userTurns = (turns || []).map(t => String((t && t.user) || '')).filter(Boolean);

  const quoteFor = (text) => {
    const words = String(text).toLowerCase().split(/\W+/).filter(w => w.length > 3);
    if (!words.length) return { ok: false, quote: null };
    let best = null, bestScore = 0;
    for (const ut of userTurns) {
      const l = ut.toLowerCase();
      const hit = words.filter(w => l.includes(w)).length;
      if (hit > bestScore) { bestScore = hit; best = ut; }
    }
    const ratio = bestScore / words.length;
    return { ok: ratio >= 0.5, quote: ratio >= 0.5 ? best.slice(0, 240) : null };
  };

  const out = JSON.parse(JSON.stringify(result || {}));
  out.evidence = (out.evidence && typeof out.evidence === 'object') ? out.evidence : {};

  const attach = (arr) => (arr || [])
    .map(s => String(s).trim())
    .filter(s => s)
    .filter(s => {
      const g = quoteFor(s);
      if (g.ok) out.evidence[s] = g.quote;
      return g.ok;
    });

  out.memories = attach(out.memories);
  if (out.user) {
    if (out.user.name) {
      const g = quoteFor(out.user.name);
      if (g.ok) out.evidence['user.name'] = g.quote;
      else out.user.name = null;
    }
    out.user.notes = attach(out.user.notes);
    out.user.likes = attach(out.user.likes);
    out.user.dislikes = attach(out.user.dislikes);
    out.user.corrections = attach(out.user.corrections);
  }
  out.lessons = attach(out.lessons);
  out.selfNotes = attach(out.selfNotes);
  return out;
}

module.exports = { Memory, groundFacts, buildConsolidationPrompt };
