// Kim — desktop companion (renderer).
// three.js + @pixiv/three-vrm render the model; Web Audio handles mic + TTS + lipsync.
// Speech-reactive: text-driven gestures timed to the audio clock, a state machine
// (idle/listening/thinking/speaking), envelope lipsync with viseme variation, barge-in.
import * as THREE from 'three';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { VRMLoaderPlugin } from '@pixiv/three-vrm';

const canvas = document.getElementById('c');
const statusEl = document.getElementById('status');
const setStatus = (s) => { statusEl.textContent = s; };
const K = (typeof window !== 'undefined' && window.KimAnim) || null;
const KE = (typeof window !== 'undefined' && window.KimEmotion) || null;
if (!K) console.warn('animate.js not loaded — gestures and text-driven lipsync disabled');

// ---------------------------------------------------------------- renderer
const renderer = new THREE.WebGLRenderer({ canvas, alpha: true, antialias: true });
renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
renderer.setSize(window.innerWidth, window.innerHeight);
renderer.setClearColor(0x000000, 0);

const scene = new THREE.Scene();
const camera = new THREE.PerspectiveCamera(30, window.innerWidth / window.innerHeight, 0.1, 100);
camera.position.set(0, 1.4, 3.2);

scene.add(new THREE.AmbientLight(0xffffff, 1.1));
const key = new THREE.DirectionalLight(0xffffff, 1.4);
key.position.set(1, 3, 2);
scene.add(key);
const rim = new THREE.DirectionalLight(0xffd5e5, 0.7); // soft pink rim so she pops
rim.position.set(-2, 1, -1);
scene.add(rim);

const lookTarget = new THREE.Object3D();
lookTarget.position.set(0, 1.4, 5);
scene.add(lookTarget);

let vrm = null;
const bones = {};                    // humanoid bone refs, filled on load
const cam = { eyeY: 1.4, dist: 3.2 }; // framing info, set on load
let motionScale = 1;                 // 1 = full; ~0.3 = reduced motion
let bargeInEnabled = false;

// ---------------------------------------------------------------- model
const BONE_NAMES = [
  'hips', 'spine', 'chest', 'upperChest', 'neck', 'head',
  'leftShoulder', 'leftUpperArm', 'leftLowerArm', 'leftHand',
  'rightShoulder', 'rightUpperArm', 'rightLowerArm', 'rightHand',
  'leftUpperLeg', 'leftLowerLeg', 'leftFoot', 'leftToes',
  'rightUpperLeg', 'rightLowerLeg', 'rightFoot', 'rightToes',
  'leftIndexProximal', 'leftMiddleProximal', 'leftRingProximal', 'leftLittleProximal', 'leftThumbProximal',
  'rightIndexProximal', 'rightMiddleProximal', 'rightRingProximal', 'rightLittleProximal', 'rightThumbProximal',
];

const loader = new GLTFLoader();
loader.register((parser) => new VRMLoaderPlugin(parser));
loader.load(
  'models/kim.vrm',
  (gltf) => {
    vrm = gltf.userData.vrm;
    scene.add(vrm.scene);
    vrm.lookAt.target = lookTarget;
    BONE_NAMES.forEach((n) => { bones[n] = vrm.humanoid.getNormalizedBoneNode(n); });

    // auto-frame so she fits the window regardless of model scale
    const box = new THREE.Box3().setFromObject(vrm.scene);
    const size = box.getSize(new THREE.Vector3());
    const center = box.getCenter(new THREE.Vector3());
    const maxDim = Math.max(size.x, size.y, size.z);
    const fov = (camera.fov * Math.PI) / 180;
    const dist = (maxDim / (2 * Math.tan(fov / 2))) * 1.15;
    camera.position.set(0, center.y, center.z + dist);
    camera.near = dist / 100;
    camera.far = dist * 100;
    camera.updateProjectionMatrix();
    cam.eyeY = center.y;
    cam.dist = dist;
    lookTarget.position.set(0, center.y, dist);

    const found = Object.values(bones).filter(Boolean).length;
    setStatus('Kim · ready');
    console.log(`MODEL_LOADED maxDim=${maxDim.toFixed(2)} bones=${found}/${BONE_NAMES.length}`);
  },
  undefined,
  (err) => { console.error('model load failed:', err); setStatus('model load failed'); }
);

// --------------------------------------------------------------- audio ctx
let audioCtx = null;
function getAudioCtx() {
  if (!audioCtx) audioCtx = new (window.AudioContext || window.webkitAudioContext)();
  return audioCtx;
}

// ------------------------------------------------------------ states/speech
const State = { IDLE: 'idle', LISTENING: 'listening', THINKING: 'thinking', SPEAKING: 'speaking' };
let state = State.IDLE;
let busy = false;

let analyser = null;
let activeSource = null;
let speakLevel = 0;
let speechStartAt = 0;
let gestures = [];
let visemeEvents = [];
let currentEmotion = 'neutral';
const VISEMES = ['aa', 'ih', 'ou', 'ee', 'oh'];

function setState(s) {
  state = s;
  if (s === State.THINKING) setStatus('Kim · thinking…');
  else if (s === State.SPEAKING) setStatus('Kim · speaking');
  else setStatus('Kim · listening');
}

// --------------------------------------------------------------- gestures
// Gesture *planning* lives in animate.js (window.KimAnim) — pure + unit-tested.
// Here we only map a gesture type onto bones, with a settle fade so an
// interruption eases the pose out instead of snapping.
let gestureFade = 1;

