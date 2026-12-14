// New sessions (+ in the session list): the tmux session must start and stay, also where the server's environment
// has no $SHELL and no zsh (a sandbox image). Before, the pane ran "/bin/zsh -lc 'exec claude'" and the session
// ended the moment it started. A real server, a separate tmux socket, a fake claude on PATH.
const test = require('node:test');
const assert = require('node:assert/strict');
const { spawn, execFileSync } = require('node:child_process');
const fs = require('node:fs'); const os = require('node:os'); const path = require('node:path'); const net = require('node:net');

let tmuxOk = true; try { execFileSync('tmux', ['-V'], { stdio: 'ignore' }); } catch { tmuxOk = false; }
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const freePort = () => new Promise((r) => { const s = net.createServer().listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => r(p)); }); });

async function start(env) {
  const port = await freePort(), tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ana-sess-'));
  const sock = `ana-sess-test-${process.pid}-${port}`;
  const child = spawn(process.execPath, [path.join(__dirname, 'server.js')], { env: { ...env, PORT: String(port), BIND: '127.0.0.1', ANA_DATA_DIR: path.join(tmp, 'data'),
    EVOLVE_FILE: path.join(tmp, 'data', 'evolve.json'), ANA_SEED: '0', NOTIFY_AGENT: '0', TMUX_SOCKET: sock, ANA_NAME: 'st-ana', HOME: tmp, CLAUDE_CONFIG_DIR: path.join(tmp, '.claude') }, stdio: 'ignore' });
  const api = `http://127.0.0.1:${port}`;
  for (let i = 0; i < 100; i++) { try { if ((await fetch(api + '/api/health')).ok) break; } catch {} await sleep(100); }
  const tmux = (...a) => execFileSync('tmux', ['-L', sock, ...a], { encoding: 'utf8' }).trim();
  return { api, tmp, tmux, stop: async () => { try { tmux('kill-server'); } catch {} if (child.exitCode === null) { child.kill(); await new Promise((r) => child.once('exit', r)); } fs.rmSync(tmp, { recursive: true, force: true }); } };
}
const post = (api, p, b) => fetch(api + p, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(b) });

test('new Claude session with no $SHELL and no zsh: the agent itself is the pane command, and the session stays', { skip: !tmuxOk && 'no tmux' }, async (t) => {
  const bin = fs.mkdtempSync(path.join(os.tmpdir(), 'ana-bin-'));
  fs.writeFileSync(path.join(bin, 'claude'), '#!/bin/sh\necho "fake claude $CLAUDE_CONFIG_DIR"\nexec sleep 60\n', { mode: 0o755 });
  const env = { ...process.env, PATH: `${bin}:${process.env.PATH}` }; delete env.SHELL;
  const s = await start(env);
  t.after(async () => { await s.stop(); fs.rmSync(bin, { recursive: true, force: true }); });
  const r = await post(s.api, '/api/sessions', { name: 'hsson', agent: 'claude' });
  assert.equal(r.status, 201, await r.text());
  await sleep(800);
  assert.equal(s.tmux('display-message', '-p', '-t', '=st-ana-hsson:', '#{pane_dead}'), '0', 'still running');
  assert.equal(s.tmux('display-message', '-p', '-t', '=st-ana-hsson:', '#{pane_start_command}').replace(/^"|"$/g, ''), 'claude', 'no shell in between (gVisor reads the pane command)');
  assert.equal(s.tmux('show-options', '-w', '-v', '-t', '=st-ana-hsson:', 'remain-on-exit'), 'on');
  assert.match(s.tmux('capture-pane', '-p', '-t', '=st-ana-hsson:'), /fake claude .*st-ana-hsson/, 'its own login folder');
  const cfg = await (await fetch(s.api + '/api/config')).json();
  assert.ok(cfg.sessions.some((x) => x.name === 'st-ana-hsson'), 'the chat lists it');
});

test('agent not on the server PATH and $SHELL missing: a login shell that exists (bash, else sh) looks for it', { skip: !tmuxOk && 'no tmux' }, async (t) => {
  const env = { ...process.env, SHELL: '/nonexistent/zsh', PATH: '/usr/bin:/bin' };
  const s = await start(env);
  t.after(s.stop);
  const r = await post(s.api, '/api/sessions', { name: 'two', agent: 'claude' });
  assert.equal(r.status, 201, await r.text());
  await sleep(800);
  assert.equal(s.tmux('has-session', '-t', '=st-ana-two'), '', 'the session is still there');
  assert.match(s.tmux('display-message', '-p', '-t', '=st-ana-two:', '#{pane_start_command}'), /^"?\/(usr\/)?bin\/(bash|sh) -lc /, 'bash (or sh), never the missing zsh');
});

test('two browsers, no identities (a sandbox): each names its own session; one switching does not move the other', { skip: !tmuxOk && 'no tmux' }, async (t) => {
  const env = { ...process.env }; delete env.SHELL;
  const s = await start(env);
  t.after(s.stop);
  s.tmux('new-session', '-d', '-s', 'st-ana-claude', 'sleep 60'); s.tmux('new-session', '-d', '-s', 'st-ana-bob', 'sleep 60');
  const as = (target) => ({ 'content-type': 'application/json', ...(target ? { 'x-ana-target': target } : {}) });
  // A picks st-ana-bob (as the page does: its header and the body name it)
  let r = await fetch(s.api + '/api/config', { method: 'POST', headers: as('st-ana-bob'), body: JSON.stringify({ target: 'st-ana-bob' }) });
  assert.equal(r.status, 200);
  // B keeps naming st-ana-claude: its requests stay there
  const hB = await (await fetch(s.api + '/api/health', { headers: as('st-ana-claude') })).json();
  assert.equal(hB.target, 'st-ana-claude', 'B is not moved by A');
  const hA = await (await fetch(s.api + '/api/health', { headers: as('st-ana-bob') })).json();
  assert.equal(hA.target, 'st-ana-bob');
  const qs = await (await fetch(s.api + '/api/health?target=st-ana-claude')).json();
  assert.equal(qs.target, 'st-ana-claude', 'the stream form (?target=) works too');
});
