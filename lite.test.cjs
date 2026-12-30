// 간소화판(Agent-Native Agent): Pro 기능이 빠졌는지, 남은 받은함·진화가 그대로 동작하는지
const test = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const fs = require('node:fs'); const os = require('node:os'); const path = require('node:path'); const net = require('node:net');

async function startServer(env, prepare) {
  const port = await new Promise((r) => { const s = net.createServer().listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => r(p)); }); });
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ana-lite-'));
  if (prepare) { fs.mkdirSync(path.join(tmp, 'data'), { recursive: true }); prepare(path.join(tmp, 'data')); }
  const child = spawn(process.execPath, [path.join(__dirname, 'server.js')], { env: { ...process.env, PORT: String(port), BIND: '127.0.0.1', ANA_DATA_DIR: path.join(tmp, 'data'),
    EVOLVE_FILE: path.join(tmp, 'data', 'evolve.json'), ANA_SEED: '0', NOTIFY_AGENT: '0', TMUX_SOCKET: 'ana-none-lite', ...env }, stdio: 'ignore' });
  const api = `http://127.0.0.1:${port}`;
  for (let i = 0; i < 100; i++) { try { if ((await fetch(api + '/api/state')).ok) break; } catch {} await new Promise((r) => setTimeout(r, 100)); }
  if (child.exitCode !== null) throw new Error('the test server exited at start — check that the code loads');
  return { api, stop: async () => { if (child.exitCode === null && child.signalCode === null) { child.kill(); await new Promise((r) => child.once('exit', r)); } fs.rmSync(tmp, { recursive: true, force: true }); } };   // 이미 죽은 서버를 기다리며 멈추지 않게
}

test('Pro-only routes are not here (knowledge, ontology, admin inbox, workspaces, requirements, health, files)', async (t) => {
  const { api, stop } = await startServer({});
  t.after(stop);
  for (const p of ['/api/kg', '/api/ontology', '/api/analysis', '/api/admin/inbox', '/api/workspaces', '/api/requirements', '/api/trust', '/api/tests', '/api/files/list']) {
    const r = await fetch(api + p);
    assert.equal(r.status, 404, `${p} is Pro-only`);
  }
  const me = await (await fetch(api + '/api/me')).json();
  assert.ok(!('role' in me), 'no roles: one person decides everything');
});

test('0.11 data names: state.json moves to work-graph.json (copy kept); old index cache removed', async (t) => {
  let dir0;
  const { api, stop } = await startServer({}, (dir) => {
    dir0 = dir;
    fs.writeFileSync(path.join(dir, 'state.json'), JSON.stringify({ version: 3, items: [{ id: 'a1', title: 'Old task', done: false }], events: [], notes: [], links: [] }));
    fs.writeFileSync(path.join(dir, 'graph.sqlite'), 'old cache');
  });
  t.after(stop);
  const s = await (await fetch(api + '/api/state')).json();
  assert.ok(s.items.some((x) => x.id === 'a1' && x.title === 'Old task'), 'the work graph came along');
  assert.ok(fs.existsSync(path.join(dir0, 'work-graph.json')) && !fs.existsSync(path.join(dir0, 'state.json')), 'state.json moved');
  assert.ok(fs.existsSync(path.join(dir0, 'state.json.pre-0.11')), 'copy kept');
  assert.ok(!fs.existsSync(path.join(dir0, 'graph.sqlite')), 'old index cache removed');
});

