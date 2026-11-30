'use strict';
// ANA Machine agent — runs as root on a sandbox machine (ana-machine.service).
// Opens one outbound WebSocket to the Hub, runs the setup script the Hub sends, places and
// controls ANA sandbox containers, and carries sandbox dashboard traffic. It only does the
// fixed methods below; there is no "run any command" RPC. Needs Node 22+ (global WebSocket).
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const crypto = require('crypto');
const { spawn, execFile } = require('child_process');

const VERSION = '0.1.0';
const CONF_DIR = process.env.ANA_MACHINE_CONF || '/etc/ana-machine';
const PREFIX = process.env.ANA_MACHINE_PREFIX || '/opt/ana-machine';
const conf = JSON.parse(fs.readFileSync(path.join(CONF_DIR, 'agent.json'), 'utf8'));
const key = crypto.createPrivateKey(fs.readFileSync(path.join(CONF_DIR, 'machine.key')));
const HUB = conf.hub.replace(/\/+$/, '');
// The Hub's identity key, pinned at join time. Nothing the link carries is acted on until the Hub
// has signed this connection's nonce with it.
const HUB_KEY = crypto.createPublicKey(conf.hubKey);
const sha256 = (b) => crypto.createHash('sha256').update(b).digest('hex');
const AGENT_SHA = crypto.createHash('sha256').update(fs.readFileSync(__filename)).digest('hex').slice(0, 16);
const NAME_RE = /^[a-z][a-z0-9-]{0,40}-ana$/;
const LOG_DIR = process.env.ANA_MACHINE_LOGS || '/var/log/ana-machine';

const log = (...a) => console.log('[agent]', ...a);
function sh(cmd, args, opts = {}) {
  return new Promise((resolve) => {
    execFile(cmd, args, { timeout: opts.timeout || 120e3, maxBuffer: 8 << 20 }, (err, stdout, stderr) =>
      resolve({ code: err ? (typeof err.code === 'number' ? err.code : 1) : 0, out: String(stdout), err: String(stderr) }));
  });
}

let ws = null;
let backoff = 2000;
let ensure = null; // {run, state: 'running'|'done', ok, code}
const outbox = []; // log lines/results kept while the link is down (bounded)

function send(msg) {
  const s = JSON.stringify(msg);
  if (ws && ws.readyState === 1) { ws.send(s); return true; }
  return false;
}
function sendOrKeep(msg) {
  if (send(msg)) return;
  outbox.push(msg);
  if (outbox.length > 5000) outbox.splice(0, outbox.length - 5000);
}

function connect() {
  const ts = Date.now();
  const nonce = crypto.randomBytes(18).toString('base64url');
  const sig = crypto.sign(null, Buffer.from(`ana-connect:${conf.id}:${ts}:${nonce}`), key).toString('base64url');
  const url = `${HUB.replace(/^http/, 'ws')}/connect?id=${encodeURIComponent(conf.id)}&ts=${ts}&nonce=${nonce}&sig=${sig}`;
  let sock;
  try { sock = new WebSocket(url); } catch (e) { log('connect failed', e.message); return retry(); }
  ws = sock;
  let verified = false;
  const proofTimer = setTimeout(() => { if (!verified) { log('the Hub did not prove its identity — closing'); sock.close(); } }, 15e3);
  sock.onopen = () => log('connected to', HUB, '— waiting for the Hub to prove its identity');
  const greet = async () => {
    backoff = 2000;
    send({ method: 'hello', params: { version: VERSION, agentSha: AGENT_SHA, hostname: os.hostname(),
      os: osName(), arch: process.arch, facts: await facts(), ensure } });
    while (outbox.length && sock.readyState === 1) sock.send(JSON.stringify(outbox.shift()));
    reportSandboxes();
  };
  sock.onmessage = (ev) => {
    let msg; try { msg = JSON.parse(typeof ev.data === 'string' ? ev.data : Buffer.from(ev.data).toString()); } catch { return; }
    if (!verified) {
      let ok = false;
      try { ok = msg.method === 'hub.hello' && crypto.verify(null, Buffer.from(`ana-hub:${conf.id}:${nonce}`), HUB_KEY, Buffer.from(String(msg.params.sig), 'base64url')); } catch {}
      if (!ok) { log('the Hub failed the identity check — closing'); sock.close(); return; }
      verified = true; clearTimeout(proofTimer);
      log('Hub identity verified');
      greet().catch((e) => log('hello failed', e.message));
      return;
    }
    handle(msg).catch((e) => log('handler error', e));
  };
  sock.onclose = () => {
    clearTimeout(proofTimer);
    if (ws === sock) { ws = null; closeAllStreams(); retry(); }
  };
  sock.onerror = () => {};
}
function retry() {
  setTimeout(connect, backoff);
  backoff = Math.min(backoff * 2, 30000);
}

