// Chat sessions made with "+ New session" come back after a sandbox restart: sandbox/restore-sessions.sh starts a
// tmux session for each ~/.claude-<ANA>-<name> folder with an .ana-account mark (not .ana-session-off, not the
// default, not another ANA's, not one already running), with that folder as CLAUDE_CONFIG_DIR; ana-agent resumes
// the conversation found in that folder.
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const { execFileSync } = require('node:child_process');

function fakeBin(dir, name, body) { const f = path.join(dir, name); fs.writeFileSync(f, `#!/usr/bin/env bash\n${body}\n`, { mode: 0o755 }); }

test('restore-sessions: the marked sessions of this ANA come back with their own Claude folder', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'restore-')), home = path.join(tmp, 'home'), bin = path.join(tmp, 'bin'), log = path.join(tmp, 'tmux.log');
  try {
    fs.mkdirSync(bin, { recursive: true });
    const mk = (n, files = ['.ana-account']) => { const d = path.join(home, n); fs.mkdirSync(d, { recursive: true }); for (const f of files) fs.writeFileSync(path.join(d, f), 'x'); };
    mk('.claude-x-ana-advice'); mk('.claude-x-ana-secretary'); mk('.claude-x-ana-off', ['.ana-account', '.ana-session-off']);
    mk('.claude-x-ana-nomark', ['.claude.json']); mk('.claude-other-ana-y'); mk('.claude-x-ana-claude'); mk('.claude-x-ana-running'); mk('.claude');
    fakeBin(bin, 'tmux', `echo "$*" >> ${log}\ncase "$*" in *"has-session -t =x-ana-running"*) exit 0;; has-session*) exit 1;; esac\nexit 0`);
    const out = execFileSync('bash', [path.join(__dirname, 'sandbox', 'restore-sessions.sh'), 'x-ana', '/ana/x-ana'], { env: { ...process.env, HOME: home, PATH: `${bin}:${process.env.PATH}`, AGENT_CMD: 'ana-agent', TMUX_SESSION: 'x-ana-claude' } }).toString();
    const made = fs.readFileSync(log, 'utf8').split('\n').filter((l) => l.startsWith('new-session'));
    assert.deepStrictEqual(made.map((l) => l.split(' ')[3]).sort(), ['x-ana-advice', 'x-ana-secretary']);
    assert.ok(made.every((l) => l.includes(`CLAUDE_CONFIG_DIR=${home}/.claude-x-ana-`) && l.includes('-c /ana/x-ana') && l.includes('ana-agent') && l.includes('remain-on-exit on')));
    assert.match(out, /brought back session 'x-ana-advice'/);
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
});

test('ana-agent resumes the conversation in the session\'s own Claude folder (CLAUDE_CONFIG_DIR)', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-')), bin = path.join(tmp, 'bin'), work = path.join(tmp, 'work'), cfg = path.join(tmp, 'cfg');
  try {
    fs.mkdirSync(bin, { recursive: true }); fs.mkdirSync(work, { recursive: true });
    fakeBin(bin, 'claude', 'echo "claude $*"');
    const run = (env) => execFileSync('bash', [path.join(__dirname, 'sandbox', 'agent.sh')], { cwd: work, env: { ...process.env, HOME: path.join(tmp, 'home'), PATH: `${bin}:${process.env.PATH}`, ...env } }).toString().trim();
    assert.strictEqual(run({ CLAUDE_CONFIG_DIR: cfg }), 'claude', 'no conversation there yet: a fresh start');
    const key = fs.realpathSync(work).replace(/[^A-Za-z0-9]/g, '-');
    fs.mkdirSync(path.join(cfg, 'projects', key), { recursive: true }); fs.writeFileSync(path.join(cfg, 'projects', key, 'a.jsonl'), '{}\n');
    assert.strictEqual(run({ CLAUDE_CONFIG_DIR: cfg }), 'claude --continue', 'its own conversation resumes');
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
});

test('wired in: the entrypoint runs it after the default session; the image carries it', () => {
  const ep = fs.readFileSync(path.join(__dirname, 'sandbox', 'entrypoint.sh'), 'utf8');
  assert.ok(ep.indexOf('ana-restore-sessions "$NAME" "$DIR"') > ep.indexOf("started agent in tmux"));
  const df = fs.readFileSync(path.join(__dirname, 'sandbox', 'Dockerfile'), 'utf8');
  assert.match(df, /COPY sandbox\/restore-sessions\.sh \/usr\/local\/bin\/ana-restore-sessions/); assert.match(df, /chmod 755[^\n]*ana-restore-sessions/);
});
