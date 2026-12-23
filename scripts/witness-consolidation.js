// witness-consolidation.js — run ONE real memory consolidation end-to-end
// against the local model, using the exact same prompt + grounding + persistence
// as the app (memory.js + local.js). Writes to a TEMP brain dir — never touches
// the real brain/. Prints the receipt: raw extraction -> grounded -> persisted
// facts with provenance -> recall.
const path = require('path');
const fs = require('fs');
const os = require('os');
// The GPU is currently saturated by another process, so force CPU inference to
// prove the path works end-to-end. (Without this the app's default qwen2.5:14b
// fails with CUDA OOM.)
process.env.LILA_NUM_GPU = process.env.LILA_NUM_GPU || '0';
const { Memory, groundFacts, buildConsolidationPrompt } = require('../desktop/memory');
const { ollamaChat, extractJSON } = require('../desktop/local');

async function main() {
  const brain = fs.mkdtempSync(path.join(os.tmpdir(), 'lila-witness-'));
  const m = new Memory(brain);

  const turns = [
    { user: 'My name is Eddy and I run an HVAC company called Nightline.', kim: 'Nice to meet you, Eddy.' },
    { user: 'I like black coffee and I hate standup meetings.', kim: 'Noted.' },
    { user: 'My biggest goal right now is getting to a point where money comes in without me being at the desk.', kim: "That's the whole game." },
    { user: 'Call me Eddy, not Edward.', kim: 'Eddy it is.' },
  ];
  for (const t of turns) m.appendTurn(t.user, t.kim);
  console.log('[1] turns logged -> turnsSinceConsolidation =', m.load().meta.turnsSinceConsolidation);

  const prompt = buildConsolidationPrompt(turns, m.load());
  console.log('[2] asking local model (default qwen2.5:14b)…');
  const out = await ollamaChat(undefined, [
    { role: 'system', content: 'You are the memory-consolidation engine. Output only valid JSON.' },
    { role: 'user', content: prompt },
  ], { maxTokens: 1200, temperature: 0.1 });

  const result = extractJSON(out);
  if (!result) {
    console.error('model returned no JSON. raw output:\n', out.slice(0, 600));
    process.exit(1);
  }
  console.log('[3] raw model extraction:\n', JSON.stringify(result, null, 2));

  const grounded = groundFacts(turns, result);
  console.log('[4] grounded (invented facts dropped, evidence attached):\n', JSON.stringify(grounded, null, 2));

  await m.applyConsolidation(grounded);
  console.log('[5] persisted ->', m.file);
  console.log('[6] memory summary:\n' + m.summary());

  const stored = m.load();
  console.log('[7] durable facts + provenance:');
  for (const e of stored.memories) console.log('   • ' + e.text + '\n     ↳ source: ' + (e.evidence || '(none)'));
  if (stored.user.name) console.log('   name: ' + stored.user.name + '  ↳ source: ' + (stored.user.nameEvidence || '(none)'));

  const rel = await m.relevant('what does Eddy run?', 3);
  console.log('[8] recall("what does Eddy run?") ->', JSON.stringify(rel, null, 2));
}

main().then(() => process.exit(0)).catch((e) => { console.error('WITNESS FAILED:', e); process.exit(1); });