test('Evolve proposals carry a horizon, the reason and outside sources (http(s) links only); one list, no scopes', async (t) => {
  const { api, stop } = await startServer({});
  t.after(stop);
  const post = (p, b) => fetch(api + p, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(b) });
  assert.equal((await post('/api/evolve', { proposals: [{ title: 'x', horizon: 'moonshot' }] })).status, 400, 'horizon is tidy|improve|reimagine');
  const r = await (await post('/api/evolve', { proposals: [{ horizon: 'reimagine', type: 'add', title: 'A client room per client',
    desc: 'Group each client\'s notes, tasks and calls', because: '14 of 20 tasks mention Acme; the same call → quote → follow-up flow repeats',
    sources: [{ title: 'Account-based workspaces', url: 'https://example.com/case', note: 'one space per account' }, { url: 'javascript:alert(1)' }, 'https://example.org/b'] }] })).json();
  const pr = ((await (await fetch(api + '/api/evolve')).json()).proposals || []).find((x) => x.id === r.ids[0]);
  assert.equal(pr.horizon, 'reimagine'); assert.match(pr.because, /14 of 20/); assert.ok(!('scope' in pr), 'no system/workspace scope');
  assert.deepEqual(pr.sources.map((x) => x.url), ['https://example.com/case', 'https://example.org/b'], 'only http(s) links are kept');
  assert.equal((await post('/api/evolve-act', { id: pr.id, action: 'escalate' })).status, 400, 'nothing to escalate to');
  assert.equal((await (await post('/api/evolve-act', { id: pr.id, action: 'do' })).json()).status, 'doing', 'anyone can start it');
});

test('Inbox items speak plainly: why / ask / effect / ifNot are kept on requests and data changes', async (t) => {
  const { api, stop } = await startServer({});
  t.after(stop);
  const post = (p, b) => fetch(api + p, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(b) });
  const plain = { why: 'Acme is waiting for the revised quote', ask: 'Approve sending it today', effect: 'Acme gets the quote; the follow-up call can be booked', ifNot: 'Acme keeps waiting' };
  await post('/api/requests', { requests: [{ kind: 'approval', title: 'Send the quote to Acme', ...plain }] });
  const rq = (await (await fetch(api + '/api/requests')).json()).requests.find((x) => x.title === 'Send the quote to Acme');
  for (const k of Object.keys(plain)) assert.equal(rq[k], plain[k], `request.${k}`);
  const pr = await (await post('/api/agent', { text: 'Add a follow-up task', diff: { add: [{ list: 'tasks', title: 'Call Acme' }] }, why: 'The call passed before the quote', effect: 'A new task to call Acme' })).json();
  const st = await (await fetch(api + '/api/state')).json();
  const p0 = (st.proposals || []).find((x) => x.id === pr.pid);
  assert.equal(p0.why, 'The call passed before the quote'); assert.equal(p0.effect, 'A new task to call Acme');
});

test('PRD: the agent writes it, a person edits it, every version stays in history and can be restored', async (t) => {
  const { api, stop } = await startServer({});
  t.after(stop);
  const post = (p, b) => fetch(api + p, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(b) });
  assert.equal((await (await fetch(api + '/api/prd')).json()).current, null, 'no PRD at first');
  assert.equal((await post('/api/prd', { md: '  ' })).status, 400, 'md required');
  const a = await (await post('/api/prd', { md: '# Base\n\n## Purpose\nRun my work', note: 'First draft', source: 'agent' })).json();
  const b = await (await post('/api/prd', { md: '# Base\n\n## Purpose\nRun my work with an agent', note: 'Edited' })).json();
  assert.equal((await (await post('/api/prd', { md: '# Base\n\n## Purpose\nRun my work with an agent' })).json()).unchanged, true, 'same text is not a new version');
  let d = await (await fetch(api + '/api/prd')).json();
  assert.equal(d.current.v, b.v); assert.equal(d.current.source, 'person'); assert.equal(d.history.length, 1);
  assert.equal(d.history[0].v, a.v); assert.equal(d.history[0].source, 'agent'); assert.equal(d.history[0].note, 'First draft');
  await post('/api/prd', { action: 'restore', v: a.v });
  d = await (await fetch(api + '/api/prd')).json();
  assert.match(d.current.md, /Run my work$/); assert.equal(d.current.note, `Restored version ${a.v}`); assert.equal(d.history.length, 2, 'nothing is lost');
  assert.equal((await post('/api/prd', { action: 'restore', v: 999 })).status, 404);
});

