// live-recap.test.cjs — Live Recap behaviour with a fake clock (no Electron, no mic).
'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { createRecap, sanitizeSpeech, planSentence, doingSentence, failureSentence, clampDelay } = require('../recap.cjs');

function rig(opts = {}) {
  let now = 0;
  const spoken = [];
  const cancels = [];
  let busy = false;
  const rec = createRecap({
    enabled: true,
    delayMs: 1500,
    minSpeakGapMs: 2500,
    now: () => now,
    onSpeak: (t) => spoken.push(t),
    onCancelSpeech: () => cancels.push(now),
    isUserBusy: () => busy,
    ...opts,
  });
  rec.turnStart('t1');
  return {
    rec, spoken, cancels,
    at(v) { now = v; return rec.tick(v); },
    setNow(v) { now = v; },
    getNow() { return now; },
    setBusy(v) { busy = v; },
  };
}

test('toggle off (the default) produces no narration at all', () => {
  const r = rig({ enabled: false });
  r.rec.event({ type: 'recap_plan', tools: ['gmail_search'], turnId: 't1' });
  r.rec.event({ type: 'step', tool: 'gmail_search', status: 'running', turnId: 't1' });
  r.rec.event({ type: 'recap_note', kind: 'assumption', text: 'I am treating Tuesday as tentative.', turnId: 't1' });
  assert.equal(r.at(1600), null);
  assert.equal(r.at(5000), null);
  assert.deepEqual(r.spoken, []);
  // turning it on and starting a turn narrates from the real facts
  r.rec.setEnabled(true);
  r.rec.turnStart('t2');
  r.rec.event({ type: 'step', tool: 'gmail_search', status: 'running', turnId: 't2' });
  assert.match(r.at(6800), /checking your inbox/);
  // turning it off again stops everything immediately
  r.rec.setEnabled(false);
  assert.equal(r.rec.state().turnActive, false);
  assert.equal(r.at(9000), null);
  assert.equal(r.spoken.length, 1);
});

test('a fast answer skips the recap: nothing is said before the delay and nothing after finish', () => {
  const r = rig();
  r.rec.event({ type: 'step', tool: 'gmail_search', status: 'running', turnId: 't1' });
  assert.equal(r.at(700), null);
  assert.equal(r.at(1499), null);
  r.rec.finish();                       // answer ready first
  assert.equal(r.at(1600), null);
  assert.equal(r.at(4000), null);
  assert.deepEqual(r.spoken, []);
});

test('the start delay is configurable', () => {
  const r = rig({ delayMs: 3000 });
  r.rec.event({ type: 'step', tool: 'gmail_search', status: 'running', turnId: 't1' });
  assert.equal(r.at(2000), null);
  assert.equal(r.at(2999), null);
  assert.match(r.at(3000), /checking your inbox/);
  assert.equal(clampDelay(50), 300);
  assert.equal(clampDelay(999999), 10000);
  assert.equal(clampDelay('nope'), 1500);
});

test('several inbox reads collapse into one accurate update and the assumption surfaces before the answer', () => {
  const r = rig();
  r.rec.event({ type: 'step', tool: 'gmail_search', status: 'running', turnId: 't1' });
  r.rec.event({ type: 'step', tool: 'gmail_search', status: 'ok', turnId: 't1' });
  r.rec.event({ type: 'step', tool: 'gmail_read_thread', status: 'running', turnId: 't1' });
  r.rec.event({ type: 'step', tool: 'gmail_read_thread', status: 'ok', turnId: 't1' });
  r.rec.event({ type: 'step', tool: 'gmail_read_thread', status: 'running', turnId: 't1' });
  r.rec.event({ type: 'recap_note', kind: 'summary', text: "I'm checking the latest replies for a confirmed time.", turnId: 't1' });
  // one update for the whole batch, not one per read
  const first = r.at(1500);
  assert.equal(first, "I'm checking the latest replies for a confirmed time.");
  assert.equal(r.at(1600), null);
  assert.equal(r.at(2000), null);
  assert.equal(r.spoken.length, 1);
  // she finishes speaking; the material assumption arrives and is said on its own
  r.rec.speechDone();
  r.rec.event({ type: 'recap_note', kind: 'assumption', text: "I'm treating Tuesday as tentative because nobody confirmed it in the thread.", turnId: 't1' });
  assert.equal(r.at(2100), null);       // within the min gap: refresh, don't talk every second
  const second = r.at(4200);
  assert.equal(second, "I'm treating Tuesday as tentative because nobody confirmed it in the thread.");
  assert.equal(r.spoken.length, 2);
  r.rec.speechDone();
  r.rec.finish();
  assert.equal(r.at(10000), null);
  assert.equal(r.spoken.length, 2);
});