async function handle(msg) {
  const p = msg.params || {};
  const reply = (result) => msg.id && send({ id: msg.id, result });
  const fail = (e) => msg.id && send({ id: msg.id, error: { message: String(e && e.message || e) } });
  try {
    switch (msg.method) {
      case 'machine.ensure': return runEnsure(p);
      case 'machine.update_agent': return updateAgent(p);
      case 'machine.remove': reply({ ok: true }); return removeSelf(!!p.purge);
      case 'sandbox.apply': return reply(await sandboxApply(p));
      case 'sandbox.act': return reply(await sandboxAct(p));
      case 'sandbox.logs': return reply(await sandboxLogs(p));
      case 'stream.open': return streamOpen(p);
      case 'stream.data': { const st = streams.get(p.sid); if (st) st.req.write(Buffer.from(p.b64 || '', 'base64')); return; }
      case 'stream.end': { const st = streams.get(p.sid); if (st) st.req.end(); return; }
      case 'stream.close': { const st = streams.get(p.sid); if (st) { streams.delete(p.sid); st.req.destroy(); } return; }
      case 'stream.pause': { const st = streams.get(p.sid); if (st && st.res) st.res.pause(); return; }
      case 'stream.resume': { const st = streams.get(p.sid); if (st && st.res) st.res.resume(); return; }
      default: if (msg.id) fail(new Error(`unknown method ${msg.method}`));
    }
  } catch (e) { fail(e); }
}

// ---- setup (machine.ensure) --------------------------------------------------------
async function runEnsure(p) {
  if (ensure && ensure.state === 'running') return;
  const run = String(p.run || '').replace(/[^A-Za-z0-9_-]/g, '');
  ensure = { run, state: 'running' };
  const emit = (line) => sendOrKeep({ method: 'machine.log', params: { run, line } });
  let code = 1, error = null;
  try {
    const script = path.join(PREFIX, 'install.sh');
    const r = await fetch(HUB + '/machine/install.sh');
    if (!r.ok) throw new Error(`could not download the setup script (${r.status})`);
    const body = Buffer.from(await r.arrayBuffer());
    if (!/^[0-9a-f]{64}$/.test(String(p.sha256)) || sha256(body) !== p.sha256) throw new Error('setup script checksum mismatch — not running it');
    fs.writeFileSync(script, body, { mode: 0o700 });
    const a = p.args || {};
    const args = [script, '--runtime', String(a.runtime || 'auto'), '--source', String(a.source || ''), '--ref', String(a.ref || ''), '--hub', HUB];
    if (a.allowDockerRestart) args.push('--allow-docker-restart');
    if (a.dryRun) args.push('--dry-run');
    emit(`$ install.sh ${args.slice(1).join(' ')}`);
    fs.mkdirSync(LOG_DIR, { recursive: true });
    const file = fs.createWriteStream(path.join(LOG_DIR, `setup-${run}.log`));
    code = await new Promise((resolve) => {
      const child = spawn('bash', args, { stdio: ['ignore', 'pipe', 'pipe'],
        env: { PATH: '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin', HOME: '/root', LANG: 'C.UTF-8', DEBIAN_FRONTEND: 'noninteractive' } });
      for (const s of [child.stdout, child.stderr]) {
        let buf = '';
        s.on('data', (d) => {
          file.write(d);
          buf += d.toString();
          let i;
          while ((i = buf.indexOf('\n')) >= 0) { emit(buf.slice(0, i)); buf = buf.slice(i + 1); }
        });
        s.on('end', () => { if (buf) emit(buf); });
      }
      child.on('error', (e) => { error = e.message; resolve(127); });
      child.on('close', (c) => resolve(c == null ? 1 : c));
    });
    file.end();
  } catch (e) { error = e.message; emit(`setup error: ${e.message}`); }
  ensure = { run, state: 'done', ok: code === 0, code, error };
  sendOrKeep({ method: 'machine.ensured', params: { run, ok: code === 0, code, error, facts: await facts() } });
}

async function updateAgent(p) {
  if (ensure && ensure.state === 'running') return;
  const r = await fetch(HUB + '/machine/agent.js');
  if (!r.ok) return log('agent update download failed', r.status);
  const body = Buffer.from(await r.arrayBuffer());
  if (!/^[0-9a-f]{64}$/.test(String(p.sha256)) || sha256(body) !== p.sha256) return log('agent update checksum mismatch — keeping the current agent');
  const sha = p.sha256.slice(0, 16);
  fs.writeFileSync(__filename + '.new', body, { mode: 0o644 });
  fs.renameSync(__filename + '.new', __filename);
  log('agent updated to', sha, '— restarting');
  process.exit(0); // systemd restarts us
}

