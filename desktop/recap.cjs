// recap.cjs — Live Recap: short, honest, steerable narration while work is underway.
// Pure JS (no Electron, no timers of its own) so every rule is unit-tested
// with a fake clock. The host calls turnStart(), event(), tick(), speechDone().
'use strict';

const DEFAULT_DELAY_MS = 1500;
const MIN_DELAY_MS = 300;
const MAX_DELAY_MS = 10000;
const MIN_SPEAK_GAP_MS = 2500;
const MAX_SENTENCE = 220;

// What a tool is actually looking at, in plain words. Only enough to say what
// she is doing ("checking your inbox"), never the arguments or their content.
const VIEWS = [
  { re: /^gmail_search$/i, group: 'gmail', plan: 'check your inbox', doing: 'checking your inbox' },
  { re: /^gmail_read_thread$/i, group: 'gmail', plan: 'read that thread', doing: 'reading that thread' },
  { re: /^gmail_create_draft$/i, group: 'gmail', plan: 'draft a reply', doing: 'drafting a reply' },
  { re: /^(calendar_freebusy|calendar_find_slots)$/i, group: 'calendar', plan: 'check your calendar for open times', doing: 'checking your calendar for open times' },
  { re: /^calendar_create_event$/i, group: 'calendar', plan: 'put that on your calendar', doing: 'putting that on your calendar' },
  { re: /^outlook_search$/i, group: 'outlook', plan: 'check your Outlook', doing: 'checking your Outlook' },
  { re: /^outlook_read_thread$/i, group: 'outlook', plan: 'read that Outlook thread', doing: 'reading that Outlook thread' },
  { re: /^outlook_create_draft$/i, group: 'outlook', plan: 'draft a reply in Outlook', doing: 'drafting a reply in Outlook' },
  { re: /^(github_|slack_|chrome_|files_|computer_|web_)/i, group: 'other', plan: 'work on that', doing: 'working on that' },
];
const GROUPS = {
  github_: { group: 'github', plan: 'check GitHub', doing: 'checking GitHub' },
  slack_: { group: 'slack', plan: 'check Slack', doing: 'checking Slack' },
  chrome_: { group: 'chrome', plan: 'check the browser', doing: 'checking the browser' },
  files_: { group: 'files', plan: 'look through your files', doing: 'looking through your files' },
  computer_: { group: 'computer', plan: 'look at your screen', doing: 'looking at your screen' },
  web_search: { group: 'web', plan: 'check the web', doing: 'checking the web' },
  web_read: { group: 'web', plan: 'check the web', doing: 'checking the web' },
};

function viewFor(tool) {
  const t = String(tool || '');
  for (const v of VIEWS) if (v.re.test(t)) {
    if (v.group !== 'other') return v;
  }
  for (const prefix of Object.keys(GROUPS)) {
    if (t.toLowerCase().startsWith(prefix)) return GROUPS[prefix];
  }
  const words = t.replace(/[_-]+/g, ' ').trim();
  return { group: 'general', plan: 'work on ' + (words || 'that'), doing: 'working on ' + (words || 'that') };
}

// Delay is configurable but bounded so a typo can't mute or spam the feature.
function clampDelay(ms) {
  const n = Number(ms);
  if (!Number.isFinite(n)) return DEFAULT_DELAY_MS;
  return Math.max(MIN_DELAY_MS, Math.min(MAX_DELAY_MS, Math.round(n)));
}

// Nothing spoken here may leak credentials, addresses or account numbers.
// If a sentence looks sensitive, drop the whole sentence rather than half-read it.
function containsSensitive(text) {
  const s = String(text || '');
  if (/(password|passcode|passphrase|api[\s_-]?key|secret|bearer\s|ssn|social security|credit card|routing number|security code|cvv|seed phrase|private key)/i.test(s)) return true;
  if (/\b(?:\d[ -]?){13,19}\b/.test(s)) return true;
  if (/\b[A-Za-z0-9_+-]{28,}\b/.test(s)) return true;
  return false;
}

function sanitizeSpeech(text) {
  if (text == null) return '';
  let s = String(text).replace(/[\r\n\t]+/g, ' ').replace(/\s+/g, ' ').trim();
  if (!s) return '';
  if (containsSensitive(s)) return '';
  s = s.replace(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi, 'a sender');
  if (s.length > MAX_SENTENCE) s = s.slice(0, MAX_SENTENCE).replace(/\s+\S*$/, '') + '...';
  return s.trim();
}

