// test_animate.js — Phase 3 unit test: the lipsync brain (animate.js).
// Proves text + duration -> timed viseme track -> mouthAt(t) lookup is correct
// before any socket/renderer wiring. Run: node test_animate.js
const A = require('./animate.js');
const assert = require('assert');

const VALID_VISEMES = ['aa', 'ih', 'ou', 'ee', 'oh', 'neutral'];

// ---- 1. analyze() builds a full plan
const text = "Hey there! This is a test of the lip sync system.";
const duration = 4.5;
const r = A.analyze(text, duration);
assert.ok(r.segments.length > 0, 'segments empty');
assert.ok(r.visemes.length > 0, 'visemes empty');
assert.ok(r.duration === duration, 'duration not echoed');

// every viseme event is valid + ordered + non-overlapping
let prevEnd = 0;
for (const v of r.visemes) {
  assert.ok(VALID_VISEMES.includes(v.viseme), 'bad viseme: ' + v.viseme);
  assert.ok(v.t1 >= v.t0, 'negative span');
  assert.ok(v.t0 >= prevEnd - 1e-9, 'overlap/out-of-order at t0=' + v.t0);
  prevEnd = v.t1;
}

// ---- 2. known word -> known viseme
// "test" -> 'e' maps to 'ee'; "lip"/"sync"/"system" -> 'i'/'y' map to 'ih'
const single = A.analyze('test', 1.0);
const units = single.visemes.filter((v) => v.viseme !== 'neutral').map((v) => v.viseme);
assert.ok(units.includes('ee'), 'expected "test" to yield ee, got ' + JSON.stringify(units));
const lips = A.analyze('lip', 1.0);
const lipU = lips.visemes.filter((v) => v.viseme !== 'neutral').map((v) => v.viseme);
assert.ok(lipU.includes('ih'), 'expected "lip" to yield ih, got ' + JSON.stringify(lipU));

// ---- 3. mouthAt() samples the track correctly over time
let nonNeutral = 0;
const samples = [];
for (let t = 0; t < duration; t += 0.25) {
  const m = A.mouthAt(r.visemes, t);
  samples.push(`${t.toFixed(2)}:${m.viseme}`);
  assert.ok(VALID_VISEMES.includes(m.viseme), 'mouthAt returned bad viseme');
  if (m.viseme !== 'neutral') nonNeutral += 1;
}
assert.ok(nonNeutral > 0, 'no speaking visemes sampled over the whole duration');
// before start and after end -> neutral
assert.strictEqual(A.mouthAt(r.visemes, -1).viseme, 'neutral', 'pre-roll should be neutral');
assert.strictEqual(A.mouthAt(r.visemes, duration + 1).viseme, 'neutral', 'post-roll should be neutral');

// ---- 4. gestures plan is produced (P3 layered animation seed)
assert.ok(Array.isArray(r.gestures), 'gestures missing');

console.log('segments=%d visemes=%d gestures=%d', r.segments.length, r.visemes.length, r.gestures.length);
console.log('viseme timeline (0.25s grid):');
console.log(samples.join(' '));
console.log('PASS animate.js lipsync brain');
