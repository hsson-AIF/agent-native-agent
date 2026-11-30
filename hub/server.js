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
const BIND = env.HUB_BIND || '127.0.0.1';
const DATA = path.resolve(env.HUB_DATA_DIR || path.join(os.homedir(), '.ana-hub'));
const SANDBOX_DOMAIN = (env.HUB_SANDBOX_DOMAIN || 'localhost').toLowerCase();
const ANA_SOURCE = env.HUB_ANA_SOURCE || 'https://github.com/hsson-AIF/agent-native-agent.git';
const ANA_REF = env.HUB_ANA_REF || gitHead();
const TUNNEL = parseTunnel(env.HUB_TUNNEL || '');
const TUNNEL_KEY = env.HUB_TUNNEL_KEY || path.join(DATA, 'tunnel', 'id_ed25519');
const TUNNEL_KNOWN_HOSTS = env.HUB_TUNNEL_KNOWN_HOSTS || path.join(DATA, 'tunnel', 'known_hosts');
const TOKEN_TTL_MS = 24 * 3600e3;
const SBX_PORTS = [18800, 18999];
const NAME_RE = /^[a-z][a-z0-9-]{0,40}-ana$/;
const MACHINE_NAME_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,40}$/;

function gitHead() {
  try { return execFileSync('git', ['-C', ROOT, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim(); }
  catch { return 'feat/sandboxed-agent-runners'; }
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
S.machines ||= {}; S.tokens ||= {}; S.sandboxes ||= {}; S.audit ||= [];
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
  ];
  if (TUNNEL) {
    lines.push(`ANA_JOIN_TUNNEL=${shq(`${TUNNEL.user}@${TUNNEL.host}:${TUNNEL.port}`)}`);
    lines.push(`ANA_JOIN_TUNNEL_HUBPORT=${PORT}`);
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
  const m = S.machines[id];
  let ok = false;
  if (m && m.status !== 'removed' && Math.abs(now() - ts) < 120e3 && ts > (m.lastTs || 0)) {
    try { ok = crypto.verify(null, Buffer.from(`ana-connect:${id}:${ts}`), m.pubkey, Buffer.from(sig, 'base64url')); } catch {}
  }
  if (!ok) return socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
  m.lastTs = ts;
  const ws = wsServer.accept(req, socket, head);
  if (!ws) return;
  const old = conns.get(id);
  if (old) old.ws.close(4000);
  const conn = { id, ws, pending: new Map(), streams: new Map(), lastMsg: now() };
  conns.set(id, conn);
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
      Object.assign(m, { agent: { version: p.version, sha: p.agentSha }, hostname: p.hostname, os: p.os, arch: p.arch });
      if (p.facts) m.facts = p.facts;
      if (p.agentSha && agentSha() && p.agentSha !== agentSha()) {
        send(conn, { method: 'machine.update_agent', params: { sha: agentSha() } });
        save(); return;
      }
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
      fs.appendFileSync(logFile(m.id), String(p.line || '') + '\n');
      m.setup.last = String(p.line || '').slice(0, 300);
      m.setup.lines = (m.setup.lines || 0) + 1;
      changed(); return;
    }
    case 'machine.ensured': finishEnsure(m, p); save(); return;
    case 'machine.stats': m.stats = p; m.lastSeen = now(); changed(); return;
    case 'sandbox.status': onSandboxStatus(m, p.list || []); return;
    case 'stream.head': {
      const st = conn.streams.get(p.sid); if (!st || st.res.headersSent) return;
      const headers = {};
      for (const [k, v] of Object.entries(p.headers || {})) if (!HOP.has(k.toLowerCase())) headers[k] = v;
      st.res.writeHead(p.status || 502, headers);
      if (typeof st.res.flushHeaders === 'function') st.res.flushHeaders();
      return;
    }
    case 'stream.data': {
      const st = conn.streams.get(p.sid); if (!st) return;
      st.res.write(Buffer.from(p.b64 || '', 'base64'));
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
  send(conn, { method: 'machine.ensure', params: { run, script: '/machine/install.sh',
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
  const seen = new Map(list.map((x) => [x.name, x]));
  for (const s of Object.values(S.sandboxes)) {
    if (s.machine !== m.id) continue;
    const x = seen.get(s.name);
    s.state = x ? x.state : 'missing';
    s.health = x ? x.health : null;
    s.statusText = x ? x.status : null;
    if (!x && s.desired === 'running' && !s.busy && (m.status === 'ready' || m.status === 'cordoned')
      && now() - (lastApply.get(s.name) || 0) > 60e3) {
      lastApply.set(s.name, now());
      applySandbox(s).catch(() => {});
    }
  }
  m.unmanaged = list.filter((x) => !S.sandboxes[x.name]).map((x) => x.name);
  changed();
}
async function applySandbox(s) {
  s.busy = 'creating'; changed();
  try { await call(s.machine, 'sandbox.apply', { name: s.name, port: s.port }, 5 * 60e3); s.error = null; }
  catch (e) { s.error = e.message; throw e; }
  finally { s.busy = null; save(); }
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
  req.on('data', (c) => send(conn, { method: 'stream.data', params: { sid, b64: c.toString('base64') } }));
  req.on('end', () => send(conn, { method: 'stream.end', params: { sid } }));
  res.on('close', () => {
    if (conn.streams.get(sid) === st) { conn.streams.delete(sid); send(conn, { method: 'stream.close', params: { sid } }); }
    st.done = true;
  });
}

// ---- HTTP -----------------------------------------------------------------------
function text(res, code, body, type = 'text/plain; charset=utf-8') {
  res.writeHead(code, { 'content-type': type, 'cache-control': 'no-store' }); res.end(body);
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
  const b = raw ? JSON.parse(raw) : {};
  if (!b || typeof b !== 'object' || Array.isArray(b)) throw new Error('body must be a JSON object');
  return b;
}
function cookies(req) {
  const out = {};
  for (const part of String(req.headers.cookie || '').split(/;\s*/)) {
    const i = part.indexOf('='); if (i > 0) out[part.slice(0, i)] = decodeURIComponent(part.slice(i + 1));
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
    console.error('[hub]', req.method, req.url, e);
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
      res.writeHead(302, { location: '/', 'set-cookie': `ana_hub_sbx=${v}; HttpOnly; SameSite=Lax; Path=/; Max-Age=43200` });
      return res.end();
    }
    const sess = sbxSessions.get(cookies(req).ana_hub_sbx || '');
    if (!sess || sess.exp < now() || sess.name !== name) return text(res, 401, 'open this sandbox from the Hub page');
    return proxySandbox(req, res, s);
  }

  const u = new URL(req.url, 'http://x');
  const p = u.pathname;

  // ---- machine-facing (no browser session; token or machine key) ----
  if (req.method === 'GET' && p === '/machine/join.sh') {
    const token = u.searchParams.get('token') || '';
    const t = S.tokens[sha256(token)];
    if (!t || t.expires < now()) return text(res, 404, 'echo "join token is invalid or expired — make a new one on the Hub page" >&2; exit 1\n');
    const hubForMachine = TUNNEL ? `http://127.0.0.1:${PORT}` : (env.HUB_PUBLIC_URL || `http://${req.headers.host}`);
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
  const allowedHost = h.name === 'localhost' || h.name === '127.0.0.1' || (env.HUB_HOSTS || '').split(',').includes(h.name);
  if (!allowedHost) return text(res, 421, 'unknown host');
  if (p === '/login' && req.method === 'POST') {
    const raw = await readBody(req, 4096);
    const token = new URLSearchParams(raw).get('token') || '';
    if (!tokenEq(token, adminToken)) { res.writeHead(303, { location: '/?bad=1' }); return res.end(); }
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
    const token = rand(24);
    S.tokens[sha256(token)] = { name, labels: b.labels || {}, createdAt: now(), expires: now() + TOKEN_TTL_MS };
    audit('machine.join-token', { machine: name });
    save();
    return json(res, 200, { token, expires: now() + TOKEN_TTL_MS, tunnel: !!TUNNEL });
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
    for (const h of Object.keys(S.tokens)) if (h.startsWith(seg[2])) delete S.tokens[h];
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
  return `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>ANA Hub</title><style>body{font:15px system-ui,sans-serif;background:#f6f6f4;color:#1d1d1b;display:grid;place-items:center;min-height:100vh;margin:0}
form{background:#fff;border:1px solid #e2e2de;border-radius:12px;padding:28px;width:min(360px,90vw)}h1{font-size:18px;margin:0 0 6px}
p{color:#66665f;font-size:13px;margin:0 0 16px}input,button{width:100%;box-sizing:border-box;padding:10px;border-radius:8px;font:inherit}
input{border:1px solid #d4d4ce;margin-bottom:10px}button{border:0;background:#1d1d1b;color:#fff;cursor:pointer}.bad{color:#b42318}</style>
<form method="post" action="/login"><h1>ANA Hub</h1><p>Admin token: <code>${DATA}/admin-token</code></p>
${bad ? '<p class="bad">Wrong token.</p>' : ''}<input name="token" type="password" placeholder="admin token" autofocus required><button>Sign in</button></form>`;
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

server.listen(PORT, BIND, () => {
  console.log(`[hub] listening on http://${BIND}:${PORT} · data ${DATA} · ref ${ANA_REF}` +
    (TUNNEL ? ` · machines join through ssh ${TUNNEL.user}@${TUNNEL.host}:${TUNNEL.port}` : ''));
});
for (const sig of ['SIGTERM', 'SIGINT']) process.on(sig, () => {
  clearTimeout(saveTimer);
  try { fs.writeFileSync(STATE_FILE, JSON.stringify(S, null, 1), { mode: 0o600 }); } catch {}
  process.exit(0);
});
