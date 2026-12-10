// providers/files.js — scoped local files and project folders.
// Reads only. Every path is resolved and checked against configured roots,
// so "search my project" can never wander into the rest of the disk.
const fs = require('fs');
const path = require('path');
const { runFile, truncate } = require('./util');
const { ToolError, STATUS } = require('../registry');

function makeFiles({ roots = [], brainDir }) {
  const canon = (p) => {
    try { return fs.realpathSync(p); } catch { return path.resolve(p); }
  };
  const rootList = roots.map(canon);

  function inside(p) {
    const c = canon(p);
    return rootList.some(r => c === r || c.startsWith(r + path.sep));
  }

  function guardPath(p, { mustExist = true } = {}) {
    const abs = path.isAbsolute(p) ? p : path.join(rootList[0] || process.cwd(), p);
    if (!rootList.length) throw blockedNoRoots();
    if (!inside(abs)) {
      throw new ToolError('outside_scope', `"${p}" is outside the folders you authorized (${rootList.map(r => path.basename(r)).join(', ')})`, {
        status: STATUS.BLOCKED,
        hint: 'add the folder to guard.json projectRoots',
      });
    }
    if (mustExist && !fs.existsSync(abs)) throw new ToolError('not_found', `no file at ${abs}`, { status: STATUS.ERROR });
    return abs;
  }

  function blockedNoRoots() {
    return new ToolError('pending_access', 'no project folders authorized yet', { status: STATUS.BLOCKED, hint: 'set projectRoots in guard.json' });
  }

  const tools = {
    files_search: {
      name: 'files_search',
      desc: 'search authorized project folders for a string or symbol (ripgrep), returning file:line matches',
      domain: 'files',
      provider: 'local',
      mode: 'read',
      risk: 'read',
      timeoutMs: 30000,
      schema: {
        type: 'object',
        properties: {
          query: { type: 'string' },
          root: { type: 'string', description: 'folder to search (must be authorized)' },
          glob: { type: 'string', description: 'optional file glob, e.g. "*.js"' },
          limit: { type: 'integer' },
        },
        required: ['query'],
        additionalProperties: false,
      },
      run: async ({ query, root, glob, limit }) => {
        if (!rootList.length) throw blockedNoRoots();
        const dir = root ? guardPath(root, { mustExist: true }) : rootList[0];
        const args = ['-n', '--no-heading', '--color', 'never', '-m', '3'];
        if (glob) args.push('-g', glob);
        args.push('--', query, dir);
        let r = await runFile('rg', args, { timeoutMs: 25000 });
        if (!r.ok && /not recognized|ENOENT/i.test(r.stderr + r.stdout)) {
          r = await runFile('git', ['grep', '-n', '-I', '--', query], { timeoutMs: 25000, cwd: dir });
        }
        const lines = (r.stdout || '').split(/\r?\n/).filter(Boolean).slice(0, limit || 25);
        return {
          root: dir,
          query,
          matches: lines.map(l => l.replace(dir + path.sep, '')),
          count: lines.length,
          note: r.ok ? undefined : truncate(r.stderr, 300),
        };
      },
    },

    files_read: {
      name: 'files_read',
      desc: 'read a file from an authorized project folder',
      domain: 'files',
      provider: 'local',
      mode: 'read',
      risk: 'read',
      schema: {
        type: 'object',
        properties: {
          path: { type: 'string' },
          max_chars: { type: 'integer' },
          from_line: { type: 'integer' },
          lines: { type: 'integer' },
        },
        required: ['path'],
        additionalProperties: false,
      },
      run: async ({ path: p, max_chars, from_line, lines }) => {
        const abs = guardPath(p);
        const st = fs.statSync(abs);
        if (st.size > 5 * 1024 * 1024) throw new ToolError('too_large', `${path.basename(abs)} is ${Math.round(st.size / 1024)}KB — too large to read whole`, { status: STATUS.ERROR });
        let text = fs.readFileSync(abs, 'utf8');
        if (from_line) {
          const all = text.split(/\r?\n/);
          const start = Math.max(0, from_line - 1);
          text = all.slice(start, start + (lines || 120)).join('\n');
        }
        return { path: abs.replace(process.cwd() + path.sep, ''), size: st.size, text: truncate(text, max_chars || 12000) };
      },
    },

    files_list: {
      name: 'files_list',
      desc: 'list an authorized folder (one level, directories first)',
      domain: 'files',
      provider: 'local',
      mode: 'read',
      risk: 'read',
      schema: { type: 'object', properties: { root: { type: 'string' } }, additionalProperties: false },
      run: async ({ root }) => {
        if (!rootList.length) throw blockedNoRoots();
        const dir = root ? guardPath(root) : rootList[0];
        const entries = fs.readdirSync(dir, { withFileTypes: true })
          .filter(e => !/^(node_modules|\.git|__pycache__|\.venv)$/.test(e.name))
          .slice(0, 200)
          .map(e => ({ name: e.name, dir: e.isDirectory() }));
        return { root: dir, entries };
      },
    },
  };

  return { id: 'files', label: 'Local project folders', tools, roots: rootList, status: async () => ({ status: rootList.length ? 'verified' : 'pending_access', account: null, note: rootList.length ? `${rootList.length} root(s)` : 'no roots configured' }) };
}

module.exports = { makeFiles };