function removeSelf(purge) {
  const script = [
    'set +e',
    purge ? 'ids=$(docker ps -aq --filter label=ana.sandbox=1); [ -n "$ids" ] && docker rm -f $ids' : ':',
    'systemctl disable ana-machine.service 2>/dev/null',
    'systemctl disable --now ana-machine-tunnel.service 2>/dev/null',
    'rm -f /etc/systemd/system/ana-machine.service /etc/systemd/system/ana-machine-tunnel.service',
    `rm -rf ${PREFIX}/agent ${PREFIX}/node ${CONF_DIR}/agent.json ${CONF_DIR}/machine.key ${CONF_DIR}/tunnel.key ${CONF_DIR}/tunnel.env ${CONF_DIR}/tunnel_known_hosts`,
    'systemctl daemon-reload',
    'systemctl stop ana-machine.service',
  ].join('\n');
  setTimeout(() => {
    spawn('systemd-run', ['--unit', `ana-machine-remove-${Date.now()}`, '--collect', 'bash', '-c', script], { stdio: 'ignore', detached: true }).unref();
  }, 500);
}

// ---- sandboxes --------------------------------------------------------------------
let sandboxes = new Map(); // name -> {state, health, status, port}
async function listSandboxes() {
  const r = await sh('docker', ['ps', '-a', '--filter', 'label=ana.sandbox=1', '--format',
    '{{.Label "ana.sandbox.name"}}\t{{.State}}\t{{.Status}}\t{{.Ports}}']);
  const m = new Map();
  if (r.code !== 0) return m;
  for (const line of r.out.split('\n')) {
    const [name, state, status, ports] = line.split('\t');
    if (!name || !NAME_RE.test(name)) continue;
    const pm = /127\.0\.0\.1:(\d+)->8809\/tcp/.exec(ports || '');
    const health = /\(healthy\)/.test(status) ? 'healthy' : /\(unhealthy\)/.test(status) ? 'unhealthy' : /health: starting/.test(status) ? 'starting' : null;
    m.set(name, { name, state, status, health, port: pm ? Number(pm[1]) : null });
  }
  return m;
}
async function reportSandboxes() {
  sandboxes = await listSandboxes();
  send({ method: 'sandbox.status', params: { list: [...sandboxes.values()] } });
}
function checkName(name) { if (!NAME_RE.test(String(name || ''))) throw new Error('bad sandbox name'); return name; }
async function sandboxApply(p) {
  const name = checkName(p.name);
  const port = Number(p.port);
  if (!Number.isInteger(port) || port < 1024 || port > 65535) throw new Error('bad port');
  const exists = (await sh('docker', ['container', 'inspect', `sbx-${name}`])).code === 0;
  const r = exists ? await sh('docker', ['start', `sbx-${name}`])
    : await sh(path.join(PREFIX, 'src', 'sandbox', 'run.sh'), [name, String(port)], { timeout: 300e3 });
  await reportSandboxes();
  if (r.code !== 0) throw new Error((r.err || r.out).trim().split('\n').slice(-3).join(' ') || `exit ${r.code}`);
  return { ok: true };
}
async function sandboxAct(p) {
  const name = checkName(p.name);
  const c = `sbx-${name}`;
  let r;
  if (['start', 'stop', 'restart'].includes(p.action)) r = await sh('docker', [p.action, c]);
  else if (p.action === 'delete') {
    r = await sh('docker', ['rm', '-f', c]);
    if (r.code === 0 && p.purge) r = await sh('docker', ['volume', 'rm', `sbx-${name}-ana`, `sbx-${name}-home`]);
  } else throw new Error('unknown action');
  await reportSandboxes();
  if (r.code !== 0) throw new Error((r.err || r.out).trim() || `exit ${r.code}`);
  return { ok: true };
}
async function sandboxLogs(p) {
  const name = checkName(p.name);
  const r = await sh('docker', ['logs', '--tail', String(Math.min(Number(p.tail) || 200, 2000)), `sbx-${name}`]);
  return { text: (r.out + r.err).slice(-200000) };
}

