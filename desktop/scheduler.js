// scheduler.js â€” proactive autonomy (opt-in). A bounded background loop that
// (1) surfaces interrupted tasks for resume, (2) runs configured "watchers"
// (failing CI, new email, calendar) through the SAME orchestrator + guard as a
// user request, and (3) runs an optional once-a-day briefing. Reads and drafts
// run autonomously; any write still lands in the inbox for approval.

function makeScheduler({ env, runstore, guard, comms, audit = () => {}, activity = null, log = () => {} }) {
  const enabled = env.LILA_AUTONOMY === '1';
  const dailyCap = Number(env.LILA_AUTONOMY_DAILY_CAP || 4);
  const intervalMs = Number(env.LILA_AUTONOMY_INTERVAL_MS || 60000);
  const orchestrator = comms && comms.orchestrator;

  let running = false;
  let timer = null;
  let day = '';
  let ran = 0;
  let lastError = null;
  let lastBriefingDay = null;
  const lastRun = {};
  const seen = new Set();

  const today = () => new Date().toISOString().slice(0, 10);

  const WATCHERS = [
    { id: 'ci', env: 'LILA_WATCH_CI', cooldownMs: 30 * 60000, goal: () => 'Check my open GitHub pull requests for any with failing checks. Summarize which check failed and the reason. Do not change anything.' },
    { id: 'email', env: 'LILA_WATCH_EMAIL', cooldownMs: 20 * 60000, goal: () => 'Check my Gmail for new messages from the last few hours. If a reply is clearly needed, draft it, but do not send anything.' },
    { id: 'calendar', env: 'LILA_WATCH_CALENDAR', cooldownMs: 30 * 60000, goal: () => 'Check today and tomorrow on my calendar. Summarize any conflicts and propose an open time. Do not create events yet.' },
  ];

  const activeWatchers = () => WATCHERS.filter((w) => env[w.env] === '1');
  const cooldownElapsed = (w) => (Date.now() - (lastRun[w.id] || 0)) >= w.cooldownMs;

  async function runGoal(goal) {
    if (!orchestrator) { log('[autonomy] orchestrator unavailable'); return null; }
    const res = await orchestrator.runGoal(goal, {});
    if (res && res.run && comms) await comms.onRunDone(res.run).catch(() => {});
    return res;
  }

  async function runWatcher(w) {
    if (ran >= dailyCap || !cooldownElapsed(w)) return;
    lastRun[w.id] = Date.now();
    ran++;
    audit('autonomy_run', { watcher: w.id, goal: w.goal().slice(0, 80) });
    if (activity) activity.emit({ type: 'autonomy_run', watcher: w.id });
    const res = await runGoal(w.goal());
    log('[autonomy] ran ' + w.id + ' -> ' + (res && res.run ? res.run.status : 'no run'));
  }

  async function proposeResume(run) {
    if (seen.has(run.id)) return;
    seen.add(run.id);
    audit('autonomy_proposal', { kind: 'resume', runId: run.id, goal: run.goal });
    if (activity) activity.emit({ type: 'autonomy_proposal', runId: run.id, goal: run.goal });
    if (comms && comms.inbox) comms.inbox.add({ kind: 'question', runId: run.id, question: 'Resume interrupted task: ' + run.goal + '?' });
    log('[autonomy] proposed resume of ' + run.id);
  }

  function briefingShouldRun() {
    const h = Number(env.LILA_BRIEFING_HOUR);
    if (!Number.isFinite(h) || h < 0 || h > 23) return false;
    if (new Date().getHours() !== h) return false;
    if (lastBriefingDay === today()) return false;
    return true;
  }

  async function runBriefing() {
    if (ran >= dailyCap) return;
    lastBriefingDay = today();
    ran++;
    audit('autonomy_run', { watcher: 'briefing' });
    if (activity) activity.emit({ type: 'autonomy_run', watcher: 'briefing' });
    const goal = 'Morning briefing: summarize the calendar for today, unread email that matters, and any failing checks. Keep it short.';
    const res = await runGoal(goal);
    log('[autonomy] briefing -> ' + (res && res.run ? res.run.status : 'no run'));
  }

  async function tick() {
    const d = today();
    if (d !== day) { day = d; ran = 0; seen.clear(); }
    if (ran >= dailyCap) return;
    const interrupted = runstore.list(20).filter((r) => r.status === 'interrupted');
    for (const r of interrupted.slice(0, 2)) await proposeResume(r);
    for (const w of activeWatchers()) await runWatcher(w);
    if (briefingShouldRun()) await runBriefing();
  }

  async function loop() {
    if (!running) return;
    try { await tick(); lastError = null; } catch (e) { lastError = e.message; }
    timer = setTimeout(loop, intervalMs);
  }

  function start() {
    if (!enabled || running) return false;
    running = true;
    loop();
    return true;
  }

  function stop() { running = false; if (timer) clearTimeout(timer); timer = null; }

  function status() {
    return { enabled, running, ran, dailyCap, day, lastError };
  }

  return { start, stop, status, tick, activeWatchers };
}

module.exports = { makeScheduler };