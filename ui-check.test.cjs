// UI check (sandbox/ui-check.js): sandbox agents look at the screens they change, by themselves — a rule and two hooks
// installed from the image at every start, whatever the ANA folder's own rules say.
const test = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs'); const os = require('node:os'); const path = require('node:path');
const ui = require('./sandbox/ui-check.js');
const SELF = path.join(__dirname, 'sandbox', 'ui-check.js');

test('screen files: html/css/jsx/…, and js under app/public/static…; not server code, node_modules or .ana', () => {
  for (const f of ['dashboard.html', '/ana/x-ana/app/index.html', 'app.css', 'src/App.tsx', 'web/main.js', 'public/app.js', 'ui/chart.mjs']) assert.ok(ui.isScreenFile(f), f);
  for (const f of ['dashboard-api.js', 'server.js', 'oil-api.js', 'node_modules/x/a.css', '.ana/x.html', 'notes.md', '']) assert.ok(!ui.isScreenFile(f), f);
});

test('a turn that changed a screen and took no picture is held once; a picture, or the second stop, lets it end', () => {
  const project = fs.mkdtempSync(path.join(os.tmpdir(), 'ana-ui-'));
  try {
    assert.equal(ui.onPost({ cwd: project, tool_input: { file_path: path.join(project, 'server.js') } }), null, 'not a screen file');
    assert.equal(ui.onStop({ cwd: project }), null, 'nothing changed: ends');
    ui.onPost({ cwd: project, tool_input: { file_path: path.join(project, 'dashboard.html') } });
    ui.onPost({ cwd: project, tool_input: { file_path: 'app/style.css' } });
    let r = ui.onStop({ cwd: project });
    assert.equal(r.decision, 'block');
    assert.match(r.reason, /You changed screen files \(dashboard\.html, app\/style\.css\)/);
    assert.match(r.reason, /ana-screenshot .*--mobile.*PC/); assert.match(r.reason, /say so in one line and finish/);
    assert.equal(ui.onStop({ cwd: project, stop_hook_active: true }), null, 'held once already: ends');
    assert.equal(ui.onStop({ cwd: project }), null, 'the same change is not held twice');
    // a new change, then a picture: ends without being held
    ui.onPost({ cwd: project, tool_input: { file_path: 'dashboard.html' } });
    ui.markShot(project);
    assert.equal(ui.onStop({ cwd: project }), null, 'looked at it');
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(project, '.ana', 'ui-check.json'), 'utf8')).pending, []);
  } finally { fs.rmSync(project, { recursive: true, force: true }); }
});

test('the hooks as Claude Code runs them: JSON on stdin, a block decision on stdout, never a failing exit', () => {
  const project = fs.mkdtempSync(path.join(os.tmpdir(), 'ana-ui-'));
  try {
    const run = (cmd, input) => execFileSync('node', [SELF, cmd], { input: JSON.stringify(input), encoding: 'utf8' });
    assert.equal(run('post', { cwd: project, tool_name: 'Edit', tool_input: { file_path: `${project}/dashboard.html` } }), '');
    const out = JSON.parse(run('stop', { cwd: project, stop_hook_active: false }));
    assert.equal(out.decision, 'block');
    assert.equal(run('stop', { cwd: project, stop_hook_active: true }), '');
    assert.equal(execFileSync('node', [SELF, 'stop'], { input: 'not json', encoding: 'utf8' }), '', 'bad input: nothing, exit 0');
  } finally { fs.rmSync(project, { recursive: true, force: true }); }
});

