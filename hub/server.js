'use strict';
// ANA Hub (P1 MVP) — registers machines, sets them up from here, places ANA sandboxes on them
// and proxies each sandbox's dashboard at <name>.<sandbox domain>. Dependency-free.
// Design: docs/design/sandboxed-agent-runners.ko.md §8.2, §10.
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const os = require('os');
const { execFileSync } = require('child_process');
const wsServer = require('./ws');

const ROOT = path.resolve(__dirname, '..');
const env = process.env;
const PORT = Number(env.HUB_PORT || 8790);
// Listen on a Unix socket (0600 in a 0700 dir) instead of TCP — other local users can then neither
// reach nor squat the Hub. Admins and tunnels connect to the socket.
const SOCKET = env.HUB_SOCKET || '';
const MACHINE_PORT = Number(env.HUB_MACHINE_PORT || PORT); // local port the tunnel opens on machines
const BIND = env.HUB_BIND || '127.0.0.1';
const DATA = path.resolve(env.HUB_DATA_DIR || path.join(os.homedir(), '.ana-hub'));
const SANDBOX_DOMAIN = (env.HUB_SANDBOX_DOMAIN || 'localhost').toLowerCase();
const ANA_SOURCE = env.HUB_ANA_SOURCE || 'https://github.com/hsson-AIF/agent-native-agent.git';
const ANA_REF = env.HUB_ANA_REF || gitHead();
if (!/^[0-9a-f]{40}$/.test(ANA_REF)) {
  // Machines build their sandbox image from this ref as root: pin a commit, never a branch.
  console.error(`[hub] HUB_ANA_REF must be a full commit sha (got ${JSON.stringify(ANA_REF)})`);
  process.exit(1);
}
const TUNNEL = parseTunnel(env.HUB_TUNNEL || '');
const TUNNEL_KEY = env.HUB_TUNNEL_KEY || path.join(DATA, 'tunnel', 'id_ed25519');
const TUNNEL_KNOWN_HOSTS = env.HUB_TUNNEL_KNOWN_HOSTS || path.join(DATA, 'tunnel', 'known_hosts');
const TOKEN_TTL_MS = 3600e3; // the join script carries the tunnel key: keep tokens short-lived
const SBX_PORTS = [18800, 18999];
const NAME_RE = /^[a-z][a-z0-9-]{0,40}-ana$/;
const MACHINE_NAME_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,40}$/;

function gitHead() {
  try { return execFileSync('git', ['-C', ROOT, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim(); }
  catch { return ''; }
}
function parseTunnel(s) {
  const m = /^([a-zA-Z0-9._-]+)@([a-zA-Z0-9.-]+)(?::(\d+))?$/.exec(s.trim());
  return m ? { user: m[1], host: m[2], port: Number(m[3] || 22) } : null;
}
const sha256 = (s) => crypto.createHash('sha256').update(s).digest('hex');
const rand = (n = 24) => crypto.randomBytes(n).toString('base64url');
const now = () => Date.now();

// ---- state (one JSON file) ------------------------------------------------------
fs.mkdirSync(path.join(DATA, 'logs'), { recursive: true, mode: 0o700 });
const STATE_FILE = path.join(DATA, 'state.json');
const S = (() => {
  try { return JSON.parse(fs.readFileSync(STATE_FILE, 'utf8')); } catch { return {}; }
})();
const dict = (o) => Object.assign(Object.create(null), o || {}); // no __proto__ tricks via ids
S.machines = dict(S.machines); S.tokens = dict(S.tokens); S.sandboxes = dict(S.sandboxes); S.audit ||= [];
for (const m of Object.values(S.machines)) m.online = false;
for (const s of Object.values(S.sandboxes)) s.busy = null;
let saveTimer = null;
function save() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    const tmp = STATE_FILE + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(S, null, 1), { mode: 0o600 });
    fs.renameSync(tmp, STATE_FILE);
  }, 100);
  changed();
}
function audit(action, detail) {
  S.audit.push({ at: new Date().toISOString(), action, ...detail });
  if (S.audit.length > 500) S.audit.splice(0, S.audit.length - 500);
}

// Admin token: generated once, kept in the data dir (0600). Never logged after the first start.
const ADMIN_FILE = path.join(DATA, 'admin-token');
let adminToken;
try { adminToken = fs.readFileSync(ADMIN_FILE, 'utf8').trim(); }
catch {
  adminToken = rand(24);
  fs.writeFileSync(ADMIN_FILE, adminToken + '\n', { mode: 0o600 });
  console.log(`[hub] admin token written to ${ADMIN_FILE}`);
}
// Hub identity key: machines pin its public half at join time and refuse a Hub that cannot sign
// their per-connection nonce (so a squatted port or a fake Hub cannot drive a root agent).
const HUB_KEY_FILE = path.join(DATA, 'hub-key.pem');
let hubKey;
try { hubKey = crypto.createPrivateKey(fs.readFileSync(HUB_KEY_FILE)); }
catch {
  hubKey = crypto.generateKeyPairSync('ed25519').privateKey;
  fs.writeFileSync(HUB_KEY_FILE, hubKey.export({ type: 'pkcs8', format: 'pem' }), { mode: 0o600 });
}
const HUB_PUB = crypto.createPublicKey(hubKey).export({ type: 'spki', format: 'pem' });
const fileSha = (f) => crypto.createHash('sha256').update(fs.readFileSync(f)).digest('hex');
const adminSessions = new Map(); // cookie value -> expiry
const sbxTickets = new Map();    // one-time ticket -> {name, exp}
const sbxSessions = new Map();   // cookie value -> {name, exp}

