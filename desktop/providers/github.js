// providers/github.js — real GitHub through the authenticated `gh` CLI.
// Status: VERIFIED with a real account when `gh auth status` succeeds.
// Reads are free and autonomous. Writes are approval-gated and idempotent:
// a draft PR is never created twice for the same head branch.
const { runFile, truncate } = require('./util');
const { ToolError, STATUS } = require('../registry');

const GH_TIMEOUT = 30000;

function parseRunId(url) {
  const m = String(url || '').match(/\/actions\/runs\/(\d+)/);
  return m ? Number(m[1]) : null;
}

// Pull the lines a human would actually read out of a CI log: hard failures,
// errors, and the tail (where the exit code lives).
function failureExcerpt(log, maxLines = 40) {
  const lines = String(log || '').split(/\r?\n/);
  const hits = [];
  const re = /(\bFAIL(?:ED|URE)?\b|✖|✗|npm ERR|error[:\s]|Error:|exit code|Process completed with exit code|AssertionError|cannot find|not found)/i;
  for (let i = 0; i < lines.length; i++) {
    if (re.test(lines[i])) {
      hits.push(lines[i].length > 400 ? lines[i].slice(0, 400) + '…' : lines[i]);
      if (hits.length >= maxLines) break;
    }
  }
  const tail = lines.slice(-12).filter(l => l.trim());
  return [...new Set([...hits, ...tail])].slice(-maxLines).join('\n');
}

