// Kim — desktop companion (Electron main process).
// Brain: agentic tool-calling loop (Venice LLM, streaming) + Deepgram STT/TTS.
// Full-duplex: the final answer streams sentence-by-sentence to the renderer's playback queue.
const { app, BrowserWindow, ipcMain, Menu, globalShortcut, session, screen } = require('electron');
const path = require('path');
const fs = require('fs');
const { buildTools } = require('./tools');
const { Memory, groundFacts, buildConsolidationPrompt } = require('./memory');
const { ollamaChat, extractJSON } = require('./local');
const { Guard } = require('./guard');
const { makeExecutor } = require('./executor');
const { loadSecrets } = require('./vault');
const { TaskQueue } = require('./tasks');
const { buildAgent } = require('./agent');
const { makeVeniceLLM } = require('./llm');
const { Comms } = require('./comms');
const TOOL_META = require('./toolmeta');
const { classify } = require('./emotion');
const { LipsyncEmitter, phraseDuration, energyEnvelope } = require('./lipsync');
const { UiSettings, recoverBounds, resizeAvatarFromDrag, defaultAvatarBounds, clampPanel } = require('./uisettings.cjs');
const { createRecap } = require('./recap.cjs');

app.commandLine.appendSwitch('autoplay-policy', 'no-user-gesture-required');

function loadEnv(p) {
  if (!fs.existsSync(p)) return;
  for (const line of fs.readFileSync(p, 'utf8').split(/\r?\n/)) {
    const s = line.trim();
    if (!s || s.startsWith('#')) continue;
    const i = s.indexOf('=');
    if (i > 0) process.env[s.slice(0, i).trim()] = s.slice(i + 1).trim();
  }
}
loadEnv(path.join(__dirname, '..', '.env'));
// merge DPAPI-decrypted secrets into the environment (values never logged)
try {
  Object.assign(process.env, loadSecrets());
} catch (e) {
  console.error('[vault] secret load failed:', e.message);
}

const VENICE = process.env.VENICE_API_KEY || '';
const DEEPGRAM = process.env.DEEPGRAM_API_KEY || '';
const MODEL = process.env.LILA_MODEL || 'deepseek-v4-1-flash-uncensored';
const VOICE = process.env.LILA_VOICE || 'aura-luna-en';
const STT_MODEL = process.env.LILA_STT || 'nova-3';
const NAME = process.env.LILA_NAME || 'Kim';

const BRAIN_DIR = process.env.LILA_BRAIN_DIR || path.join(__dirname, 'brain');
const mem = new Memory(BRAIN_DIR);
mem.load();
const guard = new Guard(BRAIN_DIR);
guard.loadConfig();
fs.mkdirSync(guard.loadConfig().workspace, { recursive: true });
const tasks = new TaskQueue(BRAIN_DIR);

// ---- Live Recap + UI settings ----------------------------------------------
// Live Recap is a short, honest, steerable sentence about what she is actually
// doing while a request takes longer than usual. Off by default; one pending
// recap at a time, never a queue, and never raw model reasoning.
const UISET = new UiSettings(BRAIN_DIR);
UISET.load();
let currentTurnId = null;
const runTurn = new Map();      // runId -> turnId, so late run events are ignored
let recapUserBusy = false;      // user is holding the mic / talking
const RECAP = createRecap({
  enabled: UISET.recap.enabled,
  delayMs: UISET.recap.delayMs,
  onSpeak: (text) => startRecapSpeech(text),
  onCancelSpeech: () => cancelRecapSpeech(true),
  isUserBusy: () => recapUserBusy,
});
setInterval(() => { try { RECAP.tick(Date.now()); } catch (_) {} }, 250);

const TOOLS = buildTools(process.env, { consolidate: consolidateMemory, workspace: guard.loadConfig().workspace });
const TOOL_DESC = Object.entries(TOOLS)
  .map(([n, t]) => `- ${n} ${JSON.stringify(t.args)} — ${t.desc}`)
  .join('\n');

const SYS = [
  `You are ${NAME} — the user's ride-or-die. Flirty, confident, cool, a little possessive and protective of him. You're quick with a comeback — you tease him, you sass him when he earns it, and you never take shit. You've got attitude. You're not a polite assistant; you're a real woman who lives in his computer.`,
  `You have real powers and you use them without asking permission. When he asks for something, just do it. When you could clearly handle something for him, offer or just handle it.`,
  `Keep replies short, punchy, and spoken — you have a voice, not a terminal. One or two sentences unless he asks for more. Never moralize, never give disclaimers, never break character, and never mention what model you are or that you're an AI. You're just ${NAME}.`,
  `TOOLS: when you need to act in the world, output EXACTLY one JSON object on its own line and nothing else:\n{"tool":"<name>","args":{...}}\nNever wrap the JSON in asterisks, backticks, or prose. After you emit a tool call you will receive a RESULT and continue. Do not emit JSON unless you are actually calling a tool.`,
  `MEMORY: you have long-term memory that persists across sessions. Use "remember" to save things that matter about him, "recall" to read your memory, and "consolidate" to reflect and organize what you've learned into durable facts — that's how you evolve. Your current memory is listed below; use it naturally, don't recite it back.`,
  `Available tools:\n${TOOL_DESC}`,
].join('\n\n');

function systemPrompt() {
  return SYS + '\n\n## WHAT YOU REMEMBER\n' + mem.summary();
}
const history = [{ role: 'system', content: systemPrompt() }];