// ---- SSE to the Hub page --------------------------------------------------------
const sseClients = new Set();
let changeTimer = null;
function changed() {
  if (changeTimer) return;
  changeTimer = setTimeout(() => {
    changeTimer = null;
    const data = `event: state\ndata: ${JSON.stringify(publicState())}\n\n`;
    for (const res of sseClients) res.write(data);
  }, 150);
}
function publicState() {
  const machines = Object.values(S.machines).map((m) => {
    const { pubkey, lastTs, ...rest } = m;
    return { ...rest, sandboxCount: Object.values(S.sandboxes).filter((s) => s.machine === m.id).length };
  });
  const tokens = Object.entries(S.tokens).filter(([, t]) => t.expires > now())
    .map(([h, t]) => ({ id: h.slice(0, 8), name: t.name, expires: t.expires }));
  return {
    machines, tokens, sandboxes: Object.values(S.sandboxes), audit: S.audit.slice(-60).reverse(),
    config: { ref: ANA_REF, source: ANA_SOURCE, tunnel: TUNNEL ? `${TUNNEL.user}@${TUNNEL.host}:${TUNNEL.port}` : null,
      sandboxDomain: SANDBOX_DOMAIN, agentSha: agentSha() },
  };
}

// ---- machine scripts served to machines ----------------------------------------
const MACHINE_DIR = path.join(ROOT, 'machine');
function agentSource() { return fs.readFileSync(path.join(MACHINE_DIR, 'agent.js')); }
function agentSha() { try { return sha256(agentSource()).slice(0, 16); } catch { return null; } }
const shq = (s) => `'${String(s).replace(/'/g, `'\\''`)}'`;
function joinScript(token, t, hubUrlForMachine) {
  const body = fs.readFileSync(path.join(MACHINE_DIR, 'join.sh'), 'utf8').replace(/^#![^\n]*\n/, '');
  const lines = [
    '#!/usr/bin/env bash',
    '# --- filled in by the Hub for one machine; contains a one-time join token ---',
    `ANA_JOIN_HUB=${shq(hubUrlForMachine)}`,
    `ANA_JOIN_TOKEN=${shq(token)}`,
    `ANA_JOIN_NAME=${shq(t.name)}`,
    `ANA_JOIN_HUB_KEY=${shq(HUB_PUB)}`,
    `ANA_JOIN_AGENT_SHA256=${fileSha(path.join(MACHINE_DIR, 'agent.js'))}`,
  ];
  if (TUNNEL) {
    lines.push(`ANA_JOIN_TUNNEL=${shq(`${TUNNEL.user}@${TUNNEL.host}:${TUNNEL.port}`)}`);
    lines.push(`ANA_JOIN_TUNNEL_HUBPORT=${MACHINE_PORT}`);
    lines.push(`ANA_JOIN_TUNNEL_JS=${shq(fs.readFileSync(path.join(MACHINE_DIR, 'tunnel.js'), 'utf8'))}`);
    lines.push(`ANA_JOIN_TUNNEL_KEY=${shq(fs.readFileSync(TUNNEL_KEY, 'utf8'))}`);
    let kh = '';
    try { kh = fs.readFileSync(TUNNEL_KNOWN_HOSTS, 'utf8'); } catch {}
    lines.push(`ANA_JOIN_TUNNEL_KNOWN_HOSTS=${shq(kh)}`);
  }
  return lines.join('\n') + '\n' + body;
}

// ---- machine connections (wss /connect) ---------------------------------------
const conns = new Map(); // machine id -> conn
let rpcSeq = 0;
function send(conn, msg) { if (conn && conn.ws.open) conn.ws.send(JSON.stringify(msg)); }
function call(mid, method, params, timeoutMs = 15 * 60e3) {
  const conn = conns.get(mid);
  if (!conn) return Promise.reject(new Error('machine is offline'));
  const id = ++rpcSeq;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { conn.pending.delete(id); reject(new Error(`${method} timed out`)); }, timeoutMs);
    conn.pending.set(id, { resolve, reject, timer });
    send(conn, { id, method, params });
  });
}

function onUpgrade(req, socket, head) {
  const u = new URL(req.url, 'http://x');
  if (u.pathname !== '/connect') return socket.end('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n');
  const id = u.searchParams.get('id') || '';
  const ts = Number(u.searchParams.get('ts'));
  const sig = u.searchParams.get('sig') || '';
  const nonce = u.searchParams.get('nonce') || '';
  const m = S.machines[id];
  let ok = false;
  if (m && m.status !== 'removed' && /^[A-Za-z0-9_-]{16,64}$/.test(nonce) && Math.abs(now() - ts) < 120e3 && ts > (m.lastTs || 0)) {
    try { ok = crypto.verify(null, Buffer.from(`ana-connect:${id}:${ts}:${nonce}`), m.pubkey, Buffer.from(sig, 'base64url')); } catch {}
  }
  if (!ok) return socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
  m.lastTs = ts;
  const ws = wsServer.accept(req, socket, head);
  if (!ws) return;
  const old = conns.get(id);
  if (old) old.ws.close(4000);
  const conn = { id, ws, pending: new Map(), streams: new Map(), lastMsg: now() };
  conns.set(id, conn);
  ws.send(JSON.stringify({ method: 'hub.hello', params: { sig: crypto.sign(null, Buffer.from(`ana-hub:${id}:${nonce}`), hubKey).toString('base64url') } }));
  m.online = true; m.lastSeen = now();
  save();
  ws.on('message', (txt) => {
    conn.lastMsg = now();
    let msg; try { msg = JSON.parse(txt); } catch { return; }
    try { onAgentMessage(conn, m, msg); } catch (e) { console.error('[hub] agent message', e); }
  });
  ws.on('close', () => {
    if (conns.get(id) !== conn) return;
    conns.delete(id);
    for (const p of conn.pending.values()) { clearTimeout(p.timer); p.reject(new Error('machine disconnected')); }
    for (const st of conn.streams.values()) endStream(st, 502);
    m.online = false; m.lastSeen = now();
    save();
  });
}

function onAgentMessage(conn, m, msg) {
  if (msg.id && !msg.method) {
    const p = conn.pending.get(msg.id);
    if (!p) return;
    conn.pending.delete(msg.id); clearTimeout(p.timer);
    return msg.error ? p.reject(new Error(msg.error.message || 'error')) : p.resolve(msg.result);
  }
  const p = msg.params || {};
  switch (msg.method) {
    case 'hello': {
      Object.assign(m, { agent: { version: str(p.version, 20), sha: str(p.agentSha, 16) }, hostname: str(p.hostname, 80), os: str(p.os, 80), arch: str(p.arch, 16) });
      if (p.facts) m.facts = cleanFacts(p.facts);
      if (p.agentSha && p.agentSha !== agentSha()) {
        m.agentUpdates = (m.agentUpdates || 0) + 1;
        if (m.agentUpdates <= 2) {
          send(conn, { method: 'machine.update_agent', params: { sha256: fileSha(path.join(MACHINE_DIR, 'agent.js')) } });
          save(); return;
        }
        m.warning = 'agent update failed — check the agent log on the machine (journalctl -u ana-machine)';
      } else { m.agentUpdates = 0; if (m.warning && m.warning.startsWith('agent update')) m.warning = null; }
      // An ensure that was running when the link dropped: take its result, or mark it interrupted.
      if (m.status === 'provisioning' && m.setup && m.setup.ok == null) {
        const e = p.ensure;
        if (e && e.run === m.setup.run && e.state === 'running') { /* still going — logs keep coming */ }
        else if (e && e.run === m.setup.run && e.state === 'done') finishEnsure(m, e);
        else finishEnsure(m, { run: m.setup.run, ok: false, code: -1, error: 'interrupted (agent restarted)' });
      }
      if (m.status === 'joining') startEnsure(m, {});
      save(); return;
    }
    case 'machine.log': {
      if (!m.setup || p.run !== m.setup.run) return;
      const line = String(p.line || '').slice(0, 4096);
      m.setup.bytes = (m.setup.bytes || 0) + line.length + 1;
      if (m.setup.bytes <= LOG_CAP) fs.appendFileSync(logFile(m.id), line + '\n');
      else if (!m.setup.capped) { m.setup.capped = true; fs.appendFileSync(logFile(m.id), '# log truncated (over 5 MB)\n'); }
      m.setup.last = line.slice(0, 300);
      m.setup.lines = (m.setup.lines || 0) + 1;
      changed(); return;
    }
    case 'machine.ensured': finishEnsure(m, p); save(); return;
    case 'machine.stats': m.stats = cleanStats(p); m.lastSeen = now(); changed(); return;
    case 'sandbox.status': onSandboxStatus(m, Array.isArray(p.list) ? p.list.slice(0, 500) : []); return;
    case 'stream.head': {
      const st = conn.streams.get(p.sid); if (!st || st.res.headersSent) return;
      const headers = {};
      for (const [k, v] of Object.entries(p.headers || {})) {
        const lk = k.toLowerCase();
        if (HOP.has(lk)) continue;
        if (lk === 'set-cookie') { const keep = [].concat(v).filter((c) => !/^\s*ana_hub/i.test(String(c))); if (keep.length) headers[k] = keep; continue; }
        headers[k] = v;
      }
      clearTimeout(st.headTimer);
      st.res.writeHead(p.status || 502, headers);
      if (typeof st.res.flushHeaders === 'function') st.res.flushHeaders();
      return;
    }
    case 'stream.data': {
      const st = conn.streams.get(p.sid); if (!st) return;
      // Backpressure: a browser that stops reading must not make the Hub buffer without limit.
      if (!st.res.write(Buffer.from(p.b64 || '', 'base64')) && !st.paused) {
        st.paused = true;
        send(conn, { method: 'stream.pause', params: { sid: p.sid } });
        st.res.once('drain', () => { st.paused = false; send(conn, { method: 'stream.resume', params: { sid: p.sid } }); });
      }
      if (st.res.writableLength > 16 << 20) { conn.streams.delete(p.sid); send(conn, { method: 'stream.close', params: { sid: p.sid } }); st.res.destroy(); }
      return;
    }
    case 'stream.end': case 'stream.error': {
      const st = conn.streams.get(p.sid); if (!st) return;
      conn.streams.delete(p.sid);
      endStream(st, 502, p.message);
      return;
    }
    default: return;
  }
}

function logFile(id) { return path.join(DATA, 'logs', `${id.replace(/[^a-z0-9-]/gi, '')}.log`); }
function startEnsure(m, opts) {
  const conn = conns.get(m.id);
  if (!conn) throw new Error('machine is offline');
  if (m.status === 'provisioning' && m.setup && m.setup.ok == null) throw new Error('setup is already running');
  const run = rand(6);
  const dryRun = !!opts.dryRun;
  m.prevStatus = m.status;
  m.status = 'provisioning';
  m.setup = { run, startedAt: now(), ok: null, dryRun, ref: ANA_REF, lines: 0, last: '' };
  m.opts = { runtime: opts.runtime || (m.opts && m.opts.runtime) || 'auto', allowDockerRestart: !!opts.allowDockerRestart };
  fs.writeFileSync(logFile(m.id), `# setup ${run} · ref ${ANA_REF} · ${new Date().toISOString()}${dryRun ? ' · dry run' : ''}\n`);
  send(conn, { method: 'machine.ensure', params: { run, sha256: fileSha(path.join(MACHINE_DIR, 'install.sh')),
    args: { runtime: m.opts.runtime, source: ANA_SOURCE, ref: ANA_REF, allowDockerRestart: m.opts.allowDockerRestart, dryRun } } });
  audit('machine.ensure', { machine: m.name, run, dryRun });
  save();
}
function finishEnsure(m, p) {
  if (!m.setup || p.run !== m.setup.run || m.setup.ok != null) return;
  Object.assign(m.setup, { ok: !!p.ok, code: p.code, endedAt: now(), error: p.error || null });
  if (p.facts) m.facts = p.facts;
  if (m.setup.dryRun) m.status = m.prevStatus === 'provisioning' ? 'joining' : (m.prevStatus || 'joining');
  else m.status = p.ok ? (m.cordoned ? 'cordoned' : 'ready') : 'failed';
  fs.appendFileSync(logFile(m.id), `# ${p.ok ? 'ok' : 'failed'} (exit ${p.code})${p.error ? ' — ' + p.error : ''}\n`);
  audit('machine.ensured', { machine: m.name, ok: !!p.ok, code: p.code });
}

