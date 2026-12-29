// test_lipsync.js — Phase 3 unit test: mouth driver (lipsync.js).
// Proves exactly one VRM mouth viseme is active at any instant while speaking,
// and that stop() clears the mouth. Uses a mock VRM (no GPU needed).
// Run: node test_lipsync.js
const { Lipsync, MOUTH } = require('./lipsync.js');
const assert = require('assert');

function mockVrm() {
  const calls = [];
  const values = {};
  return {
    calls,
    values,
    expressionManager: { setValue(k, v) { calls.push([k, v]); values[k] = v; } },
  };
}

function activeMouth(values) {
  return MOUTH.filter((m) => (values[m] || 0) > 0);
}

const vrm = mockVrm();
const lip = new Lipsync(vrm);

// before speaking: idle, no mouth
assert.strictEqual(lip.update(0).viseme, 'neutral');

// speak
const plan = lip.speak('test lip sync', 3.0, 0);
assert.ok(plan.visemes.length > 0, 'no viseme track');

// sample across the utterance: exactly one mouth viseme active at a time
let speakingSamples = 0;
for (let t = 0; t < 3.0; t += 0.1) {
  const m = lip.update(t);
  const active = activeMouth(vrm.values);
  assert.ok(active.length <= 1, `t=${t.toFixed(2)}: ${active.length} mouth visemes active (${active.join(',')})`);
  if (m.viseme !== 'neutral') {
    assert.strictEqual(active.length, 1, `t=${t.toFixed(2)}: speaking but no mouth viseme set`);
    speakingSamples += 1;
  }
}
assert.ok(speakingSamples > 0, 'mouth never opened during utterance');

// after the track ends -> auto-cleared
lip.update(3.5);
assert.strictEqual(activeMouth(vrm.values).length, 0, 'mouth not cleared after track end');

// stop() clears immediately
lip.speak('hello', 1.0, 0);
lip.update(0.2);
assert.strictEqual(activeMouth(vrm.values).length, 1, 'speaking mouth not active before stop');
lip.stop();
assert.strictEqual(activeMouth(vrm.values).length, 0, 'stop() did not clear mouth');

// ---- energy envelope: mouth openness follows actual audio energy
const lipE = new Lipsync(mockVrm());
const planE = lipE.speak('ah', 1.0, 0, [0.0, 0.0, 0.0, 1.0, 1.0, 1.0]);
assert.ok(planE.visemes.length > 0, 'no visemes for energy test');
assert.ok(lipE.energyAt(0.1) < 0.1, 'low energy near start');
assert.ok(lipE.energyAt(0.9) > 0.9, 'high energy near end');
const openLow = lipE.update(0.15).open;   // quiet region
const openHigh = lipE.update(0.85).open;  // loud region
assert.ok(openHigh > openLow, `expected openHigh(${openHigh.toFixed(3)}) > openLow(${openLow.toFixed(3)})`);

// ---- phrase chaining: phrase N's mouth starts at its offset, not at 0
const lipC = new Lipsync(mockVrm());
lipC.speak('one', 1.0, 0, null, 0.0);  // phrase 1: [0, 1)
lipC.speak('two', 1.0, 0, null, 1.0);  // phrase 2: [1, 2)
assert.notStrictEqual(lipC.update(0.5).viseme, 'neutral', 'phrase 1 should be speaking at t=0.5');
assert.notStrictEqual(lipC.update(1.5).viseme, 'neutral', 'phrase 2 should be speaking at t=1.5');
assert.strictEqual(lipC.update(2.5).viseme, 'neutral', 'past both phrases should be neutral');
assert.strictEqual(activeMouth(lipC.vrm.values).length, 0, 'mouth not cleared after last phrase');

console.log('speaking samples=%d, mouth visemes=%s', speakingSamples, MOUTH.join(','));
console.log('energy open low=%.3f high=%.3f', openLow, openHigh);
console.log('PASS lipsync mouth driver');
