// phase9.test.js — the human interface layer: briefs, approvals, priorities, channels.
// (phase8.test.js covers computer use + Chrome; this is the comms surface.)
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { buildBrief, headline, scopeFor } = require('../comms/brief');
const { Priorities } = require('../comms/priorities');
const { Inbox } = require('../comms/inbox');
const { makeChannels } = require('../comms/channels');
const { Comms } = require('../comms');
const { RunStore } = require('../runstore');

const tmpBrain = () => fs.mkdtempSync(path.join(os.tmpdir(), 'lila-p9-'));

function fakeRun(overrides = {}) {
  return {
    id: 'rTEST',
    goal: 'Find the latest failing check on WaveForge PR 143 and summarize the log',
    status: 'done',
    domains: ['github'],
    steps: [
      {
        id: 's1', tool: 'github_pr_checks', mode: 'read', status: 'ok', args: { pr: 143 },
        result: { summary: '1 failing check', failing: [{ name: 'ci', run_id: 42767549004 }] },
        evidence: { url: 'https://github.com/ereezyy/WaveForge/pull/143', id: 143 },
        note: null,
      },
      {
        id: 's2', tool: 'github_check_log', mode: 'read', status: 'ok', args: { run_id: 42767549004 },
        result: { label: 'run 42767549004 failed log' },
        evidence: { url: 'https://github.com/ereezyy/WaveForge/actions/runs/42767549004', id: 42767549004 },
        note: 'reused result from step s1 — not executed twice',
      },
      {
        id: 's3', tool: 'gmail_create_draft', mode: 'write', status: 'ok', args: { to: 'k@x' },
        result: { created: true, draft_id: 'd1' },
        evidence: { url: 'https://mail.test/drafts/d1', id: 'd1' },
      },
      {
        id: 's4', tool: 'slack_send_message', mode: 'write', status: 'blocked', args: { text: 'hi' },
        error: { code: 'approval_required_or_expired', message: 'blocked: approval_required_or_expired', effect: 'post a Slack message' },
        evidence: null,
      },
    ],
    blocked_capabilities: [{ provider: 'google', status: 'pending_access', note: 'no authorized Google account' }],
    question: null,
    spoken: 'done',
    ...overrides,
  };
}

test('a brief reports verified results with their evidence', () => {
  const brief = buildBrief(fakeRun(), { priorities: [] });
  assert.equal(brief.status, 'done');
  assert.equal(brief.verified.length, 3);
  assert.equal(brief.created.length, 1);
  assert.match(brief.text, /github_check_log/);
  assert.match(brief.text, /actions\/runs\/42767549004/);
  assert.match(brief.text, /created:/);
  assert.match(brief.text, /blocked:/);
  assert.ok(brief.text.length < 1300);
  assert.match(headline(brief), /3 verified/);
});

test('scope and focus come from standing priorities, never invented', () => {
  const priorities = [
    { id: 'p1', text: 'ship WaveForge fixes', scope: 'work', weight: 2 },
    { id: 'p2', text: 'keep personal email at zero', scope: 'personal', weight: 1 },
  ];
  const brief = buildBrief(fakeRun(), { priorities });
  assert.equal(brief.scope, 'work');
  assert.equal(brief.focus, 'ship WaveForge fixes');
  assert.ok(brief.text.startsWith('[work]'));
  assert.equal(scopeFor({ goal: 'water the plants', domains: [] }, priorities), 'unscoped');
});

test('priorities persist, dedupe, filter by scope and reach the prompt', () => {
  const brain = tmpBrain();
  const p = new Priorities(brain);
  const first = p.add('ship WaveForge fixes', { scope: 'work', weight: 2 });
  assert.equal(first.ok, true);
  const again = p.add('ship WaveForge fixes');
  assert.equal(again.duplicate, true);
  p.add('keep personal email at zero', { scope: 'personal' });
  assert.equal(p.list('work').length, 1);
  assert.equal(p.list('personal').length, 1);
  assert.equal(p.list().length, 2);
  const line = p.promptLine();
  assert.match(line, /HIS STANDING PRIORITIES/);
  assert.match(line, /\[work\]/);
  const p2 = new Priorities(brain);
  assert.equal(p2.list().length, 2);
  assert.equal(p2.remove(first.priority.id).ok, true);
  assert.equal(p2.list().length, 1);
});

test('approval items carry account, destination and content', async () => {
  const brain = tmpBrain();
  const runstore = new RunStore(brain);
  const run = runstore.start({ goal: 'post the update to slack' });
  runstore.addStep(run, { tool: 'slack_send_message', args: { channel: '#eng', text: 'deploy is green' } });
  runstore.updateStep(run, 's1', {
    status: 'blocked', mode: 'write',
    error: { code: 'approval_required_or_expired', message: 'needs approval', effect: 'post a Slack message' },
  });
  runstore.finish(run, { status: 'waiting_approval', spoken: 'needs approval' });
  run.question = 'Approve post a Slack message?';
  runstore.save(run);

  const comms = new Comms({
    brainDir: brain, env: {},
    guard: { shouldNotify: () => true, audit: () => {}, grantApproval: () => ({}) },
    runstore, orchestrator: { resume: async () => ({ run: { id: 'r2' } }) },
  });
  const brief = await comms.onRunDone(runstore.get(run.id));
  assert.equal(brief.status, 'waiting_approval');
  const pending = comms.inbox.pending();
  assert.equal(pending.length, 1);
  assert.equal(pending[0].kind, 'approval');
  assert.equal(pending[0].tool, 'slack_send_message');
  assert.equal(pending[0].destination, '#eng');
  assert.match(pending[0].content, /deploy is green/);
});