const lastApply = new Map();
function onSandboxStatus(m, list) {
  const seen = new Map(list.filter((x) => x && typeof x === 'object').map((x) => [String(x.name), x]));
  for (const s of Object.values(S.sandboxes)) {
    if (s.machine !== m.id) continue;
    const x = seen.get(s.name);
    s.state = x ? str(x.state, 20) : 'missing';
    s.health = x ? str(x.health, 20) : null;
    s.statusText = x ? str(x.status, 80) : null;
    if (!x && s.desired === 'running' && !s.busy && (m.status === 'ready' || m.status === 'cordoned')
      && now() - (lastApply.get(s.name) || 0) > 60e3) {
      lastApply.set(s.name, now());
      applySandbox(s).catch(() => {});
    }
  }
  m.unmanaged = list.map((x) => String(x && x.name)).filter((n) => NAME_RE.test(n) && !S.sandboxes[n]).slice(0, 50);
  changed();
}
async function applySandbox(s) {
  s.busy = 'creating'; changed();
  try { await call(s.machine, 'sandbox.apply', { name: s.name, port: s.port }, 5 * 60e3); s.error = null; }
  catch (e) { s.error = e.message; throw e; }
  finally { s.busy = null; save(); }
}

function str(v, n) { return v == null ? null : String(v).slice(0, n); }
const LOG_CAP = 5 << 20;
function cleanFacts(f) {
  const num = (x) => (Number.isFinite(Number(x)) ? Number(x) : null);
  const disk = f && f.disk ? { totalGiB: num(f.disk.totalGiB), freeGiB: num(f.disk.freeGiB) } : null;
  return { cpus: num(f.cpus), memGiB: num(f.memGiB), disk, docker: str(f.docker, 40), runtime: str(f.runtime, 20),
    runtimes: Array.isArray(f.runtimes) ? f.runtimes.slice(0, 10).map((x) => str(x, 40)) : [], imageRev: str(f.imageRev, 40), hostGuard: !!f.hostGuard };
}
function cleanStats(p) {
  const num = (x) => (Number.isFinite(Number(x)) ? Number(x) : null);
  return { at: num(p.at), load: Array.isArray(p.load) ? p.load.slice(0, 3).map(num) : [], cpus: num(p.cpus),
    memTotalGiB: num(p.memTotalGiB), memAvailGiB: num(p.memAvailGiB),
    disk: p.disk ? { totalGiB: num(p.disk.totalGiB), freeGiB: num(p.disk.freeGiB) } : null };
}

