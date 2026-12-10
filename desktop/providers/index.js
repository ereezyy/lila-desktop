// providers/index.js — assemble every provider, expose one tool list and one
// capability board (what is actually connected, what is blocked, what is pending).
const { makeGitHub } = require('./github');
const { makeGoogle } = require('./google');
const { makeGraph } = require('./msgraph');
const { makeSlack } = require('./slack');
const { makeFiles } = require('./files');
const { makeWeb } = require('./web');
const { makeComputer } = require('./computer');
const { makeChrome } = require('./chrome');

function buildProviders({ env = process.env, brainDir, roots = [], defaultRepo = null } = {}) {
  const providers = [
    makeGoogle({ env, brainDir }),
    makeGraph({ env, brainDir }),
    makeGitHub({ env, brainDir, defaultRepo }),
    makeSlack({ env, brainDir }),
    makeFiles({ env, brainDir, roots }),
    makeWeb({ env, brainDir }),
    makeComputer({ env, brainDir }),
    makeChrome({ env, brainDir }),
  ];

  const tools = {};
  for (const p of providers) for (const t of Object.values(p.tools)) tools[t.name] = t;

  // tool -> provider id, used for routing and the capability board
  const toolProvider = {};
  for (const p of providers) for (const name of Object.keys(p.tools)) toolProvider[name] = p.id;

  async function connections() {
    const out = [];
    for (const p of providers) {
      let s;
      try { s = await p.status(); } catch (e) { s = { status: 'error', note: e.message }; }
      out.push({
        id: p.id,
        label: p.label,
        status: s.status,               // verified | pending_access | expired | blocked | degraded | error
        account: s.account || null,
        note: s.note || null,
        tools: Object.values(p.tools).map(t => ({
          name: t.name,
          mode: t.mode,
          risk: t.risk,
          available: s.status === 'verified' || s.status === 'degraded' || t.provider === 'local' || t.provider === 'github' && s.status === 'verified',
          requiresApproval: !!t.requiresApproval,
        })),
      });
    }
    return out;
  }

  return { providers, tools, toolProvider, connections };
}

module.exports = { buildProviders };