test('decisions are idempotent — a double click cannot execute twice', async () => {
  const brain = tmpBrain();
  let approvals = 0;
  const inbox = new Inbox(brain, {
    onApprove: async () => { approvals++; return { ok: true }; },
    onDeny: async () => ({ ok: true }),
  });
  const item = inbox.add({ kind: 'approval', runId: 'rX', tool: 'gmail_create_draft' });
  const first = await inbox.decide(item.id, 'approve');
  const second = await inbox.decide(item.id, 'approve');
  assert.equal(first.ok, true);
  assert.equal(second.alreadyDecided, true);
  assert.equal(approvals, 1);
  assert.equal(second.status, 'approved');
});

test('expired items refuse to execute and say so', async () => {
  const brain = tmpBrain();
  let called = 0;
  const inbox = new Inbox(brain, { ttlMs: 10, onApprove: async () => { called++; } });
  const item = inbox.add({ kind: 'approval', runId: 'rY', tool: 'x' });
  await new Promise(r => setTimeout(r, 30));
  const res = await inbox.decide(item.id, 'approve');
  assert.equal(res.ok, false);
  assert.equal(res.error, 'expired');
  assert.equal(called, 0);
});

test('a failing approve hook is recorded, not swallowed', async () => {
  const brain = tmpBrain();
  const inbox = new Inbox(brain, { onApprove: async () => { throw new Error('provider said no'); } });
  const item = inbox.add({ kind: 'approval', runId: 'rZ', tool: 'x' });
  const res = await inbox.decide(item.id, 'approve');
  assert.equal(res.ok, false);
  assert.match(res.error, /provider said no/);
  assert.equal(inbox.get(item.id).status, 'failed');
});

test('channels fail soft and report status honestly', async () => {
  const brain = tmpBrain();
  const chans = makeChannels({ env: {}, brainDir: brain });
  const board = chans.board();
  assert.equal(board.find(c => c.id === 'telegram').status, 'pending_access');
  assert.equal(board.find(c => c.id === 'sms').status, 'pending_access');
  const brief = buildBrief(fakeRun(), { priorities: [] });
  const tg = await chans.channels.find(c => c.id === 'telegram').send(brief);
  assert.equal(tg.ok, false);
  assert.match(tg.error, /not configured/);
  const file = await chans.channels.find(c => c.id === 'file').send(brief);
  assert.equal(file.ok, true);
  assert.ok(fs.existsSync(file.path));
  assert.match(fs.readFileSync(file.path, 'utf8'), /actions\/runs\/42767549004/);
});

test('telegram payload is shaped and truncated to the API limit', async () => {
  const brain = tmpBrain();
  let sent = null;
  const fakeFetch = async (url, init) => {
    sent = { url, body: JSON.parse(init.body) };
    return { ok: true, status: 200, json: async () => ({ ok: true, result: { message_id: 7 } }) };
  };
  const chans = makeChannels({ env: { TELEGRAM_BOT_TOKEN: 't', TELEGRAM_CHAT_ID: '42' }, brainDir: brain, fetchImpl: fakeFetch });
  const brief = buildBrief(fakeRun(), { priorities: [] });
  brief.text = 'x'.repeat(5000);
  const r = await chans.channels.find(c => c.id === 'telegram').send(brief);
  assert.equal(r.ok, true);
  assert.match(sent.url, /sendMessage$/);
  assert.equal(sent.body.chat_id, '42');
  assert.ok(sent.body.text.length <= 3900);
});

test('quiet hours hold delivery but the brief is still recorded', async () => {
  const brain = tmpBrain();
  const events = [];
  const guard = { shouldNotify: () => false, audit: (e) => events.push(e), grantApproval: () => ({}) };
  const runstore = new RunStore(brain);
  const run = runstore.start({ goal: 'check github' });
  runstore.addStep(run, { tool: 'github_pr_checks', args: { pr: 1 } });
  runstore.updateStep(run, 's1', { status: 'ok', result: { summary: 'ok' }, evidence: { url: 'https://github.com/x/y/pull/1' } });
  runstore.finish(run, { status: 'done' });

  const comms = new Comms({ brainDir: brain, env: {}, guard, runstore, orchestrator: {}, audit: (e) => events.push(e) });
  const brief = await comms.onRunDone(runstore.get(run.id));
  assert.ok(brief);
  assert.equal(comms.inbox.all()[0].kind, 'result');
  assert.ok(events.includes('brief_held'));
  assert.equal(comms.deliveries.length, 0);
});

test('state() exposes pending decisions, priorities, channels and last brief', async () => {
  const brain = tmpBrain();
  const runstore = new RunStore(brain);
  const run = runstore.start({ goal: 'draft the follow-up' });
  runstore.addStep(run, { tool: 'gmail_create_draft', args: { to: 'kevin@ymca.org', subject: 'Re: Q3', body: 'Thu 2pm works' } });
  runstore.updateStep(run, 's1', { status: 'ok', mode: 'write', result: { created: true, draft_id: 'd9' }, evidence: { url: 'https://mail.test/drafts/d9', id: 'd9' } });
  runstore.finish(run, { status: 'done' });

  const comms = new Comms({ brainDir: brain, env: {}, guard: { shouldNotify: () => true, audit: () => {} }, runstore, orchestrator: {} });
  comms.priorities.add('ship WaveForge fixes', { scope: 'work' });
  await comms.onRunDone(runstore.get(run.id));
  const s = comms.state();
  assert.equal(s.pending.length, 1);
  assert.equal(s.pending[0].kind, 'result');
  assert.equal(s.priorities.length, 1);
  assert.ok(s.channels.some(c => c.id === 'file'));
  assert.match(s.lastBrief.text, /drafts\/d9/);
  assert.match(s.headline, /1 verified/);
});
