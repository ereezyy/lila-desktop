// executor.js — the guarded tool executor. Testable without Electron.
// Every tool call flows through guard.check() before the tool's run() is invoked.
const TOOL_META = require('./toolmeta');

function makeExecutor(guard, tools, onBlock) {
  return async function runTool(name, args) {
    const t = tools[name];
    if (!t) return `Error: unknown tool "${name}".`;
    const meta = { name, ...(TOOL_META[name] || { risk: 'read', effect: name, cost: 0, provider: 'none' }) };
    const gate = guard.check(meta);
    if (!gate.allow) {
      if (gate.dryRun) return `[dry-run] would ${gate.wouldDo}.`;
      if (onBlock) onBlock({ tool: name, reason: gate.reason, effect: meta.effect || name, risk: meta.risk });
      return `[blocked: ${gate.reason}] ${meta.effect || name}`;
    }
    const start = Date.now();
    try {
      const out = await t.run(args || {});
      const text = typeof out === 'string' ? out : JSON.stringify(out);
      guard.record(meta, true, Date.now() - start, text);
      return text;
    } catch (e) {
      guard.record(meta, false, Date.now() - start, e.message);
      return `Error: ${e.message}`;
    }
  };
}

module.exports = { makeExecutor };