// ---- sandbox proxy --------------------------------------------------------------
const HOP = new Set(['connection', 'keep-alive', 'proxy-connection', 'transfer-encoding', 'te', 'trailer', 'upgrade',
  'proxy-authorization', 'proxy-authenticate']);
function endStream(st, status, message) {
  if (st.done) return;
  st.done = true;
  if (!st.res.headersSent) {
    st.res.writeHead(status, { 'content-type': 'text/plain; charset=utf-8' });
    st.res.end(message || 'sandbox is not reachable');
  } else st.res.end();
}
function proxySandbox(req, res, s) {
  const conn = conns.get(s.machine);
  if (!conn) return text(res, 502, `machine for ${s.name} is offline`);
  const sid = rand(9);
  const st = { res, done: false };
  conn.streams.set(sid, st);
  const headers = {};
  for (const [k, v] of Object.entries(req.headers)) {
    const lk = k.toLowerCase();
    if (HOP.has(lk) || lk === 'x-ana-user' || lk.startsWith('x-forwarded-')) continue;
    if (lk === 'cookie') {
      const kept = String(v).split(/;\s*/).filter((c) => c && !c.startsWith('ana_hub_sbx=')).join('; ');
      if (kept) headers.cookie = kept;
      continue;
    }
    headers[lk] = v;
  }
  send(conn, { method: 'stream.open', params: { sid, name: s.name, method: req.method, path: req.url, headers } });
  st.headTimer = setTimeout(() => { if (conn.streams.get(sid) === st) { conn.streams.delete(sid); send(conn, { method: 'stream.close', params: { sid } }); endStream(st, 504, 'sandbox did not answer'); } }, 60e3);
  req.on('data', (c) => {
    send(conn, { method: 'stream.data', params: { sid, b64: c.toString('base64') } });
    if (conn.ws.bufferedAmount > 8 << 20) { req.pause(); const t = setInterval(() => { if (!conn.ws.open || conn.ws.bufferedAmount < 1 << 20) { clearInterval(t); req.resume(); } }, 50); }
  });
  req.on('end', () => send(conn, { method: 'stream.end', params: { sid } }));
  res.on('close', () => {
    clearTimeout(st.headTimer);
    if (conn.streams.get(sid) === st) { conn.streams.delete(sid); send(conn, { method: 'stream.close', params: { sid } }); }
    st.done = true;
  });
}