// ---- dashboard streams (Hub ↔ sandbox HTTP) -----------------------------------------
const streams = new Map();
function streamOpen(p) {
  try { streamOpenInner(p); }
  catch (e) { streams.delete(String(p.sid || '')); send({ method: 'stream.error', params: { sid: String(p.sid || ''), message: e.message } }); }
}
function streamOpenInner(p) {
  const sid = String(p.sid || '');
  const fail = (message) => send({ method: 'stream.error', params: { sid, message } });
  const sb = sandboxes.get(p.name);
  if (!sb || !sb.port || sb.state !== 'running') return fail(`${p.name} is not running`);
  const req = http.request({ host: '127.0.0.1', port: sb.port, method: p.method, path: p.path, headers: p.headers || {} });
  streams.set(sid, { req });
  req.on('response', (res) => {
    const st = streams.get(sid); if (st) st.res = res;
    send({ method: 'stream.head', params: { sid, status: res.statusCode, headers: res.headers } });
    res.on('data', (d) => {
      send({ method: 'stream.data', params: { sid, b64: d.toString('base64') } });
      if (ws && ws.bufferedAmount > 8 << 20) {
        res.pause();
        const t = setInterval(() => { if (!ws || ws.bufferedAmount < 1 << 20) { clearInterval(t); res.resume(); } }, 50);
      }
    });
    res.on('end', () => { streams.delete(sid); send({ method: 'stream.end', params: { sid } }); });
    res.on('error', () => { streams.delete(sid); fail('response error'); });
  });
  req.on('error', (e) => { if (streams.delete(sid)) fail(e.message); });
}
function closeAllStreams() { for (const st of streams.values()) st.req.destroy(); streams.clear(); }

// ---- facts and stats --------------------------------------------------------------
function osName() {
  try { return /PRETTY_NAME="?([^"\n]+)/.exec(fs.readFileSync('/etc/os-release', 'utf8'))[1]; } catch { return os.type(); }
}
function machineEnv() {
  const out = {};
  try {
    for (const l of fs.readFileSync(path.join(CONF_DIR, 'machine.env'), 'utf8').split('\n')) {
      const m = /^([A-Z_]+)=(.*)$/.exec(l); if (m) out[m[1]] = m[2];
    }
  } catch {}
  return out;
}
async function diskFree(dir) {
  const r = await sh('df', ['-Pk', dir]);
  const f = r.out.trim().split('\n')[1];
  if (!f) return null;
  const c = f.split(/\s+/);
  return { totalGiB: +(c[1] / 1048576).toFixed(1), freeGiB: +(c[3] / 1048576).toFixed(1) };
}
async function facts() {
  const d = await sh('docker', ['version', '--format', '{{.Server.Version}}']);
  const rt = await sh('docker', ['info', '--format', '{{range $k, $v := .Runtimes}}{{$k}} {{end}}']);
  const e = machineEnv();
  return {
    cpus: os.cpus().length, memGiB: +(os.totalmem() / 2 ** 30).toFixed(1),
    disk: await diskFree(fs.existsSync('/var/lib/docker') ? '/var/lib/docker' : '/'),
    docker: d.code === 0 ? d.out.trim() : null,
    runtimes: rt.code === 0 ? rt.out.trim().split(/\s+/).filter(Boolean) : [],
    runtime: e.ANA_RUNTIME || null, imageRev: e.ANA_IMAGE_REV || null,
    hostGuard: e.ANA_HOST_NETGUARD === '1',
  };
}
async function stats() {
  let avail = os.freemem();
  try {
    const m = /^MemAvailable:\s+(\d+)/m.exec(fs.readFileSync('/proc/meminfo', 'utf8'));
    if (m) avail = Number(m[1]) * 1024;
  } catch {}
  return { at: Date.now(), load: os.loadavg().map((x) => +x.toFixed(2)), cpus: os.cpus().length,
    memTotalGiB: +(os.totalmem() / 2 ** 30).toFixed(1), memAvailGiB: +(avail / 2 ** 30).toFixed(1),
    disk: await diskFree(fs.existsSync('/var/lib/docker') ? '/var/lib/docker' : '/') };
}

setInterval(() => { if (ws && ws.readyState === 1) reportSandboxes().catch((e) => log('status', e.message)); }, 10e3);
setInterval(() => {
  if (ws && ws.readyState === 1) stats().then((s) => send({ method: 'machine.stats', params: s })).catch((e) => log('stats', e.message));
}, 30e3);
process.on('unhandledRejection', (e) => log('unhandled', e && e.message || e));
for (const sig of ['SIGTERM', 'SIGINT']) process.on(sig, () => process.exit(0));
log(`ana machine agent ${VERSION} (${AGENT_SHA}) · machine ${conf.id} · hub ${HUB}`);
connect();
