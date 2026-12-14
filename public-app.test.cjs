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

// ---- the guard from the image (0005): it must hold for ANA folders whose server.js has no guard ----
const PRELOAD = path.join(__dirname, 'sandbox', 'public-app-preload.js');
function startWith(dir, script, port, env = {}) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ana-preload-'));
  const child = spawn(process.execPath, ['--require', PRELOAD, script], { cwd: dir, env: { ...process.env, PORT: String(port), BIND: '127.0.0.1', ANA_DATA_DIR: path.join(tmp, 'data'),
    EVOLVE_FILE: path.join(tmp, 'data', 'evolve.json'), ANA_SEED: '0', NOTIFY_AGENT: '0', TMUX_SOCKET: 'ana-none-preload', ANA_NAME: 'p2test-ana',
    ANA_APP_PORT: '3000', ANA_GUARD_PORT: String(port), ANA_TEST: '', ...env }, stdio: 'ignore' });
  return { child, stop: async () => { if (child.exitCode === null) { child.kill(); await new Promise((r) => child.once('exit', r)); } fs.rmSync(tmp, { recursive: true, force: true }); } };
}
const waitUp = async (port) => { for (let i = 0; i < 100; i++) { if ((await get(port, '/api/health', { host: '127.0.0.1' })).status) return; await sleep(100); } throw new Error('server did not start'); };
function upgrade(port, headers) {
  return new Promise((resolve) => {
    const s = net.connect(port, '127.0.0.1'); let b = '';
    s.on('data', (d) => { b += d; if (b.includes('\r\n\r\n')) { s.destroy(); resolve(Number(b.split(' ')[1])); } });
    s.on('close', () => resolve(Number(b.split(' ')[1]) || 0));
    s.write(`GET /ws HTTP/1.1\r\n${Object.entries(headers).map(([k, v]) => `${k}: ${v}`).join('\r\n')}\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n`);
  });
}
// An ANA folder from before the guard: a server that answers everything, upgrades included.
const OLD_FAKE = `require('http').createServer((q, r) => r.end('old ' + q.url)).on('upgrade', (q, s) => s.end('HTTP/1.1 101 Switching Protocols\\r\\nConnection: Upgrade\\r\\nUpgrade: websocket\\r\\n\\r\\n')).listen(+process.env.PORT, '127.0.0.1');\n`;

test('image guard on a folder without one: requests, 100-continue and upgrades marked public or for the app domain get 403', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ana-oldfolder-'));
  fs.writeFileSync(path.join(dir, 'server.js'), OLD_FAKE);
  const port = await freePort();
  const s = startWith(dir, 'server.js', port);
  t.after(async () => { await s.stop(); fs.rmSync(dir, { recursive: true, force: true }); });
  await waitUp(port);
  for (const h of ['10.42.3.17:8809', '127.0.0.1', 'localhost', 'p2test-ana.bommtori.kro.kr']) assert.equal((await get(port, '/api/health', { host: h })).status, 200, h);
  for (const [h, x] of [['127.0.0.1', { 'x-ana-public-app': '1' }], ['p2app.bommtori.com', {}], ['p2test-ana.bommtori.kro.kr', { 'x-ana-public-app': '1' }]]) {
    const r = await get(port, '/', { host: h, ...x });
    assert.equal(r.status, 403, h); assert.equal(r.body, 'forbidden\n');
    assert.equal((await get(port, '/', { host: h, expect: '100-continue', ...x })).status, 403, `${h} 100-continue`);
    assert.equal(await upgrade(port, { host: h, ...x }), 403, `${h} upgrade`);
  }
  assert.equal(await upgrade(port, { host: 'p2test-ana.bommtori.kro.kr' }), 101, 'the Hub relay may still upgrade');
});

