// emotion.js â€” lightweight, dependency-free emotional state for LILA.
// Classifies short text into a small emotion set and maps each to VRM
// expression values, so her face reflects the tone of what is said and heard.
// Dual module: require() in node, window.KimEmotion in the renderer.
// Design adapted from the NPCPersonalitySystem emotion model (portfolio audit).
(function (root) {
  'use strict';

  const EXPRESSIONS = {
    neutral:    { happy: 0.22, sad: 0, angry: 0, surprised: 0.0,  relaxed: 0.12 },
    happy:      { happy: 0.68, sad: 0, angry: 0, surprised: 0.05, relaxed: 0.10 },
    excited:    { happy: 0.72, sad: 0, angry: 0, surprised: 0.55, relaxed: 0.05 },
    thoughtful: { happy: 0.18, sad: 0, angry: 0, surprised: 0.10, relaxed: 0.30 },
    concerned:  { happy: 0.04, sad: 0.48, angry: 0, surprised: 0.15, relaxed: 0.05 },
    playful:    { happy: 0.52, sad: 0, angry: 0, surprised: 0.15, relaxed: 0.15 },
    sorry:      { happy: 0.02, sad: 0.55, angry: 0, surprised: 0,    relaxed: 0.10 },
  };

  const SORRY = /^(sorry|apologies|my bad|oops)/i;
  const PLAYFUL = /(lol|haha|hehe|jk|kidding|tease|flirt|wink)/i;
  const EXCITED = /(!|woo|yay|let's go|lets go|awesome|amazing|incredible)/i;
  const CONCERNED = /(bad|terrible|awful|sad|angry|hate|worried|scared|afraid|upset|failed|broken|problem|issue|error)/i;
  const HAPPY = /(love|great|awesome|amazing|happy|good|nice|cool|perfect|thanks|thank you|excellent|fun|wonderful)/i;

  function classify(text, fallback) {
    const t = String(text == null ? '' : text).trim();
    if (!t) return fallback || 'neutral';
    if (SORRY.test(t)) return 'sorry';
    if (PLAYFUL.test(t)) return 'playful';
    if (EXCITED.test(t)) return 'excited';
    if (CONCERNED.test(t)) return 'concerned';
    if (HAPPY.test(t)) return 'happy';
    if (t.charAt(t.length - 1) === '?') return 'thoughtful';
    return fallback || 'neutral';
  }

  function expressionFor(emotion) {
    return EXPRESSIONS[emotion] || EXPRESSIONS.neutral;
  }

  function blend(from, to, t) {
    const a = expressionFor(from);
    const b = expressionFor(to);
    const k = Math.max(0, Math.min(1, t));
    const out = {};
    for (const key of Object.keys(a)) out[key] = a[key] + (b[key] - a[key]) * k;
    return out;
  }

  const API = { EXPRESSIONS, classify, expressionFor, blend };
  if (typeof module !== 'undefined' && module.exports) module.exports = API;
  if (typeof window !== 'undefined') window.KimEmotion = API;
})(typeof globalThis !== 'undefined' ? globalThis : this);