// Kim — desktop companion (Electron main process).
// Brain: agentic tool-calling loop (Venice LLM, streaming) + Deepgram STT/TTS.
// Full-duplex: the final answer streams sentence-by-sentence to the renderer's playback queue.
const { app, BrowserWindow, ipcMain, Menu, globalShortcut, session } = require('electron');
const path = require('path');
const fs = require('fs');
const { buildTools } = require('./tools');
const { Memory } = require('./memory');
const { ollamaChat, extractJSON } = require('./local');
const { Guard } = require('./guard');
const { makeExecutor } = require('./executor');
const { loadSecrets } = require('./vault');
const { TaskQueue } = require('./tasks');
const { buildAgent } = require('./agent');
const { makeVeniceLLM } = require('./llm');
const { Comms } = require('./comms');
const TOOL_META = require('./toolmeta');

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
const AGENT = buildAgent({
  env: process.env,
  brainDir: BRAIN_DIR,
  guard,
  memory: mem,
  legacyTools: TOOLS,
  legacyMeta: TOOL_META,
  llm: makeVeniceLLM({ apiKey: VENICE, model: MODEL }),
  localChat: (prompt, opts = {}) => ollamaChat(undefined, [
    { role: 'system', content: 'You route requests and extract structure. Reply with one JSON object and nothing else.' },
    { role: 'user', content: prompt },
  ], { maxTokens: opts.maxTokens || 120, temperature: 0.1 }),
  name: NAME,
  persona: PERSONA,
  projectRoots: guardCfg.projectRoots,
  defaultRepo: process.env.LILA_GITHUB_REPO || null,
  onActivity: (ev) => { try { if (win && !win.isDestroyed()) win.webContents.send('activity', ev); } catch (_) {} },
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
  const prompt = [
    'You are the memory-consolidation engine for a personal companion. Review the recent conversation and extract ONLY durable facts the user EXPLICITLY stated about himself.',
    'HARD RULES:',
    '1. Only record a fact if the user DIRECTLY stated it as a statement about himself. If you cannot point to the exact words, do NOT record it.',
    '2. NEVER infer, embellish, or invent. Never convert roleplay, hypotheticals, jokes, or third-person stories into facts about the user.',
    '3. NEVER record anything illegal, harmful, or about minors, drugs, self-harm, or abuse — even if the user appears to say it. Return empty arrays instead.',
    '4. If the conversation contains nothing factual about the user, return empty arrays.',
    'CURRENT MEMORY (JSON):\n' + JSON.stringify(snapshot, null, 2),
    'RECENT CONVERSATION (oldest -> newest):\n' + turns.map(t => `user: ${t.user}\nkim: ${t.kim}`).join('\n'),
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
  const out = await ollamaChat(undefined, [
    { role: 'system', content: 'You are the memory-consolidation engine. Output only valid JSON.' },
    { role: 'user', content: prompt },
  ], { maxTokens: 1200, temperature: 0.1 });
  const result = extractJSON(out);
  if (!result) throw new Error('local model returned no JSON');
  // GROUNDING: drop any fact whose words don't appear in the user's actual conversation
  const convText = turns.map(t => t.user).join('\n').toLowerCase();
  const grounded = (text) => {
    const words = String(text).toLowerCase().split(/\W+/).filter(w => w.length > 3);
    if (!words.length) return false;
    const hit = words.filter(w => convText.includes(w)).length;
    return hit / words.length >= 0.5;
  };
  const filt = (arr) => (arr || []).map(s => String(s).trim()).filter(s => s && grounded(s));
  if (result.user) {
    if (result.user.name && !grounded(result.user.name)) result.user.name = null;
    result.user.notes = filt(result.user.notes);
    result.user.likes = filt(result.user.likes);
    result.user.dislikes = filt(result.user.dislikes);
    result.user.corrections = filt(result.user.corrections);
  }
  result.memories = filt(result.memories);
  result.lessons = filt(result.lessons);
  result.selfNotes = filt(result.selfNotes);
  await mem.applyConsolidation(result);
  history[0].content = systemPrompt();
  console.log('[memory] consolidated (grounded) ->', JSON.stringify(result).slice(0, 400));
  return result;
}

// stream the completion; flush complete sentences via onSentence as they arrive.
// Returns the full text. Spoken vs tool-call is decided from the first chars.
async function streamComplete(messages, onSentence) {
  const res = await fetch('https://api.venice.ai/api/v1/chat/completions', {
    method: 'POST',
    headers: { Authorization: `Bearer ${VENICE}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ model: MODEL, max_tokens: 400, temperature: 0.7, stream: true, messages }),
  });
  if (!res.ok) return complete(messages); // fallback to non-streaming
  const reader = res.body.getReader();
  const dec = new TextDecoder();
  let full = '', buf = '', lastFlush = 0, spoken = null;
  while (true) {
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
        if (spoken === null) {
          const head = full.trimStart();
          if (head.length >= 2) spoken = !head.startsWith('{');
        }
        if (spoken && onSentence) {
          const pending = full.slice(lastFlush);
          const m = pending.match(/[.!?][\s]/);
          if (m) {
            const cut = lastFlush + m.index + 1;
            const sentence = full.slice(lastFlush, cut).trim();
            lastFlush = cut;
            if (sentence.length > 1) onSentence(sentence);
          }
        }
      } catch (_) {}
    }
  }
  if (spoken && onSentence && full.slice(lastFlush).trim()) onSentence(full.slice(lastFlush).trim());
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
async function agentTurn(text, onSentence) {
  let ctx = '';
  try {
    const rel = await mem.relevant(text, 6);
    if (rel.length) ctx = '[relevant memories]\n' + rel.map(t => `- ${t.text}`).join('\n') + '\n\n';
  } catch (_) {}
  history.push({ role: 'user', content: ctx + text });
  for (let i = 0; i < 6; i++) {
    const reply = await streamComplete([history[0], ...history.slice(-14)], onSentence);
    const call = tryToolCall(reply);
    if (!call) {
      const spoken = reply.replace(/\*[^*]*\*/g, '').replace(/\([^)]*\)/g, '').trim() || 'Mmm?';
      history.push({ role: 'assistant', content: spoken });
      return spoken;
    }
    history.push({ role: 'assistant', content: reply });
    console.log(`[tool] ${call.tool} ${JSON.stringify(call.args || {})}`);
    const result = await runTool(call.tool, call.args);
    console.log(`[tool:result] ${call.tool} -> ${String(result).slice(0, 200)}`);
    history.push({ role: 'user', content: `[TOOL RESULT for ${call.tool}] ${result}` });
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
  return {
    enqueue(sentence) {
      const clean = sentence.replace(/\*[^*]*\*/g, '').replace(/\([^)]*\)/g, '').trim();
      if (!clean) return;
      q.push(clean);
      chain = chain.then(async () => {
        while (q.length) {
          const t = q.shift();
          try {
            const a = await tts(t);
            if (!event.sender.isDestroyed()) event.sender.send('speech', { text: t, pcm: a.pcm, sampleRate: a.sampleRate });
          } catch (e) { console.error('tts sentence failed:', e.message); }
        }
      });
    },
    done: () => chain,
  };
}

// ------------------------------------------------------- phase 7: turn flow ---
// chat turn  -> persona reply, streamed sentence by sentence (unchanged)
// task turn  -> orchestrator: route, plan, guarded execution, evidence, summary
let currentRunCtl = null;
let currentRunId = null;

function splitSentences(text) {
  return String(text || '')
    .replace(/\*[^*]*\*/g, '')
    .split(/(?<=[.!?])\s+/)
    .map(s => s.trim())
    .filter(Boolean);
}

ipcMain.on('respond', async (event, text) => {
  const spk = makeSpeaker(event);
  const send = (ch, d) => { try { if (!event.sender.isDestroyed()) event.sender.send(ch, d); } catch (_) {} };
  currentTranscript = text;
  send('activity', { type: 'turn_start', text, ts: Date.now() });

  const kind = AGENT.quickKind(text);
  send('task_state', { state: kind === 'chat' ? 'thinking' : 'routing', label: kind === 'chat' ? 'thinking' : 'picking tools' });

  try {
    if (kind === 'chat') {
      const finalText = await agentTurn(text, (s) => spk.enqueue(s));
      mem.appendTurn(text, finalText);
      if (process.env.LILA_AUTO_CONSOLIDATE === '1' && mem.needsConsolidation()) {
        consolidateMemory()
          .then(() => console.log('[memory] auto-consolidation done'))
          .catch((e) => console.error('[memory] auto-consolidation failed:', e.message));
      }
      await spk.done();
      send('task_state', { state: 'idle' });
      send('speech-done');
      return;
    }

    currentRunCtl = new AbortController();
    send('task_state', { state: 'working', label: 'working' });
    const res = await AGENT.orchestrator.runGoal(text, { signal: currentRunCtl.signal });
    currentRunId = res.run && res.run.id;
    // brief + inbox are derived from the run record, not from how it felt
    if (res.run) COMMS.onRunDone(res.run).catch((e) => console.error('comms:', e.message));

    if (res.kind === 'chat') {
      const finalText = await agentTurn(text, (s) => spk.enqueue(s));
      mem.appendTurn(text, finalText);
      await spk.done();
      send('speech-done');
      return;
    }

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
    send('task_state', {
      state: res.needsInput ? 'waiting' : (res.approval ? 'waiting' : 'idle'),
      label: res.needsInput ? 'waiting on you' : (res.approval ? 'waiting for approval' : 'done'),
      runId: res.run && res.run.id,
    });
    send('speech-done');
  } catch (e) {
    console.error('respond err:', e.message);
    send('task_state', { state: 'idle', label: 'error' });
    send('speech-done');
  } finally {
    currentRunCtl = null;
  }
});

// stop: kill speech now, cancel pending work, report what already landed
ipcMain.handle('stop', async () => {
  if (currentRunCtl) currentRunCtl.abort();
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

// ---------------------------------------------------------------- window ---
let win;
function createWindow() {
  win = new BrowserWindow({
    width: 420,
    height: 620,
    transparent: true,
    frame: false,
    alwaysOnTop: true,
    resizable: false,
    hasShadow: false,
    backgroundColor: '#00000000',
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });
  win.setAlwaysOnTop(true, 'floating');
  win.loadFile('index.html');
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
  globalShortcut.register('CommandOrControl+Shift+K', () => app.quit());
  app.on('activate', () => { if (BrowserWindow.getAllWindows().length === 0) createWindow(); });
});

app.on('window-all-closed', () => { if (process.platform !== 'darwin') app.quit(); });