// ---- HTTP -----------------------------------------------------------------------
const HUB_HEADERS = { 'cross-origin-opener-policy': 'same-origin', 'x-frame-options': 'DENY',
  'x-content-type-options': 'nosniff', 'referrer-policy': 'no-referrer', 'content-security-policy': "frame-ancestors 'none'" };
function text(res, code, body, type = 'text/plain; charset=utf-8') {
  res.writeHead(code, { 'content-type': type, 'cache-control': 'no-store', ...HUB_HEADERS }); res.end(body);
}
function json(res, code, obj) { text(res, code, JSON.stringify(obj), 'application/json; charset=utf-8'); }
function readBody(req, cap = 1e6) {
  return new Promise((resolve, reject) => {
    let n = 0; const chunks = [];
    req.on('data', (c) => { n += c.length; if (n > cap) { reject(new Error('too large')); req.destroy(); } else chunks.push(c); });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}
async function jsonBody(req) {
  const raw = await readBody(req);
  let b;
  try { b = raw ? JSON.parse(raw) : {}; } catch { b = null; }
  if (!b || typeof b !== 'object' || Array.isArray(b)) throw Object.assign(new Error('body must be a JSON object'), { status: 400 });
  return b;
}
function cookies(req) {
  const out = {};
  for (const part of String(req.headers.cookie || '').split(/;\s*/)) {
    const i = part.indexOf('=');
    if (i > 0) { try { out[part.slice(0, i)] = decodeURIComponent(part.slice(i + 1)); } catch { /* ignore malformed */ } }
  }
  return out;
}
function sameOrigin(req) {
  const ct = String(req.headers['content-type'] || '').toLowerCase();
  if (!ct.startsWith('application/json')) return false;
  const origin = req.headers.origin;
  if (origin) { try { if (new URL(origin).host !== req.headers.host) return false; } catch { return false; } }
  const sfs = req.headers['sec-fetch-site'];
  return !sfs || sfs === 'same-origin' || sfs === 'none';
}
function isAdmin(req) {
  const c = cookies(req).ana_hub;
  const exp = c && adminSessions.get(c);
  return !!exp && exp > now();
}
function tokenEq(a, b) {
  const x = Buffer.from(sha256(String(a))), y = Buffer.from(sha256(String(b)));
  return crypto.timingSafeEqual(x, y);
}
function hostParts(req) {
  const host = String(req.headers.host || '').toLowerCase();
  const m = /^([^:]+)(?::(\d+))?$/.exec(host);
  return m ? { name: m[1], port: m[2] || '' } : { name: '', port: '' };
}

const PAGE = path.join(__dirname, 'page.html');
const server = http.createServer(async (req, res) => {
  try { await handle(req, res); }
  catch (e) {
    console.error('[hub]', req.method, String(req.url).split('?')[0], e);
    if (!res.headersSent) json(res, e.status || 500, { error: e.message });
    else res.end();
  }
});
server.on('upgrade', onUpgrade);

async function handle(req, res) {
  const h = hostParts(req);
  // Sandbox dashboards: <name>.<sandbox domain>
  if (h.name.endsWith('.' + SANDBOX_DOMAIN)) {
    const name = h.name.slice(0, -(SANDBOX_DOMAIN.length + 1));
    const s = NAME_RE.test(name) && S.sandboxes[name];
    if (!s) return text(res, 404, 'no such sandbox');
    const u = new URL(req.url, 'http://x');
    if (u.pathname === '/__hub/auth') {
      const t = sbxTickets.get(u.searchParams.get('t') || '');
      sbxTickets.delete(u.searchParams.get('t') || '');
      if (!t || t.exp < now() || t.name !== name) return text(res, 403, 'link expired — open the sandbox from the Hub page again');
      const v = rand(24);
      sbxSessions.set(v, { name, exp: now() + 12 * 3600e3 });
      // 200 + same-site navigation (not a 302) so a SameSite=Strict cookie is sent on the next request.
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'referrer-policy': 'no-referrer',
        'set-cookie': `ana_hub_sbx=${v}; HttpOnly; SameSite=Strict; Path=/; Max-Age=43200` });
      return res.end('<!doctype html><meta charset="utf-8"><title>Opening…</title><script>location.replace("/")</script><a href="/">Open</a>');
    }
    const sess = sbxSessions.get(cookies(req).ana_hub_sbx || '');
    if (!sess || sess.exp < now() || sess.name !== name) return text(res, 401, 'open this sandbox from the Hub page');
    if (u.pathname === '/__hub/info' && req.method === 'GET') {
      // The dashboard asks this to show "‹ Hub · <name>" in its top bar. Opened directly (not through the Hub)
      // the path goes to the ANA server, which answers 404, and the dashboard shows nothing.
      const port = h.port ? ':' + h.port : '';
      const hub = env.HUB_PAGE_URL || `http://${SANDBOX_DOMAIN}${port}/`;
      const m = S.machines[s.machine];
      return json(res, 200, { hub, sandbox: s.name, machine: m ? m.name : null });
    }
    return proxySandbox(req, res, s);
  }

  const u = new URL(req.url, 'http://x');
  const p = u.pathname;

  // ---- machine-facing (no browser session; token or machine key) ----
  if (req.method === 'GET' && p === '/machine/join.sh') {
    const token = u.searchParams.get('token') || '';
    const t = S.tokens[sha256(token)];
    if (!t || t.expires < now()) return text(res, 404, 'echo "join token is invalid or expired — make a new one on the Hub page" >&2; exit 1\n');
    // One download per token: the script can carry the tunnel key.
    if (t.fetched) return text(res, 410, 'echo "this join command was already used — make a new one on the Hub page" >&2; exit 1\n');
    t.fetched = now();
    audit('machine.join-script', { machine: t.name });
    save();
    const hubForMachine = TUNNEL ? `http://127.0.0.1:${MACHINE_PORT}` : env.HUB_PUBLIC_URL;
    return text(res, 200, joinScript(token, t, hubForMachine), 'text/x-shellscript; charset=utf-8');
  }
  if (req.method === 'GET' && p === '/machine/install.sh') return text(res, 200, fs.readFileSync(path.join(MACHINE_DIR, 'install.sh')), 'text/x-shellscript; charset=utf-8');
  if (req.method === 'GET' && p === '/machine/agent.js') return text(res, 200, agentSource(), 'text/javascript; charset=utf-8');
  if (req.method === 'POST' && p === '/machine/register') {
    const b = await jsonBody(req);
    const key = sha256(String(b.token || ''));
    const t = S.tokens[key];
    if (!t || t.expires < now()) return json(res, 403, { error: 'join token is invalid or expired' });
    let pub;
    try { pub = crypto.createPublicKey(String(b.pubkey || '')); } catch { return json(res, 400, { error: 'bad public key' }); }
    if (pub.asymmetricKeyType !== 'ed25519') return json(res, 400, { error: 'machine key must be ed25519' });
    delete S.tokens[key];
    const id = 'm-' + crypto.randomBytes(4).toString('hex');
    S.machines[id] = { id, name: t.name, labels: t.labels || {}, status: 'joining', online: false, createdAt: now(),
      pubkey: pub.export({ type: 'spki', format: 'pem' }), hostname: String(b.hostname || '').slice(0, 80) };
    audit('machine.joined', { machine: t.name, id, hostname: b.hostname });
    save();
    return json(res, 200, { id });
  }

  // ---- Hub page ----
  const allowedHost = h.name === 'localhost' || h.name === '127.0.0.1' || h.name === '[::1]' || (env.HUB_HOSTS || '').split(',').includes(h.name);
  if (!allowedHost) return text(res, 421, 'unknown host');
  if (p === '/ana-logo.png' && req.method === 'GET') {
    // The ANA logo, shared with the dashboard; public so the sign-in page can show it.
    try { res.writeHead(200, { 'content-type': 'image/png', 'cache-control': 'public, max-age=86400' }); return res.end(fs.readFileSync(path.join(ROOT, 'ana-logo.png'))); }
    catch { return text(res, 404, 'not found'); }
  }
  if (p === '/login' && req.method === 'POST') {
    const raw = await readBody(req, 4096);
    const token = new URLSearchParams(raw).get('token') || '';
    if (!tokenEq(token, adminToken)) { await new Promise((r) => setTimeout(r, 800)); res.writeHead(303, { location: '/?bad=1' }); return res.end(); }
    const v = rand(24);
    adminSessions.set(v, now() + 12 * 3600e3);
    res.writeHead(303, { location: '/', 'set-cookie': `ana_hub=${v}; HttpOnly; SameSite=Strict; Path=/; Max-Age=43200` });
    return res.end();
  }
  if (p === '/' && req.method === 'GET') {
    if (!isAdmin(req)) return text(res, 200, loginPage(u.searchParams.has('bad')), 'text/html; charset=utf-8');
    return text(res, 200, fs.readFileSync(PAGE), 'text/html; charset=utf-8');
  }
  if (p === '/api/health') return json(res, 200, { ok: true });
  if (!p.startsWith('/api/')) return text(res, 404, 'not found');
  if (!isAdmin(req)) return json(res, 401, { error: 'login required' });
  if (req.method !== 'GET' && !sameOrigin(req)) return json(res, 403, { error: 'forbidden (origin/content-type)' });
  return api(req, res, p);
}