function applyGestureToBones(g, k) {
  if (k <= 0) return;
  const L = g.lead === 'L';
  const sz = g.size || 0.7;
  const dir = L ? 1 : -1;
  switch (g.type) {
    case 'headTilt': {
      if (bones.head) bones.head.rotation.z += dir * k * 0.05;
      if (bones.neck) bones.neck.rotation.z += dir * k * 0.10;
      if (bones.upperChest) bones.upperChest.rotation.z += dir * k * 0.022;
      break;
    }
    case 'beat': {
      const upper = L ? bones.leftUpperArm : bones.rightUpperArm;
      const lower = L ? bones.leftLowerArm : bones.rightLowerArm;
      const sh = L ? bones.leftShoulder : bones.rightShoulder;
      if (upper) { upper.rotation.z += dir * k * 0.30 * sz; upper.rotation.x += -k * 0.22 * sz; }
      if (lower) lower.rotation.x += -k * 0.30 * sz;
      if (sh) sh.rotation.z += dir * k * 0.08;
      if (bones.chest) bones.chest.rotation.z += dir * k * 0.04 * sz;
      if (bones.spine) bones.spine.rotation.z += dir * k * 0.02 * sz;
      break;
    }
    case 'count': {
      const upper = L ? bones.leftUpperArm : bones.rightUpperArm;
      const lower = L ? bones.leftLowerArm : bones.rightLowerArm;
      const hand = L ? bones.leftHand : bones.rightHand;
      if (upper) { upper.rotation.z += dir * k * 0.15 * sz; upper.rotation.x += -k * 0.15 * sz; }
      if (lower) lower.rotation.x += -k * 0.40 * sz;
      if (hand) hand.rotation.x += -k * 0.18;
      break;
    }
  }
}

function applyGestures(t) {
  for (const g of gestures) {
    const env = K ? K.gestureValue(g, t) : 0;
    if (env <= 0) continue;
    applyGestureToBones(g, env * g.intensity * gestureFade * motionScale);
  }
}

// ----------------------------------------------------------------- speech
const speechQueue = [];
let playing = false;

function playNextSpeech() {
  if (!speechQueue.length) { playing = false; setState(State.IDLE); return; }
  playing = true;
  setState(State.SPEAKING);
  const { text, pcm, sampleRate, emotion } = speechQueue.shift();
  if (emotion) currentEmotion = emotion;
  if (!pcm || pcm.byteLength < 2) { playNextSpeech(); return; }
  const ctx = getAudioCtx();
  const i16 = new Int16Array(pcm);
  const f32 = new Float32Array(i16.length);
  for (let i = 0; i < i16.length; i++) f32[i] = i16[i] / 32768;

  const buffer = ctx.createBuffer(1, f32.length, sampleRate);
  buffer.copyToChannel(f32, 0);

  const src = ctx.createBufferSource();
  src.buffer = buffer;
  analyser = ctx.createAnalyser();
  analyser.fftSize = 256;
  src.connect(analyser);
  analyser.connect(ctx.destination);

  speechStartAt = ctx.currentTime;
  gestureFade = 1;
  const anim = K ? K.analyze(text, f32.length / sampleRate) : { gestures: [], visemes: [] };
  gestures = anim.gestures;
  visemeEvents = anim.visemes;

  src.onended = () => {
    activeSource = null;
    playNextSpeech();
  };
  activeSource = src;
  src.start();
}

function enqueueSpeech(text, pcm, sampleRate, emotion) {
  speechQueue.push({ text, pcm, sampleRate, emotion });
  if (!playing) playNextSpeech();
}

// -------------------------------------------------------------------- mic
let speaking = false;
let listenMode = 'ptt';     // 'ptt' (default) | 'always' (opt-in)
let pttPressed = false;

function updateMicState() {
  const el = document.getElementById('micstate');
  if (!el) return;
  if (listenMode === 'always') el.textContent = '🎙 always-listening · click to switch to push-to-talk';
  else el.textContent = pttPressed ? '🎙 recording… release to send' : 'push-to-talk · hold 🎤 or Space';
}
function startPtt() {
  pttPressed = true;
  updateMicState();
  if (state === State.SPEAKING) { interrupt(); return; }
  recording = [];
  speaking = true;
  silenceFrames = 0;
  setState(State.LISTENING);
}
function stopPtt() {
  if (!pttPressed) return;
  pttPressed = false;
  updateMicState();
  if (speaking) finishUtterance();
}
let calibrating = true;
let calFrames = 0;
let calSum = 0;
let threshold = 0.03;
let recording = [];
let silenceFrames = 0;
let interruptFrames = 0;
let SILENCE_LIMIT = 18;
let MAX_FRAMES = 280;

function f32ToI16(f32) {
  const i16 = new Int16Array(f32.length);
  for (let i = 0; i < f32.length; i++) {
    const s = Math.max(-1, Math.min(1, f32[i]));
    i16[i] = s < 0 ? s * 0x8000 : s * 0x7fff;
  }
  return i16.buffer;
}

function concatFloat32(chunks) {
  let len = 0; for (const c of chunks) len += c.length;
  const out = new Float32Array(len);
  let off = 0;
  for (const c of chunks) { out.set(c, off); off += c.length; }
  return out;
}

