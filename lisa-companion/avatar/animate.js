// animate.js — Kim's pure animation brain. No three.js, no DOM: fully testable.
// Turns reply text + audio duration into (a) a word timeline, (b) a gesture plan
// with prepare->peak->recover shapes, (c) a viseme timeline for lip sync.
// Dual module: works via require() in node and as a classic <script> in Electron.
(function (root) {
  'use strict';

  const clamp = (x, a, b) => (x < a ? a : x > b ? b : x);
  const lerp = (a, b, t) => a + (b - a) * t;
  const smoothstep = (u) => { u = clamp(u, 0, 1); return u * u * (3 - 2 * u); };

  // ------------------------------------------------------------- syllable/token
  const VOWELS = 'aeiouy';
  function syllableCount(word) {
    const w = String(word || '').toLowerCase().replace(/[^a-z]/g, '');
    if (!w) return 1;
    const groups = w.match(/[aeiouy]+/g);
    let n = groups ? groups.length : 1;
    if (n > 1 && /[^aeiouy]e$/.test(w)) n -= 1; // silent trailing e
    return Math.max(1, n);
  }

  function tokenize(text) {
    const out = [];
    const re = /([A-Za-z0-9']+)([.,;:!?—–-]*)/g;
    let m;
    while ((m = re.exec(String(text || '')))) out.push({ word: m[1], punct: m[2] || '' });
    return out;
  }

  function pauseSeconds(punct) {
    if (!punct) return 0;
    if (/[.!?]/.test(punct)) return 0.42;      // sentence end: real silence
    if (/[;:—–]/.test(punct)) return 0.30;
    if (/,/.test(punct)) return 0.20;
    return 0;
  }

  // ------------------------------------------------------------- emphasis
  const EMPH_CUE = /^(important|key|critical|note|remember|never|always|must|exactly|really|only|literally)$/i;
  function emphasisFor(word, punct, prevWord, isSentenceStart) {
    let e = 0.12;
    const caps = word.length >= 3 && word === word.toUpperCase() && /[A-Z]/.test(word);
    if (caps) e = 1.0;                                     // SHOUTY/ACRONYM emphasis
    else if (/!/.test(punct || '')) e = Math.max(e, 0.85);
    else if (/^\d/.test(word)) e = Math.max(e, 0.6);       // numbers carry weight
    else if (EMPH_CUE.test(prevWord || '')) e = Math.max(e, 0.85);
    else if (isSentenceStart) e = Math.max(e, 0.45);
    else if (word.length >= 8) e = Math.max(e, 0.3);
    return e;
  }

  // ------------------------------------------------------------- word timeline
  function buildSegments(text, duration) {
    const toks = tokenize(text);
    if (!toks.length || !(duration > 0)) return [];
    let sentenceIndex = 0;
    const items = toks.map((tk) => {
      const pause = pauseSeconds(tk.punct);
      const syl = syllableCount(tk.word);
      const weight = syl + pause * 2.0;
      const it = { word: tk.word, punct: tk.punct, pause, syl, weight, sentenceIndex };
      if (/[.!?]/.test(tk.punct || '')) sentenceIndex += 1;
      return it;
    });
    const totalW = items.reduce((s, x) => s + x.weight, 0) || 1;
    let t = 0;
    const segments = [];
    for (const it of items) {
      const dur = (it.weight / totalW) * duration;
      const wordDur = dur * (it.syl / it.weight);
      segments.push({ type: 'word', text: it.word, punct: it.punct, start: t, end: t + wordDur, sentenceIndex: it.sentenceIndex, emphasis: 0.12 });
      t += wordDur;
      const pauseDur = dur - wordDur;
      if (pauseDur > 1e-4) { segments.push({ type: 'pause', start: t, end: t + pauseDur, punct: it.punct, sentenceIndex: it.sentenceIndex }); t += pauseDur; }
    }
    // emphasis needs neighbours
    const words = segments.filter((s) => s.type === 'word');
    words.forEach((w, i) => {
      const prev = i > 0 ? words[i - 1].text : '';
      const isStart = i === 0 || words[i - 1].sentenceIndex !== w.sentenceIndex;
      w.emphasis = emphasisFor(w.text, w.punct, prev, isStart);
    });
    return segments;
  }

  // ------------------------------------------------------------- gestures
  function mkGesture(type, word, o) {
    o = o || {};
    const peakT = (word.start + word.end) / 2;
    const prep = type === 'headTilt' ? 0.28 : 0.32;
    const rec = type === 'headTilt' ? 0.5 : 0.46;
    return {
      type, peakT, prepareT: peakT - prep, recoverT: peakT + rec,
      intensity: o.intensity != null ? o.intensity : 0.6,
      size: o.size != null ? o.size : 0.7,
      lead: o.lead || 'R', word: word.text,
    };
  }

  function bestEmphasisWord(words) {
    let b = null;
    for (const w of words) if (!b || (w.emphasis || 0) > (b.emphasis || 0)) b = w;
    return b;
  }

  function planGestures(segments) {
    const gestures = [];
    let leadFlip = 0;
    const nextLead = () => { leadFlip += 1; return leadFlip % 2 ? 'R' : 'L'; };
    // group by sentence
    const sentences = [];
    for (const s of segments) {
      const cur = sentences[sentences.length - 1];
      if (!cur || cur.index !== s.sentenceIndex) sentences.push({ index: s.sentenceIndex, segs: [] });
      sentences[sentences.length - 1].segs.push(s);
    }
    for (const sent of sentences) {
      const words = sent.segs.filter((s) => s.type === 'word');
      if (!words.length) continue;
      const q = sent.segs.some((s) => /\?/.test(s.punct || ''));
      const ex = sent.segs.some((s) => /!/.test(s.punct || ''));
      const commaCount = sent.segs.filter((s) => s.type === 'pause' && /[,;]/.test(s.punct || '')).length;
      const isList = commaCount >= 2 && words.length >= 3;

      if (isList) {
        // counting gestures: first word + the word right after each comma
        const items = [words[0]];
        for (const s of sent.segs) {
          if (s.type === 'pause' && /[,;]/.test(s.punct || '')) {
            const nxt = sent.segs.find((x) => x.type === 'word' && x.start >= s.end - 1e-6);
            if (nxt && !items.includes(nxt)) items.push(nxt);
          }
        }
        items.slice(0, 5).forEach((w, i) => {
          gestures.push(mkGesture('count', w, { lead: i % 2 ? 'L' : 'R', intensity: 0.5, size: 0.65 }));
        });
        if (q) gestures.push(mkGesture('headTilt', bestEmphasisWord(words), { intensity: 0.7, lead: 'R' }));
        continue;
      }

      const best = bestEmphasisWord(words);
      if (q) gestures.push(mkGesture('headTilt', best || words[words.length - 1], { intensity: 0.72, lead: 'R' }));
      if (ex) gestures.push(mkGesture('beat', best || words[words.length - 1], { intensity: 1.0, size: 1.0, lead: nextLead() }));
      else if (!q && best && best.emphasis >= 0.6) gestures.push(mkGesture('beat', best, { intensity: 0.85, size: 0.85, lead: nextLead() }));
      else if (!q && best && best.emphasis >= 0.35 && words.length >= 5) gestures.push(mkGesture('beat', best, { intensity: 0.5, size: 0.6, lead: nextLead() }));
    }

    // density + variety pass: no two peaks closer than 0.28s; alternate same lead/type
    gestures.sort((a, b) => a.peakT - b.peakT);
    const out = [];
    for (const g of gestures) {
      const last = out[out.length - 1];
      if (last && last.type === g.type && g.peakT - last.peakT < 0.28) {
        if (g.intensity > last.intensity) out[out.length - 1] = g;
        continue;
      }
      if (last && last.lead === g.lead && last.type === g.type) g.lead = g.lead === 'R' ? 'L' : 'R';
      out.push(g);
    }
    return out;
  }

  function gestureValue(g, t) {
    if (t <= g.prepareT || t >= g.recoverT) return 0;
    if (t <= g.peakT) return smoothstep((t - g.prepareT) / Math.max(1e-6, g.peakT - g.prepareT));
    return 1 - smoothstep((t - g.peakT) / Math.max(1e-6, g.recoverT - g.peakT));
  }

  // ------------------------------------------------------------- visemes
  const VIS = { a: 'aa', e: 'ee', i: 'ih', y: 'ih', o: 'oh', u: 'ou', w: 'ou' };
  const DIGRAPH = { oo: 'ou', ou: 'ou', ue: 'ou', ui: 'ou', oa: 'oh', au: 'oh', aw: 'oh', oi: 'oh', oy: 'oh', ea: 'ee', ee: 'ee', ai: 'ee', ay: 'ee', ei: 'ee', ie: 'ih' };
  function vowelUnits(word) {
    const w = String(word || '').toLowerCase();
    const units = [];
    for (let i = 0; i < w.length; i++) {
      const c = w[i];
      if (VOWELS.indexOf(c) < 0) continue;
      if (w.substr(i, 3) === 'igh') { units.push('ih'); i += 2; continue; }
      const two = w.substr(i, 2);
      if (DIGRAPH[two]) { units.push(DIGRAPH[two]); i += 1; continue; }
      units.push(VIS[c] || 'aa');
    }
    return units;
  }
  function buildVisemes(segments) {
    const events = [];
    for (const s of segments) {
      if (s.type === 'pause') { events.push({ t0: s.start, t1: s.end, viseme: 'neutral', open: 0 }); continue; }
      const units = vowelUnits(s.text);
      const dur = s.end - s.start;
      if (!units.length) { events.push({ t0: s.start, t1: s.end, viseme: 'aa', open: 0.35 }); continue; }
      const n = units.length;
      for (let k = 0; k < n; k++) {
        const t0 = s.start + (k / n) * dur;
        const t1 = s.start + ((k + 1) / n) * dur;
        events.push({ t0, t1, viseme: units[k], open: 0.55 + 0.12 * (k % 2 ? 1 : 0) });
      }
    }
    return events;
  }

  function mouthAt(events, t) {
    if (!events || !events.length) return { viseme: 'neutral', open: 0 };
    let lo = 0, hi = events.length - 1, ans = -1;
    while (lo <= hi) { const mid = (lo + hi) >> 1; if (events[mid].t0 <= t) { ans = mid; lo = mid + 1; } else hi = mid - 1; }
    if (ans < 0) return { viseme: 'neutral', open: 0 };
    const e = events[ans];
    if (t >= e.t1) return { viseme: 'neutral', open: 0 };
    return { viseme: e.viseme, open: e.open };
  }

  // ------------------------------------------------------------- top level
  function analyze(text, duration) {
    const segments = buildSegments(text, duration);
    const gestures = planGestures(segments);
    const visemes = buildVisemes(segments);
    return { duration, segments, gestures, visemes };
  }

  const API = { clamp, lerp, smoothstep, syllableCount, tokenize, pauseSeconds, emphasisFor, buildSegments, planGestures, gestureValue, buildVisemes, mouthAt, analyze };
  if (typeof module !== 'undefined' && module.exports) module.exports = API;
  if (typeof window !== 'undefined') window.KimAnim = API;
})(typeof globalThis !== 'undefined' ? globalThis : this);