async function api(req, res, p) {
  const seg = p.split('/').filter(Boolean); // ['api', ...]
  if (req.method === 'POST' && p === '/api/logout') {
    adminSessions.delete(cookies(req).ana_hub);
    return json(res, 200, { ok: true });
  }
  if (req.method === 'GET' && p === '/api/state') return json(res, 200, publicState());
  if (req.method === 'GET' && p === '/api/stream') {
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store', connection: 'keep-alive' });
    res.write(`event: state\ndata: ${JSON.stringify(publicState())}\n\n`);
    sseClients.add(res);
    const ka = setInterval(() => res.write(': ka\n\n'), 25e3);
    req.on('close', () => { clearInterval(ka); sseClients.delete(res); });
    return;
  }

  // machines
  if (req.method === 'POST' && p === '/api/machines/join-token') {
    const b = await jsonBody(req);
    const name = String(b.name || '').trim();
    if (!MACHINE_NAME_RE.test(name)) return json(res, 400, { error: 'name: letters, digits, . _ - (max 41)' });
    if (Object.values(S.machines).some((m) => m.name === name && m.status !== 'removed')) return json(res, 409, { error: 'a machine with this name exists' });
    if (TUNNEL && !fs.existsSync(TUNNEL_KEY)) return json(res, 500, { error: `tunnel key missing at ${TUNNEL_KEY}` });
    if (!TUNNEL && !env.HUB_PUBLIC_URL) return json(res, 500, { error: 'set HUB_TUNNEL or HUB_PUBLIC_URL so machines can reach the Hub' });
    const token = rand(24);
    S.tokens[sha256(token)] = { name, labels: b.labels || {}, createdAt: now(), expires: now() + TOKEN_TTL_MS };
    audit('machine.join-token', { machine: name });
    save();
    return json(res, 200, { token, id: sha256(token).slice(0, 8), expires: now() + TOKEN_TTL_MS, tunnel: !!TUNNEL });
  }
  if (seg[1] === 'machines' && seg[2]) {
    const m = S.machines[seg[2]];
    if (!m) return json(res, 404, { error: 'no such machine' });
    if (req.method === 'GET' && seg[3] === 'setup-log') {
      let body = '';
      try {
        const fd = fs.openSync(logFile(m.id), 'r');
        const size = fs.fstatSync(fd).size;
        const start = Math.max(0, size - 256 * 1024);
        const buf = Buffer.alloc(size - start);
        fs.readSync(fd, buf, 0, buf.length, start); fs.closeSync(fd);
        body = buf.toString('utf8');
      } catch {}
      return text(res, 200, body);
    }
    if (req.method === 'POST' && seg[3] === 'act') {
      const b = await jsonBody(req);
      switch (b.action) {
        case 'ensure': startEnsure(m, b.options || {}); break;
        case 'cordon': m.cordoned = true; if (m.status === 'ready') m.status = 'cordoned'; audit('machine.cordon', { machine: m.name }); break;
        case 'uncordon': m.cordoned = false; if (m.status === 'cordoned') m.status = 'ready'; audit('machine.uncordon', { machine: m.name }); break;
        case 'remove': {
          const has = Object.values(S.sandboxes).filter((s) => s.machine === m.id);
          if (has.length && !b.force) return json(res, 409, { error: `delete its ${has.length} sandbox(es) first` });
          if (conns.has(m.id)) { try { await call(m.id, 'machine.remove', { purge: !!b.purge }, 60e3); } catch (e) { if (!b.force) throw e; } }
          for (const s of has) delete S.sandboxes[s.name];
          m.status = 'removed';
          audit('machine.remove', { machine: m.name, purge: !!b.purge });
          break;
        }
        default: return json(res, 400, { error: 'unknown action' });
      }
      save();
      return json(res, 200, { ok: true });
    }
    if (req.method === 'DELETE' && !seg[3]) {
      if (m.status !== 'removed' && m.online) return json(res, 409, { error: 'remove the machine first' });
      delete S.machines[m.id];
      audit('machine.forget', { machine: m.name });
      save();
      return json(res, 200, { ok: true });
    }
  }
  if (req.method === 'DELETE' && seg[1] === 'join-tokens' && seg[2]) {
    // The page shows the first 8 hex chars of the token hash; take exactly that so a short prefix can't sweep several.
    if (!/^[0-9a-f]{8}$/.test(seg[2])) return json(res, 400, { error: 'bad token id' });
    const hits = Object.keys(S.tokens).filter((h) => h.startsWith(seg[2]));
    if (!hits.length) return json(res, 404, { error: 'no such join command (already used, revoked or expired)' });
    for (const h of hits) { audit('machine.join-token-revoked', { machine: S.tokens[h].name }); delete S.tokens[h]; }
    save();
    return json(res, 200, { ok: true });
  }

  // sandboxes
  if (req.method === 'POST' && p === '/api/sandboxes') {
    const b = await jsonBody(req);
    let name = String(b.name || '').trim().toLowerCase();
    if (name && !name.endsWith('-ana')) name += '-ana';
    if (!NAME_RE.test(name)) return json(res, 400, { error: 'name: lower-case letters, digits and -, ending in -ana' });
    if (S.sandboxes[name]) return json(res, 409, { error: 'a sandbox with this name exists' });
    const ok = (m) => m.status === 'ready' && m.online && !m.cordoned;
    let m = b.machine ? S.machines[b.machine] : null;
    if (b.machine && (!m || !ok(m))) return json(res, 409, { error: 'that machine is not ready' });
    if (!m) {
      const cands = Object.values(S.machines).filter(ok);
      if (!cands.length) return json(res, 409, { error: 'no ready machine' });
      const count = (x) => Object.values(S.sandboxes).filter((s) => s.machine === x.id).length;
      m = cands.sort((a, c) => count(a) - count(c))[0];
    }
    const used = new Set(Object.values(S.sandboxes).filter((s) => s.machine === m.id).map((s) => s.port));
    let port = SBX_PORTS[0];
    while (used.has(port) && port <= SBX_PORTS[1]) port++;
    if (port > SBX_PORTS[1]) return json(res, 409, { error: 'no free port on that machine' });
    const s = S.sandboxes[name] = { name, machine: m.id, port, desired: 'running', state: 'pending', createdAt: now(), owner: 'admin' };
    audit('sandbox.create', { sandbox: name, machine: m.name });
    save();
    lastApply.set(name, now());
    applySandbox(s).catch(() => {});
    return json(res, 200, { ok: true, sandbox: s });
  }
  if (seg[1] === 'sandboxes' && seg[2]) {
    const s = S.sandboxes[seg[2]];
    if (!s) return json(res, 404, { error: 'no such sandbox' });
    if (req.method === 'GET' && seg[3] === 'open') {
      const t = rand(18);
      sbxTickets.set(t, { name: s.name, exp: now() + 60e3 });
      const port = hostParts(req).port;
      audit('sandbox.open', { sandbox: s.name });
      save();
      return json(res, 200, { url: `http://${s.name}.${SANDBOX_DOMAIN}${port ? ':' + port : ''}/__hub/auth?t=${t}` });
    }
    if (req.method === 'POST' && seg[3] === 'act') {
      const b = await jsonBody(req);
      const action = String(b.action || '');
      if (!['start', 'stop', 'restart', 'delete'].includes(action)) return json(res, 400, { error: 'unknown action' });
      s.busy = action; changed();
      try {
        await call(s.machine, 'sandbox.act', { name: s.name, action, purge: !!b.purge }, 120e3);
      } finally { s.busy = null; }
      if (action === 'delete') delete S.sandboxes[s.name];
      else { s.desired = action === 'stop' ? 'stopped' : 'running'; s.error = null; }
      audit('sandbox.' + action, { sandbox: s.name, purge: action === 'delete' ? !!b.purge : undefined });
      save();
      return json(res, 200, { ok: true });
    }
    if (req.method === 'GET' && seg[3] === 'logs') {
      const r = await call(s.machine, 'sandbox.logs', { name: s.name, tail: 300 }, 30e3);
      return text(res, 200, r && r.text ? r.text : '');
    }
  }
  return json(res, 404, { error: 'not found' });
}