function interrupt() {
  if (activeSource) { try { activeSource.stop(); } catch (_) {} }
  activeSource = null;
  speechQueue.length = 0;
  playing = false;
  analyser = null;
  speakLevel = 0;
  gestureFade = 1; // let the current gesture settle out naturally instead of snapping
  // start capturing the interrupting words immediately — don't lose them
  recording = [];
  silenceFrames = 0;
  speaking = true;
  busy = false;
  setState(State.LISTENING);
  console.log('INTERRUPTED');
}

async function finishUtterance() {
  speaking = false;
  const pcm = f32ToI16(concatFloat32(recording));
  recording = [];
  silenceFrames = 0;
  setState(State.THINKING);
  try {
    const text = await window.api.transcribe(pcm, getAudioCtx().sampleRate);
    if (!text) { setState(State.IDLE); return; }
    window.api.respond(text); // fire-and-forget; speech streams back via onSpeech
  } catch (e) {
    console.error(e);
    setState(State.IDLE);
  }
}

function onAudio(e) {
  const ch = e.inputBuffer.getChannelData(0);
  let sum = 0;
  for (let i = 0; i < ch.length; i++) sum += ch[i] * ch[i];
  const rms = Math.sqrt(sum / ch.length);

  if (calibrating) {
    calFrames++; calSum += rms;
    if (calFrames >= 40) { threshold = Math.max(calSum / calFrames * 4, 0.02); calibrating = false; setState(State.IDLE); }
    return;
  }

  const isSpeech = rms > threshold;

  // barge-in: while she speaks, user speech (always mode) or PTT press interrupts her
  if (state === State.SPEAKING) {
    if (listenMode === 'always' || pttPressed) {
      if (isSpeech && rms > threshold * 1.6) interruptFrames++;
      else interruptFrames = 0;
      if (interruptFrames > Math.round((0.35 * getAudioCtx().sampleRate) / 2048)) interrupt();
    }
    return;
  }

  // PTT gate: in push-to-talk mode, only capture while the button/key is held
  if (listenMode === 'ptt' && !pttPressed) { speaking = false; return; }

  if (isSpeech || pttPressed) { speaking = true; silenceFrames = 0; if (state !== State.LISTENING) setState(State.LISTENING); }
  if (speaking) {
    recording.push(ch.slice(0));
    if (listenMode === 'always') { if (!isSpeech) silenceFrames++; }
    if (silenceFrames > SILENCE_LIMIT || recording.length > MAX_FRAMES) finishUtterance();
  }
}

async function initMic() {
  const stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true } });
  const ctx = getAudioCtx();
  const sr = ctx.sampleRate;
  SILENCE_LIMIT = Math.round((0.55 * sr) / 2048);   // fast turn-end
  MAX_FRAMES = Math.round((12 * sr) / 2048);
  const src = ctx.createMediaStreamSource(stream);
  const proc = ctx.createScriptProcessor(2048, 1, 1); // deprecated but reliable in Electron
  const mute = ctx.createGain(); mute.gain.value = 0;  // no echo of the mic
  src.connect(proc);
  proc.connect(mute);
  mute.connect(ctx.destination);
  proc.onaudioprocess = onAudio;
}

// ------------------------------------------------------------ render loop
const clock = new THREE.Clock();
let blinkTimer = 2.5;
let blinkClose = 0;
let blinkAsym = 0;

// ---- organic 1D value-noise (smooth, non-repeating) ----
function makeNoise(seed) {
  const perm = new Uint8Array(256);
  for (let i = 0; i < 256; i++) perm[i] = i;
  let s = seed >>> 0;
  const rand = () => { s = (s * 1664525 + 1013904223) >>> 0; return s / 4294967296; };
  for (let i = 255; i > 0; i--) { const j = (rand() * (i + 1)) | 0; const t = perm[i]; perm[i] = perm[j]; perm[j] = t; }
  const smooth = (t) => t * t * (3 - 2 * t);
  return (x) => {
    const xi = Math.floor(x); const xf = x - xi; const u = smooth(xf);
    const a = perm[xi & 255] / 255, b = perm[(xi + 1) & 255] / 255;
    return a + (b - a) * u; // 0..1
  };
}
const _n1 = makeNoise(1337);
const _n2 = makeNoise(2024);
const n1 = (x, o = 0) => _n1(x + o);          // 0..1
const n2 = (x, o = 0) => n1(x, o) * 2 - 1;    // -1..1

let nextShift = 3 + Math.random() * 4;  // seconds until next weight shift
let shiftPhase = -1;
let shiftDir = 1;
let gazeTimer = 1 + Math.random() * 2;
let gazeSx = 0, gazeSy = 1.4;
let leanW = 0;   // smoothed attentive-lean weight (listening)
let thinkW = 0;  // smoothed thinking weight

function setFingerCurl(side, curl) {
  ['Index', 'Middle', 'Ring', 'Little', 'Thumb'].forEach((f) => {
    const b = bones[side + f + 'Proximal'];
    if (b) b.rotation.x += curl;
  });
}

