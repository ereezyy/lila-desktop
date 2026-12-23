// lipsync.js — Node client for the Godot avatar's TCP-8799 lipsync server.
// Harvested from lisa-companion/src/lisa_companion/lipsync_emitter.py and ported
// to plain Node (zero deps) so LILA's main process can drive the VRM mouth.
//
// Protocol (newline-delimited JSON, one object per line):
//   {type:"speak", text, duration, offset, energy?, gen_id?, seq?}
//   {type:"stop"}
//   {type:"screenshot", name?}
//
// LILA's tts() already returns Int16 PCM + sampleRate; phraseDuration() and
// energyEnvelope() turn that PCM into the cue fields the Godot avatar consumes.
const net = require('net');

const DEFAULT_HOST = '127.0.0.1';
const DEFAULT_PORT = 8799;
const DEFAULT_SAMPLE_RATE = 24000;

// Audio duration in seconds for a PCM sample count.
function phraseDuration(pcmLen, sampleRate = DEFAULT_SAMPLE_RATE) {
  if (!sampleRate || sampleRate <= 0) return 0;
  return Math.round((pcmLen / sampleRate) * 1000) / 1000;
}

// Normalized RMS energy envelope (0..1) across an Int16 PCM buffer.
// Drives mouth openness in sync with the audio: quiet -> near closed,
// loud syllables -> wide. sqrt compresses dynamic range so soft phonemes
// still open the mouth visibly. (Ported from lipsync_emitter.py.)
function energyEnvelope(pcm, bins = 24) {
  if (!pcm || pcm.length === 0) return [];
  const n = pcm.length;
  const env = [];
  for (let i = 0; i < bins; i++) {
    const s = Math.floor((i * n) / bins);
    const e = Math.floor(((i + 1) * n) / bins);
    if (e <= s) { env.push(0); continue; }
    let sum = 0;
    for (let j = s; j < e; j++) {
      const x = pcm[j] / 32768;
      sum += x * x;
    }
    env.push(Math.sqrt(sum / (e - s)));
  }
  const mx = Math.max(...env) || 1;
  return env.map((v) => Math.round(Math.min(1, Math.sqrt(v / mx)) * 1000) / 1000);
}

class LipsyncEmitter {
  constructor(host = DEFAULT_HOST, port = DEFAULT_PORT) {
    this.host = host;
    this.port = port;
    this.sock = null;
    this.retryAfter = 0;
  }

  _connect() {
    if (this.sock) return true;
    const now = Date.now();
    if (now < this.retryAfter) return false;
    try {
      this.sock = net.createConnection({ host: this.host, port: this.port });
      this.sock.on('error', () => { this.sock = null; });
      this.sock.on('close', () => { this.sock = null; });
      return true;
    } catch (e) {
      this.retryAfter = now + 5000; // back off 5s before retrying
      return false;
    }
  }

  _write(obj) {
    if (!this._connect()) return false;
    try {
      this.sock.write(JSON.stringify(obj) + '\n');
      return true;
    } catch (e) {
      this.sock = null;
      return false;
    }
  }

  // Queue a speak cue. `energy` = 0..1 RMS envelope; `gen_id`+`seq` = generation
  // /sequence for stale-cue rejection; `offset` = seconds from generation start.
  send(text, duration, { energy = null, genId = null, seq = null, offset = 0 } = {}) {
    const msg = { type: 'speak', text: String(text), duration: Number(duration), offset: Number(offset) };
    if (energy && energy.length) msg.energy = energy.map((x) => Math.round(x * 1000) / 1000);
    if (genId) msg.gen_id = String(genId);
    if (seq != null) msg.seq = Number(seq);
    return this._write(msg);
  }

  stop() { return this._write({ type: 'stop' }); }

  screenshot(name = null) {
    const msg = { type: 'screenshot' };
    if (name) msg.name = String(name);
    return this._write(msg);
  }

  close() {
    if (this.sock) { try { this.sock.end(); } catch (e) { /* noop */ } }
    this.sock = null;
  }
}

module.exports = { LipsyncEmitter, phraseDuration, energyEnvelope, DEFAULT_HOST, DEFAULT_PORT, DEFAULT_SAMPLE_RATE };