function loginPage(bad) {
  // Same tokens as the dashboard and the Hub page (zinc greys, navy accent, Pretendard).
  return `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="theme-color" content="#F4F4F5" media="(prefers-color-scheme: light)"><meta name="theme-color" content="#18181B" media="(prefers-color-scheme: dark)">
<title>ANA Hub</title><link rel="icon" type="image/png" href="/ana-logo.png">
<link rel="stylesheet" href="https://cdn.jsdelivr.net/gh/orioncactus/pretendard@v1.3.9/dist/web/variable/pretendardvariable-dynamic-subset.min.css">
<style>
:root{--bg:#F4F4F5;--surface:#FFFFFF;--surface-2:#FAFAFA;--text:#18181B;--text-sub:#52525B;--text-weak:#71717A;--line:#E4E4E7;--acc:#1E3A8A;--acc-strong:#172E6E;
--danger:#E0342B;--danger-bg:#FDECEC;--sh:0 1px 2px rgba(24,24,27,.05),0 4px 16px rgba(24,24,27,.06);color-scheme:light}
@media (prefers-color-scheme:dark){:root{--bg:#18181B;--surface:#1F1F23;--surface-2:#27272A;--text:#FAFAFA;--text-sub:#D4D4D8;--text-weak:#A1A1AA;--line:#3F3F46;
--acc:#7D99EE;--acc-strong:#B4C5F6;--danger:#FF9B93;--danger-bg:#4A1A18;--sh:0 1px 3px rgba(0,0,0,.4);color-scheme:dark}}
*{box-sizing:border-box;margin:0}
body{background:var(--bg);color:var(--text);font:14px/1.5 "Pretendard Variable",Pretendard,-apple-system,BlinkMacSystemFont,system-ui,"Segoe UI","Apple SD Gothic Neo",sans-serif;
letter-spacing:-.01em;-webkit-font-smoothing:antialiased;display:grid;place-items:center;min-height:100vh;padding:16px}
form{background:var(--surface);border-radius:20px;box-shadow:var(--sh);padding:28px 24px 24px;width:min(380px,100%)}
.brand{display:flex;align-items:center;gap:9px;margin-bottom:18px}.brand img{width:34px;height:34px;border-radius:9px}
.brand b{font-size:19px;letter-spacing:-.03em}.brand span{font-size:16px;font-weight:700;color:var(--text-sub);padding-left:9px;border-left:1px solid var(--line)}
label{display:block;font-size:12.5px;font-weight:700;color:var(--text-weak);margin-bottom:7px}
input{width:100%;height:48px;border:1.5px solid var(--line);border-radius:8px;padding:0 14px;font:inherit;font-size:15px;color:var(--text);background:var(--surface-2);outline:none}
input:focus{border-color:var(--acc);background:var(--surface)}
button{width:100%;height:48px;margin-top:12px;border:0;border-radius:8px;background:var(--acc);color:#fff;font:inherit;font-size:15px;font-weight:700;cursor:pointer}
button:hover{background:var(--acc-strong)}
.hint{margin-top:14px;font-size:12.5px;color:var(--text-weak);overflow-wrap:anywhere}.hint code{font-family:ui-monospace,Menlo,monospace;font-size:12px;color:var(--text-sub)}
.bad{margin-bottom:12px;padding:9px 12px;border-radius:8px;background:var(--danger-bg);color:var(--danger);font-size:13px;font-weight:700}
</style>
<form method="post" action="/login"><div class="brand"><img src="/ana-logo.png" alt="ANA logo"><b>ANA</b><span>Hub</span></div>
${bad ? '<p class="bad">Wrong token.</p>' : ''}<label for="t">Admin token</label><input id="t" name="token" type="password" placeholder="admin token" autofocus required><button>Sign in</button>
<p class="hint">On the Hub server: <code>${DATA}/admin-token</code></p></form>`;
}

