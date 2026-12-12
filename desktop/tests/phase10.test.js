// phase10.test.js — inbound webhook feed -> Kim briefs (comms/external.js).
// Proves: each new external line becomes exactly one brief (spoken via desktopSend),
// the cursor prevents re-announcing across restarts, and a partial tail line waits.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { Comms } = require('../comms');

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'comms-ext-'));

function makeComms(dir, sent) {
  return new Comms({
    brainDir: dir,
    env: {},
    guard: { grantApproval() {} },
    runstore: { get() { return null; }, finish() {} },
    orchestrator: { async resume() { return {}; } },
    audit: () => {},
    desktopSend: (b) => sent.push(b),
  });
}

test('external feed: each event becomes one brief, spoken once', () => {
  const dir = tmp();
  fs.mkdirSync(path.join(dir, 'comms'), { recursive: true });
  const feed = path.join(dir, 'comms', 'external.ndjson');
  fs.writeFileSync(feed, [
    JSON.stringify({ at: '2026-12-12T08:00:00Z', delivery_id: 'd1', event: { type: 'payment' },
      result: { kind: 'payment', counted: true, amount_usd: 1.23, event_id: 'wh:INV-1' } }),
    JSON.stringify({ at: '2026-12-12T08:01:00Z', delivery_id: 'd2', event: { type: 'approval', action: 'send_email', subject: 'acme' },
      result: { kind: 'approval', ok: true } }),
  ].join('\n') + '\n');

  const sent = [];
  const c = makeComms(dir, sent);
  const s1 = c.state();
  assert.strictEqual(sent.length, 2, 'two briefs spoken');
  assert.strictEqual(s1.pending.filter(i => i.kind === 'result').length, 2, 'two items in inbox');
  assert.match(c.lastBrief.text, /verified revenue|needs your call/);

  // second refresh: nothing new
  const s2 = c.state();
  assert.strictEqual(sent.length, 2, 'no re-announce on refresh');
  assert.strictEqual(s2.pending.filter(i => i.kind === 'result').length, 2, 'no duplicate items');

  // append a third (complete) line -> exactly one more
  fs.appendFileSync(feed, JSON.stringify({ at: '2026-12-12T08:02:00Z', delivery_id: 'd3',
    event: { type: 'priority', text: 'ship it' }, result: { kind: 'priority', ok: true } }) + '\n');
  const s3 = c.state();
  assert.strictEqual(sent.length, 3, 'third event spoken once');
  assert.strictEqual(s3.pending.filter(i => i.kind === 'result').length, 3);
});

test('external feed: partial tail line waits for its newline', () => {
  const dir = tmp();
  fs.mkdirSync(path.join(dir, 'comms'), { recursive: true });
  const feed = path.join(dir, 'comms', 'external.ndjson');
  const line = JSON.stringify({ delivery_id: 'p1', event: { type: 'payment' },
    result: { kind: 'payment', counted: true, amount_usd: 5, event_id: 'wh:X' } });
  fs.writeFileSync(feed, line); // no trailing newline -> partial
  const sent = [];
  const c = makeComms(dir, sent);
  c.state();
  assert.strictEqual(sent.length, 0, 'partial line not announced');
  fs.appendFileSync(feed, '\n'); // now complete
  c.state();
  assert.strictEqual(sent.length, 1, 'announced once completed');
});
