// Kim — desktop companion (preload bridge).
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('api', {
  // mic PCM (Int16 ArrayBuffer) -> transcript text
  transcribe: (pcm, sampleRate) => ipcRenderer.invoke('stt', pcm, sampleRate),
  // fire-and-forget: her reply streams back via onSpeech/onSpeechDone
  respond: (text) => ipcRenderer.send('respond', text),
  onSpeech: (cb) => ipcRenderer.on('speech', (_e, d) => cb(d)),
  onSpeechDone: (cb) => ipcRenderer.on('speech-done', () => cb()),
  // { reducedMotion }
  config: () => ipcRenderer.invoke('config'),
});