function lowerFirst(s) { return s ? s[0].toLowerCase() + s.slice(1) : s; }

function ensureSentence(text) {
  let s = String(text || '').trim();
  if (!s) return '';
  s = s[0].toUpperCase() + s.slice(1);
  if (!/[.!?]$/.test(s)) s += '.';
  return s;
}

// "I'm going to ..." for a described plan. "I'm checking ..." is only ever
// produced from a step that has actually started (status === 'running').
function planSentence(tools) {
  const views = [];
  for (const t of tools || []) {
    const v = viewFor(t);
    if (!views.some(x => x.plan === v.plan)) views.push(v);
  }
  if (!views.length) return '';
  const parts = views.slice(0, 2).map(v => v.plan);
  return ensureSentence("I'm going to " + (parts.length === 2 ? parts[0] + ' and ' + parts[1] : parts[0]));
}

function doingSentence(tool) {
  return ensureSentence("I'm " + viewFor(tool).doing);
}

// A failed, blocked or unopened tool is never narrated as if it read something.
function failureSentence(tool, status) {
  if (status === 'blocked') return ensureSentence("I need your OK before I can do that");
  return ensureSentence("I couldn't " + viewFor(tool).plan + ", so I don't have that yet");
}

function createRecap(opts = {}) {
  const cfg = {
    enabled: !!opts.enabled,
    delayMs: clampDelay(opts.delayMs == null ? DEFAULT_DELAY_MS : opts.delayMs),
    minSpeakGapMs: Number.isFinite(opts.minSpeakGapMs) ? Math.max(0, opts.minSpeakGapMs) : MIN_SPEAK_GAP_MS,
    maxSentence: Number.isFinite(opts.maxSentence) ? opts.maxSentence : MAX_SENTENCE,
  };
  const clock = typeof opts.now === 'function' ? opts.now : () => Date.now();
  const onSpeak = typeof opts.onSpeak === 'function' ? opts.onSpeak : () => {};
  const onCancelSpeech = typeof opts.onCancelSpeech === 'function' ? opts.onCancelSpeech : () => {};
  const isUserBusy = typeof opts.isUserBusy === 'function' ? opts.isUserBusy : () => false;

  let turnSeq = 0;
  let turn = null;                    // { id, startedAt, delayAt }
  let speaking = false;
  let lastSpokenAt = 0;
  let lastSpokenText = '';
  let spoken = { lead: '', assumption: '' };
  let facts = freshFacts();

  function freshFacts() {
    return { plan: '', doing: '', summary: '', assumption: '', failure: '', failureTool: '' };
  }
  function resetSpeech() {
    speaking = false;
    spoken = { lead: '', assumption: '' };
    lastSpokenAt = 0;
    lastSpokenText = '';
  }
  function leadOf() {
    // a failure overrides any claim that something was read; a model-supplied
    // user-facing summary overrides our mechanical description of the tool.
    return facts.failure || facts.summary || facts.doing || facts.plan || '';
  }

  function applyNote(ev) {
    let text = sanitizeSpeech(ev.text);
    if (!text) return;
    const isGuess = !!ev.guess || ev.kind === 'guess';
    if (isGuess && !/^(my guess|i think|i'm guessing|probably)/i.test(text)) {
      text = 'My guess is that ' + lowerFirst(text);
    }
    text = ensureSentence(text).slice(0, cfg.maxSentence);
    if (ev.kind === 'assumption') facts.assumption = text;
    else facts.summary = text;
  }

  function applyStep(ev) {
    const tool = String(ev.tool || '');
    const status = String(ev.status || '');
    if (status === 'running') {
      // only an action that has actually started may be narrated as "checking"
      if (facts.failureTool === tool) { facts.failure = ''; facts.failureTool = ''; }
      facts.plan = '';
      facts.doing = doingSentence(tool);
    } else if (status === 'ok') {
      if (facts.failureTool === tool) { facts.failure = ''; facts.failureTool = ''; }
    } else if (status === 'blocked') {
      facts.failure = failureSentence(tool, 'blocked');
      facts.failureTool = tool;
      facts.doing = ''; facts.plan = ''; facts.summary = '';
    } else if (status === 'error' || status === 'unknown' || status === 'timeout' || status === 'failed') {
      facts.failure = failureSentence(tool, status);
      facts.failureTool = tool;
      if (facts.doing === doingSentence(tool)) facts.doing = '';
      facts.plan = '';
      facts.summary = '';
    }
    // 'cancelled' / 'needs_input': nothing ran as asked, so say nothing about it
  }

  const api = {
    get enabled() { return cfg.enabled; },
    get speaking() { return speaking; },
    get delayMs() { return cfg.delayMs; },

    setEnabled(v) {
      cfg.enabled = !!v;
      if (!cfg.enabled) api.interrupt();
      return cfg.enabled;
    },

    setDelay(ms) {
      cfg.delayMs = clampDelay(ms);
      if (turn) turn.delayAt = turn.startedAt + cfg.delayMs;
      return cfg.delayMs;
    },

    // The user's turn has ended and an answer is being worked on.
    turnStart(id) {
      turnSeq += 1;
      const turnId = id != null ? String(id) : 't' + turnSeq;
      if (speaking) { speaking = false; try { onCancelSpeech(); } catch (_) {} }
      facts = freshFacts();
      resetSpeech();
      const t = clock();
      turn = { id: turnId, startedAt: t, delayAt: t + cfg.delayMs };
      return turnId;
    },

    // Activity events from the real loop (tool steps, model-supplied notes).
    event(ev) {
      if (!cfg.enabled || !turn || !ev || typeof ev !== 'object') return;
      if (ev.turnId != null && String(ev.turnId) !== turn.id) return; // late result from an old turn
      if (ev.type === 'recap_plan') {
        const p = planSentence(ev.tools || (ev.tool ? [ev.tool] : []));
        if (p) facts.plan = p;
      } else if (ev.type === 'recap_note') {
        applyNote(ev);
      } else if (ev.type === 'step') {
        applyStep(ev);
      }
    },

    // Called a few times a second by the host. Speaks at most one short sentence
    // and never queues: whatever the latest facts are is what gets said next.
    tick(now) {
      const t = now == null ? clock() : now;
      if (!cfg.enabled || !turn || speaking) return null;
      if (t < turn.delayAt) return null;          // the answer may still arrive first
      if (isUserBusy()) return null;              // never talk over the user or a pause
      const lead = leadOf();
      const asm = facts.assumption || '';
      const leadChanged = !!lead && lead !== spoken.lead;
      const asmChanged = !!asm && asm !== spoken.assumption;
      if (!leadChanged && !asmChanged) return null;
      let text = leadChanged ? (asm && asmChanged ? lead + ' ' + asm : lead) : asm;
      text = ensureSentence(text);
      if (text.length > cfg.maxSentence) text = text.slice(0, cfg.maxSentence).replace(/\s+\S*$/, '') + '.';
      // "refresh every second if there is new info; don't speak every second"
      if (lastSpokenAt && t - lastSpokenAt < cfg.minSpeakGapMs) return null;
      speaking = true;
      spoken = { lead, assumption: asm };
      lastSpokenAt = t;
      lastSpokenText = text;
      try { onSpeak(text); } catch (_) {}
      return text;
    },

    // Playback of the spoken recap finished (or failed).
    speechDone() { speaking = false; },

    // The final answer is ready: drop anything pending, stop recap audio.
    finish() {
      turn = null;
      if (speaking) { speaking = false; try { onCancelSpeech(); } catch (_) {} }
    },

    // The user interrupted or stopped: stop audio, forget everything in flight.
    interrupt() {
      turnSeq += 1;
      turn = null;
      if (speaking) { speaking = false; try { onCancelSpeech(); } catch (_) {} }
      facts = freshFacts();
      resetSpeech();
    },

    state() {
      return {
        enabled: cfg.enabled,
        delayMs: cfg.delayMs,
        speaking,
        turnActive: !!turn,
        lastSpokenText,
      };
    },
  };
  return api;
}

module.exports = {
  createRecap, sanitizeSpeech, planSentence, doingSentence, failureSentence,
  viewFor, clampDelay, DEFAULT_DELAY_MS, MIN_SPEAK_GAP_MS, MAX_SENTENCE,
};