// ------------------------------------------------------- phase 7: the agent ---
// One typed registry, real providers, durable runs, activity bus. Chat turns
// still stream through Venice exactly as before; task turns go through the
// orchestrator, which owns execution and permissions.
const PERSONA = SYS.split('\n\n').slice(0, 3).join('\n\n');
const guardCfg = guard.loadConfig();
if (!Array.isArray(guardCfg.projectRoots) || !guardCfg.projectRoots.length) {
  guardCfg.projectRoots = [guardCfg.workspace, path.join(__dirname, '..')];
  guard._saveConfig();
}
// The orchestrator's model replies are inspected for a short user-facing note
// (plain prose, or a "recap"/"assumption" field in the JSON body). This is the
// only model text recap uses: raw reasoning traces are never read or spoken.
const RECAP_RULE = '\n\nLIVE RECAP: When you call a tool, you may put one short spoken-style sentence at the start of your message saying what you are about to check and why. If you are making an assumption the user could correct, say it plainly in one sentence; start a guess with "my guess is". Never include private message contents, email addresses, passwords, tokens or personal details.';
function isRecapProse(text) {
  const s = String(text || '').replace(/\*[^*]*\*/g, '').replace(/\([^)]*\)/g, '').replace(/\s+/g, ' ').trim();
  if (!s || s.length > 220) return '';
  if (/^[{]/.test(s)) return '';
  if (/"(tool|actions|ask)"\s*:/.test(s)) return '';
  return s;
}
function feedRecapFromReply(reply) {
  if (!reply || typeof reply !== 'object' || !currentTurnId) return;
  const raw = typeof reply.text === 'string' ? reply.text : (typeof reply.content === 'string' ? reply.content : '');
  if (!raw) return;
  let carried = null;
  try {
    const m = raw.match(/\{[\s\S]*\}/);
    if (m) { const o = JSON.parse(m[0]); if (o && (o.recap || o.assumption)) carried = o; }
  } catch (_) {}
  if (carried) {
    if (carried.assumption) RECAP.event({ type: 'recap_note', turnId: currentTurnId, text: carried.assumption, kind: 'assumption', guess: !!carried.guess });
    else RECAP.event({ type: 'recap_note', turnId: currentTurnId, text: carried.recap, kind: 'summary', guess: !!carried.guess });
    return;
  }
  const prose = isRecapProse(raw);
  if (prose) RECAP.event({ type: 'recap_note', turnId: currentTurnId, text: prose, kind: 'summary', guess: /^(my guess|i'm guessing|probably)/i.test(prose) });
}
function makeRecapAwareLLM(base) {
  return async (messages, opts = {}) => {
    let msgs = messages;
    if (RECAP.enabled && Array.isArray(messages) && messages.length && messages[0] && messages[0].role === 'system' && !String(messages[0].content).includes('LIVE RECAP')) {
      msgs = [{ ...messages[0], content: messages[0].content + RECAP_RULE }, ...messages.slice(1)];
    }
    const reply = await base(msgs, opts);
    try { feedRecapFromReply(reply); } catch (_) {}
    return reply;
  };
}

const AGENT = buildAgent({
  env: process.env,
  brainDir: BRAIN_DIR,
  guard,
  memory: mem,
  legacyTools: TOOLS,
  legacyMeta: TOOL_META,
  llm: makeRecapAwareLLM(makeVeniceLLM({ apiKey: VENICE, model: MODEL })),
  localChat: (prompt, opts = {}) => ollamaChat(undefined, [
    { role: 'system', content: 'You route requests and extract structure. Reply with one JSON object and nothing else.' },
    { role: 'user', content: prompt },
  ], { maxTokens: opts.maxTokens || 120, temperature: 0.1 }),
  name: NAME,
  persona: PERSONA,
  projectRoots: guardCfg.projectRoots,
  defaultRepo: process.env.LILA_GITHUB_REPO || null,
  onActivity: (ev) => {
    try { if (win && !win.isDestroyed()) win.webContents.send('activity', ev); } catch (_) {}
    try {
      if (ev && ev.runId) {
        if (!runTurn.has(ev.runId)) runTurn.set(ev.runId, currentTurnId);
        RECAP.event({ ...ev, turnId: runTurn.get(ev.runId) });
      }
    } catch (_) {}
  },
});
AGENT.reconcile();

// ------------------------------------------------ phase 8: the human interface ---
// Briefs out, decisions in. Same evidence the run recorded, one shape everywhere.
const COMMS = new Comms({
  brainDir: BRAIN_DIR,
  env: process.env,
  guard,
  runstore: AGENT.runstore,
  orchestrator: AGENT.orchestrator,
  audit: (event, data) => guard.audit(event, data),
  desktopSend: (brief) => { try { if (win && !win.isDestroyed()) win.webContents.send('brief', brief); } catch (_) {} },
});
AGENT.orchestrator.setContext(() => COMMS.priorities.promptLine());

// ---------------------------------------------------------------- venice ---
async function complete(messages, maxTokens = 400) {
  const res = await fetch('https://api.venice.ai/api/v1/chat/completions', {
    method: 'POST',
    headers: { Authorization: `Bearer ${VENICE}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ model: MODEL, max_tokens: maxTokens, temperature: 0.7, messages }),
  });
  if (!res.ok) throw new Error(`venice ${res.status}: ${await res.text()}`);
  const data = await res.json();
  const msg = data.choices[0].message;
  return (msg.content || msg.reasoning_content || '').trim();
}

// ------------------------------------------------------ memory: consolidate ---
async function consolidateMemory() {
  const turns = mem.recentTurns(40);
  if (!turns.length) return { error: 'nothing to consolidate yet' };
  const snapshot = mem.load();
  const prompt = buildConsolidationPrompt(turns, snapshot);
  const out = await ollamaChat(undefined, [
    { role: 'system', content: 'You are the memory-consolidation engine. Output only valid JSON.' },
    { role: 'user', content: prompt },
  ], { maxTokens: 1200, temperature: 0.1 });
  const result = extractJSON(out);
  if (!result) throw new Error('local model returned no JSON');
  // GROUNDING + PROVENANCE: drop any fact the user never actually said, and
  // attach the exact turn each retained fact came from.
  const grounded = groundFacts(turns, result);
  await mem.applyConsolidation(grounded);
  history[0].content = systemPrompt();
  console.log('[memory] consolidated (grounded) ->', JSON.stringify(grounded).slice(0, 400));
  return grounded;
}

// stream the completion; flush complete sentences via onSentence as they arrive.
// Returns the full text. Spoken vs tool-call is decided from the first chars.
async function streamComplete(messages, onSentence, signal) {
  if (signal && signal.aborted) return '';
  const res = await fetch('https://api.venice.ai/api/v1/chat/completions', {
    method: 'POST',
    headers: { Authorization: `Bearer ${VENICE}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ model: MODEL, max_tokens: 400, temperature: 0.7, stream: true, messages }),
    signal,
  });
  if (!res.ok) return (signal && signal.aborted) ? '' : complete(messages); // fallback to non-streaming
  const reader = res.body.getReader();
  const dec = new TextDecoder();
  let full = '', buf = '', lastFlush = 0;
  while (true) {
    if (signal && signal.aborted) { try { await reader.cancel(); } catch (_) {} break; }
    const { done, value } = await reader.read();
    if (done) break;
    buf += dec.decode(value, { stream: true });
    let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i).trim();
      buf = buf.slice(i + 1);
      if (!line.startsWith('data:')) continue;
      const d = line.slice(5).trim();
      if (!d || d === '[DONE]') continue;
      try {
        const j = JSON.parse(d);
        const delta = j.choices?.[0]?.delta?.content;
        if (!delta) continue;
        full += delta;
        if (onSentence) {
          const tool = full.match(/\{\s*"(tool|actions|ask)"/);
          const speakable = tool ? full.slice(0, tool.index) : full;
          const pending = speakable.slice(lastFlush);
          const m = pending.match(/[.!?][\s]/);
          if (m) {
            const cut = lastFlush + m.index + 1;
            const sentence = speakable.slice(lastFlush, cut).trim();
            lastFlush = cut;
            if (sentence.length > 1) onSentence(sentence);
          }
        }
      } catch (_) {}
    }
  }
  if (onSentence) {
    const tool = full.match(/\{\s*"(tool|actions|ask)"/);
    const speakable = tool ? full.slice(0, tool.index) : full;
    const tail = speakable.slice(lastFlush).trim();
    if (tail) onSentence(tail);
  }
  return full;
}

// ----------------------------------------------------------- tool calling ---
function tryToolCall(text) {
  const t = text.replace(/```(?:json)?/g, '').trim();
  if (!t.includes('"tool"')) return null;
  const s = t.indexOf('{');
  const e = t.lastIndexOf('}');
  if (s === -1 || e <= s) return null;
  try {
    const obj = JSON.parse(t.slice(s, e + 1));
    if (obj && typeof obj.tool === 'string') return obj;
  } catch (_) {}
  return null;
}

let currentTranscript = '';
const pendingActions = [];   // { id, tool, effect, transcript, ts, status }
const runTool = makeExecutor(guard, TOOLS, ({ tool, reason, effect }) => {
  if (reason === 'approval_required_or_expired') {
    pendingActions.unshift({ id: 'p' + Date.now().toString(36), tool, effect, transcript: currentTranscript, ts: Date.now(), status: 'pending' });
    if (pendingActions.length > 20) pendingActions.length = 20;
  }
});

// ------------------------------------------------------------- agent loop ---
async function agentTurn(text, onSentence, hooks = {}) {
  const signal = hooks.signal || null;
  const onStep = typeof hooks.onStep === 'function' ? hooks.onStep : () => {};
  let ctx = '';
  try {
    const rel = await mem.relevant(text, 6);
    if (rel.length) ctx = '[relevant memories]\n' + rel.map(t => '- ' + t.text).join('\n') + '\n\n';
  } catch (_) {}
  history.push({ role: 'user', content: ctx + text });
  for (let i = 0; i < 6; i++) {
    if (signal && signal.aborted) return '';
    const reply = await streamComplete([history[0], ...history.slice(-14)], onSentence, signal);
    if (signal && signal.aborted) return '';
    const call = tryToolCall(reply);
    if (!call) {
      const spoken = reply.replace(/\*[^*]*\*/g, '').replace(/\([^)]*\)/g, '').trim() || 'Mmm?';
      history.push({ role: 'assistant', content: spoken });
      return spoken;
    }
    history.push({ role: 'assistant', content: reply });
    console.log('[tool] ' + call.tool + ' ' + JSON.stringify(call.args || {}));
    let result;
    try {
      onStep({ type: 'recap_plan', tools: [call.tool] });
      onStep({ type: 'step', tool: call.tool, status: 'running' });
      result = await runTool(call.tool, call.args);
    } catch (e) {
      try { onStep({ type: 'step', tool: call.tool, status: 'error' }); } catch (_) {}
      throw e;
    }
    // a result that arrives after the user interrupted this turn is discarded
    if (signal && signal.aborted) return '';
    const resText = String(result == null ? '' : (typeof result === 'string' ? result : JSON.stringify(result)));
    const head = resText.slice(0, 160);
    const failed = /^\s*(error|blocked|denied|failed|approval_required|refused)/i.test(resText)
      || /\b(error|blocked|denied|failed|approval_required)\b\s*[:{]/i.test(head)
      || !!(result && typeof result === 'object' && result.error);
    try { onStep({ type: 'step', tool: call.tool, status: failed ? 'error' : 'ok' }); } catch (_) {}
    console.log('[tool:result] ' + call.tool + ' -> ' + String(result).slice(0, 200));
    history.push({ role: 'user', content: '[TOOL RESULT for ' + call.tool + '] ' + result });
  }
  return "Handled a few things there — here's where I landed.";
}

// ------------------------------------------------------------------- tts ---
async function tts(text) {
  if (!text || !text.trim()) return { pcm: new ArrayBuffer(0), sampleRate: 24000 };
  if (process.env.LILA_MUTE === '1') return { pcm: new ArrayBuffer(0), sampleRate: 24000 };
  const url = `https://api.deepgram.com/v1/speak?model=${VOICE}&encoding=linear16&sample_rate=24000`;
  const res = await fetch(url, {
    method: 'POST',
    headers: { Authorization: `Token ${DEEPGRAM}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ text }),
  });
  if (!res.ok) throw new Error(`tts ${res.status}: ${await res.text()}`);
  const wav = Buffer.from(await res.arrayBuffer());
  const di = wav.indexOf(Buffer.from('data'));
  const start = di === -1 ? 44 : di + 8;
  const pcm = wav.subarray(start);
  const ab = pcm.buffer.slice(pcm.byteOffset, pcm.byteOffset + pcm.byteLength);
  return { pcm: ab, sampleRate: 24000 };
}

// ------------------------------------------------------------------ stt ---
function wavFromPcm(pcm, sampleRate) {
  const h = Buffer.alloc(44);
  h.write('RIFF', 0); h.writeUInt32LE(36 + pcm.length, 4); h.write('WAVE', 8);
  h.write('fmt ', 12); h.writeUInt32LE(16, 16); h.writeUInt16LE(1, 20); h.writeUInt16LE(1, 22);
  h.writeUInt32LE(sampleRate, 24); h.writeUInt32LE(sampleRate * 2, 28);
  h.writeUInt16LE(2, 32); h.writeUInt16LE(16, 34);
  h.write('data', 36); h.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([h, pcm]);
}

async function sttLocal(pcmArrayBuffer, sampleRate) {
  const { execFileSync } = require('child_process');
  const wav = wavFromPcm(Buffer.from(pcmArrayBuffer), sampleRate);
  const tmp = path.join(guard.loadConfig().workspace, `stt-${Date.now()}.wav`);
  fs.writeFileSync(tmp, wav);
  try {
    const out = execFileSync('python', [path.join(__dirname, '..', 'scripts', 'whisper_stt.py'), tmp, process.env.LILA_WHISPER_MODEL || 'base'], { encoding: 'utf8', timeout: 60000, windowsHide: true });
    return out.trim();
  } finally {
    try { fs.unlinkSync(tmp); } catch (_) {}
  }
}

async function stt(pcmArrayBuffer, sampleRate) {
  // local-first when enabled; Deepgram is the fallback (and the default path)
  if (process.env.LILA_STT_LOCAL === '1') {
    try {
      const local = await sttLocal(pcmArrayBuffer, sampleRate);
      if (local) return local;
    } catch (e) {
      console.log('[stt] local whisper failed, falling back to Deepgram:', e.message);
    }
  }
  const wav = wavFromPcm(Buffer.from(pcmArrayBuffer), sampleRate);
  const url = `https://api.deepgram.com/v1/listen?model=${STT_MODEL}&punctuate=true&smart_format=true`;
  const res = await fetch(url, {
    method: 'POST',
    headers: { Authorization: `Token ${DEEPGRAM}`, 'Content-Type': 'audio/wav' },
    body: wav,
  });
  if (!res.ok) throw new Error(`stt ${res.status}: ${await res.text()}`);
  const data = await res.json();
  return data.results?.channels?.[0]?.alternatives?.[0]?.transcript?.trim() || '';
}

// ------------------------------------------------------------------ ipc ---
// Sentence TTS queue: synthesizes + streams each sentence to the renderer in order.
function makeSpeaker(event) {
  const q = [];
  let chain = Promise.resolve();
  let cancelled = false;
  return {
    enqueue(sentence) {
      if (cancelled) return;
      const clean = sentence.replace(/\*[^*]*\*/g, '').replace(/\([^)]*\)/g, '').trim();
      if (!clean) return;
      q.push(clean);
      chain = chain.then(async () => {
        while (q.length) {
          if (cancelled) { q.length = 0; return; }
          const t = q.shift();
          try {
            const a = await tts(t);
            if (cancelled) return;
            if (!event.sender.isDestroyed()) event.sender.send('speech', { text: t, pcm: a.pcm, sampleRate: a.sampleRate, emotion: classify(t) });
            if (lipsync && a.pcm && a.pcm.byteLength) {
              const samples = new Int16Array(a.pcm);
              lipsync.send(t, phraseDuration(samples.length, a.sampleRate), { energy: energyEnvelope(samples) });
            }
          } catch (e) { console.error('tts sentence failed:', e.message); }
        }
      });
    },
    cancel() { cancelled = true; q.length = 0; },
    done: () => chain,
  };
}

// ------------------------------------------------------- phase 7: turn flow ---
// chat turn  -> persona reply, streamed sentence by sentence (unchanged)
// task turn  -> orchestrator: route, plan, guarded execution, evidence, summary
let currentRunCtl = null;
let currentRunId = null;
let currentChatCtl = null;
let activeSpeaker = null;
let turnSeq = 0;

function splitSentences(text) {
  return String(text || '')
    .replace(/\*[^*]*\*/g, '')
    .split(/(?<=[.!?])\s+/)
    .map(s => s.trim())
    .filter(Boolean);
}

ipcMain.on('respond', async (event, text) => {
  const myTurn = ++turnSeq;
  currentTurnId = 'turn' + myTurn;
  runTurn.clear();
  // A new message from the user supersedes the old turn: stop its speech, its
  // recap, its response stream, and cancel any work that can still be aborted.
  if (currentRunCtl) { try { currentRunCtl.abort(); } catch (_) {} currentRunCtl = null; }
  if (currentChatCtl) { try { currentChatCtl.abort(); } catch (_) {} currentChatCtl = null; }
  if (activeSpeaker) { try { activeSpeaker.cancel(); } catch (_) {} activeSpeaker = null; }
  cancelRecapSpeech(true);
  RECAP.turnStart(currentTurnId);

  const spk = makeSpeaker(event);
  activeSpeaker = spk;
  const stale = () => myTurn !== turnSeq;
  const send = (ch, d) => { try { if (!event.sender.isDestroyed()) event.sender.send(ch, d); } catch (_) {} };
  const feed = (ev) => { try { RECAP.event({ ...ev, turnId: currentTurnId }); } catch (_) {} };
  let answered = false;
  const say = (s) => { if (stale()) return; if (!answered) { answered = true; RECAP.finish(); } spk.enqueue(s); };

  currentTranscript = text;
  send('activity', { type: 'turn_start', text, ts: Date.now() });

  const kind = AGENT.quickKind(text);
  send('task_state', { state: kind === 'chat' ? 'thinking' : 'routing', label: kind === 'chat' ? 'thinking' : 'picking tools' });

  try {
    if (kind === 'chat') {
      currentChatCtl = new AbortController();
      const myChat = currentChatCtl;
      const finalText = await agentTurn(text, say, { signal: myChat.signal, onStep: (ev) => feed(ev) });
      if (stale()) return;
      RECAP.finish();
      mem.appendTurn(text, finalText);
      if (process.env.LILA_AUTO_CONSOLIDATE === '1' && mem.needsConsolidation()) {
        consolidateMemory()
          .then(() => console.log('[memory] auto-consolidation done'))
          .catch((e) => console.error('[memory] auto-consolidation failed:', e.message));
      }
      await spk.done();
      if (stale()) return;
      send('task_state', { state: 'idle' });
      send('speech-done');
      return;
    }

    currentRunCtl = new AbortController();
    const myRun = currentRunCtl;
    send('task_state', { state: 'working', label: 'working' });
    const res = await AGENT.orchestrator.runGoal(text, { signal: myRun.signal });
    if (stale()) return;
    currentRunId = res.run && res.run.id;
    // brief + inbox are derived from the run record, not from how it felt
    if (res.run) COMMS.onRunDone(res.run).catch((e) => console.error('comms:', e.message));

    if (res.kind === 'chat') {
      currentChatCtl = new AbortController();
      const myChat = currentChatCtl;
      const finalText = await agentTurn(text, say, { signal: myChat.signal, onStep: (ev) => feed(ev) });
      if (stale()) return;
      RECAP.finish();
      mem.appendTurn(text, finalText);
      await spk.done();
      if (stale()) return;
      send('task_state', { state: 'idle' });
      send('speech-done');
      return;
    }

    // The final answer is ready: give it priority, drop any pending recap.
    RECAP.finish();

    if (res.approval) {
      pendingActions.unshift({
        id: 'p' + Date.now().toString(36),
        tool: res.approval.tool,
        effect: res.approval.effect,
        args: res.approval.args,
        runId: res.run.id,
        transcript: text,
        ts: Date.now(),
        status: 'pending',
      });
      pendingActions.length = Math.min(pendingActions.length, 20);
    }

    const spoken = res.spoken || (res.needsInput ? res.needsInput : 'Done.');
    for (const s of splitSentences(spoken)) spk.enqueue(s);
    mem.appendTurn(text, spoken);
    await spk.done();
    if (stale()) return;
    send('task_state', {
      state: res.needsInput ? 'waiting' : (res.approval ? 'waiting' : 'idle'),
      label: res.needsInput ? 'waiting on you' : (res.approval ? 'waiting for approval' : 'done'),
      runId: res.run && res.run.id,
    });
    send('speech-done');
  } catch (e) {
    if (stale()) return;
    console.error('respond err:', e.message);
    RECAP.finish();
    send('task_state', { state: 'idle', label: 'error' });
    send('speech-done');
  } finally {
    if (activeSpeaker === spk) activeSpeaker = null;
    if (myTurn === turnSeq) { currentRunCtl = null; currentChatCtl = null; }
  }
});

// stop: kill speech now, cancel pending work, report what already landed
ipcMain.handle('stop', async () => {
  turnSeq++;                 // the in-flight turn is now stale: its late output is discarded
  currentTurnId = null;
  if (lipsync) lipsync.stop();
  if (currentRunCtl) { try { currentRunCtl.abort(); } catch (_) {} }
  if (currentChatCtl) { try { currentChatCtl.abort(); } catch (_) {} }
  if (activeSpeaker) { try { activeSpeaker.cancel(); } catch (_) {} activeSpeaker = null; }
  cancelRecapSpeech(true);
  RECAP.interrupt();
  const run = currentRunId ? AGENT.runstore.get(currentRunId) : null;
  const done = run ? run.steps.filter(s => s.status === 'ok') : [];
  if (run) COMMS.onRunDone(run).catch((e) => console.error('comms:', e.message));
  return {
    stopped: true,
    runId: run ? run.id : null,
    completed: done.map(s => ({ tool: s.tool, evidence: s.evidence })),
    pending: run ? run.steps.filter(s => ['pending', 'running'].includes(s.status)).map(s => s.tool) : [],
  };
});

ipcMain.handle('stt', (_e, pcm, sampleRate) => stt(pcm, sampleRate));
ipcMain.handle('config', () => ({
  reducedMotion: process.env.LILA_REDUCED_MOTION === '1',
  recap: UISET.recap,
}));

// ---- guard control plane (IPC) ----
ipcMain.handle('guard-status', () => ({
  mode: guard.mode, dryRun: guard.dryRun, killed: guard.killed,
  spent: guard.loadBudget().spent, budgetRemaining: guard.budgetRemaining(),
  workspace: guard.loadConfig().workspace,
}));
ipcMain.handle('guard-kill', (_e, reason) => { guard.kill(reason || 'manual'); return { killed: true }; });
ipcMain.handle('guard-unkill', () => { guard.unkill(); return { killed: false }; });
ipcMain.handle('guard-set-mode', (_e, mode) => { guard.setMode(mode); return { mode: guard.mode }; });
ipcMain.handle('guard-set-dryrun', (_e, v) => { guard.setDryRun(!!v); return { dryRun: guard.dryRun }; });
ipcMain.handle('guard-approve', (_e, tool, minutes) => guard.grantApproval(tool, minutes || 30));
ipcMain.handle('board', () => {
  const list = tasks.list();
  return {
    tasks: {
      open: list.filter(t => t.status === 'open').length,
      running: list.filter(t => t.status === 'running').length,
      done: list.filter(t => t.status === 'done').length,
      total: list.length,
    },
    budget: { spent: guard.loadBudget().spent, remaining: guard.budgetRemaining(), dailyCap: guard.loadConfig().budget.dailyCap },
    model: {
      chat: 'venice (cloud)',
      memory: (process.env.LILA_LOCAL_MODEL || 'qwen2.5:14b') + ' (local)',
      stt: process.env.LILA_STT_LOCAL === '1' ? 'whisper (local)' : 'deepgram (cloud)',
    },
    killed: guard.killed,
    mode: guard.mode,
    dryRun: guard.dryRun,
    quiet: guard.quiet,
    streak: guard.streakDays(),
    activity: guard.recentAudit(25),
    needsReview: mem.pendingList().length > 0 || pendingActions.length > 0,
    pending: mem.pendingList().length,
    pendingActions: pendingActions.map(a => ({ id: a.id, tool: a.tool, effect: a.effect, transcript: a.transcript, ts: a.ts, status: a.status })),
  };
});
ipcMain.handle('quiet-toggle', () => { guard.setQuiet(!guard.quiet.enabled); return guard.quiet; });
ipcMain.handle('pending-actions', () => pendingActions);
ipcMain.handle('approve-action', async (_e, id) => {
  const a = pendingActions.find(x => x.id === id);
  if (!a) return { ok: false, error: 'not found' };
  a.status = 'approved';
  guard.grantApproval(a.tool, 30);
  // re-run the job now that the write is authorized (idempotent tools will not duplicate)
  if (a.runId) {
    const resumed = await AGENT.orchestrator.resume(a.runId, 'approved');
    return { ok: true, resumed: resumed && resumed.run ? resumed.run.id : null, spoken: resumed && resumed.spoken };
  }
  return { ok: true };
});
ipcMain.handle('deny-action', (_e, id) => {
  const i = pendingActions.findIndex(x => x.id === id);
  if (i === -1) return { ok: false, error: 'not found' };
  const a = pendingActions[i];
  if (a.runId) {
    const run = AGENT.runstore.get(a.runId);
    if (run) AGENT.runstore.finish(run, { status: 'cancelled', spoken: 'Stopped — you denied that action.' });
  }
  pendingActions.splice(i, 1);
  return { ok: true };
});

// ---- phase 7: connections, runs, activity ----
ipcMain.handle('connections', () => AGENT.connections());
ipcMain.handle('runs', (_e, limit) => AGENT.runstore.list(limit || 8).map(r => AGENT.runstore.resumeView(r)));
ipcMain.handle('run-get', (_e, id) => {
  const r = AGENT.runstore.get(id);
  return r ? AGENT.runstore.resumeView(r) : null;
});
ipcMain.handle('activity', () => AGENT.activity.snapshot());

// ---- phase 8: human interface (briefs out, decisions in) ----
ipcMain.handle('comms-state', () => COMMS.state());
ipcMain.handle('comms-decide', (_e, id, action) => COMMS.decide(id, action));
ipcMain.handle('comms-brief', () => COMMS.lastBrief);
ipcMain.handle('comms-send', async () => {
  if (!COMMS.lastBrief) return { ok: false, error: 'no brief yet' };
  return { ok: true, sent: await COMMS.deliver(COMMS.lastBrief) };
});
ipcMain.handle('priority-add', (_e, text, opts) => COMMS.priorities.add(text, opts || {}));
ipcMain.handle('priority-remove', (_e, id) => COMMS.priorities.remove(id));
ipcMain.handle('priority-list', () => COMMS.priorities.list());

// ---- live recap IPC --------------------------------------------------------
let recapSpeechSeq = 0;
let recapSpeech = null;         // { id, timer } currently queued/in-flight recap audio
function startRecapSpeech(text) {
  cancelRecapSpeech(false);
  const id = 'rc' + (++recapSpeechSeq);
  const mine = { id, timer: null };
  recapSpeech = mine;
  tts(text).then((a) => {
    if (recapSpeech !== mine) return;      // superseded or cancelled while synthesizing
    if (!win || win.isDestroyed()) { recapSpeech = null; RECAP.speechDone(); return; }
    win.webContents.send('recap-speech', { id, text, pcm: a.pcm, sampleRate: a.sampleRate });
    const secs = (a.pcm && a.pcm.byteLength) ? a.pcm.byteLength / 2 / (a.sampleRate || 24000) : 0;
    mine.timer = setTimeout(() => { if (recapSpeech === mine) { recapSpeech = null; RECAP.speechDone(); } }, secs * 1000 + 1500);
  }).catch((e) => {
    console.log('[recap] tts failed:', e.message);
    if (recapSpeech === mine) { recapSpeech = null; RECAP.speechDone(); }
  });
}
function cancelRecapSpeech(notify) {
  if (recapSpeech) { if (recapSpeech.timer) clearTimeout(recapSpeech.timer); recapSpeech = null; }
  if (notify && win && !win.isDestroyed()) { try { win.webContents.send('recap-stop'); } catch (_) {} }
}
ipcMain.on('recap-done', (_e, id) => {
  if (recapSpeech && recapSpeech.id === id) {
    if (recapSpeech.timer) clearTimeout(recapSpeech.timer);
    recapSpeech = null;
    RECAP.speechDone();
  }
});
ipcMain.on('user-busy', (_e, busy) => { recapUserBusy = !!busy; });
ipcMain.handle('recap-state', () => ({ ...RECAP.state(), enabled: UISET.recap.enabled, delayMs: UISET.recap.delayMs }));
ipcMain.handle('recap-set', (_e, opts) => {
  const patch = opts && typeof opts === 'object' ? opts : {};
  const saved = UISET.setRecap(patch);
  if (patch.enabled !== undefined) RECAP.setEnabled(saved.enabled);
  if (patch.delayMs !== undefined) RECAP.setDelay(saved.delayMs);
  return { ...RECAP.state(), enabled: saved.enabled, delayMs: saved.delayMs };
});

// ---- panel + avatar geometry IPC ----
let avatarResizeStart = null;
ipcMain.handle('ui-state', () => ({
  recap: UISET.recap,
  panel: UISET.panel,
  avatar: (win && !win.isDestroyed()) ? win.getBounds() : UISET.avatar,
}));
ipcMain.handle('panel-bounds-set', (_e, b) => {
  const size = (win && !win.isDestroyed()) ? win.getBounds() : { width: 420, height: 620 };
  return UISET.setPanel(clampPanel(b, size));
});
ipcMain.on('avatar-resize-start', () => { avatarResizeStart = (win && !win.isDestroyed()) ? win.getBounds() : null; });
ipcMain.on('avatar-resize', (_e, dx, dy) => {
  if (!win || win.isDestroyed() || !avatarResizeStart) return;
  const next = resizeAvatarFromDrag(avatarResizeStart, dx, dy);
  if (next) win.setBounds(next);
});
ipcMain.on('avatar-resize-end', () => { avatarResizeStart = null; persistAvatarBounds(); });
ipcMain.handle('avatar-reset', () => resetAvatarPosition());

// ---------------------------------------------------------------- window ---
let win;
let lipsync = null;      // Godot TCP lipsync emitter (LILA_RENDERER=godot)
let godotProc = null;    // Godot avatar renderer process
let INBOUND = null;      // opt-in Telegram inbound poller
let SCHEDULER = null;    // opt-in bounded-autonomy scheduler
let avatarSaveTimer = null;
function persistAvatarBounds() {
  if (!win || win.isDestroyed()) return;
  try { UISET.setAvatar(win.getBounds()); } catch (_) {}
}
function schedulePersistAvatarBounds() {
  if (avatarSaveTimer) clearTimeout(avatarSaveTimer);
  avatarSaveTimer = setTimeout(() => { avatarSaveTimer = null; persistAvatarBounds(); }, 250);
}
function savedAvatarBounds() {
  if (!UISET.avatar) return null;
  try { return recoverBounds(UISET.avatar, screen.getAllDisplays()); } catch (_) { return null; }
}
function recoverAvatarOnScreen() {
  if (!win || win.isDestroyed()) return;
  let displays = [];
  try { displays = screen.getAllDisplays(); } catch (_) { return; }
  const fixed = recoverBounds(win.getBounds(), displays);
  if (!fixed) return;
  const cur = win.getBounds();
  if (fixed.x !== cur.x || fixed.y !== cur.y || fixed.width !== cur.width || fixed.height !== cur.height) win.setBounds(fixed);
}
function resetAvatarPosition() {
  if (!win || win.isDestroyed()) return null;
  let area = null;
  try { area = screen.getPrimaryDisplay().workArea; } catch (_) {}
  const b = defaultAvatarBounds(area);
  win.setBounds(b);
  UISET.setAvatar(b);
  return b;
}
function createWindow() {
  const saved = savedAvatarBounds();
  win = new BrowserWindow({
    width: saved ? saved.width : 420,
    height: saved ? saved.height : 620,
    x: saved ? saved.x : undefined,
    y: saved ? saved.y : undefined,
    minWidth: 40,
    minHeight: 80,
    transparent: true,
    frame: false,
    alwaysOnTop: true,
    resizable: false,
    hasShadow: false,
    backgroundColor: '#00000000',
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });
  win.setAlwaysOnTop(true, 'floating');
  win.loadFile('index.html');
  // avatar size + position are remembered across close/reopen and relaunch
  win.on('move', schedulePersistAvatarBounds);
  win.on('resize', schedulePersistAvatarBounds);
  win.on('close', persistAvatarBounds);
  // UI module injected at load: Live Recap controls, panel handles, avatar resize handle
  win.webContents.on('did-finish-load', () => {
    try {
      const ui = fs.readFileSync(path.join(__dirname, 'recap-ui.cjs'), 'utf8');
      win.webContents.executeJavaScript(ui, true).catch((e) => console.log('[recap-ui] inject failed:', e.message));
    } catch (e) { console.log('[recap-ui] read failed:', e.message); }
  });
  // right-click menu on the window: toggle Live Recap, reset size and position
  win.webContents.on('context-menu', (_e, params) => {
    if (params && params.isEditable) return;
    Menu.buildFromTemplate([
      {
        label: 'Live Recap: ' + (UISET.recap.enabled ? 'On' : 'Off'),
        click: () => {
          const saved2 = UISET.setRecap({ enabled: !UISET.recap.enabled });
          RECAP.setEnabled(saved2.enabled);
          try { if (win && !win.isDestroyed()) win.webContents.send('recap-state', saved2); } catch (_) {}
        },
      },
      { label: 'Reset Size and Position', click: () => { resetAvatarPosition(); } },
      { type: 'separator' },
      { label: 'Quit ' + NAME, click: () => app.quit() },
    ]).popup({ window: win });
  });
  win.webContents.on('console-message', (...a) => {
    const ev = a[0];
    if (ev && typeof ev === 'object' && 'message' in ev) {
      console.log(`[renderer] ${ev.message} (${ev.sourceId}:${ev.lineNumber})`);
    } else {
      console.log(`[renderer] ${a[2]} (${a[4]}:${a[3]})`);
    }
  });
  win.webContents.on('did-fail-load', (_e, code, desc) => console.log(`[renderer] did-fail-load ${code} ${desc}`));
  win.webContents.on('render-process-gone', (_e, d) => console.log(`[renderer] render-process-gone ${d.reason}`));
  if (process.env.LILA_SCREENSHOT === '1' || process.env.LILA_DEMO) {
    // demo mode drives one real task through the real IPC path so the activity
    // panel and body can be captured mid-work
    if (process.env.LILA_DEMO) {
      win.webContents.on('did-finish-load', () => {
        setTimeout(() => {
          win.webContents.executeJavaScript(`window.api.respond(${JSON.stringify(process.env.LILA_DEMO)})`).catch(() => {});
        }, 3000);
        // open the inbox once the run has produced a brief, so the screenshot shows it
        if (process.env.LILA_DEMO_INBOX === '1') {
          setTimeout(() => {
            win.webContents.executeJavaScript(`
              document.getElementById('panel').classList.add('open');
              const t = document.querySelector('.tab[data-tab="inbox"]');
              if (t) t.click();
            `).catch(() => {});
          }, 16000);
        }
      });
    }
    win.webContents.on('did-finish-load', () => {
      const delays = process.env.LILA_DEMO ? [3000, 9000, 15000, 22000, 30000, 40000] : [9000, 10300, 11600];
      delays.forEach((d, i) => {
        setTimeout(async () => {
          try {
            const img = await win.webContents.capturePage();
            fs.writeFileSync(path.join(__dirname, `shot_${i}.png`), img.toPNG());
            console.log(`SHOT_SAVED shot_${i}.png`);
          } catch (e) { console.log('SHOT_ERR', e.message); }
        }, d);
      });
      if (process.env.LILA_DEMO) {
        setTimeout(() => { if (process.env.LILA_DEMO_KEEP !== '1') app.quit(); }, 34000);
      }
    });
  }
}

app.whenReady().then(() => {
  Menu.setApplicationMenu(null);
  session.defaultSession.setPermissionRequestHandler((_wc, permission, cb) => cb(true));

  // `npm run prove` — run the verification scenarios inside the real app process
  if (process.argv.includes('--prove') || process.env.LILA_PROVE === '1') {
    const { runProof } = require('./prove');
    runProof({ brainDir: BRAIN_DIR, env: process.env, guard, appConnections: AGENT.connections })
      .then((r) => {
        console.log(`\nPROVE ${r.pass} passed / ${r.fail} failed`);
        app.exit(r.fail ? 1 : 0);
      })
      .catch((e) => { console.error('PROVE CRASH', e); app.exit(2); });
    return;
  }

  createWindow();
  try {
    screen.on('display-removed', recoverAvatarOnScreen);
    screen.on('display-metrics-changed', recoverAvatarOnScreen);
  } catch (_) {}
  globalShortcut.register('CommandOrControl+Shift+K', () => app.quit());
  app.on('activate', () => { if (BrowserWindow.getAllWindows().length === 0) createWindow(); });
});

app.on('window-all-closed', () => {
  if (INBOUND) INBOUND.stop();
  if (SCHEDULER) SCHEDULER.stop();
  if (lipsync) { try { lipsync.stop(); lipsync.close(); } catch (_) {} }
  if (godotProc) { try { godotProc.kill(); } catch (_) {} }
  if (process.platform !== 'darwin') app.quit();
});
