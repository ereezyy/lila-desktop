// toolmeta.js — safety metadata for every tool. Drives the guard's decisions.
// risk: none | read | draft | side-effect | dangerous
// effect: human-readable description of what the tool would do (for dry-run/audit)
// cost: estimated USD per call (0 for free/local)
// provider: none | local | cloud (for budget attribution + routing visibility)
module.exports = {
  get_time:        { risk: 'none',  cost: 0,      provider: 'none',  effect: 'read the current time' },
  get_weather:     { risk: 'read',  cost: 0,      provider: 'cloud', effect: 'fetch current weather' },
  web_search:      { risk: 'read',  cost: 0.005,  provider: 'cloud', effect: 'search the web (Tavily)' },
  recall:          { risk: 'read',  cost: 0,      provider: 'local', effect: 'read back memories' },
  list_goals:      { risk: 'read',  cost: 0,      provider: 'local', effect: 'list goals' },
  remember:        { risk: 'draft', cost: 0,      provider: 'local', effect: 'save a memory' },
  forget:          { risk: 'draft', cost: 0,      provider: 'local', effect: 'delete matching memories' },
  consolidate:     { risk: 'draft', cost: 0,      provider: 'local', effect: 'process and organize memories' },
  set_goal:        { risk: 'draft', cost: 0,      provider: 'local', effect: 'add a goal' },
  complete_goal:   { risk: 'draft', cost: 0,      provider: 'local', effect: 'mark a goal done' },
  open_app:        { risk: 'side-effect', cost: 0,     provider: 'none',  effect: 'open an app or file', requiresApproval: true },
  make_image:      { risk: 'side-effect', cost: 0.02,  provider: 'cloud', effect: 'generate an image (FAL)', requiresApproval: true },
  send_sms:        { risk: 'dangerous',   cost: 0.0075, provider: 'cloud', effect: 'send an SMS (Twilio)', requiresApproval: true },
  send_telegram:   { risk: 'dangerous',   cost: 0,      provider: 'cloud', effect: 'send a Telegram message', requiresApproval: true },
  dispatch:        { risk: 'dangerous',   cost: 0,      provider: 'cloud', effect: 'POST JSON to an external agent/workflow', requiresApproval: true },
  shell_read:      { risk: 'read',        cost: 0,      provider: 'none',  effect: 'run a read-only inspection command' },
  run_command:     { risk: 'dangerous',   cost: 0,      provider: 'none',  effect: 'run a shell command', requiresApproval: true },
  // Phase 2 — editable memory + tasks
  edit_memory:     { risk: 'draft',   cost: 0, provider: 'local', effect: 'edit a memory' },
  pin_memory:      { risk: 'draft',   cost: 0, provider: 'local', effect: 'pin a memory' },
  export_memory:   { risk: 'read',    cost: 0, provider: 'local', effect: 'export memory store' },
  review_memory:   { risk: 'read',    cost: 0, provider: 'local', effect: 'review memories' },
  add_task:        { risk: 'draft',   cost: 0, provider: 'local', effect: 'add a task' },
  list_tasks:      { risk: 'read',    cost: 0, provider: 'local', effect: 'list tasks' },
  complete_task:   { risk: 'draft',   cost: 0, provider: 'local', effect: 'mark a task done' },
  // Phase 4 — bounded external agent CLI wrappers (headless, read-only plan mode)
  ask_gemini:      { risk: 'side-effect', cost: 0.02, provider: 'cloud', effect: 'query Gemini CLI (headless, plan/read-only)', requiresApproval: true },
  ask_grok:        { risk: 'side-effect', cost: 0.02, provider: 'cloud', effect: 'query Grok CLI (headless, plan/read-only)', requiresApproval: true },
  ask_hermes:      { risk: 'side-effect', cost: 0.02, provider: 'cloud', effect: 'query Hermes CLI (headless, safe-mode)', requiresApproval: true },
};