test('Update: the list is there before any check; acting on an unknown item is 404', async (t) => {
  const { api, stop } = await startServer({});
  t.after(stop);
  const u = await (await fetch(api + '/api/updates')).json();
  assert.deepEqual(u.items, []); assert.equal(u.lastCheck, null); assert.equal(u.checking, false);
  const r = await fetch(api + '/api/update-act', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ id: 1, action: 'do' }) });
  assert.equal(r.status, 404);
});

test('Knowledge starts empty; the agent adds kinds, relations, things and facts; people remove what is wrong', async (t) => {
  const { api, stop } = await startServer({});
  t.after(stop);
  const post = (p, b) => fetch(api + p, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(b) });
  const k0 = await (await fetch(api + '/api/knowledge')).json();
  assert.deepEqual([k0.classes, k0.relations, k0.entities, k0.facts], [[], [], [], []], 'empty at first');
  assert.equal((await post('/api/knowledge', { classes: [{ id: 'bad id!' }] })).status, 400, 'nothing valid → 400');
  await post('/api/knowledge', { classes: [{ id: 'Client', label: 'Client' }, { id: 'Team', label: 'Team' }], relations: [{ id: 'client_of', label: 'client of', domain: 'Client', range: 'Team' }],
    entities: [{ id: 'acme', label: 'Acme', class: 'Client', items: ['n1'] }, { id: 'us', label: 'Our team', class: 'Team' }, { id: 'seoul', label: 'Seoul', class: 'Place' }],
    facts: [{ from: 'acme', rel: 'client_of', to: 'us', items: ['n1'] }, { from: 'acme', rel: 'located_in', to: 'seoul' }] });
  await post('/api/knowledge', { classes: [{ id: 'Client', label: 'Customer' }], facts: [{ from: 'acme', rel: 'client_of', to: 'us', items: ['n2'] }] });
  let k = await (await fetch(api + '/api/knowledge')).json();
  assert.equal(k.classes.find((c) => c.id === 'Client').label, 'Customer', 'same id is updated, not duplicated'); assert.equal(k.classes.length, 2);
  assert.equal(k.facts.length, 2, 'the same fact stays one'); assert.deepEqual(k.facts.find((f) => f.rel === 'client_of').items, ['n2']);
  assert.ok(k.entities.some((e) => e.class === 'Place') && k.facts.some((f) => f.rel === 'located_in'), 'things outside the ontology are kept');
  assert.equal((await post('/api/knowledge', { action: 'remove', kind: 'entity', id: 'acme' })).status, 200);
  k = await (await fetch(api + '/api/knowledge')).json();
  assert.ok(!k.entities.some((e) => e.id === 'acme') && !k.facts.length, 'removing a thing removes its facts');
  assert.equal((await post('/api/knowledge', { action: 'remove', kind: 'class', id: 'Nope' })).status, 404);
});

test('A new ANA starts with no PRD, no work and no knowledge — the first conversation writes them', async (t) => {
  const { api, stop } = await startServer({ ANA_SEED: '1' });   // 예전 판의 견본 스위치가 켜져 있어도 비어 있다
  t.after(stop);
  assert.equal((await (await fetch(api + '/api/prd')).json()).current, null, 'no PRD');
  const st = await (await fetch(api + '/api/state')).json();
  const lists = Object.entries(st).filter(([k, v]) => Array.isArray(v) && !['links', 'proposals'].includes(k));
  assert.deepEqual(lists, [], 'the base declares no kind of work — work-graph.json has no item arrays');
  assert.deepEqual(st.links, [], 'no links');
  const k = await (await fetch(api + '/api/knowledge')).json();
  assert.equal(k.classes.length + k.entities.length, 0, 'knowledge empty');
  assert.deepEqual([k.graph.kinds.length, k.graph.nodes.length, k.graph.edges.length], [0, 0, 0], 'the one graph starts empty — no Note/Task/Event kinds in the base');
  assert.ok(require('node:fs').readFileSync(path.join(__dirname, 'prd-template.md'), 'utf8').includes('## Sketches'), 'the template the agent writes from');
});