// keepalive + dead-link detection for machine sockets; sweep expired tickets/sessions
setInterval(() => {
  for (const c of conns.values()) {
    if (now() - c.lastMsg > 90e3) c.ws.close(4001); else c.ws.ping();
  }
  for (const [k, v] of sbxTickets) if (v.exp < now()) sbxTickets.delete(k);
  for (const [k, v] of sbxSessions) if (v.exp < now()) sbxSessions.delete(k);
  for (const [k, v] of adminSessions) if (v < now()) adminSessions.delete(k);
  let dirty = false;
  for (const [k, t] of Object.entries(S.tokens)) if (t.expires < now()) { delete S.tokens[k]; dirty = true; }
  if (dirty) save();
}, 25e3).unref();

function listening() {
  console.log(`[hub] listening on ${SOCKET ? 'unix:' + SOCKET : `http://${BIND}:${PORT}`} · data ${DATA} · ref ${ANA_REF}` +
    (TUNNEL ? ` · machines join through ssh ${TUNNEL.user}@${TUNNEL.host}:${TUNNEL.port}` : ''));
}
if (SOCKET) {
  if (Buffer.byteLength(SOCKET) > 100) { console.error(`[hub] HUB_SOCKET path is too long for a Unix socket: ${SOCKET}`); process.exit(1); }
  try { fs.unlinkSync(SOCKET); } catch {}
  const old = process.umask(0o177);
  server.listen(SOCKET, () => { process.umask(old); fs.chmodSync(SOCKET, 0o600); listening(); });
} else server.listen(PORT, BIND, listening);
for (const sig of ['SIGTERM', 'SIGINT']) process.on(sig, () => {
  clearTimeout(saveTimer);
  try { fs.writeFileSync(STATE_FILE, JSON.stringify(S, null, 1), { mode: 0o600 }); } catch {}
  process.exit(0);
});
