// test_gestures.js — Phase 3 unit test: gesture plan -> bone deltas (gestures.js).
// Proves emphatic/question text yields non-zero head/hand deltas at some instants,
// and zero deltas before/after the utterance. Run: node test_gestures.js
const { Gestures } = require('./gestures.js');
const animate = require('./animate.js');
const assert = require('assert');

// "important" is an emphasis cue, "!" and "?" trigger beat + headTilt
const text = "Really important! Are you sure?";
const duration = 4.0;
const plan = animate.analyze(text, duration);
assert.ok(plan.gestures.length > 0, 'expected gestures for emphatic/question text');

const g = new Gestures();
g.setPlan(plan.gestures, 0);

let moved = { headX: 0, handL: 0, handR: 0 };
for (let t = 0; t < duration; t += 0.05) {
  const d = g.deltas(t);
  if (d.headX > 0) moved.headX++;
  if (d.handL > 0) moved.handL++;
  if (d.handR > 0) moved.handR++;
}
assert.ok(moved.headX > 0 || moved.handL > 0 || moved.handR > 0, 'no gesture movement detected');

// outside the utterance -> zero deltas
assert.deepStrictEqual(g.deltas(-1), { headX: 0, handL: 0, handR: 0 });
assert.deepStrictEqual(g.deltas(duration + 1), { headX: 0, handL: 0, handR: 0 });

// reset clears
g.reset();
assert.deepStrictEqual(g.deltas(1.0), { headX: 0, handL: 0, handR: 0 });

console.log('gestures=%d', plan.gestures.length);
console.log('plan:', plan.gestures.map((x) => x.type + '@' + x.peakT.toFixed(2) + ' lead=' + x.lead).join(', '));
console.log('movement samples: headX=%d handL=%d handR=%d', moved.headX, moved.handL, moved.handR);
console.log('PASS gestures bone driver');
