// prove/comms.js — verification for the human interface layer.
// Briefs are built from real run records; the approval path re-executes through
// the real guard and orchestrator; channels are checked for honest status.
const fs = require('fs');
const path = require('path');
const { Comms } = require('../comms');
const { makeChannels } = require('../comms/channels');
const { RunStore } = require('../runstore');
const { Registry } = require('../registry');
const { makeOrchestrator } = require('../orchestrator');

const pass = (name, detail) => ({ name, ok: true, detail });
const fail = (name, detail) => ({ name, ok: false, detail });

function scripted(steps) {
  let i = 0;
  return async () => steps[Math.min(i++, steps.length - 1)];
}

async function runCommsProof({ brainDir, env = process.env, guard, log = console.log }) {
  // verification must never send a real message: phone channels are stripped
  const safeEnv = {
    ...env,
    TELEGRAM_BOT_TOKEN: '', TELEGRAM_CHAT_ID: '',
    TWILIO_SID: '', TWILIO_TOKEN: '', TWILIO_FROM: '', TWILIO_TO: '',
    LILA_BRIEF_CHANNELS: 'desktop,file', LILA_BRIEF_ESCALATE: 'desktop,file',
  };
  env = safeEnv;
  const results = [];
  const record = (r) => { results.push(r); log(`${r.ok ? 'PASS' : 'FAIL'}  ${r.name}${r.detail ? ' — ' + String(r.detail).replace(/\s+/g, ' ').slice(0, 200) : ''}`); return r; };

  const runstore = new RunStore(brainDir);
  const comms = new Comms({ brainDir, env, guard, runstore, orchestrator: {}, audit: () => {} });

  // ---------------------------------------------------------- 1. real brief
  try {
    const run = runstore.list(20).find(r => r.status === 'done' && r.steps.some(s => s.tool === 'github_check_log'))
      || runstore.list(20).find(r => r.status === 'done');
    if (!run) throw new Error('no completed run to brief on');
    const brief = comms.briefFor(run);
    const ok = brief.verified.length > 0 && /(https:\/\/|#\d)/.test(brief.text) && brief.text.length < 1300;
    record(ok
      ? pass('brief_from_real_run', `run=${run.id} verified=${brief.verified.length} bytes=${brief.text.length}`)
      : fail('brief_from_real_run', `verified=${brief.verified.length} text=${brief.text.slice(0, 160)}`));
  } catch (e) {
    record(fail('brief_from_real_run', e.message));
  }

  // ------------------------------------------------------- 2. channel delivery
  try {
    const chans = makeChannels({ env, brainDir });
    const brief = comms.lastBrief || comms.briefFor(runstore.list(1)[0]);
    const file = chans.channels.find(c => c.id === 'file');
    const res = await file.send(brief);
    const body = fs.existsSync(res.path) ? fs.readFileSync(res.path, 'utf8') : '';
    const board = chans.board().map(c => `${c.id}:${c.status}`).join(' ');
    record(res.ok && body.length > 40
      ? pass('brief_delivered_to_channel', `${board} | file=${path.basename(res.path)} ${body.length}B`)
      : fail('brief_delivered_to_channel', JSON.stringify(res)));
  } catch (e) {
    record(fail('brief_delivered_to_channel', e.message));
  }

  // ------------------------------------------- 3. approval round trip (real)
  try {
    let executed = 0;
    const write = {
      name: 'slack_send_message', desc: 'post a message', domain: 'slack', provider: 'slack',
      mode: 'write', risk: 'side-effect', requiresApproval: true, idempotent: true,
      schema: { type: 'object', properties: { channel: { type: 'string' }, text: { type: 'string' } }, required: ['channel', 'text'], additionalProperties: false },
      run: async () => { executed++; return { created: true, ts: '1700000000' }; },
    };
    const registry = new Registry();
    registry.register(write);
    const llm = scripted([
      { text: '', toolCalls: [{ name: 'slack_send_message', args: { channel: '#eng', text: 'deploy is green' } }] },
      { text: '', toolCalls: [{ name: 'slack_send_message', args: { channel: '#eng', text: 'deploy is green' } }] },
      { text: 'Posted to #eng.', toolCalls: null },
    ]);
    const orchestrator = makeOrchestrator({
      registry, guard, runstore, activity: { emit: () => {} }, llm, localChat: null,
      connections: async () => [], domainMap: { core: ['ask_user'], slack: ['slack_send_message'] }, persona: 'proof',
    });
    const liveComms = new Comms({ brainDir, env, guard, runstore, orchestrator, audit: () => {} });

    const cfg = guard.loadConfig();
    cfg.mode = 'ask-before-act';
    cfg.approvals = [];
    guard._saveConfig();

    const res = await orchestrator.runGoal('post the deploy update to slack #eng');
    const blockedRun = runstore.get(res.run.id);
    await liveComms.onRunDone(blockedRun);
    const item = liveComms.inbox.pending().find(i => i.kind === 'approval');
    if (!item) throw new Error('no approval item created');

    const first = await liveComms.decide(item.id, 'approve');
    const second = await liveComms.decide(item.id, 'approve');
    const ok = executed === 1 && first.ok && second.alreadyDecided === true &&
      String(item.destination) === '#eng' && /deploy is green/.test(item.content || '');
    record(ok
      ? pass('approval_roundtrip_idempotent', `executed=${executed} destination=${item.destination} second=${second.status}`)
      : fail('approval_roundtrip_idempotent', `executed=${executed} first=${JSON.stringify(first.ok)} second=${JSON.stringify(second.status)}`));
  } catch (e) {
    record(fail('approval_roundtrip_idempotent', e.message));
  }

  // ------------------------------------------------ 4. priorities steer output
  try {
    comms.priorities.add('summarize failing check logs', { scope: 'work', weight: 3 });
    const run = runstore.list(30).find(r => r.steps.some(st => st.tool === 'github_check_log')) || runstore.list(1)[0];
    const brief = comms.briefFor(run);
    const line = comms.priorities.promptLine();
    const ok = /\[work\]/.test(brief.text) && brief.focus === 'summarize failing check logs';
    record(ok && /HIS STANDING PRIORITIES/.test(line)
      ? pass('priorities_steer_brief', `scope=${brief.scope} focus=${brief.focus || '(none)'}`)
      : fail('priorities_steer_brief', `scope=${brief.scope} focus=${brief.focus}`));
  } catch (e) {
    record(fail('priorities_steer_brief', e.message));
  }

  return results;
}

module.exports = { runCommsProof };
