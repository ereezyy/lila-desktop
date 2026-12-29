// lisa-avatar/renderer.js — minimal VRM renderer for the P2 renderer gate.
// Reuses Lila's proven framing, lighting, and idle animation (three.js + @pixiv/three-vrm).
// Speech/gesture/lipsync (P3) are intentionally omitted; animate.js (window.KimAnim)
// is loaded but unused until the lipsync wiring lands.
import * as THREE from 'three';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { VRMLoaderPlugin } from '@pixiv/three-vrm';

const canvas = document.getElementById('c');
const statusEl = document.getElementById('status');
const setStatus = (s) => { if (statusEl) statusEl.textContent = s; };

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
const rim = new THREE.DirectionalLight(0xffd5e5, 0.7); // soft pink rim
rim.position.set(-2, 1, -1);
scene.add(rim);

const lookTarget = new THREE.Object3D();
lookTarget.position.set(0, 1.4, 5);
scene.add(lookTarget);

let vrm = null;
const bones = {};
const cam = { eyeY: 1.4, dist: 3.2 };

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

const qs = new URLSearchParams(window.location.search);
const charName = qs.get('char') || 'kim';
const motionScale = parseFloat(qs.get('ms')) || 1.0;
const restingHappy = qs.has('happy') ? parseFloat(qs.get('happy')) : 0.22;
const restingRelaxed = qs.has('relaxed') ? parseFloat(qs.get('relaxed')) : 0.12;
const modelUrl = 'models/' + charName + '.vrm';
console.log('[char] loading', modelUrl, 'ms=' + motionScale);

const loader = new GLTFLoader();
loader.register((parser) => new VRMLoaderPlugin(parser));
loader.load(
  modelUrl,
  (gltf) => {
    vrm = gltf.userData.vrm;
    if (lipsync) lipsync.vrm = vrm;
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
    setStatus('LISA · ready');
    console.log(`MODEL_LOADED maxDim=${maxDim.toFixed(2)} bones=${found}/${BONE_NAMES.length}`);
    const gl = renderer.getContext();
    const dbg = gl.getExtension('WEBGL_debug_renderer_info');
    console.log('GPU_RENDERER ' + (dbg ? gl.getParameter(dbg.UNMASKED_RENDERER_WEBGL) : gl.getParameter(gl.RENDERER)));
    document.title = 'LISA · MODEL_LOADED';
  },
  undefined,
  (err) => { console.error('model load failed:', err); setStatus('model load failed'); }
);

// --------------------------------------------------------------- idle state
const clock = new THREE.Clock();
let blinkTimer = 2.5;
let blinkClose = 0;
let blinkAsym = 0;
let fpsLog = null; // FPS measurement (logged once after model load)

// lipsync + gestures (P3): drive mouth, head and hands from speech cues.
const LipsyncCtor = (window.LisaLipsync && window.LisaLipsync.Lipsync) || null;
const GesturesCtor = (window.LisaGestures && window.LisaGestures.Gestures) || null;
const lipsync = LipsyncCtor ? new LipsyncCtor() : null;
const gestures = GesturesCtor ? new GesturesCtor() : null;
let lastSeq = 0; // reject stale cues from older generations
if (lipsync && window.lipsyncBridge) {
  window.lipsyncBridge.onCue((msg) => {
    if (msg.type === 'speak') {
      const seq = msg.seq || 0;
      if (seq && lastSeq && seq <= lastSeq) { console.log('[lipsync] stale cue ignored seq=' + seq); return; }
      if (seq) lastSeq = seq;
      console.log('[lipsync] renderer speak', String(msg.text || '').slice(0, 30), (msg.duration || 0) + 's', 'off=' + (msg.offset || 0));
      const plan = lipsync.speak(msg.text, msg.duration, clock.elapsedTime, msg.energy, msg.offset);
      if (gestures && plan) gestures.setPlan(plan.gestures, clock.elapsedTime, msg.offset);
    } else if (msg.type === 'stop') {
      console.log('[lipsync] renderer stop');
      lipsync.stop();
      if (gestures) gestures.reset();
    }
  });
}

// organic 1D value-noise (smooth, non-repeating)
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
    return a + (b - a) * u;
  };
}
const _n1 = makeNoise(1337);
const n1 = (x, o = 0) => _n1(x + o);
const n2 = (x, o = 0) => n1(x, o) * 2 - 1;

let nextShift = 3 + Math.random() * 4;
let shiftPhase = -1;
let shiftDir = 1;
let gazeTimer = 1 + Math.random() * 2;
let gazeSx = 0, gazeSy = 1.4;

function setFingerCurl(side, curl) {
  ['Index', 'Middle', 'Ring', 'Little', 'Thumb'].forEach((f) => {
    const b = bones[side + f + 'Proximal'];
    if (b) b.rotation.x += curl;
  });
}