function animate() {
  requestAnimationFrame(animate);
  const dt = Math.min(clock.getDelta(), 0.05);
  const t = clock.elapsedTime;
  if (!vrm) { renderer.render(scene, camera); return; }

  const now = audioCtx ? audioCtx.currentTime : 0;
  const isSpeaking = state === State.SPEAKING;
  const m = motionScale;

  // smooth posture weights so state changes never snap
  leanW += ((state === State.LISTENING ? 1 : 0) - leanW) * Math.min(1, dt * 6);
  thinkW += ((state === State.THINKING ? 1 : 0) - thinkW) * Math.min(1, dt * 5);

  // ---- organic idle motion (noise, not metronomic sines) + weight shifts ----
  const swayAmt = state === State.IDLE ? 1 : (isSpeaking ? 0.5 : 0.35);
  const sway = n2(t * 0.45) * m;                          // hip sway
  const breathe = Math.sin(t * 1.3) * (0.75 + 0.25 * n1(t * 0.9, 40)); // irregular breath
  const shiftN = n2(t * 0.3, 100) * m;                    // slow weight drift
  const fidgetN = n2(t * 0.65, 200) * m;                  // micro-motion

  nextShift -= dt;
  if (nextShift <= 0) { nextShift = 4 + Math.random() * 6; shiftPhase = 0; shiftDir = Math.random() < 0.5 ? -1 : 1; }
  let shiftEnv = 0;
  if (shiftPhase >= 0) {
    shiftPhase += dt / 1.6;
    if (shiftPhase >= 1) { shiftPhase = -1; }
    else { shiftEnv = Math.sin(shiftPhase * Math.PI); }
  }

  // ---- hips / spine / chest (torso carries the motion) ----
  vrm.scene.position.y = breathe * 0.010;
  if (bones.hips) {
    bones.hips.rotation.z = 0.04 + sway * 0.10 * swayAmt + shiftEnv * shiftDir * 0.05;
    bones.hips.rotation.x = shiftN * 0.025 + shiftEnv * shiftDir * 0.035;
    bones.hips.rotation.y = shiftEnv * shiftDir * 0.04;
    // tiny lateral shift so the planted feet don't slide
    bones.hips.position.x = -0.02 + (shiftN * 0.015 + shiftEnv * shiftDir * 0.025) * swayAmt;
  }
  if (bones.spine) { bones.spine.rotation.z = -sway * 0.07 * swayAmt; bones.spine.rotation.x = breathe * 0.018 + leanW * 0.05; }
  if (bones.chest) { bones.chest.rotation.z = sway * 0.045 * swayAmt - shiftEnv * shiftDir * 0.02; bones.chest.rotation.x = breathe * 0.012; }
  if (bones.upperChest) bones.upperChest.rotation.z = sway * 0.02 * swayAmt;

  // ---- neck / head ----
  if (bones.neck) { bones.neck.rotation.z = 0.03 + fidgetN * 0.07 + shiftEnv * shiftDir * 0.02; bones.neck.rotation.x = -leanW * 0.06 + breathe * 0.01; }
  if (bones.head) { bones.head.rotation.z = fidgetN * 0.03; bones.head.rotation.x = n2(t * 0.5, 500) * 0.02; }

  // ---- arms / hands / fingers (relaxed, slightly asymmetric) ----
  if (bones.leftUpperArm) { bones.leftUpperArm.rotation.z = -1.48 + fidgetN * 0.06; bones.leftUpperArm.rotation.x = -0.06 + shiftEnv * shiftDir * 0.02; }
  if (bones.rightUpperArm) { bones.rightUpperArm.rotation.z = 1.42 - fidgetN * 0.06; bones.rightUpperArm.rotation.x = -0.05 - shiftEnv * shiftDir * 0.02; }
  if (bones.leftLowerArm) bones.leftLowerArm.rotation.x = -0.32 + n2(t * 0.5, 300) * 0.04;
  if (bones.rightLowerArm) bones.rightLowerArm.rotation.x = -0.40 - n2(t * 0.5, 300) * 0.04;
  if (bones.leftHand) bones.leftHand.rotation.z = 0.12;
  if (bones.rightHand) bones.rightHand.rotation.z = -0.12;
  setFingerCurl('left', 0.18 * m);
  setFingerCurl('right', 0.18 * m);

  // ---- legs / feet (planted stance; the free knee flexes on a weight shift) ----
  const lKnee = shiftEnv * Math.max(0, -shiftDir) * 0.12;
  const rKnee = shiftEnv * Math.max(0, shiftDir) * 0.12;
  if (bones.leftUpperLeg) { bones.leftUpperLeg.rotation.x = -0.02 + lKnee * 0.25; bones.leftUpperLeg.rotation.z = 0.03; }
  if (bones.rightUpperLeg) { bones.rightUpperLeg.rotation.x = -0.02 + rKnee * 0.25; bones.rightUpperLeg.rotation.z = -0.03; }
  if (bones.leftLowerLeg) bones.leftLowerLeg.rotation.x = -lKnee;
  if (bones.rightLowerLeg) bones.rightLowerLeg.rotation.x = -rKnee;
  if (bones.leftFoot) bones.leftFoot.rotation.x = lKnee * 0.8 + 0.02;   // keep the sole flat
  if (bones.rightFoot) bones.rightFoot.rotation.x = rKnee * 0.8 + 0.02;

  // ---- gestures on the audio clock (relative to this sentence's start) ----
  if (isSpeaking) {
    gestureFade = 1;
    applyGestures(now - speechStartAt);
  } else if (gestureFade > 0.001) {
    // interrupted mid-gesture: ease the pose out over ~0.35s instead of snapping
    gestureFade = Math.max(0, gestureFade - dt / 0.35);
    applyGestures(now - speechStartAt);
    if (gestureFade <= 0.001) { gestureFade = 0; gestures = []; }
  }

  // ---- gaze: saccade-style jumps; attentive when listening/speaking ----
  gazeTimer -= dt;
  if (gazeTimer <= 0) {
    gazeTimer = 1.5 + Math.random() * 3;
    gazeSx = (Math.random() * 2 - 1) * (state === State.IDLE ? 0.5 : 0.15);
    gazeSy = cam.eyeY + (Math.random() * 2 - 1) * 0.2;
  }
  let gx, gy;
  if (state === State.LISTENING || isSpeaking) { gx = 0; gy = cam.eyeY; }
  else if (state === State.THINKING) { gx = 0.45; gy = cam.eyeY + 0.28; }
  else { gx = gazeSx; gy = gazeSy; }
  const gl = Math.min(1, dt * 8);
  lookTarget.position.x += (gx - lookTarget.position.x) * gl;
  lookTarget.position.y += (gy - lookTarget.position.y) * gl;
  lookTarget.position.z += (cam.dist - lookTarget.position.z) * 0.1;

  // ---- irregular blinking (occasionally asymmetric) ----
  blinkTimer -= dt;
  if (blinkTimer <= 0) { blinkTimer = 2.5 + Math.random() * 4; blinkClose = 0.1 + Math.random() * 0.06; blinkAsym = Math.random() < 0.15 ? (Math.random() < 0.5 ? 1 : 2) : 0; }
  if (blinkClose > 0) {
    blinkClose -= dt;
    if (blinkAsym === 1) { vrm.expressionManager.setValue('blinkLeft', 1); vrm.expressionManager.setValue('blinkRight', 0); vrm.expressionManager.setValue('blink', 0); }
    else if (blinkAsym === 2) { vrm.expressionManager.setValue('blinkRight', 1); vrm.expressionManager.setValue('blinkLeft', 0); vrm.expressionManager.setValue('blink', 0); }
    else { vrm.expressionManager.setValue('blink', 1); vrm.expressionManager.setValue('blinkLeft', 0); vrm.expressionManager.setValue('blinkRight', 0); }
  } else {
    vrm.expressionManager.setValue('blink', 0);
    vrm.expressionManager.setValue('blinkLeft', 0);
    vrm.expressionManager.setValue('blinkRight', 0);
  }

  // ---- lip sync: audio envelope x text-driven viseme timeline ----
  if (analyser) {
    const arr = new Float32Array(analyser.fftSize);
    analyser.getFloatTimeDomainData(arr);
    let s = 0;
    for (let i = 0; i < arr.length; i++) s += arr[i] * arr[i];
    speakLevel = Math.min(1, Math.sqrt(s / arr.length) * 7);
  } else {
    speakLevel += (0 - speakLevel) * Math.min(1, dt * 10);
  }
  const mouth = (isSpeaking && K) ? K.mouthAt(visemeEvents, now - speechStartAt) : { viseme: 'neutral', open: 0 };
  const amp = speakLevel * (mouth.open || 0);
  const lerpK = Math.min(1, dt * 18);
  for (const v of VISEMES) {
    const target = mouth.viseme === v ? amp : 0;
    const cur = vrm.expressionManager.getValue(v) || 0;
    vrm.expressionManager.setValue(v, cur + (target - cur) * lerpK);
  }

  // resting face: emotion-driven, brightening while she speaks
  const expr = (KE && KE.expressionFor(currentEmotion)) || { happy: 0.22, sad: 0, angry: 0, surprised: 0, relaxed: 0.12 };
  for (const [name, base] of [['happy', expr.happy], ['sad', expr.sad], ['angry', expr.angry], ['surprised', expr.surprised], ['relaxed', expr.relaxed]]) {
    const target = name === 'happy' ? base + speakLevel * 0.18 : base;
    const cur = vrm.expressionManager.getValue(name) || 0;
    vrm.expressionManager.setValue(name, cur + (target - cur) * lerpK);
  }

  vrm.update(dt);
  renderer.render(scene, camera);
}
animate();

