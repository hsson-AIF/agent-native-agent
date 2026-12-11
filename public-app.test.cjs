// Public app (ANA Hub P2): the guard that keeps public requests off this server (H8, public-app-guard.js)
// and the app supervisor (sandbox/app-supervisor.sh) that keeps .ana/app.sh running.
const test = require('node:test');
const assert = require('node:assert/strict');
const { spawn, execFileSync } = require('node:child_process');
const fs = require('node:fs'); const os = require('node:os'); const path = require('node:path'); const net = require('node:net'); const http = require('node:http');
const { createPublicAppGuard, hostnameOf } = require('./public-app-guard.js');

const freePort = () => new Promise((r) => { const s = net.createServer().listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => r(p)); }); });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
function get(port, p, headers = {}) {
  return new Promise((resolve) => {
    const req = http.request({ host: '127.0.0.1', port, path: p, headers }, (res) => { let b = ''; res.on('data', (c) => { b += c; }); res.on('end', () => resolve({ status: res.statusCode, body: b })); });
    req.on('error', (e) => resolve({ status: 0, body: e.code || e.message })); req.end();
  });
}

test('guard: off without ANA_APP_PORT; with it, refuses the public mark and the public app domain only', () => {
  assert.equal(createPublicAppGuard({}), null);
  const refuse = createPublicAppGuard({ ANA_APP_PORT: '3000' });
  const r = (host, headers = {}) => refuse({ headers: { host, ...headers } });
  // must pass: kubelet probe, in-container calls, the Hub relay
  for (const h of ['10.42.3.17:8809', '10.42.3.17', '[fd00::1]:8809', 'localhost:8809', '127.0.0.1:8809', '127.0.0.1', 'p2test-ana.bommtori.kro.kr', 'p2test-ana.localhost:18792', undefined])
    assert.equal(r(h), false, String(h));
  // refused: marked public (whatever the Host), or addressed to the public app domain
  for (const h of ['127.0.0.1:8809', '10.42.3.17:8809', 'p2test-ana.bommtori.kro.kr']) assert.equal(r(h, { 'x-ana-public-app': '1' }), true, h);
  assert.equal(r('localhost', { 'x-ana-public-app': '' }), true, 'any value');
  for (const h of ['exam.bommtori.com', 'EXAM.Bommtori.COM', 'exam.bommtori.com:443', 'exam.bommtori.com.', 'bommtori.com', 'a.b.bommtori.com'])
    assert.equal(r(h), true, h);
  assert.equal(r('notbommtori.com'), false);
  assert.equal(r('bommtori.com.evil.example'), false);
  const other = createPublicAppGuard({ ANA_APP_PORT: '3000', ANA_PUBLIC_APP_DOMAIN: 'apps.example.org' });
  assert.equal(other({ headers: { host: 'x.apps.example.org' } }), true);
  assert.equal(other({ headers: { host: 'exam.bommtori.com' } }), false);
  assert.equal(hostnameOf('[::1]:8809'), '::1'); assert.equal(hostnameOf('::1'), '::1'); assert.equal(hostnameOf('a.b:1'), 'a.b');
});

async function startServer(env) {
  const port = await freePort();
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ana-pubapp-'));
  const child = spawn(process.execPath, [path.join(__dirname, 'server.js')], { env: { ...process.env, PORT: String(port), BIND: '127.0.0.1', ANA_DATA_DIR: path.join(tmp, 'data'),
    EVOLVE_FILE: path.join(tmp, 'data', 'evolve.json'), ANA_SEED: '0', NOTIFY_AGENT: '0', TMUX_SOCKET: 'ana-none-pubapp', ANA_NAME: 'p2test-ana', ...env }, stdio: 'ignore' });
  for (let i = 0; i < 100; i++) { if ((await get(port, '/api/health')).status) break; await sleep(100); }
  if (child.exitCode !== null) throw new Error('the test server exited at start');
  return { port, stop: async () => { if (child.exitCode === null) { child.kill(); await new Promise((r) => child.once('exit', r)); } fs.rmSync(tmp, { recursive: true, force: true }); } };
}

test('server (8809) with an app port: H8 refuses public requests; probes, local calls and the Hub relay pass', async (t) => {
  const { port, stop } = await startServer({ ANA_APP_PORT: '3000' });
  t.after(stop);
  assert.equal((await get(port, '/api/health', { host: '10.42.3.17:8809' })).status, 200, 'kubelet probe');
  assert.equal((await get(port, '/api/health', { host: `127.0.0.1:${port}` })).status, 200, 'in the container');
  assert.equal((await get(port, '/api/state', { host: `localhost:${port}` })).status, 200, 'the agent\'s tools');
  assert.equal((await get(port, '/api/state', { host: 'p2test-ana.bommtori.kro.kr' })).status, 200, 'the Hub relay');
  assert.equal((await get(port, '/api/health', { host: '10.42.3.17' })).status, 200, 'the Hub by pod IP');
  for (const [h, x] of [['127.0.0.1', { 'x-ana-public-app': '1' }], ['p2test-ana.bommtori.kro.kr', { 'x-ana-public-app': '1' }], ['exam.bommtori.com', {}], ['EXAM.bommtori.com:443', {}]]) {
    for (const p of ['/', '/api/state', '/api/health', '/api/chat']) {
      const r = await get(port, p, { host: h, ...x });
      assert.equal(r.status, 403, `${h} ${p}`); assert.equal(r.body, 'forbidden\n');
    }
  }
});