test('install: the rule and hooks in ~/.claude and each ~/.claude-<session>; settings kept; twice = once; a broken file left alone', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ana-home-'));
  try {
    fs.mkdirSync(path.join(home, '.claude'));
    fs.writeFileSync(path.join(home, '.claude', 'settings.json'), JSON.stringify({ tui: 'default', hooks: { Stop: [{ hooks: [{ type: 'command', command: 'echo mine' }] }] } }));
    fs.writeFileSync(path.join(home, '.claude', 'CLAUDE.md'), '# my notes\n');
    fs.mkdirSync(path.join(home, '.claude-hsson'));
    fs.mkdirSync(path.join(home, '.claude-broken')); fs.writeFileSync(path.join(home, '.claude-broken', 'settings.json'), '{ not json');
    fs.mkdirSync(path.join(home, '.claudeX'));
    const done = ui.install(home, '/usr/local/lib/ana/ui-check.js');
    assert.deepEqual(done.map((d) => path.basename(d)).sort(), ['.claude', '.claude-hsson']);
    const s = JSON.parse(fs.readFileSync(path.join(home, '.claude', 'settings.json'), 'utf8'));
    assert.equal(s.tui, 'default', 'other settings kept');
    assert.deepEqual(s.hooks.Stop.map((e) => e.hooks[0].command), ['echo mine', 'node /usr/local/lib/ana/ui-check.js stop'], 'its own hooks kept');
    assert.deepEqual(s.hooks.PostToolUse, [{ matcher: 'Edit|Write|MultiEdit|NotebookEdit', hooks: [{ type: 'command', command: 'node /usr/local/lib/ana/ui-check.js post' }] }]);
    const md = fs.readFileSync(path.join(home, '.claude', 'CLAUDE.md'), 'utf8');
    assert.ok(md.startsWith('# my notes\n')); assert.match(md, /## Look at the screens you change/);
    // new folders get it in their CLAUDE.md template too
    for (const f of ['CLAUDE.md', 'AGENTS.md']) assert.match(fs.readFileSync(path.join(__dirname, f), 'utf8'), /\*\*The app alone\.\*\*[^\n]*back chip[^\n]*no ANA logo[^\n]*apple-touch-icon\.png/, f);
    for (const f of ['CLAUDE.md', 'AGENTS.md']) assert.match(fs.readFileSync(path.join(__dirname, f), 'utf8'), /\*\*The chat comes from the Hub\.\*\*[^\n]*bottom right[^\n]*Build no chat/, f);
    for (const f of ['CLAUDE.md', 'AGENTS.md']) assert.match(fs.readFileSync(path.join(__dirname, f), 'utf8'), /\*\*One screen, two places\.\*\*[^\n]*same screen[^\n]*never only a link/, f);
    // the app address rule rides in the same managed block: what is built for people runs on $ANA_APP_PORT from .ana/app.sh
    assert.match(md, /## What you build for people opens at its own address/);
    assert.match(md, /\.ana\/app\.sh/); assert.match(md, /-app\./); assert.match(md, /must not call or proxy this dashboard/); assert.match(md, /no redirect to this dashboard/); assert.match(md, /no "‹ Hub · <name>" back chip/); assert.match(md, /no ANA logo/); assert.match(md, /PNG icon at `\/apple-touch-icon\.png`/); assert.match(md, /answers 200 \(not a redirect\)/); assert.match(md, /the Hub puts the ANA chat[^\n]*do not build a chat[^\n]*bottom-right corner/); assert.match(md, /One screen in two places: the Work tab[^\n]*same screen[^\n]*Never leave the Work tab as only a link/); assert.match(md, /and of the Work tab \(phone and desktop\)/); assert.match(md, /\{"type":"changed","agreement":"ag-…"\}/); assert.match(md, /\{"change":true\}/); assert.match(md, /\*\*Writing a Telegram message\*\*[^\n]*\[label\]\(https:\/\/…\)[^\n]*never paste a bare long URL/);
    assert.ok(fs.existsSync(path.join(home, '.claude-hsson', 'CLAUDE.md')) && fs.existsSync(path.join(home, '.claude-hsson', 'settings.json')));
    assert.equal(fs.readFileSync(path.join(home, '.claude-broken', 'settings.json'), 'utf8'), '{ not json', 'broken: untouched');
    ui.install(home, '/usr/local/lib/ana/ui-check.js');
    const s2 = JSON.parse(fs.readFileSync(path.join(home, '.claude', 'settings.json'), 'utf8'));
    assert.equal(s2.hooks.Stop.length, 2); assert.equal(s2.hooks.PostToolUse.length, 1, 'twice = once');
    assert.equal((fs.readFileSync(path.join(home, '.claude', 'CLAUDE.md'), 'utf8').match(/ana:managed:start/g) || []).length, 1);
    // compact near 400k tokens unless a size was chosen — a chosen one (top level, or per model by /autocompact) stays
    assert.equal(s2.autoCompactWindow, 400000);
    const chosen = (c) => { const f = path.join(home, '.claude', 'settings.json'); fs.writeFileSync(f, JSON.stringify(c)); ui.install(home, '/usr/local/lib/ana/ui-check.js'); return JSON.parse(fs.readFileSync(f, 'utf8')).autoCompactWindow; };
    assert.equal(chosen({ autoCompactWindow: 1000000 }), 1000000);
    assert.equal(chosen({ modelSettings: { 'claude-opus-5-5': { autoCompactWindow: 'auto' } } }), undefined);
    assert.equal(chosen({ modelSettings: { 'claude-opus-5-5': { effort: 'high' } } }), 400000);
  } finally { fs.rmSync(home, { recursive: true, force: true }); }
});

test('wired in: the entrypoint installs it at every start; the image carries it; a picture marks the change seen', () => {
  const ep = fs.readFileSync(path.join(__dirname, 'sandbox', 'entrypoint.sh'), 'utf8');
  assert.match(ep, /node \/usr\/local\/lib\/ana\/ui-check\.js install "\$HOME"/);
  assert.ok(ep.indexOf('ui-check.js install') < ep.indexOf('tmux start-server'), 'before the agent starts');
  assert.match(fs.readFileSync(path.join(__dirname, 'sandbox', 'Dockerfile'), 'utf8'), /sandbox\/screenshot\.js sandbox\/ui-check\.js \/usr\/local\/lib\/ana\//);
  assert.match(fs.readFileSync(path.join(__dirname, 'sandbox', 'screenshot.js'), 'utf8'), /require\(path\.join\(__dirname, 'ui-check\.js'\)\)\.markShot\(process\.cwd\(\)\)/);
});