// ---------------------------------------------------------------- startup
window.addEventListener('resize', () => {
  camera.aspect = window.innerWidth / window.innerHeight;
  camera.updateProjectionMatrix();
  renderer.setSize(window.innerWidth, window.innerHeight);
});

async function loadConfig() {
  try {
    const cfg = await window.api.config();
    motionScale = cfg.reducedMotion ? 0.3 : 1;
    bargeInEnabled = !!cfg.bargeIn;
  } catch (_) { /* defaults: full motion, no barge-in */ }
}

function addChat(role, text) {
  const log = document.getElementById('chatlog');
  if (!log) return;
  const div = document.createElement('div');
  div.className = 'm ' + role;
  div.textContent = text;
  log.appendChild(div);
  log.scrollTop = log.scrollHeight;
}

window.api.onSpeech((d) => { enqueueSpeech(d.text, d.pcm, d.sampleRate, d.emotion); addChat('kim', d.text); });
window.api.onSpeechDone(() => { /* queue drains itself; nothing to do */ });

// ------------------------------------------------- phase 7: task state → body
// The activity panel and her body read from the same stream: listening,
// thinking, working, waiting for approval, speaking. No fake states.
const actEl = document.getElementById('activity');
const actLabelEl = document.getElementById('actlabel');

function showActivity(state, label) {
  actEl.dataset.state = state;
  actLabelEl.textContent = label;
  actEl.classList.toggle('show', state !== 'idle');
}