// --------------------------------------------------------------- render loop
function animate() {
  requestAnimationFrame(animate);
  const dt = Math.min(clock.getDelta(), 0.05);
  const t = clock.elapsedTime;
  if (!vrm) { renderer.render(scene, camera); return; }
  if (!fpsLog) fpsLog = { frames: 0, start: t };
  fpsLog.frames++;
  if (!fpsLog.done && t - fpsLog.start >= 5) {
    console.log(`FPS_AVG ${(fpsLog.frames / (t - fpsLog.start)).toFixed(1)}`);
    fpsLog.done = true;
  }

  const m = motionScale; // motionScale (from char config)
  const gd = gestures ? gestures.deltas(t) : null; // P3 gesture bone deltas
  const sway = n2(t * 0.45) * m;
  const breathe = Math.sin(t * 1.3) * (0.75 + 0.25 * n1(t * 0.9, 40));
  const shiftN = n2(t * 0.3, 100) * m;
  const fidgetN = n2(t * 0.65, 200) * m;

  nextShift -= dt;
  if (nextShift <= 0) { nextShift = 4 + Math.random() * 6; shiftPhase = 0; shiftDir = Math.random() < 0.5 ? -1 : 1; }
  let shiftEnv = 0;
  if (shiftPhase >= 0) {
    shiftPhase += dt / 1.6;
    if (shiftPhase >= 1) { shiftPhase = -1; }
    else { shiftEnv = Math.sin(shiftPhase * Math.PI); }
  }

  // torso
  vrm.scene.position.y = breathe * 0.010;
  if (bones.hips) {
    bones.hips.rotation.z = 0.04 + sway * 0.10 + shiftEnv * shiftDir * 0.05;
    bones.hips.rotation.x = shiftN * 0.025 + shiftEnv * shiftDir * 0.035;
    bones.hips.rotation.y = shiftEnv * shiftDir * 0.04;
    bones.hips.position.x = -0.02 + (shiftN * 0.015 + shiftEnv * shiftDir * 0.025);
  }
  if (bones.spine) { bones.spine.rotation.z = -sway * 0.07; bones.spine.rotation.x = breathe * 0.018; }
  if (bones.chest) { bones.chest.rotation.z = sway * 0.045 - shiftEnv * shiftDir * 0.02; bones.chest.rotation.x = breathe * 0.012; }
  if (bones.upperChest) bones.upperChest.rotation.z = sway * 0.02;

  // neck / head
  if (bones.neck) { bones.neck.rotation.z = 0.03 + fidgetN * 0.07 + shiftEnv * shiftDir * 0.02 + (gd ? gd.headX * 0.4 : 0); bones.neck.rotation.x = breathe * 0.01; }
  if (bones.head) { bones.head.rotation.z = fidgetN * 0.03 + (gd ? gd.headX : 0); bones.head.rotation.x = n2(t * 0.5, 500) * 0.02; }

  // arms / hands / fingers
  if (bones.leftUpperArm) { bones.leftUpperArm.rotation.z = -1.48 + fidgetN * 0.06 + (gd ? gd.handL * 0.9 : 0); bones.leftUpperArm.rotation.x = -0.06 + shiftEnv * shiftDir * 0.02; }
  if (bones.rightUpperArm) { bones.rightUpperArm.rotation.z = 1.42 - fidgetN * 0.06 - (gd ? gd.handR * 0.9 : 0); bones.rightUpperArm.rotation.x = -0.05 - shiftEnv * shiftDir * 0.02; }
  if (bones.leftLowerArm) bones.leftLowerArm.rotation.x = -0.32 + n2(t * 0.5, 300) * 0.04;
  if (bones.rightLowerArm) bones.rightLowerArm.rotation.x = -0.40 - n2(t * 0.5, 300) * 0.04;
  if (bones.leftHand) { bones.leftHand.rotation.z = 0.12; bones.leftHand.rotation.x = -(gd ? gd.handL : 0) * 0.9; }
  if (bones.rightHand) { bones.rightHand.rotation.z = -0.12; bones.rightHand.rotation.x = -(gd ? gd.handR : 0) * 0.9; }
  setFingerCurl('left', 0.18);
  setFingerCurl('right', 0.18);

  // legs / feet (planted stance; free knee flexes on weight shift)
  const lKnee = shiftEnv * Math.max(0, -shiftDir) * 0.12;
  const rKnee = shiftEnv * Math.max(0, shiftDir) * 0.12;
  if (bones.leftUpperLeg) { bones.leftUpperLeg.rotation.x = -0.02 + lKnee * 0.25; bones.leftUpperLeg.rotation.z = 0.03; }
  if (bones.rightUpperLeg) { bones.rightUpperLeg.rotation.x = -0.02 + rKnee * 0.25; bones.rightUpperLeg.rotation.z = -0.03; }
  if (bones.leftLowerLeg) bones.leftLowerLeg.rotation.x = -lKnee;
  if (bones.rightLowerLeg) bones.rightLowerLeg.rotation.x = -rKnee;
  if (bones.leftFoot) bones.leftFoot.rotation.x = lKnee * 0.8 + 0.02;
  if (bones.rightFoot) bones.rightFoot.rotation.x = rKnee * 0.8 + 0.02;

  // gaze: saccade-style jumps
  gazeTimer -= dt;
  if (gazeTimer <= 0) {
    gazeTimer = 1.5 + Math.random() * 3;
    gazeSx = (Math.random() * 2 - 1) * 0.5;
    gazeSy = cam.eyeY + (Math.random() * 2 - 1) * 0.2;
  }
  const gl = Math.min(1, dt * 8);
  lookTarget.position.x += (gazeSx - lookTarget.position.x) * gl;
  lookTarget.position.y += (gazeSy - lookTarget.position.y) * gl;
  lookTarget.position.z += (cam.dist - lookTarget.position.z) * 0.1;

  // irregular blinking (occasionally asymmetric)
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

  // resting face
  vrm.expressionManager.setValue('happy', restingHappy);
  vrm.expressionManager.setValue('relaxed', restingRelaxed);

  // lipsync (P3): mouth follows the active viseme track
  if (lipsync) lipsync.update(clock.elapsedTime);

  vrm.update(dt);
  renderer.render(scene, camera);
}
animate();

window.addEventListener('resize', () => {
  camera.aspect = window.innerWidth / window.innerHeight;
  camera.updateProjectionMatrix();
  renderer.setSize(window.innerWidth, window.innerHeight);
});