test('Claude Code is recognized whether tmux shows "claude", "claude.exe" or a version number (2.1.316+)', () => {
  const { isClaudeCommand } = require('./agent-log.js');
  for (const c of ['claude', 'claude.exe', '2.1.316', '2.2.0']) assert.ok(isClaudeCommand(c, 'exec claude --dangerously-skip-permissions'), c);
  assert.ok(isClaudeCommand('2.1.316', ''), 'a shell where claude was typed has no start command');
  assert.ok(!isClaudeCommand('node', 'exec codex'), 'Codex runs as node');
  assert.ok(!isClaudeCommand('0.46.0', 'exec codex --yolo'), 'a version-like name with a codex start command is not Claude');
  // a sandbox's agent pane under gVisor: tmux reports the launcher, not claude
  assert.ok(isClaudeCommand('ana-agent', 'ana-agent'), 'sandbox launcher');
  assert.ok(isClaudeCommand('bash', '"ana-agent"'), 'launcher as the start command');
  assert.ok(isClaudeCommand('/usr/local/bin/ana-agent', ''));
  assert.ok(!isClaudeCommand('bash', 'my-ana-agent-tool'), 'not just any name containing it');
  // gVisor: tmux gives no pane path — the pane process's cwd, else the session's start folder
  const { paneCwd } = require('./agent-log.js');
  assert.equal(paneCwd({ cwd: '/ana/x-ana', pid: '39', sessionPath: '/s' }), '/ana/x-ana', 'tmux knows it: as before');
  assert.equal(paneCwd({ cwd: '', pid: '39', sessionPath: '/ana/hsson-todolist-ana' }, (p) => (p === '/proc/39/cwd' ? '/ana/hsson-todolist-ana' : '')), '/ana/hsson-todolist-ana', '/proc/<pane pid>/cwd');
  assert.equal(paneCwd({ cwd: '', pid: '39', sessionPath: '/ana/hsson-todolist-ana' }, () => { throw new Error('EACCES'); }), '/ana/hsson-todolist-ana', 'empty pane path + session_path');
  assert.equal(paneCwd({ cwd: '', pid: '', sessionPath: '' }), '', 'nothing known: empty, as before');
  assert.ok(!isClaudeCommand('zsh', ''));
});

test('Knowledge › Documents: upload a file, list it with a path the agent can read, download it, remove it', async (t) => {
  const { api, stop } = await startServer({});
  t.after(stop);
  const post = (p, b) => fetch(api + p, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(b) });
  assert.deepEqual((await (await fetch(api + '/api/documents')).json()).items, [], 'none at first');
  const text = '가격표\nBasic 100\nPro 300\n';
  const up = await (await post('/api/documents', { name: '가격표 2026.txt', type: 'text/plain', data: Buffer.from(text).toString('base64'), note: 'Current prices' })).json();
  assert.equal(up.item.id, 'doc-1'); assert.equal(up.item.size, Buffer.byteLength(text));
  const list = (await (await fetch(api + '/api/documents')).json()).items;
  assert.equal(list[0].name, '가격표 2026.txt'); assert.equal(require('node:fs').readFileSync(list[0].path, 'utf8'), text, 'the agent can read it at its path');
  const dl = await fetch(api + '/api/documents/doc-1/file');
  assert.equal(await dl.text(), text); assert.match(dl.headers.get('content-disposition'), /^inline/);
  await post('/api/documents', { name: 'page.html', data: Buffer.from('<script>alert(1)</script>').toString('base64') });
  const h = await fetch(api + '/api/documents/doc-2/file');
  assert.match(h.headers.get('content-disposition'), /^attachment/, 'HTML is never opened in the page'); assert.equal(h.headers.get('content-type'), 'application/octet-stream');
  assert.equal((await post('/api/documents', { name: 'x', data: '' })).status, 400);
  assert.equal((await post('/api/documents', { action: 'remove', id: 'doc-1' })).status, 200);
  assert.ok(!require('node:fs').existsSync(list[0].path), 'the file is gone');
  assert.equal((await fetch(api + '/api/documents/doc-1/file')).status, 404);
});