test('image guard leaves the app alone even if it reaches the app process (port ≠ 8809)', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ana-appproc-'));
  fs.writeFileSync(path.join(dir, 'app.js'), OLD_FAKE);
  const appPort = await freePort(), anaPort = await freePort();
  // as if leaked into the app: PORT is the app's, the guard port is the ANA server's
  const s = startWith(dir, 'app.js', appPort, { ANA_GUARD_PORT: String(anaPort) });
  t.after(async () => { await s.stop(); fs.rmSync(dir, { recursive: true, force: true }); });
  await waitUp(appPort);
  assert.equal((await get(appPort, '/x', { host: 'p2app.bommtori.com', 'x-ana-public-app': '1' })).status, 200);
  assert.equal(await upgrade(appPort, { host: 'p2app.bommtori.com', 'x-ana-public-app': '1' }), 101);
});

test('image guard on a real pre-guard ANA folder (8987085 server.js) — an app proxying to 8809 sees 403', async (t) => {
  let ok = true;
  try { execFileSync('git', ['-C', __dirname, 'cat-file', '-e', '8987085a15999e92bbafb102c420fa90e45671ba^{commit}'], { stdio: 'ignore' }); } catch { ok = false; }
  if (!ok) return t.skip('8987085 is not in this checkout');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ana-r1folder-'));
  execFileSync('bash', ['-c', `git -C "${__dirname}" archive 8987085a15999e92bbafb102c420fa90e45671ba | tar -x -C "${dir}"`]);
  assert.ok(!fs.existsSync(path.join(dir, 'public-app-guard.js')) && !/public-app-guard/.test(fs.readFileSync(path.join(dir, 'server.js'), 'utf8')), 'the old folder has no guard');
  fs.symlinkSync(path.join(__dirname, 'node_modules'), path.join(dir, 'node_modules'));
  const port = await freePort();
  const s = startWith(dir, 'server.js', port);
  // a "proxy app" that forwards everything to the ANA server, as a careless app could — the Hub marks the request
  const proxy = http.createServer((q, r) => { const u = http.request({ host: '127.0.0.1', port, path: q.url, method: q.method, headers: q.headers }, (x) => { r.writeHead(x.statusCode, x.headers); x.pipe(r); }); u.on('error', () => r.end()); q.pipe(u); });
  await new Promise((r) => proxy.listen(0, '127.0.0.1', r));
  t.after(async () => { proxy.close(); await s.stop(); fs.rmSync(dir, { recursive: true, force: true }); });
  await waitUp(port);
  assert.equal((await get(port, '/api/state', { host: '10.42.3.17:8809' })).status, 200, 'pod IP');
  assert.equal((await get(port, '/', { host: 'p2test-ana.bommtori.kro.kr' })).status, 200, 'Hub relay: the dashboard');
  const viaApp = await get(proxy.address().port, '/', { host: 'p2app.bommtori.com', 'x-ana-public-app': '1', 'x-forwarded-for': '203.0.113.9' });
  assert.equal(viaApp.status, 403); assert.equal(viaApp.body, 'forbidden\n');
  assert.equal((await get(proxy.address().port, '/api/state', { host: 'p2app.bommtori.com' })).status, 403, 'Host alone is enough');
  assert.equal((await get(port, '/api/state', { host: '127.0.0.1', 'x-ana-public-app': '1' })).status, 403);
});

test('entrypoint: the server command alone gets the image guard (no NODE_OPTIONS), and it will not start without it', () => {
  const ep = fs.readFileSync(path.join(__dirname, 'sandbox', 'entrypoint.sh'), 'utf8');
  assert.match(ep, /server_cmd=\(node --require "\$GUARD" server\.js\)/);
  assert.match(ep, /GUARD=\/usr\/local\/lib\/ana\/public-app-preload\.js/);
  assert.match(ep, /"\$\{server_cmd\[@\]\}" &/);
  assert.doesNotMatch(ep, /NODE_OPTIONS=/, "never set for everything the entrypoint starts");
  assert.match(ep, /missing — not starting the server/);
  const df = fs.readFileSync(path.join(__dirname, 'sandbox', 'Dockerfile'), 'utf8');
  assert.match(df, /COPY public-app-guard\.js sandbox\/public-app-preload\.js (\S+ )*\/usr\/local\/lib\/ana\//);
});