function setTaskState(state, label) {
  showActivity(state, label || state);
  if (state === 'working' || state === 'routing' || state === 'thinking' || state === 'waiting') {
    busy = true;
    if (state !== 'speaking' && state !== 'listening') setState(State.THINKING);
    setStatus(`Kim · ${label || state}`);
  } else if (state === 'idle') {
    busy = false;
    if (state !== 'speaking') setState(State.IDLE);
  } else if (state === 'error') {
    busy = false;
    setStatus(`Kim · ${label || 'error'}`);
  }
}

window.api.onTaskState((d) => {
  if (!d) return;
  setTaskState(d.state, d.label);
  if (d.runId) lastRunId = d.runId;
});

window.api.onActivity((ev) => {
  if (!ev) return;
  if (ev.type === 'step' && ev.status === 'running') showActivity('working', ev.label || ev.tool);
  else if (ev.type === 'needs_input') { showActivity('waiting', 'waiting on you'); addChat('kim', ev.question); }
  else if (ev.type === 'run_restored') {
    showActivity('waiting', `restored ${ev.count} unfinished task(s)`);
    addChat('kim', `I picked up where we left off — ${ev.count} unfinished task(s) restored.`);
  } else if (ev.type === 'run_done' && ev.status === 'waiting_approval') {
    showActivity('waiting', 'waiting for your approval');
  } else if (ev.type === 'step' && (ev.status === 'ok' || ev.status === 'blocked')) {
    showActivity('working', ev.label || ev.tool);
  }
});

// --------------------------------------------------------------- stop control
let lastRunId = null;

function stopSpeech() {
  if (activeSource) { try { activeSource.stop(); } catch (_) {} }
  activeSource = null;
  speechQueue.length = 0;
  playing = false;
  analyser = null;
  speakLevel = 0;
  gestureFade = 1;             // settle the pose instead of snapping
  busy = false;
  setState(State.IDLE);
}

async function doStop() {
  stopSpeech();
  let report = null;
  try { report = await window.api.stop(); } catch (_) {}
  const done = (report && report.completed) || [];
  const pending = (report && report.pending) || [];
  const msg = done.length
    ? `Stopped. These already went through: ${done.map(d => d.tool).join(', ')}.${pending.length ? ` Cancelled: ${pending.join(', ')}.` : ''}`
    : 'Stopped before anything ran.';
  addChat('kim', msg);
  showActivity('idle', 'stopped');
}

document.getElementById('actstop').addEventListener('click', (e) => { e.stopPropagation(); doStop(); });
window.addEventListener('keydown', (e) => { if (e.key === 'Escape') doStop(); });

// ---------------------------------------------------------- phase 8: briefs in
// A brief is the same object Telegram/SMS would get — the desktop just shows it
// in the inbox instead of a chat bubble, with the decision attached.
window.api.onBrief((brief) => {
  if (!brief) return;
  const first = String(brief.text || '').split('\n')[0];
  if (first) addChat('kim', first);
  const needs = brief.status === 'waiting_approval' || brief.status === 'waiting_input';
  showActivity(needs ? 'waiting' : 'idle', needs ? 'needs your call' : 'result ready');
  if (!needs) setTimeout(() => showActivity('idle', ''), 4000);
  if (window.__refreshInbox) window.__refreshInbox();
});
setInterval(() => { if (window.__refreshInbox) window.__refreshInbox(); }, 30000);

Promise.all([loadConfig(), initMic()])
  .then(() => { setState(State.IDLE); console.log(`MIC_READY sr=${getAudioCtx().sampleRate} motion=${motionScale}`); })
  .catch((e) => { console.error('mic failed:', e); setStatus('Kim · no mic'); });

