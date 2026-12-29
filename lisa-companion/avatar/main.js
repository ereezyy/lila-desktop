// lisa-avatar/main.js — transparent, click-through, always-on-top VRM overlay.
const { app, BrowserWindow } = require('electron');
const path = require('path');
const fs = require('fs');
const net = require('net');

let win = null;

function loadCharacterConfig() {
  const def = { character: 'kim', idle_motion_scale: 1.0, resting_happy: 0.22, resting_relaxed: 0.12 };
  try {
    const p = path.join(__dirname, 'config', 'char.json');
    return Object.assign({}, def, JSON.parse(fs.readFileSync(p, 'utf8')));
  } catch (e) {
    return def;
  }
}

function createWindow() {
  win = new BrowserWindow({
    width: 420,
    height: 620,
    transparent: true,
    frame: false,
    alwaysOnTop: true,
    resizable: false,
    hasShadow: false,
    backgroundColor: '#00000000',
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      preload: path.join(__dirname, 'preload.js'),
    },
  });
  win.setAlwaysOnTop(true, 'screen-saver');
  // Transparent region is click-through; forward:true keeps hover/move events
  // so the avatar can react to the cursor later (P3+).
  win.setIgnoreMouseEvents(true, { forward: true });
  win.webContents.setBackgroundThrottling(false);
  const cfg = loadCharacterConfig();
  win.loadFile('index.html', { query: { char: cfg.character, ms: cfg.idle_motion_scale, happy: cfg.resting_happy, relaxed: cfg.resting_relaxed } });

  // Forward renderer console to stdout (verification path).
  win.webContents.on('console-message', (...args) => {
    const msg = args.length >= 3 ? args[2] : (args[0] && args[0].message);
    if (msg) console.log('[renderer]', msg);
  });

  win.webContents.on('did-finish-load', () => console.log('WINDOW_LOADED'));

  // On model ready, capture a screenshot as rendering evidence.
  win.webContents.on('page-title-updated', (_e, title) => {
    if (String(title).includes('MODEL_LOADED')) {
      console.log('[verify]', title);
      setTimeout(async () => {
        try {
          const img = await win.webContents.capturePage();
          const out = path.join(__dirname, '..', 'perf', 'avatar_gate.png');
          fs.writeFileSync(out, img.toPNG());
          console.log('[verify] SCREENSHOT_SAVED', out);
        } catch (e) {
          console.error('[verify] screenshot failed:', e.message);
        }
      }, 8000);
    }
  });
}

app.whenReady().then(() => {
  createWindow();
  startLipsyncServer();
});
app.on('window-all-closed', () => app.quit());

// TCP server: receives newline-delimited JSON cues from the Python brain
// ({type:'speak', text, duration} | {type:'stop'}) and forwards them to the
// renderer over IPC so it can drive the VRM mouth.
function startLipsyncServer() {
  const server = net.createServer((socket) => {
    let buf = '';
    socket.on('data', (chunk) => {
      buf += chunk.toString('utf8');
      let idx;
      while ((idx = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, idx).trim();
        buf = buf.slice(idx + 1);
        if (!line) continue;
        let msg;
        try { msg = JSON.parse(line); } catch (e) { continue; }
        if (msg.type === 'screenshot') {
          if (win && !win.isDestroyed()) {
            const capture = () => win.webContents.capturePage().then((img) => {
              const name = (msg.name || 'lipsync_capture');
              const out = path.join(__dirname, '..', 'perf', name + '.png');
              fs.writeFileSync(out, img.toPNG());
              console.log('[lipsync] SCREENSHOT_SAVED', out);
            }).catch((e) => console.error('[lipsync] screenshot failed', e.message));
            if (msg.delay) setTimeout(capture, msg.delay); else capture();
          }
          continue;
        }
        if (win && !win.isDestroyed()) win.webContents.send('lipsync-cue', msg);
        if (msg.type === 'speak') console.log('[lipsync] speak', (msg.text || '').slice(0, 40), (msg.duration || 0) + 's');
        else console.log('[lipsync]', msg.type);
      }
    });
    socket.on('error', () => {});
  });
  server.listen(8799, '127.0.0.1', () => console.log('LIPSYNC_SERVER 127.0.0.1:8799'));
}
