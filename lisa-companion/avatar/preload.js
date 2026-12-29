// preload.js — safe bridge: exposes lipsync cues from the Python brain to the renderer.
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('lipsyncBridge', {
  onCue: (cb) => ipcRenderer.on('lipsync-cue', (_e, msg) => cb(msg)),
});
