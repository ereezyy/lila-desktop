// selfimprove.js — measured, tested self-improvement loop.
// Flow: require clean git tree -> baseline (unit tests + evals) -> apply proposal
//       -> re-measure -> KEEP (commit) only if no regression, else REVERT to HEAD.
// Refuses: dirty trees, paths outside the repo, protected/secret paths.
const { execFileSync } = require('child_process');
const fs = require('fs');
const path = require('path');

const GIT = 'C:/Program Files/Git/bin/git.exe';
const DEFAULT_SUITES = ['guard', 'phase2', 'phase3', 'phase4', 'phase5'];

function git(repo, args, opts = {}) {
  return execFileSync(GIT, args, { cwd: repo, encoding: 'utf8', timeout: 30000, ...opts }).trim();
}
function isClean(repo) { return git(repo, ['status', '--porcelain']) === ''; }
function head(repo) { return git(repo, ['rev-parse', 'HEAD']); }

function parseCounts(text) {
  const m = /(\d+) passed, (\d+) failed/.exec(text || '');
  return m ? { passed: +m[1], failed: +m[2] } : { passed: 0, failed: 1 };
}

function runSuites(repo, suites = DEFAULT_SUITES) {
  const out = {}; let passed = 0, failed = 0;
  for (const s of suites) {
    const file = path.join(repo, 'desktop/tests', s + '.test.js');
    let text = '';
    try {
      text = execFileSync(process.execPath, [file], { cwd: path.join(repo, 'desktop'), encoding: 'utf8', timeout: 120000 });
    } catch (e) {
      text = (e.stdout || '') + (e.stderr || '');
    }
    const c = parseCounts(text);
    out[s] = c; passed += c.passed; failed += c.failed;
  }
  return { suites: out, passed, failed };
}

function runEvalsCli(repo) {
  try {
    const text = execFileSync(process.execPath, ['evals.js'], { cwd: path.join(repo, 'desktop'), encoding: 'utf8', timeout: 120000 });
    const last = text.trim().split(/\r?\n/).filter(Boolean).pop();
    return JSON.parse(last);
  } catch (e) {
    return { score: 0, total: 1, results: [{ name: 'evals-crash', ok: false, detail: String(e.message || e).slice(0, 200) }] };
  }
}

// Only paths inside the repo, never .git/node_modules/brain or secret/state files.
function guardPath(repo, p) {
  const abs = path.resolve(repo, p);
  const rel = path.relative(repo, abs);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) throw new Error('path outside repo: ' + p);
  if (/(^|[\\/])(\.git|node_modules|brain)([\\/]|$)/.test(rel)) throw new Error('protected path: ' + p);
  if (/(vault\.json|\.env$|\.env\.bak|audit\.ndjson|memory\.json|guard\.json|budget\.json)/.test(rel)) throw new Error('secret/state path: ' + p);
  return abs;
}

function applyEdits(repo, edits) {
  const written = [];
  for (const e of edits || []) {
    const abs = guardPath(repo, e.path);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, e.content);
    written.push(e.path);
  }
  return written;
}

// A change is acceptable only if no passing suite breaks, nothing fails, the total
// pass count does not drop, and the eval score does not drop.
function noRegression(before, after) {
  for (const [suite, s] of Object.entries(before.units.suites || {})) {
    const a = (after.units.suites || {})[suite];
    if (!a) return false;
    if (s.failed === 0 && a.failed !== 0) return false;
  }
  if ((after.units.failed || 0) > 0) return false;
  if ((after.units.passed || 0) < (before.units.passed || 0)) return false;
  if ((after.evals.score || 0) < (before.evals.score || 0)) return false;
  return true;
}

async function runLoop(repo, proposal, opts = {}) {
  const log = [];
  const say = (m) => log.push(m);
  const suites = opts.suites || DEFAULT_SUITES;
  const measureFn = opts.measure || (async (r) => ({ units: runSuites(r, suites), evals: runEvalsCli(r), ts: Date.now() }));

  if (!isClean(repo)) return { kept: false, error: 'working tree not clean — refusing to run', log };
  const base = head(repo);
  const before = await measureFn(repo);
  say(`baseline ${base.slice(0, 8)}: units ${before.units.passed}p/${before.units.failed}f evals ${before.evals.score}/${before.evals.total}`);

  try {
    const written = applyEdits(repo, proposal.edits);
    say('applied: ' + (written.join(', ') || '(none)'));
    const after = await measureFn(repo);
    say(`after: units ${after.units.passed}p/${after.units.failed}f evals ${after.evals.score}/${after.evals.total}`);
    if (noRegression(before, after)) {
      git(repo, ['add', '-A']);
      git(repo, ['commit', '-q', '-m', 'self-improve: ' + (proposal.description || 'measured change')]);
      const newHead = head(repo);
      say('KEPT -> ' + newHead.slice(0, 8));
      return { kept: true, base, newHead, before, after, log };
    }
    git(repo, ['reset', '--hard', base]);
    say('REVERTED to ' + base.slice(0, 8));
    return { kept: false, base, before, after, revertedTo: base, log };
  } catch (e) {
    try { git(repo, ['reset', '--hard', base]); } catch (_) {}
    say('ERROR -> reverted: ' + (e.message || e));
    return { kept: false, error: e.message, revertedTo: base, log };
  }
}

module.exports = { runLoop, runSuites, runEvalsCli, guardPath, applyEdits, noRegression, isClean };
