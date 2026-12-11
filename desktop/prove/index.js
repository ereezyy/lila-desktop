// prove/index.js — verification scenarios that run inside the real desktop app
// process (`npm run prove`). Same orchestrator, same registry, same guard, same
// run store the GUI uses; real providers where an account exists, labelled mocks
// where it does not. Writes brain/prove/<timestamp>.json and prints a table.
const fs = require('fs');
const path = require('path');
const { Registry, ToolError, STATUS } = require('../registry');
const { RunStore } = require('../runstore');
const { makeOrchestrator } = require('../orchestrator');
const { makeActivity } = require('../agent');
const { makeGitHub } = require('../providers/github');
const { makeGoogle } = require('../providers/google');
const { makeGraph } = require('../providers/msgraph');
const { makeSlack } = require('../providers/slack');
const { makeFiles } = require('../providers/files');
const { makeWeb } = require('../providers/web');

const DOMAINS = {
  core: ['ask_user', 'get_time'],
  gmail: ['gmail_search', 'gmail_read_thread', 'gmail_create_draft'],
  calendar: ['calendar_freebusy', 'calendar_find_slots', 'calendar_create_event'],
  github: ['github_pr_checks', 'github_check_log', 'github_pr_view'],
  files: ['files_search', 'files_read', 'files_list'],
  slack: ['slack_search', 'slack_read_thread'],
  web: ['web_read'],
};

function scripted(responder) {
  const fn = async (messages) => responder(messages, fn.calls.length);
  fn.calls = [];
  return async (messages, opts) => { fn.calls.push({ messages, opts }); return responder(messages, fn.calls.length - 1); };
}

function wrap(defs, overrides) {
  return Object.entries(defs).map(([name, d]) => ({ ...d, name, ...(overrides[name] || {}) }));
}

async function makeOrch({ brainDir, guard, registryTools, llm, connections, domains = DOMAINS }) {
  const registry = new Registry();
  for (const t of registryTools) registry.register(t);
  const runstore = new RunStore(brainDir);
  const activity = makeActivity();
  const events = [];
  activity.on(e => events.push(e));
  const orch = makeOrchestrator({
    registry, guard, runstore, activity, llm, localChat: null,
    connections, domainMap: domains, persona: 'proof harness',
  });
  return { registry, runstore, orch, activity, events };
}

function pass(name, detail) { return { name, ok: true, detail }; }
function fail(name, detail) { return { name, ok: false, detail }; }

