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
  // dashboard / control plane
  board: () => ipcRenderer.invoke('board'),
  kill: (reason) => ipcRenderer.invoke('guard-kill', reason),
  unkill: () => ipcRenderer.invoke('guard-unkill'),
  setMode: (mode) => ipcRenderer.invoke('guard-set-mode', mode),
  setDryRun: (v) => ipcRenderer.invoke('guard-set-dryrun', v),
  approve: (tool, minutes) => ipcRenderer.invoke('guard-approve', tool, minutes),
  quietToggle: () => ipcRenderer.invoke('quiet-toggle'),
  approveAction: (id) => ipcRenderer.invoke('approve-action', id),
  denyAction: (id) => ipcRenderer.invoke('deny-action', id),

  // ---- phase 7: real task state ----
  stop: () => ipcRenderer.invoke('stop'),
  onActivity: (cb) => ipcRenderer.on('activity', (_e, d) => cb(d)),
  onTaskState: (cb) => ipcRenderer.on('task_state', (_e, d) => cb(d)),
  connections: () => ipcRenderer.invoke('connections'),
  runs: (limit) => ipcRenderer.invoke('runs', limit),
  runGet: (id) => ipcRenderer.invoke('run-get', id),
  activitySnapshot: () => ipcRenderer.invoke('activity'),

  // ---- phase 8: briefs, decisions, priorities ----
  commsState: () => ipcRenderer.invoke('comms-state'),
  decide: (id, action) => ipcRenderer.invoke('comms-decide', id, action),
  latestBrief: () => ipcRenderer.invoke('comms-brief'),
  sendBrief: () => ipcRenderer.invoke('comms-send'),
  addPriority: (text, opts) => ipcRenderer.invoke('priority-add', text, opts),
  removePriority: (id) => ipcRenderer.invoke('priority-remove', id),
  priorities: () => ipcRenderer.invoke('priority-list'),
  onBrief: (cb) => ipcRenderer.on('brief', (_e, d) => cb(d)),

  // ---- live recap ----
  recapState: () => ipcRenderer.invoke('recap-state'),
  setRecap: (opts) => ipcRenderer.invoke('recap-set', opts),
  onRecapSpeech: (cb) => ipcRenderer.on('recap-speech', (_e, d) => cb(d)),
  onRecapStop: (cb) => ipcRenderer.on('recap-stop', () => cb()),
  onRecapState: (cb) => ipcRenderer.on('recap-state', (_e, d) => cb(d)),
  recapDone: (id) => ipcRenderer.send('recap-done', id),
  userBusy: (busy) => ipcRenderer.send('user-busy', !!busy),

  // ---- window + panel geometry ----
  uiState: () => ipcRenderer.invoke('ui-state'),
  setPanelBounds: (b) => ipcRenderer.invoke('panel-bounds-set', b),
  avatarResizeStart: () => ipcRenderer.send('avatar-resize-start'),
  avatarResize: (dx, dy) => ipcRenderer.send('avatar-resize', dx, dy),
  avatarResizeEnd: () => ipcRenderer.send('avatar-resize-end'),
  resetAvatar: () => ipcRenderer.invoke('avatar-reset'),
});
