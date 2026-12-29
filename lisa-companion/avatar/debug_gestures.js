// debug_gestures.js — instrument animate.js to find WHY the head-tilt is dropped.
const A = require('./animate.js');
const text = "Really important! Are you sure?";
const segs = A.buildSegments(text, 4.0);

console.log('=== buildSegments ===');
segs.forEach((s) => console.log(JSON.stringify({
  type: s.type, text: s.text, punct: s.punct,
  start: +s.start.toFixed(2), end: +s.end.toFixed(2), sent: s.sentenceIndex,
})));

// replicate the sentence grouping inside planGestures (lines 111-117)
const sentences = [];
for (const s of segs) {
  const cur = sentences[sentences.length - 1];
  if (!cur || cur.index !== s.sentenceIndex) sentences.push({ index: s.sentenceIndex, segs: [] });
  sentences[sentences.length - 1].segs.push(s);
}
console.log('=== sentence groups ===');
sentences.forEach((sn) => {
  const words = sn.segs.filter((s) => s.type === 'word').map((s) => s.text);
  const q = sn.segs.some((s) => /\?/.test(s.punct || ''));
  const ex = sn.segs.some((s) => /!/.test(s.punct || ''));
  console.log(JSON.stringify({ index: sn.index, words, q, ex }));
});

const plan = A.planGestures(segs);
console.log('=== planGestures result ===');
plan.forEach((g) => console.log(JSON.stringify({ type: g.type, peakT: +g.peakT.toFixed(2), intensity: g.intensity, lead: g.lead, word: g.word })));
