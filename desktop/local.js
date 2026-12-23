// local.js — local-model layer via Ollama (offline intelligence).
// Chat stays on Venice. This powers memory, embeddings, consolidation, and classification.
const OLLAMA_URL = process.env.OLLAMA_URL || 'http://127.0.0.1:11434';
const LOCAL_MODEL = process.env.LILA_LOCAL_MODEL || 'qwen2.5:14b';
const EMBED_MODEL = process.env.LILA_EMBED_MODEL || 'nomic-embed-text';

// LILA_NUM_GPU=0 forces CPU inference (when the GPU is saturated / out of
// memory). Unset => let Ollama decide. Read at call time so tests/witnesses can
// set it after import.
function numGpu() {
  const v = process.env.LILA_NUM_GPU;
  if (v == null || v === '') return undefined;
  const n = Number(v);
  return Number.isFinite(n) ? n : undefined;
}

// Non-streaming chat against a local Ollama model.
async function ollamaChat(model, messages, { maxTokens = 600, temperature = 0.1 } = {}) {
  const body = {
    model: model || LOCAL_MODEL,
    messages,
    stream: false,
    options: { num_predict: maxTokens, temperature, ...(numGpu() != null ? { num_gpu: numGpu() } : {}) },
  };
  const res = await fetch(`${OLLAMA_URL}/api/chat`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  if (!res.ok) throw new Error(`ollama chat ${res.status}: ${await res.text()}`);
  const data = await res.json();
  return (data.message && data.message.content || '').trim();
}

// Embed one or more strings -> vectors (via Ollama embedding model).
async function embed(texts) {
  const input = Array.isArray(texts) ? texts : [texts];
  if (!input.length) return [];
  const res = await fetch(`${OLLAMA_URL}/api/embed`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ model: EMBED_MODEL, input, ...(numGpu() != null ? { options: { num_gpu: numGpu() } } : {}) }),
  });
  if (!res.ok) throw new Error(`ollama embed ${res.status}: ${await res.text()}`);
  const data = await res.json();
  return data.embeddings || [];
}

// Cosine similarity between two equal-length vectors.
function cosine(a, b) {
  if (!a || !b || a.length !== b.length) return 0;
  let dot = 0, na = 0, nb = 0;
  for (let i = 0; i < a.length; i++) { dot += a[i] * b[i]; na += a[i] * a[i]; nb += b[i] * b[i]; }
  const d = Math.sqrt(na) * Math.sqrt(nb);
  return d ? dot / d : 0;
}

// Robustly pull the first {...} JSON object out of model output (ignores prose/markdown).
function extractJSON(text) {
  const s = text.indexOf('{');
  const e = text.lastIndexOf('}');
  if (s === -1 || e <= s) return null;
  try { return JSON.parse(text.slice(s, e + 1)); } catch { return null; }
}

module.exports = { ollamaChat, embed, cosine, extractJSON, LOCAL_MODEL, EMBED_MODEL };