test('server without an app port: no guard (plain ANAs and docker sandboxes are unchanged)', async (t) => {
  const { port, stop } = await startServer({ ANA_APP_PORT: '' });
  t.after(stop);
  assert.equal((await get(port, '/api/health', { host: 'exam.bommtori.com', 'x-ana-public-app': '1' })).status, 200);
});

// ---- the supervisor ----
const SUP = path.join(__dirname, 'sandbox', 'app-supervisor.sh');
test('supervisor: runs .ana/app.sh on 0.0.0.0:$ANA_APP_PORT, restarts it, backs off, stops with it', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ana-appsup-'));
  const port = await freePort();
  const ana = path.join(dir, '.ana'); fs.mkdirSync(ana);
  const sup = spawn('bash', [SUP, dir], { env: { ...process.env, ANA_APP_PORT: String(port), ANA_APP_BACKOFF_MIN: '1', ANA_APP_BACKOFF_MAX: '2', ANA_APP_LONG_RUN: '30' }, stdio: 'ignore' });
  t.after(() => { try { sup.kill('SIGKILL'); } catch {} try { execFileSync('pkill', ['-f', `appsup-mark-${port}`]); } catch {} fs.rmSync(dir, { recursive: true, force: true }); });
  const until = async (f, what, ms = 8000) => { const end = Date.now() + ms; for (;;) { const v = await f(); if (v) return v; if (Date.now() > end) throw new Error('timed out: ' + what); await sleep(100); } };
  const app = (v) => `# appsup-mark-${port}\nexec node -e "require('http').createServer((q,r)=>r.end('${v} '+process.env.PORT+' '+process.env.HOST)).listen(+process.env.PORT, process.env.HOST)" appsup-mark-${port}\n`;

  await sleep(1500);
  assert.equal((await get(port, '/')).status, 0, 'no app.sh: nothing runs');
  fs.writeFileSync(path.join(ana, 'app.sh'), app('v1'));
  await until(async () => (await get(port, '/')).body === `v1 ${port} 0.0.0.0`, 'v1 up with PORT and HOST');
  const pid = Number(fs.readFileSync(path.join(ana, 'app.pid'), 'utf8'));
  assert.ok(pid > 0);

  // the agent changes it and restarts it the documented way: kill the group
  fs.writeFileSync(path.join(ana, 'app.sh'), app('v2'));
  process.kill(-pid, 'SIGTERM');
  await until(async () => (await get(port, '/')).body.startsWith('v2 '), 'v2 after kill -- -pid');

  // an app that starts a child and does not exec: killing the group takes the child too
  fs.writeFileSync(path.join(ana, 'app.sh'), `# appsup-mark-${port}\nnode -e "require('http').createServer((q,r)=>r.end('v3')).listen(+process.env.PORT, process.env.HOST)" appsup-mark-${port} &\nwait\n`);
  process.kill(-Number(fs.readFileSync(path.join(ana, 'app.pid'), 'utf8')), 'SIGTERM');
  await until(async () => (await get(port, '/')).body === 'v3', 'v3');

  // it keeps dying: restarts with growing waits, capped
  fs.writeFileSync(path.join(ana, 'app.sh'), 'echo boom; exit 3\n');
  process.kill(-Number(fs.readFileSync(path.join(ana, 'app.pid'), 'utf8')), 'SIGTERM');
  await until(() => (fs.readFileSync(path.join(ana, 'app.log'), 'utf8').match(/exited \(code 3/g) || []).length >= 3, 'three crashes', 12000);
  const log = fs.readFileSync(path.join(ana, 'app.log'), 'utf8');
  const waits = [...log.matchAll(/exited \(code 3 after \d+s\); again in (\d+)s/g)].map((m) => +m[1]);
  assert.deepEqual(waits.slice(0, 3), [1, 2, 2], 'backoff 1 → 2 → 2 (min 1, max 2 here; 5 → 60 in a sandbox)');
  assert.match(log, /boom/);

  // removed: no more starts
  fs.rmSync(path.join(ana, 'app.sh'));
  await sleep(3000);
  const n = (fs.readFileSync(path.join(ana, 'app.log'), 'utf8').match(/starting/g) || []).length;
  await sleep(2500);
  assert.equal((fs.readFileSync(path.join(ana, 'app.log'), 'utf8').match(/starting/g) || []).length, n, 'no app.sh → not started again');

  // the pod stops: SIGTERM to the supervisor takes the app down with it
  fs.writeFileSync(path.join(ana, 'app.sh'), app('v4'));
  await until(async () => (await get(port, '/')).body.startsWith('v4 '), 'v4');
  sup.kill('SIGTERM');
  await new Promise((r) => sup.once('exit', r));
  await until(async () => (await get(port, '/')).status === 0, 'app gone with the supervisor');
  assert.ok(!fs.existsSync(path.join(ana, 'app.pid')));
});