test('before the first reply the chip shows the selected model, not the Claude Code version', () => {
  const { claudeSelectedModel } = require('./agent-log.js');
  const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'ana-model-')), cfg = fs.mkdtempSync(path.join(os.tmpdir(), 'ana-cfg-'));
  assert.equal(claudeSelectedModel('claude --model sonnet', cwd, cfg), 'Sonnet 5.6');
  assert.equal(claudeSelectedModel('claude --model=claude-haiku-4-5-20251001', cwd, cfg), 'Haiku 4.5');
  assert.equal(claudeSelectedModel('claude', cwd, cfg), '', 'nothing chosen → empty (agent name is shown)');
  fs.writeFileSync(path.join(cfg, 'settings.json'), JSON.stringify({ model: 'claude-opus-5-5' }));
  assert.equal(claudeSelectedModel('claude', cwd, cfg), 'Opus 5.5');
  fs.mkdirSync(path.join(cwd, '.claude')); fs.writeFileSync(path.join(cwd, '.claude', 'settings.local.json'), JSON.stringify({ model: 'fable' }));
  assert.equal(claudeSelectedModel('claude', cwd, cfg), 'Fable 5.2', 'project setting wins over the user setting');
});

test('agent pictures: only images, only from the agent folder or its scratchpad', async (t) => {
  const { api, stop } = await startServer({});
  t.after(stop);
  const get = (q) => fetch(`${api}/api/agentfile?${q}`).then((r) => r.status);
  assert.equal(await get('target=x&path=relative.png'), 400, 'absolute path only');
  assert.equal(await get(`target=x&path=${encodeURIComponent('/etc/passwd')}`), 403, 'images only');
  assert.equal(await get(`target=no-such-pane&path=${encodeURIComponent('/tmp/a.png')}`), 404, 'unknown agent');
});

// dashboard.html: markClip measures each tool result once (re-reading every one on every message froze the page),
// and refreshPrd shares one request between calls.
const pageFn = (name, end) => {
  const s = require('node:fs').readFileSync(require('node:path').join(__dirname, 'dashboard.html'), 'utf8');
  const i = s.indexOf(name); return s.slice(i, s.indexOf(end, i));
};
test('markClip: each tool result measured once; a hidden one when it shows; reads before writes', () => {
  const log = [];
  const el = (id, clientHeight, scrollHeight) => {
    const e = { id, dataset: {}, cls: new Set(),
      get clientHeight() { log.push('r' + id); return this.ch; }, get scrollHeight() { return scrollHeight; }, ch: clientHeight };
    e.classList = { toggle: (c, on) => { log.push('w' + id); on ? e.cls.add(c) : e.cls.delete(c); } };
    return e;
  };
  const els = [el(1, 100, 400), el(2, 100, 90), el(3, 0, 300)];   // 3: in a closed group
  const document = { querySelectorAll: () => els.filter((e) => !e.dataset.clipSeen) };
  const markClip = require('node:vm').runInNewContext(`(${pageFn('function markClip(root)', '\n}\n')}\n})`, { document });
  markClip();
  assert.deepEqual(log, ['r1', 'r2', 'r3', 'w1', 'w2'], 'all reads, then writes; the hidden one waits');
  assert.ok(els[0].cls.has('clip') && !els[1].cls.has('clip'));
  log.length = 0; markClip();
  assert.deepEqual(log, ['r3'], 'measured ones are not read again');
  els[2].ch = 100; log.length = 0;
  markClip({ target: document });   // the group's toggle event
  assert.deepEqual(log, ['r3', 'w3']); assert.ok(els[2].cls.has('clip'));
});
test('refreshPrd: calls while one is out share it; fresh=true fetches once more after', async () => {
  let n = 0, release = [];
  const ctx = { getJSON: () => { n++; return new Promise((r) => release.push(() => r({ current: { v: n }, history: [] }))); },
    renderPrd() {}, renderWork() {}, prdCache: null, prdLoaded: false };
  require('node:vm').runInNewContext(`${pageFn('let prdBusy = null', '\nconst prdWho')}\nthis.refreshPrd = refreshPrd;`, ctx);
  const a = ctx.refreshPrd(), b = ctx.refreshPrd(), c = ctx.refreshPrd();
  assert.equal(n, 1, 'three calls, one request'); assert.equal(a, b); assert.equal(b, c);
  ctx.refreshPrd(true);
  release.shift()(); await a; await new Promise((r) => setTimeout(r, 0));
  assert.equal(n, 2, 'a change while it was out: one more request');
  release.shift()(); await new Promise((r) => setTimeout(r, 0));
  ctx.refreshPrd(); assert.equal(n, 3, 'nothing out: a new request');
});