// ---------------------------------------------------------------- panel UI
(function initUI() {
  const panel = document.getElementById('panel');
  const toggle = document.getElementById('toggle');
  const chatInput = document.getElementById('chatinput');
  const ptt = document.getElementById('ptt');

  toggle.addEventListener('click', () => panel.classList.toggle('open'));

  document.querySelectorAll('.tab').forEach((tab) => {
    tab.addEventListener('click', () => {
      document.querySelectorAll('.tab').forEach((t) => t.classList.remove('active'));
      tab.classList.add('active');
      const which = tab.dataset.tab;
      document.getElementById('view-chat').style.display = which === 'chat' ? '' : 'none';
      document.getElementById('view-inbox').style.display = which === 'inbox' ? '' : 'none';
      document.getElementById('view-board').style.display = which === 'board' ? '' : 'none';
      if (which === 'board') refreshBoard();
      if (which === 'inbox') refreshInbox();
    });
  });

  chatInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      const text = chatInput.value.trim();
      if (text) { addChat('you', text); window.api.respond(text); chatInput.value = ''; }
    }
  });

  ptt.addEventListener('mousedown', (e) => { e.preventDefault(); startPtt(); });
  ptt.addEventListener('mouseup', () => stopPtt());
  ptt.addEventListener('mouseleave', () => stopPtt());
  ptt.addEventListener('touchstart', (e) => { e.preventDefault(); startPtt(); });
  ptt.addEventListener('touchend', () => stopPtt());

  window.addEventListener('keydown', (e) => {
    if (e.code === 'Space' && document.activeElement !== chatInput) { e.preventDefault(); startPtt(); }
  });
  window.addEventListener('keyup', (e) => { if (e.code === 'Space') stopPtt(); });

  document.getElementById('micstate').addEventListener('click', () => {
    listenMode = listenMode === 'ptt' ? 'always' : 'ptt';
    updateMicState();
  });

  // ------------------------------------------------------------ inbox (phase 8)
  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  }

  async function refreshInbox() {
    const el = document.getElementById('view-inbox');
    if (!el) return;
    let s;
    try { s = await window.api.commsState(); } catch (e) { el.innerHTML = `<div>inbox unavailable: ${esc(e.message)}</div>`; return; }
    const badge = document.getElementById('inboxcount');
    if (badge) {
      badge.textContent = String(s.pending.length);
      badge.style.display = s.pending.length ? '' : 'none';
    }

    const item = (i) => {
      const kindColor = i.kind === 'approval' ? '#ffb020' : i.kind === 'question' ? '#7a8cff' : '#2f9e5f';
      const meta = [
        i.tool ? `<b>${esc(i.tool)}</b>` : null,
        i.effect ? esc(i.effect) : null,
        i.account ? `account: ${esc(i.account)}` : null,
        i.destination ? `to: ${esc(i.destination)}` : null,
      ].filter(Boolean).join(' · ');
      const payload = i.content || (i.brief && i.brief.text) || null;
      const body = payload
        ? `<div style="margin:4px 0;padding:6px;background:rgba(255,255,255,.04);border-radius:6px;white-space:pre-wrap;word-break:break-word;max-height:140px;overflow-y:auto;overflow-x:hidden;font:10px/1.45 ui-monospace,monospace">${esc(payload)}</div>`
        : '';
      const actions = i.kind === 'approval'
        ? `<button class="ix-ok" data-id="${i.id}" style="background:#2f9e5f;border:0;border-radius:6px;color:#fff;padding:3px 10px;cursor:pointer;margin-right:6px">Approve</button><button class="ix-no" data-id="${i.id}" style="background:#e5484d;border:0;border-radius:6px;color:#fff;padding:3px 10px;cursor:pointer">Deny</button>`
        : i.kind === 'question'
          ? `<button class="ix-answer" data-id="${i.id}" style="background:rgba(255,255,255,.1);border:1px solid rgba(255,255,255,.2);border-radius:6px;color:#eee;padding:3px 10px;cursor:pointer">Answer in chat</button>`
          : '';
      return `<div style="padding:6px 0;border-bottom:1px solid rgba(255,255,255,.07)">
        <div><span style="color:${kindColor};font-weight:700;font-size:10px;text-transform:uppercase">${esc(i.kind)}</span>
          ${meta ? `<span style="color:#9a9aa5"> · ${meta}</span>` : ''}</div>
        ${i.question ? `<div style="margin-top:2px">${esc(i.question)}</div>` : ''}
        ${body}
        <div style="margin-top:4px">${actions}</div>
      </div>`;
    };

    const recent = (s.lastBrief && s.lastBrief.text) ? `<h4>Last verified result</h4><pre style="white-space:pre-wrap;word-break:break-word;overflow-x:hidden;font:10px/1.4 ui-monospace,monospace;color:#cfcfd8;margin:0">${esc(s.lastBrief.text)}</pre>` : '';
    const prios = (s.priorities || []).map(p =>
      `<div class="row"><span class="k">${esc(p.text)}</span><span class="v">${esc(p.scope)} · w${p.weight} <button class="pr-del" data-id="${p.id}" style="background:none;border:0;color:#e5484d;cursor:pointer">×</button></span></div>`
    ).join('') || '<div style="color:#8a8a95">no priorities set — add what matters and she leads with it</div>';
    const chans = (s.channels || []).map(c =>
      `<div class="row"><span class="k">${esc(c.label)}</span><span class="v">${esc(c.status)}${c.note ? ` · ${esc(c.note)}` : ''}</span></div>`
    ).join('');

    el.innerHTML = `
      <h4>Decisions (${s.pending.length})</h4>
      ${s.pending.map(item).join('') || '<div style="color:#8a8a95">nothing waiting on you</div>'}
      <h4>Priorities</h4>
      ${prios}
      <div id="prirow" style="display:flex;gap:6px;margin-top:6px">
        <input id="priinput" placeholder="add a priority…" style="flex:1;background:rgba(255,255,255,.07);border:1px solid rgba(255,255,255,.15);border-radius:8px;color:#eee;padding:4px 6px;font:11px system-ui" />
        <button id="priadd" style="background:rgba(255,255,255,.1);border:1px solid rgba(255,255,255,.2);border-radius:8px;color:#eee;padding:4px 10px;cursor:pointer">add</button>
      </div>
      <h4>Channels</h4>
      ${chans || '<div style="color:#8a8a95">none</div>'}
      ${recent}
    `;

    el.querySelectorAll('.ix-ok').forEach(b => b.addEventListener('click', async () => {
      b.disabled = true;
      const r = await window.api.decide(b.dataset.id, 'approve');
      addChat('kim', r && r.ok ? 'Approved — running it now.' : `Couldn't approve: ${(r && r.error) || 'unknown error'}`);
      refreshInbox();
    }));
    el.querySelectorAll('.ix-no').forEach(b => b.addEventListener('click', async () => {
      b.disabled = true;
      await window.api.decide(b.dataset.id, 'deny');
      addChat('kim', 'Denied — nothing was sent.');
      refreshInbox();
    }));
    el.querySelectorAll('.ix-answer').forEach(b => b.addEventListener('click', () => {
      panel.classList.remove('open');
      document.querySelector('.tab[data-tab="chat"]').click();
      chatInput.focus();
    }));
    el.querySelectorAll('.pr-del').forEach(b => b.addEventListener('click', async () => {
      await window.api.removePriority(b.dataset.id);
      refreshInbox();
    }));
    const addBtn = document.getElementById('priadd');
    const addInput = document.getElementById('priinput');
    if (addBtn && addInput) {
      const submit = async () => {
        const v = addInput.value.trim();
        if (!v) return;
        await window.api.addPriority(v, { scope: 'all', weight: 1 });
        addInput.value = '';
        refreshInbox();
      };
      addBtn.addEventListener('click', submit);
      addInput.addEventListener('keydown', (e) => { if (e.key === 'Enter') submit(); });
    }
  }
  window.__refreshInbox = refreshInbox;

  async function refreshBoard() {
    try {
      const b = await window.api.board();
      const conns = await window.api.connections().catch(() => []);
      const runs = await window.api.runs(4).catch(() => []);
      const el = document.getElementById('view-board');
      const badge = b.needsReview ? '<span class="badge">needs review</span>' : '';
      const ticker = (b.activity || []).slice().reverse().map((a) =>
        `<div>${new Date(a.ts).toLocaleTimeString()} · ${a.event}${a.tool ? ' · ' + a.tool : ''}${a.reason ? ' · ' + a.reason : ''}</div>`
      ).join('');
      const pa = (b.pendingActions || []).map((a) =>
        `<div style="padding:4px 0;border-bottom:1px solid rgba(255,255,255,.06)">
          <b>${a.tool}</b> — ${a.effect}<br>
          <span style="color:#9a9aa5">heard: "${a.transcript}"</span><br>
          ${a.status === 'pending' ? `<button class="pa-approve" data-id="${a.id}" style="margin-right:6px;background:#2f9e5f;border:0;border-radius:6px;color:#fff;padding:3px 8px;cursor:pointer">Approve</button><button class="pa-deny" data-id="${a.id}" style="background:#e5484d;border:0;border-radius:6px;color:#fff;padding:3px 8px;cursor:pointer">Deny</button>` : '<span style="color:#7adf8a">approved ✓</span>'}
        </div>`
      ).join('');
      el.innerHTML = `
        <h4>Scoreboard ${badge}</h4>
        <div class="row"><span class="k">Tasks</span><span class="v">${b.tasks.open} open · ${b.tasks.running} running · ${b.tasks.done} done</span></div>
        <div class="row"><span class="k">Budget</span><span class="v">$${b.budget.spent.toFixed(4)} / $${b.budget.dailyCap} — $${b.budget.remaining.toFixed(2)} left</span></div>
        <div class="row"><span class="k">Model</span><span class="v">${b.model.chat}<br>${b.model.memory}<br>${b.model.stt}</span></div>
        <div class="row"><span class="k">Mode</span><span class="v">${b.mode}${b.dryRun ? ' · DRY-RUN' : ''}</span></div>
        <div class="row"><span class="k">Streak</span><span class="v">${b.streak}d clean</span></div>
        <div class="row"><span class="k">Quiet</span><span class="v"><button id="quietbtn" style="background:rgba(255,255,255,.1);border:1px solid rgba(255,255,255,.2);border-radius:6px;color:#eee;padding:2px 8px;cursor:pointer">${b.quiet && b.quiet.enabled ? 'ON' : 'OFF'}</button></span></div>
        <div class="row"><span class="k">Pending consent</span><span class="v">${b.pending}</span></div>
        <h4>Connections</h4>
        ${(conns || []).map((c) => `<div class="row"><span class="k">${c.label}</span><span class="v">${c.status}${c.account ? ' · ' + c.account : ''}</span></div>`).join('') || '<div>none reported</div>'}
        <h4>Runs</h4>
        ${(runs || []).map((r) => `<div class="row"><span class="k">${(r.goal || '').slice(0, 38)}</span><span class="v">${r.status}</span></div>`).join('') || '<div>no runs yet</div>'}
        ${pa ? `<h4>Pending actions (review transcript)</h4>${pa}` : ''}
        <h4>Activity</h4>
        <div id="ticker">${ticker || '<div>no activity yet</div>'}</div>
        <button id="panic">${b.killed ? '⚠ FROZEN — click to unfreeze' : '🛑 PANIC — freeze all automation'}</button>
      `;
      document.getElementById('panic').addEventListener('click', async () => {
        if (b.killed) await window.api.unkill(); else await window.api.kill('panic button');
        refreshBoard();
      });
      const qb = document.getElementById('quietbtn');
      if (qb) qb.addEventListener('click', async () => { await window.api.quietToggle(); refreshBoard(); });
      el.querySelectorAll('.pa-approve').forEach((btn) => btn.addEventListener('click', async () => { await window.api.approveAction(btn.dataset.id); refreshBoard(); }));
      el.querySelectorAll('.pa-deny').forEach((btn) => btn.addEventListener('click', async () => { await window.api.denyAction(btn.dataset.id); refreshBoard(); }));
    } catch (e) { console.error('board refresh error:', e); }
  }
  setInterval(refreshBoard, 5000);
})();