function makeGitHub({ env, brainDir, defaultRepo = null, ghBin = 'gh' }) {
  let cachedAuth = null;

  async function gh(args, opts = {}) {
    const r = await runFile(ghBin, args, { timeout: opts.timeoutMs || GH_TIMEOUT, cwd: opts.cwd, env });
    if (r.timedOut) throw new ToolError('timeout', `gh ${args[0]} timed out after ${Math.round((opts.timeoutMs || GH_TIMEOUT) / 1000)}s`, { retryable: true, status: STATUS.UNKNOWN });
    if (!r.ok) {
      const msg = (r.stderr || r.stdout || '').trim();
      if (/auth|not logged|gh auth login/i.test(msg)) {
        throw new ToolError('expired_connection', 'GitHub CLI is not authorized on this machine.', { hint: 'run `gh auth login`', status: STATUS.BLOCKED });
      }
      if (/could not resolve to a Repository|not found/i.test(msg)) {
        throw new ToolError('not_found', msg.split('\n')[0], { status: STATUS.ERROR });
      }
      throw new ToolError('provider_error', `gh ${args.slice(0, 3).join(' ')}: ${msg.split('\n')[0]}`, { status: STATUS.ERROR });
    }
    return r.stdout;
  }

  async function authStatus() {
    if (cachedAuth) return cachedAuth;
    const r = await runFile(ghBin, ['auth', 'status', '--json', 'hosts'], { timeout: 15000, env });
    let account = null;
    let ok = r.ok;
    if (r.ok) {
      try {
        const hosts = JSON.parse(r.stdout || '{}').hosts || {};
        for (const h of Object.values(hosts)) {
          if (Array.isArray(h) && h.length) {
            const active = h.find(x => x.active) || h[0];
            account = active && active.login;
          }
        }
      } catch { /* non-fatal */ }
    }
    cachedAuth = { status: ok ? 'verified' : 'pending_access', account, note: ok ? null : 'gh not authorized' };
    return cachedAuth;
  }

  async function resolveRepo(repo) {
    if (repo && !String(repo).includes('/')) {
      // "WaveForge" -> "<me>/WaveForge" (and fail loudly if that repo isn't there)
      try {
        const login = (await gh(['api', 'user', '--jq', '.login'])).trim();
        if (login) repo = `${login}/${repo}`;
      } catch (_) { /* fall through and let gh report the bad repo */ }
    }
    if (repo) return repo;
    if (defaultRepo) return defaultRepo;
    // derive from the git remote of the project root
    const r = await runFile('git', ['-C', process.cwd(), 'remote', 'get-url', 'origin'], { timeout: 8000, env });
    const m = r.ok && String(r.stdout).match(/github\.com[:/]([^/]+)\/([^/.]+)/);
    if (m) return `${m[1]}/${m[2]}`;
    throw new ToolError('needs_context', 'No repository specified and none could be detected from the working folder.', { hint: 'pass repo as "owner/name"', status: STATUS.NEEDS_INPUT });
  }

  const tools = {
    github_pr_checks: {
      name: 'github_pr_checks',
      desc: 'list the CI checks on a GitHub pull request, marking which failed and giving the run id + link for each',
      domain: 'github',
      provider: 'github',
      mode: 'read',
      risk: 'read',
      schema: {
        type: 'object',
        properties: {
          pr: { type: 'integer', description: 'pull request number' },
          repo: { type: 'string', description: 'owner/name (optional, defaults to the current repo)' },
        },
        required: ['pr'],
        additionalProperties: false,
      },
      run: async ({ pr, repo }) => {
        const r = await resolveRepo(repo);
        const out = await gh(['pr', 'checks', String(pr), '--repo', r, '--json', 'name,state,bucket,link,description,workflow']);
        let checks = [];
        try { checks = JSON.parse(out || '[]'); } catch { checks = []; }
        const norm = checks.map(c => ({
          name: c.name,
          state: c.state,
          bucket: c.bucket,          // pass | fail | pending | skipping | cancel
          link: c.link,
          run_id: parseRunId(c.link),
          has_log: !!parseRunId(c.link),     // only Actions checks expose a readable log
          description: c.description || '',
        }));
        // readable logs first: an external failing check (CodeRabbit, Snyk) has a
        // link but no log to fetch, so it should not be the default target
        const failing = norm
          .filter(c => c.bucket === 'fail' || c.bucket === 'cancel')
          .sort((a, b) => (b.has_log ? 1 : 0) - (a.has_log ? 1 : 0));
        return {
          repo: r,
          pr,
          url: `https://github.com/${r}/pull/${pr}`,
          failing,
          pending: norm.filter(c => c.bucket === 'pending').map(c => c.name),
          passed: norm.filter(c => c.bucket === 'pass').map(c => c.name),
          all: norm,
          label: `${r}#${pr}: ${failing.length} failing${failing[0] ? ` (${failing[0].name})` : ''}`,
          summary: failing.length
            ? `${failing.length} failing check(s): ${failing.map(f => f.name).join(', ')}${failing[0].has_log ? '' : ' (no readable Actions log — external check)'}`
            : 'no failing checks',
        };
      },
    },

    github_check_log: {
      name: 'github_check_log',
      desc: 'fetch the failed-step log for a GitHub Actions run id (use the run_id from github_pr_checks)',
      domain: 'github',
      provider: 'github',
      mode: 'read',
      risk: 'read',
      timeoutMs: 60000,
      schema: {
        type: 'object',
        properties: {
          run_id: { type: 'integer' },
          repo: { type: 'string' },
          max_chars: { type: 'integer', description: 'cap on returned log size (default 8000)' },
        },
        required: ['run_id'],
        additionalProperties: false,
      },
      run: async ({ run_id, repo, max_chars }) => {
        const r = await resolveRepo(repo);
        const out = await gh(['run', 'view', String(run_id), '--repo', r, '--log-failed'], { timeoutMs: 60000 });
        const cap = Math.min(max_chars || 8000, 20000);
        const excerpt = failureExcerpt(out);
        const firstError = excerpt.split('\n').find(l => /error|FAIL|✖|exit code/i.test(l)) || '';
        return {
          repo: r,
          run_id,
          url: `https://github.com/${r}/actions/runs/${run_id}`,
          // the excerpt is what a summary should be built from; `log` is the raw tail
          log_excerpt: excerpt,
          label: `run ${run_id} failed log (${out.length}B)`,
          summary: firstError ? firstError.trim().slice(0, 300) : 'failed with no explicit error line',
          log: truncate(out, cap),
          truncated: out.length > cap,
        };
      },
    },

    github_pr_view: {
      name: 'github_pr_view',
      desc: 'read a pull request: title, body, branch, files changed, state',
      domain: 'github',
      provider: 'github',
      mode: 'read',
      risk: 'read',
      schema: {
        type: 'object',
        properties: { pr: { type: 'integer' }, repo: { type: 'string' } },
        required: ['pr'],
        additionalProperties: false,
      },
      run: async ({ pr, repo }) => {
        const r = await resolveRepo(repo);
        const out = await gh(['pr', 'view', String(pr), '--repo', r, '--json', 'number,title,body,state,headRefName,baseRefName,url,files,additions,deletions']);
        const d = JSON.parse(out || '{}');
        return {
          number: d.number, title: d.title, state: d.state,
          head: d.headRefName, base: d.baseRefName, url: d.url,
          files: (d.files || []).slice(0, 30).map(f => f.path),
          diffstat: `+${d.additions || 0}/-${d.deletions || 0}`,
          body: truncate(d.body, 3000),
        };
      },
    },

    github_search_prs: {
      name: 'github_search_prs',
      desc: 'find my pull requests, optionally only those with failing checks',
      domain: 'github',
      provider: 'github',
      mode: 'read',
      risk: 'read',
      schema: {
        type: 'object',
        properties: {
          checks: { type: 'string', enum: ['failure', 'pending', 'success'], description: 'filter by check state (optional)' },
          limit: { type: 'integer' },
        },
        additionalProperties: false,
      },
      run: async ({ checks, limit }) => {
        const args = ['search', 'prs', '--author=@me', '--limit', String(limit || 10), '--json', 'repository,number,title,url'];
        if (checks) args.push(`--checks=${checks}`);
        const out = await gh(args, { timeoutMs: 45000 });
        let rows = [];
        try { rows = JSON.parse(out || '[]'); } catch { rows = []; }
        return {
          prs: rows.map(r => ({ repo: r.repository && r.repository.nameWithOwner, number: r.number, title: r.title, url: r.url })),
        };
      },
    },

    github_issue_view: {
      name: 'github_issue_view',
      desc: 'read a GitHub issue with its latest comments',
      domain: 'github',
      provider: 'github',
      mode: 'read',
      risk: 'read',
      schema: {
        type: 'object',
        properties: { number: { type: 'integer' }, repo: { type: 'string' } },
        required: ['number'],
        additionalProperties: false,
      },
      run: async ({ number, repo }) => {
        const r = await resolveRepo(repo);
        const out = await gh(['issue', 'view', String(number), '--repo', r, '--json', 'number,title,body,state,url,author,comments']);
        const d = JSON.parse(out || '{}');
        return {
          number: d.number, title: d.title, state: d.state, url: d.url,
          author: d.author && d.author.login,
          body: truncate(d.body, 4000),
          comments: (d.comments || []).slice(-5).map(c => ({ author: c.author && c.author.login, body: truncate(c.body, 800) })),
        };
      },
    },

    // ------------------------------------------------------------- write
    github_create_draft_pr: {
      name: 'github_create_draft_pr',
      desc: 'open a DRAFT pull request for an existing branch (never creates a duplicate for the same head)',
      domain: 'github',
      provider: 'github',
      mode: 'write',
      risk: 'side-effect',
      requiresApproval: true,
      idempotent: true,
      schema: {
        type: 'object',
        properties: {
          repo: { type: 'string' },
          head: { type: 'string', description: 'branch with the changes' },
          base: { type: 'string', description: 'target branch (defaults to main)' },
          title: { type: 'string' },
          body: { type: 'string' },
        },
        required: ['head', 'title'],
        additionalProperties: false,
      },
      // used after a timeout / unknown outcome to check whether the write landed
      verify: async ({ repo, head }) => {
        const r = await resolveRepo(repo);
        const out = await gh(['pr', 'list', '--repo', r, '--head', head, '--state', 'all', '--json', 'number,url,isDraft']);
        const rows = JSON.parse(out || '[]');
        if (!rows.length) return { exists: false };
        return { exists: true, id: rows[0].number, evidence: { url: rows[0].url } };
      },
      run: async ({ repo, head, base, title, body }) => {
        const r = await resolveRepo(repo);
        const existing = JSON.parse(await gh(['pr', 'list', '--repo', r, '--head', head, '--state', 'all', '--json', 'number,url,isDraft']) || '[]');
        if (existing.length) {
          return { created: false, duplicate_prevented: true, number: existing[0].number, url: existing[0].url, draft: existing[0].isDraft, note: 'a pull request already exists for this branch' };
        }
        const out = await gh(['pr', 'create', '--repo', r, '--draft', '--head', head, '--base', base || 'main', '--title', title, '--body', body || '']);
        const url = (out.match(/https:\/\/github\.com\/\S+/) || [out.trim()])[0];
        return { created: true, url, number: Number((url.match(/\/pull\/(\d+)/) || [])[1]) || null, draft: true };
      },
    },
  };

  return {
    id: 'github',
    label: 'GitHub (gh CLI)',
    tools,
    status: authStatus,
  };
}

module.exports = { makeGitHub, parseRunId };