// Claude Code's suggested next message sits dim in the input line; a plain capture reads it as typed text and
// sending was refused until someone cleared it. suggestionOnly reads the styled capture (capture-pane -e).
test('suggestionOnly: dim text after ❯ is a suggestion; anything typed, coloured with a 2, or outside the box is not', () => {
  const { suggestionOnly, extractDraft } = require('./channel-core.js');
  const rule = '\x1b[2m\x1b[38;2;136;136;136m' + '─'.repeat(60) + '\x1b[0m';
  const box = (line) => ['● 답을 마쳤어요.', '', rule, line, rule, '  ⏵⏵ auto mode on (shift+tab to cycle)'].join('\n');
  const plain = (s) => s.replace(/\x1b\[[0-9;:]*[A-Za-z]/g, '');
  // as captured from a real pane (2026-12-16): the marker in the default colour, then dim text
  const sug = box('\x1b[39m❯\xa0\x1b[2m실제 주소에서 동선 지도 뜨는지 확인했어\x1b[0m');
  assert.equal(extractDraft(plain(sug)), '실제 주소에서 동선 지도 뜨는지 확인했어', 'a plain capture sees text');
  assert.equal(suggestionOnly(sug), true);
  assert.equal(suggestionOnly(box('\x1b[39m❯\xa0안녕하세요')), false, 'typed');
  assert.equal(suggestionOnly(box('\x1b[39m❯\xa0안녕\x1b[2m하세요 제안')), false, 'typed, then the rest of a suggestion');
  assert.equal(suggestionOnly(box('\x1b[39m❯\xa0\x1b[2m제안\x1b[22m 입력')), false, 'dim ends (22): typed');
  assert.equal(suggestionOnly(box('\x1b[38;2;200;2;2m❯ 빨간 글')), false, 'the 2s inside a colour are not dim');
  assert.equal(suggestionOnly(box('\x1b[39m❯\xa0')), false, 'empty: nothing to skip');
  // as captured in a sandbox pane (invst-ana, 2026-12-18): the cursor (reverse) on the first letter, then faint
  assert.equal(suggestionOnly(box('\x1b[39m❯\xa0\x1b[7m/\x1b[0;2m\x1b[39m\x1b[49mtmp/pane-e.txt의 ❯ 줄 보여줘')), true, 'cursor on the suggestion');
  assert.equal(suggestionOnly(box('\x1b[39m❯\xa0안녕\x1b[7m \x1b[0m')), false, 'typed text with the cursor after it');
  assert.equal(suggestionOnly(box('\x1b[39m❯\xa0\x1b[7m \x1b[0m')), false, 'only the cursor: nothing');
  assert.equal(suggestionOnly('\x1b[2m어디에도 상자 없음'), false, 'no input box');
  // a suggestion that wraps onto a second line inside the box
  assert.equal(suggestionOnly(['', rule, '\x1b[39m❯\xa0\x1b[2m긴 제안의 첫 줄', '\x1b[2m  둘째 줄', rule].join('\n')), true);
});

// collab-box.js: the outbox the Hub collects and the inbox it fills (Hub agreements between sandboxes)
test('collab box: numbered outbox, checked sends, inbox with unnoted lines', () => {
  const os = require('node:os'), fsx = require('node:fs'), px = require('node:path');
  const dir = fsx.mkdtempSync(px.join(os.tmpdir(), 'collab-'));
  try {
    const b = require('./collab-box.js').createCollabBox(px.join(dir, 'collab'));
    assert.throws(() => b.send({ type: 'hello' }), /type/);
    assert.throws(() => b.send({ type: 'confirm' }), /agreement/);
    assert.throws(() => b.send([1]), /object/);
    assert.throws(() => b.send({ type: 'api', api: 'telegram.send' }), /args/);
    assert.throws(() => b.send({ type: 'api', api: 'nope', args: {} }), /API name/);
    assert.strictEqual(b.send({ type: 'api', api: 'telegram.send', args: { text: '체결' } }).type, 'api', 'no agreement needed');
    assert.strictEqual(b.send({ type: 'api-list' }).type, 'api-list');
    const a = b.send({ type: 'propose', giver: 'a-ana', receiver: 'b-ana' });
    const c = b.send({ type: 'confirm', agreement: 'ag-0123abcd' });
    assert.deepStrictEqual([a.seq, c.seq], [3, 4]);
    assert.deepStrictEqual(b.outbox(3).map((x) => x.type), ['confirm'], 'after a seq');
    assert.strictEqual(b.inbox([{ type: 'propose', agreement: 'ag-1', from: 'c-ana' }, { nope: 1 }, null]), 1, 'only messages with a type');
    let u = b.unnoted(); assert.strictEqual(u.items.length, 1);
    b.noted(u.upto); assert.strictEqual(b.unnoted().items.length, 0);
    b.inbox([{ type: 'live', agreement: 'ag-1' }]); assert.strictEqual(b.unnoted().items[0].type, 'live');
    assert.strictEqual(b.view().outbox.length, 4);
    assert.strictEqual((fsx.statSync(px.join(dir, 'collab', 'outbox.jsonl')).mode & 0o777).toString(8), '600');
  } finally { fsx.rmSync(dir, { recursive: true, force: true }); }
});
test('the managed rule carries "Working with other sandboxes"; the template too; runtime-sync carries collab-box.js', () => {
  const fsx = require('node:fs'), px = require('node:path');
  const { RULE } = require('./sandbox/ui-check.js');
  assert.match(RULE, /## Working with other sandboxes/); assert.match(RULE, /api\/collab\/send/); assert.match(RULE, /"type":"api-request"/); assert.match(RULE, /X-ANA-Open-Path/);
  for (const f of ['CLAUDE.md', 'AGENTS.md']) assert.match(fsx.readFileSync(px.join(__dirname, f), 'utf8'), /## Working with other sandboxes/, f);
  assert.match(fsx.readFileSync(px.join(__dirname, 'sandbox', 'runtime-sync.sh'), 'utf8'), /collab-box\.js/);
});

// A pasted message must go in: a photo's path becomes [Image #N] (slow) — wait for it, then Enter, check, Enter again
// if lost, and say 'not sent' if it stays; what is left is told with its grounds (never taken for a person's writing).
test('confirmSubmit: waits for the image, resends a lost Enter, fails when the text stays', async () => {
  const { confirmSubmit, hasImagePath } = require('./channel-core.js');
  const run = async (screens, { attach, enterClears = (n) => true } = {}) => {
    let i = 0, enters = 0, cur = screens[0];
    const io = { delay: async () => {}, draft: async () => { if (i < screens.length) cur = screens[i++]; return cur; },
      enter: async () => { enters++; if (enterClears(enters, cur)) { cur = ''; i = screens.length; } } };
    const r = await confirmSubmit(io, { attach, settleMs: 3000, checkMs: 500 });
    return { ...r, enters };
  };
  const msg = '[hyun·h@x] 1 attached file(s) — read and check these paths:\n  - /ana/x/.ana/uploads/IMG_7572.png';
  assert.ok(hasImagePath(msg)); assert.ok(!hasImagePath('정리해 줘'));
  // the path is still there, then turns into [Image #23]: Enter only after it settles
  let seen = []; const io = { delay: async () => {}, draft: async () => { const s = ['', msg, msg, '[Image #23][hyun·h@x] 1 attached file(s) — read and check these paths:', '[Image #23][hyun·h@x] 1 attached file(s) — read and check these paths:'][seen.length] ?? ''; seen.push(s); return s; },
    enter: async () => { seen.push('ENTER'); } };
  await confirmSubmit(io, { attach: true, settleMs: 3000, checkMs: 250 });
  assert.strictEqual(seen.indexOf('ENTER'), 5, 'after the [Image #N] line held still');
  // a lost first Enter: the second one sends it
  let r = await run(['남은 글'], { enterClears: (n) => n >= 2 });
  assert.deepStrictEqual([r.ok, r.tries, r.enters], [true, 2, 2]);
  // stays after three Enters: not sent, with what is left
  r = await run(['남은 글'], { enterClears: () => false });
  assert.deepStrictEqual([r.ok, r.tries, r.left], [false, 3, '남은 글']);
  // no image: one Enter, gone
  r = await run(['정리해 줘']); assert.deepStrictEqual([r.ok, r.enters], [true, 1]);
  // only this message counts: other text left in the line is not this send failing
  const io2 = { delay: async () => {}, draft: async () => '다른 글이 화면에 고정', enter: async () => {} };
  assert.strictEqual((await confirmSubmit(io2, { text: 'forced-msg', checkMs: 250 })).ok, true);
  const io3 = { delay: async () => {}, draft: async () => '[Image #2][a·b] 1 attached file(s) — read', enter: async () => {} };
  assert.strictEqual((await confirmSubmit(io3, { text: '[a·b] 1 attached file(s) — read\n  - /x/y.png', checkMs: 250 })).ok, false, 'the same message, the path now [Image #N]');
});
test('classifyDraft: an unsent earlier message (same words, [Image #N] for paths, prefix aside), or neither — with grounds', () => {
  const { classifyDraft } = require('./channel-core.js');
  const at = Date.parse('2026-12-19T07:19:04Z');
  const last = { text: '[hyun0547·hyun0547@gmail.com] 1 attached file(s) — read and check these paths:\n  - /ana/hsson-todolist-ana/.ana/uploads/20261219071904-0aa698-IMG_7572.png', at, attachments: 1 };
  let c = classifyDraft('[Image #23][hyun0547·hyun0547@gmail.com] 1 attached file(s) — read and check these paths:\n  -', last, at + 3600e3);
  assert.strictEqual(c.kind, 'unsent'); assert.strictEqual(c.attachments, 1); assert.match(c.evidence, /same words/);
  c = classifyDraft('전혀 다른 글', last, at + 3600e3); assert.strictEqual(c.kind, 'unknown'); assert.match(c.evidence, /not a dim suggestion/);
  assert.strictEqual(classifyDraft('[Image #23] 1 attached file(s)', last, at + 2 * 86400e3).kind, 'unknown', 'a day later it is not taken for that message');
  assert.strictEqual(classifyDraft('아무 글', null).kind, 'unknown');
});