test('slow speech never builds a backlog and the final answer clears stale recaps', () => {
  const r = rig();
  r.rec.event({ type: 'step', tool: 'gmail_search', status: 'running', turnId: 't1' });
  assert.match(r.at(1500), /checking your inbox/);
  // while that audio is still "playing", facts keep changing
  r.rec.event({ type: 'step', tool: 'gmail_read_thread', status: 'running', turnId: 't1' });
  r.rec.event({ type: 'step', tool: 'calendar_freebusy', status: 'running', turnId: 't1' });
  r.rec.event({ type: 'recap_note', kind: 'summary', text: "I'm checking whether Thursday works for both of you.", turnId: 't1' });
  assert.equal(r.at(1800), null);
  assert.equal(r.at(2600), null);
  assert.equal(r.at(4000), null);       // still speaking: nothing queued
  assert.equal(r.spoken.length, 1);
  r.rec.speechDone();
  assert.equal(r.at(3900), null);       // min gap respected (1500 + 2500)
  // when it can speak again it says only the latest merged sentence
  assert.equal(r.at(4000), "I'm checking whether Thursday works for both of you.");
  assert.equal(r.spoken.length, 2);
  // more activity, then the final answer becomes ready
  r.rec.event({ type: 'step', tool: 'calendar_find_slots', status: 'running', turnId: 't1' });
  r.rec.finish();
  assert.equal(r.cancels.length, 1);    // recap audio stopped the moment the answer was ready
  assert.equal(r.at(9000), null);
  assert.equal(r.spoken.length, 2);
});

test('interrupting stops speech, cancels the old turn, and late results never resume it', () => {
  const r = rig();
  r.rec.event({ type: 'step', tool: 'calendar_freebusy', status: 'running', turnId: 't1' });
  assert.match(r.at(1500), /checking your calendar/);
  // "No, I meant Wednesday"
  r.rec.interrupt();
  assert.equal(r.cancels.length, 1);
  assert.equal(r.rec.speaking, false);
  // late tool result from the cancelled turn
  r.rec.event({ type: 'step', tool: 'calendar_freebusy', status: 'ok', turnId: 't1' });
  assert.equal(r.at(2000), null);
  // the new turn starts; the old turn's trail cannot leak into it
  r.rec.turnStart('t2');
  r.rec.event({ type: 'step', tool: 'gmail_create_draft', status: 'running', turnId: 't1' });
  r.rec.event({ type: 'recap_note', kind: 'summary', text: 'old turn note', turnId: 't1' });
  assert.equal(r.at(2200), null);       // new turn still in its start delay
  assert.equal(r.at(3800), null);       // nothing from the old turn was accepted
  assert.equal(r.spoken.length, 1);
  r.rec.event({ type: 'step', tool: 'calendar_find_slots', status: 'running', turnId: 't2' });
  assert.match(r.at(3900), /checking your calendar/);
  assert.ok(!/draft|old turn/.test(r.spoken[1]));
});

test('failed, blocked or unopened tools are never narrated as successfully read', () => {
  const r = rig();
  r.rec.event({ type: 'recap_plan', tools: ['gmail_search'], turnId: 't1' });
  assert.equal(r.at(1500), "I'm going to check your inbox.");   // a plan, not "checking"
  r.rec.speechDone();
  r.rec.event({ type: 'step', tool: 'gmail_search', status: 'error', turnId: 't1' });
  const fail = r.at(4000);
  assert.match(fail, /couldn't/i);
  assert.ok(!/checking/i.test(fail));
  r.rec.speechDone();
  r.rec.interrupt();

  const r2 = rig();
  r2.rec.event({ type: 'step', tool: 'slack_send_message', status: 'blocked', turnId: 't1' });
  const blocked = r2.at(1500);
  assert.match(blocked, /need your OK/i);
  assert.ok(!/checking/i.test(blocked));

  const r3 = rig();
  r3.rec.event({ type: 'recap_plan', tools: ['gmail_read_thread'], turnId: 't1' });
  const planned = r3.at(1500);
  assert.match(planned, /^I'm going to /);
  assert.ok(!/checking/i.test(planned));
  // a cancelled step says nothing and is not treated as a read
  r3.rec.interrupt();
  const r4 = rig();
  r4.rec.event({ type: 'step', tool: 'gmail_search', status: 'cancelled', turnId: 't1' });
  assert.equal(r4.at(1500), null);
});

test('guess and plan wording, plus credential and address scrubbing', () => {
  assert.equal(planSentence(['gmail_search']), "I'm going to check your inbox.");
  assert.equal(doingSentence('gmail_read_thread'), "I'm reading that thread.");
  assert.match(failureSentence('gmail_read_thread', 'error'), /^I couldn't read that thread/);
  assert.equal(sanitizeSpeech('the password is hunter2'), '');
  assert.equal(sanitizeSpeech('token sk-abcdefghijklmnopqrstuvwxyz123456'), '');
  assert.equal(sanitizeSpeech('mail kevin@example.com about friday'), 'mail a sender about friday');
  const r = rig();
  r.rec.event({ type: 'recap_note', kind: 'summary', text: "I'm checking the thread from kevin@example.com", turnId: 't1' });
  assert.equal(r.at(1500), "I'm checking the thread from a sender.");
  r.rec.speechDone();
  r.rec.event({ type: 'recap_note', kind: 'assumption', text: 'He said the password is hunter2', turnId: 't1' });
  r.rec.event({ type: 'recap_note', kind: 'assumption', guess: true, text: 'it is Thursday', turnId: 't1' });
  assert.match(r.at(4000), /^My guess is that it is Thursday\.$/);
});

test('she holds narration while the user is talking, and resumes with the latest facts after', () => {
  const r = rig();
  r.rec.event({ type: 'step', tool: 'gmail_search', status: 'running', turnId: 't1' });
  r.setBusy(true);
  assert.equal(r.at(1500), null);
  r.rec.event({ type: 'step', tool: 'calendar_freebusy', status: 'running', turnId: 't1' });
  assert.equal(r.at(3000), null);
  r.setBusy(false);
  assert.match(r.at(3100), /checking your calendar/);
  assert.equal(r.spoken.length, 1);
});
