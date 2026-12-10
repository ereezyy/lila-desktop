// agent.js — wires the registry, providers, run store, activity bus and the
// orchestrator into one object the main process (or a test) can use.
const { Registry } = require('./registry');
const { buildProviders } = require('./providers');
const { RunStore } = require('./runstore');
const { makeOrchestrator } = require('./orchestrator');
const { keywordRoute } = require('./routing');

const DOMAIN_MAP = {
  core: ['ask_user', 'get_time', 'remember', 'recall', 'web_search'],
  gmail: ['gmail_search', 'gmail_read_thread', 'gmail_create_draft'],
  calendar: ['calendar_freebusy', 'calendar_find_slots', 'calendar_create_event'],
  outlook: ['outlook_search', 'outlook_read_thread', 'outlook_create_draft'],
  calendar_ms: ['ms_calendar_freebusy'],
  github: ['github_pr_checks', 'github_check_log', 'github_pr_view', 'github_search_prs', 'github_issue_view', 'github_create_draft_pr'],
  files: ['files_search', 'files_read', 'files_list'],
  slack: ['slack_search', 'slack_read_thread', 'slack_send_message'],
  web: ['web_read'],
  computer: ['computer_screen_size', 'computer_screenshot', 'computer_move', 'computer_click', 'computer_type', 'computer_key', 'computer_drag', 'computer_scroll'],
  chrome: ['chrome_launch', 'chrome_connect', 'chrome_list_tabs', 'chrome_new_tab', 'chrome_close', 'chrome_navigate', 'chrome_get_text', 'chrome_get_html', 'chrome_screenshot', 'chrome_click', 'chrome_type', 'chrome_key', 'chrome_wait', 'chrome_evaluate'],
};

// turn any {args: {a:'hint'}} tool shape into a permissive JSON schema
function schemaFromHints(args = {}) {
  const properties = {};
  for (const [k, hint] of Object.entries(args)) {
    const h = String(hint || '');
    let type = 'string';
    if (/^optional/i.test(h)) type = 'string';
    if (/number|index/i.test(h)) type = 'number';
    if (/array/i.test(h)) type = 'array';
    if (/object/i.test(h)) type = 'object';
    properties[k] = { type, description: h };
  }
  return { type: 'object', properties, additionalProperties: true };
}

function makeActivity(bus = null) {
  const history = [];
  const listeners = new Set();
  const activity = {
    history,
    current: null,
    emit(ev) {
      const e = { ...ev, ts: Date.now() };
      history.push(e);
      if (history.length > 200) history.shift();
      if (ev.type === 'step' && ev.status === 'running') activity.current = e;
      if (ev.type === 'run_done' || ev.type === 'step_error') activity.current = null;
      for (const cb of listeners) { try { cb(e); } catch (_) {} }
      if (bus) { try { bus(e); } catch (_) {} }
      return e;
    },
    on(cb) { listeners.add(cb); return () => listeners.delete(cb); },
    snapshot() { return { current: activity.current, history: history.slice(-12) }; },
  };
  return activity;
}

function buildAgent({
  env = process.env, brainDir, guard, memory = null, legacyTools = {}, legacyMeta = {},
  llm, localChat, name = 'Lila', persona = '', projectRoots = [], defaultRepo = null,
  onActivity = null,
}) {
  const registry = new Registry({ defaultTimeoutMs: 25000 });
  const providers = buildProviders({ env, brainDir, roots: projectRoots, defaultRepo });
  const runstore = new RunStore(brainDir);
  const activity = makeActivity(onActivity);

  // ---- control tool: one focused question ------------------------------
  registry.register({
    name: 'ask_user',
    desc: 'ask the user ONE focused question when an ambiguous person, account, or destination would change the outcome',
    domain: 'core', provider: 'local', mode: 'read', risk: 'none',
    schema: {
      type: 'object',
      properties: { question: { type: 'string', description: 'one specific question' } },
      required: ['question'],
      additionalProperties: false,
    },
    run: async ({ question }) => ({ question }),
  });

  // ---- provider tools --------------------------------------------------
  for (const [n, t] of Object.entries(providers.tools)) {
    registry.register({ ...t, name: n, domain: t.domain || providers.toolProvider[n] });
  }

  // ---- legacy/core tools from tools.js (kept, now typed + guarded) -----
  for (const [n, t] of Object.entries(legacyTools)) {
    const meta = legacyMeta[n] || {};
    if (registry.has(n)) continue;
    const write = (meta.risk === 'side-effect' || meta.risk === 'dangerous' || meta.requiresApproval);
    registry.register({
      name: n,
      desc: t.desc || n,
      domain: 'core',
      provider: meta.provider || 'local',
      mode: write ? 'write' : 'read',
      risk: meta.risk || (write ? 'side-effect' : 'read'),
      effect: meta.effect || t.desc || n,
      cost: meta.cost || 0,
      requiresApproval: !!meta.requiresApproval || write,
      schema: schemaFromHints(t.args || {}),
      run: (args, ctx) => t.run(args, ctx),
    });
    DOMAIN_MAP.core.push(n);
  }

  const orchestrator = makeOrchestrator({
    registry, guard, runstore, activity, llm, localChat, name, persona, memory,
    connections: providers.connections,
    domainMap: DOMAIN_MAP,
  });

  return {
    registry, providers, runstore, activity, orchestrator,
    connections: providers.connections,
    domains: DOMAIN_MAP,
    /** chat-only turns are cheap to detect without touching the network */
    quickKind(text) { return keywordRoute(text).kind; },
    reconcile() {
      const r = runstore.reconcile();
      if (r.interrupted.length) {
        activity.emit({ type: 'run_restored', count: r.interrupted.length, runs: r.interrupted.map(x => runstore.resumeView(x)) });
      }
      return r;
    },
  };
}

module.exports = { buildAgent, makeActivity, schemaFromHints, DOMAIN_MAP };