async function runProof({ brainDir, env, guard, appConnections, log = console.log }) {
  const results = [];
  // verification changes guard state to exercise approval paths — put it back
  const cfg0 = guard.loadConfig();
  const guardSnapshot = { mode: cfg0.mode, preApproved: [...(cfg0.preApproved || [])], approvals: [...(cfg0.approvals || [])] };
  const restoreGuard = () => {
    const cfg = guard.loadConfig();
    cfg.mode = guardSnapshot.mode;
    cfg.preApproved = guardSnapshot.preApproved;
    cfg.approvals = guardSnapshot.approvals;
    guard._saveConfig();
  };
  const record = (r) => { results.push(r); log(`${r.ok ? 'PASS' : 'FAIL'}  ${r.name}${r.detail ? ' — ' + String(r.detail).replace(/\s+/g, ' ').slice(0, 200) : ''}`); return r; };

  const gh = makeGitHub({ env, brainDir, defaultRepo: env.LILA_GITHUB_REPO || 'ereezyy/WaveForge' });
  const google = makeGoogle({ env, brainDir });
  const statuses = {
    github: await gh.status(),
    google: await google.status(),
    microsoft: await (makeGraph({ env, brainDir })).status(),
    slack: await (makeSlack({ env, brainDir })).status(),
  };
  log(`\nconnections: ${Object.entries(statuses).map(([k, v]) => `${k}=${v.status}`).join('  ')}\n`);

  // ---------------------------------------------------------------- 1. GitHub
  try {
    const llm = scripted((messages, i) => {
      if (i === 0) return { text: '', toolCalls: [{ name: 'github_pr_checks', args: { repo: 'ereezyy/WaveForge', pr: 143 } }] };
      if (i === 1) return { text: '', toolCalls: [{ name: 'github_check_log', args: { repo: 'ereezyy/WaveForge', run_id: '$s1.failing.0.run_id' } }] };
      return { text: 'The ci check on WaveForge#143 is failing in the build step; the log shows the failing step.' };
    });
    const tools = wrap(gh.tools, {});
    const { orch, runstore } = await makeOrch({
      brainDir, guard, registryTools: tools, llm,
      connections: async () => [{ id: 'github', label: 'GitHub', status: 'verified', account: statuses.github.account, tools: [] }],
    });
    const res = await orch.runGoal('Find the latest failing check on this GitHub PR and summarize the log.');
    const run = runstore.get(res.run.id);
    const checkStep = run.steps[0];
    const logStep = run.steps[1];
    const failing = checkStep && checkStep.result && checkStep.result.failing && checkStep.result.failing[0];
    const ok = !!(failing && failing.run_id && logStep && logStep.result && logStep.result.log && logStep.result.log.length > 50);
    record(ok
      ? pass('github_failing_check (REAL account)', `pr=${checkStep.result.pr} check=${failing.name} run=${failing.run_id} log=${logStep.result.log.length}B url=${logStep.evidence && logStep.evidence.url}`)
      : fail('github_failing_check (REAL account)', `runStatus=${run.status} steps=${JSON.stringify(run.steps.map(s => [s.tool, s.status, s.error && s.error.code]))}`));
  } catch (e) {
    record(fail('github_failing_check (REAL account)', e.message));
  }

  // ------------------------------------------- 2. Gmail + Calendar + draft
  // MOCK providers, labelled as such: no Google account is authorized on this box.
  try {
    const mockGoogle = {
      gmail_search: { run: async ({ query }) => ({ account: 'mock@work', query, count: 1, messages: [{ id: 'm1', thread_id: 't1', from: 'Kevin <kevin@ymca.org>', subject: 'Q3 numbers', date: 'Mon', url: 'https://mail.test/m1', snippet: 'Can we meet Thursday?' }] }) },
      gmail_read_thread: { run: async () => ({ thread_id: 't1', subject: 'Q3 numbers', url: 'https://mail.test/t1', messages: [{ from: 'Kevin <kevin@ymca.org>', body: 'Can we meet Thursday afternoon?' }] }) },
      calendar_freebusy: { run: async () => ({ account: 'mock@work', calendar: 'primary', busy: [{ calendar: 'primary', busy: [{ start: '2026-12-10T10:00:00Z', end: '2026-12-10T11:00:00Z' }] }] }) },
      calendar_find_slots: { run: async () => ({ account: 'mock@work', slots: [{ start: '2026-12-10T14:00:00Z', label: 'Thu 2:00 PM' }, { start: '2026-12-10T15:30:00Z', label: 'Thu 3:30 PM' }] }) },
      gmail_create_draft: { run: async ({ to, subject }) => ({ created: true, draft_id: 'draft_88', url: 'https://mail.test/drafts/draft_88', sent: false }) },
    };
    const defs = wrap(google.tools, mockGoogle);
    const llm = scripted((m, i) => {
      const steps = [
        { name: 'gmail_search', args: { query: 'from:kevin newer_than:30d' } },
        { name: 'gmail_read_thread', args: { thread_id: '$s1.messages.0.thread_id' } },
        { name: 'calendar_find_slots', args: { days: 3, duration_min: 30, count: 2 } },
        { name: 'gmail_create_draft', args: { to: 'kevin@ymca.org', subject: 'Re: Q3 numbers', body: 'Thursday 2:00 or 3:30 works — pick one.', thread_id: '$s2.thread_id' } },
      ];
      if (i < steps.length) return { text: '', toolCalls: [steps[i]] };
      return { text: 'Found Kevin’s thread, checked the calendar, and saved a draft with two open times.' };
    });
    const { orch, runstore } = await makeOrch({
      brainDir, guard, registryTools: defs, llm,
      connections: async () => [{ id: 'google', label: 'Google (mock)', status: 'verified', account: 'mock@work', tools: [] }],
    });
    const res = await orch.runGoal('Find Kevin’s latest email, check my calendar, and draft a reply with two available times.');
    const run = runstore.get(res.run.id);
    const draft = run.steps.find(s => s.tool === 'gmail_create_draft');
    const slots = run.steps.find(s => s.tool === 'calendar_find_slots');
    const ok = !!(draft && draft.status === 'ok' && draft.evidence && draft.evidence.id === 'draft_88' && slots && slots.status === 'ok' && run.status === 'done');
    record(ok
      ? pass('gmail_calendar_draft (MOCKED — no Google account)', `steps=${run.steps.length} thread=${run.steps[0].result.messages[0].thread_id} slots=${slots.result.slots.length} draft=${draft.evidence.id}`)
      : fail('gmail_calendar_draft (MOCKED — no Google account)', `steps=${JSON.stringify(run.steps.map(s => [s.tool, s.status, s.error && s.error.code]))}`));
  } catch (e) {
    record(fail('gmail_calendar_draft (MOCKED — no Google account)', e.message));
  }

  // ----------------------------------- 3. unconnected provider is honest
  try {
    const llm = scripted((m, i) => (i === 0
      ? { text: '', toolCalls: [{ name: 'gmail_search', args: { query: 'from:kevin' } }] }
      : { text: 'I can’t read Gmail — no Google account is connected.' }));
    const { orch, runstore } = await makeOrch({
      brainDir, guard, registryTools: wrap(google.tools, {}), llm,
      connections: async () => [{ id: 'google', label: 'Google (Gmail + Calendar)', status: statuses.google.status, account: null, note: statuses.google.note, tools: [] }],
    });
    const res = await orch.runGoal('read Kevin\'s email from gmail');
    const run = runstore.get(res.run.id);
    const step = run.steps[0];
    const ok = step && step.status === 'blocked' && step.error && step.error.code === 'pending_access';
    record(ok
      ? pass('google_pending_access (REAL connector)', `blocked=${step.error.code} hint=${step.error.hint}`)
      : fail('google_pending_access (REAL connector)', JSON.stringify(step && [step.status, step.error])));
  } catch (e) {
    record(fail('google_pending_access (REAL connector)', e.message));
  }

  // ------------------------------------------------------- 4. interruption
  try {
    let started = false;
    const slow = {
      name: 'github_pr_checks', desc: 'slow read', domain: 'github', provider: 'github', mode: 'read', risk: 'read',
      schema: { type: 'object', properties: { pr: { type: 'integer' } }, required: ['pr'], additionalProperties: false },
      run: async () => { started = true; await new Promise(r => setTimeout(r, 1500)); return { summary: 'too late' }; },
    };
    const llm = scripted(() => ({ text: '', toolCalls: [{ name: 'github_pr_checks', args: { pr: 143 } }] }));
    const { orch, runstore } = await makeOrch({ brainDir, guard, registryTools: [slow], llm, connections: async () => [] });
    const ctl = new AbortController();
    const p = orch.runGoal('check github pr 143', { signal: ctl.signal });
    await new Promise(r => setTimeout(r, 150));
    ctl.abort();
    const res = await p;
    const run = runstore.get(res.run.id);
    const ok = res.interrupted && run.status === 'interrupted' && run.steps[0].status === 'cancelled' && started;
    record(ok
      ? pass('interrupt_during_tool_call', `step=${run.steps[0].status} spoken="${res.spoken}"`)
      : fail('interrupt_during_tool_call', JSON.stringify([run.status, run.steps[0].status, res.spoken])));
  } catch (e) {
    record(fail('interrupt_during_tool_call', e.message));
  }

  // ------------------------------------------------ 5. ambiguous recipient
  try {
    const ambiguousSearch = {
      ...google.tools.gmail_search,
      name: 'gmail_search',
      run: async () => ({
        query: 'from:kevin',
        ambiguous: true,
        candidates: [{ thread_id: 't1', from: 'Kevin (YMCA) <kevin@ymca.org>' }, { thread_id: 't2', from: 'Kevin (personal) <kevin@home.test>' }],
        question: 'Two Kevins — kevin@ymca.org (work) or kevin@home.test (personal)?',
      }),
    };
    const draftTool = { ...google.tools.gmail_create_draft, name: 'gmail_create_draft', run: async () => ({ created: true, draft_id: 'nope' }) };
    const llm = scripted((m, i) => (i === 0
      ? { text: '', toolCalls: [{ name: 'gmail_search', args: { query: 'from:kevin' } }] }
      : { text: '', toolCalls: [{ name: 'gmail_create_draft', args: { to: 'kevin@ymca.org', subject: 'x', body: 'y' } }] }));
    const { orch, runstore } = await makeOrch({ brainDir, guard, registryTools: [ambiguousSearch, draftTool], llm, connections: async () => [] });
    const res = await orch.runGoal('draft a reply to Kevin');
    const run = runstore.get(res.run.id);
    const ok = !!res.needsInput && run.status === 'waiting_input' && run.steps.length === 1;
    record(ok
      ? pass('ambiguous_recipient', `question="${res.needsInput}" no draft created`)
      : fail('ambiguous_recipient', JSON.stringify([res.needsInput, run.status, run.steps.length])));
  } catch (e) {
    record(fail('ambiguous_recipient', e.message));
  }

  // ------------------------------------------------- 6. expired connection
  try {
    const expired = {
      ...google.tools.gmail_search,
      name: 'gmail_search',
      run: async () => { throw new ToolError('expired_connection', 'Google authorization is expired or revoked (invalid_grant). Gmail and Calendar are unavailable until you re-authorize.', { status: STATUS.BLOCKED, hint: 'run `npm run google:auth`' }); },
    };
    const llm = scripted((m, i) => (i === 0 ? { text: '', toolCalls: [{ name: 'gmail_search', args: { query: 'x' } }] } : { text: 'Gmail needs re-authorizing.' }));
    const { orch, runstore } = await makeOrch({ brainDir, guard, registryTools: [expired], llm, connections: async () => [] });
    const res = await orch.runGoal('check my gmail');
    const step = runstore.get(res.run.id).steps[0];
    const ok = step.status === 'blocked' && step.error.code === 'expired_connection' && /re-authorize/.test(step.error.message);
    record(ok ? pass('expired_connection', step.error.message.slice(0, 90)) : fail('expired_connection', JSON.stringify([step.status, step.error])));
  } catch (e) {
    record(fail('expired_connection', e.message));
  }

  // ------------------------------------------------------ 7. timed-out write
  try {
    let attempts = 0;
    const write = {
      name: 'gmail_create_draft', desc: 'draft', domain: 'gmail', provider: 'google', mode: 'write', risk: 'draft',
      requiresApproval: false, timeoutMs: 120, idempotent: true,
      schema: { type: 'object', properties: { to: { type: 'string' }, subject: { type: 'string' }, body: { type: 'string' } }, required: ['to', 'subject', 'body'] },
      verify: async () => ({ exists: true, id: 'draft_99', evidence: { url: 'https://mail.test/drafts/draft_99' } }),
      run: async () => { attempts++; await new Promise(r => setTimeout(r, 600)); return { created: true }; },
    };
    const cfg = guard.loadConfig();
    cfg.preApproved = [...(cfg.preApproved || []), 'gmail_create_draft'];
    cfg.mode = 'pre-approved';
    guard._saveConfig();
    const llm = scripted((m, i) => (i === 0 ? { text: '', toolCalls: [{ name: 'gmail_create_draft', args: { to: 'k@x', subject: 's', body: 'b' } }] } : { text: 'draft saved' }));
    const { orch, runstore } = await makeOrch({ brainDir, guard, registryTools: [write], llm, connections: async () => [] });
    const res = await orch.runGoal('save a draft');
    const step = runstore.get(res.run.id).steps[0];
    const ok = attempts === 1 && step.status === 'ok' && /provider shows/.test(step.note || '');
    record(ok
      ? pass('timeout_write_verified_no_duplicate', `attempts=${attempts} status=${step.status} evidence=${step.evidence && step.evidence.id}`)
      : fail('timeout_write_verified_no_duplicate', JSON.stringify([attempts, step.status, step.note])));
  } catch (e) {
    record(fail('timeout_write_verified_no_duplicate', e.message));
  }

  // ------------------------------------------------------ 8. restart/resume
  try {
    const store = new RunStore(brainDir);
    const run = store.start({ goal: 'in-flight task before restart', domains: ['gmail'] });
    const s = store.addStep(run, { tool: 'gmail_search', args: { query: 'kevin' } });
    store.updateStep(run, s.id, { status: 'running', startedAt: Date.now() });
    const fresh = new RunStore(brainDir);     // what happens on next app boot
    const rec = fresh.reconcile();
    const back = fresh.get(run.id);
    const ok = rec.interrupted.some(r => r.id === run.id) && back.status === 'interrupted' && back.steps[0].status === 'unknown';
    record(ok
      ? pass('restart_restores_task_state', `run=${run.id} status=${back.status} step=${back.steps[0].status}`)
      : fail('restart_restores_task_state', JSON.stringify([back.status, back.steps[0].status])));
  } catch (e) {
    record(fail('restart_restores_task_state', e.message));
  }

  // ------------------------------------------------------ 9. app capability board
  try {
    const conns = appConnections ? await appConnections() : [];
    const ok = conns.length > 0 && conns.every(c => c.status && Array.isArray(c.tools));
    record(ok
      ? pass('app_capability_board', conns.map(c => `${c.id}:${c.status}`).join(' '))
      : fail('app_capability_board', JSON.stringify(conns).slice(0, 200)));
  } catch (e) {
    record(fail('app_capability_board', e.message));
  }

  // ------------------------------------------- 10. human interface (phase 9)
  try {
    const { runCommsProof } = require('./comms');
    const commsResults = await runCommsProof({ brainDir, env, guard, log: () => {} });
    for (const r of commsResults) record(r);
  } catch (e) {
    record(fail('comms_layer', e.message));
  }

  restoreGuard();

  const out = {
    ranAt: new Date().toISOString(),
    app: 'kim-desktop',
    connections: statuses,
    pass: results.filter(r => r.ok).length,
    fail: results.filter(r => !r.ok).length,
    results,
  };
  const dir = path.join(brainDir, 'prove');
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `proof-${new Date().toISOString().replace(/[:.]/g, '-')}.json`);
  fs.writeFileSync(file, JSON.stringify(out, null, 2));
  out.file = file;
  log(`\n${out.pass} passed, ${out.fail} failed  -> ${file}`);
  return out;
}

module.exports = { runProof };
