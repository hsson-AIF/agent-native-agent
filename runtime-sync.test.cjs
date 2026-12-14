// Sandbox runtime sync (sandbox/runtime-sync.sh): at every start the ANA folder's shared runtime is replaced by the
// image's copy and committed in the folder's git; nothing else in the folder changes; .ana/runtime-pin opts out.
const test = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs'); const os = require('node:os'); const path = require('node:path');

const SYNC = path.join(__dirname, 'sandbox', 'runtime-sync.sh');
const git = (dir, ...a) => execFileSync('git', ['-C', dir, ...a], { encoding: 'utf8' }).trim();
function setup() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ana-rsync-'));
  const tpl = path.join(root, 'template'), dir = path.join(root, 'p2test-ana');
  fs.mkdirSync(tpl); fs.mkdirSync(dir);
  for (const f of ['channel-core.js', 'server.js', 'agent-log.js', 'dashboard.html', 'dashboard-api.js', 'work-ontology.js']) {
    fs.writeFileSync(path.join(tpl, f), `// new ${f}\n`);
    fs.writeFileSync(path.join(dir, f), `// old ${f}\n`);
  }
  git(dir, 'init', '-q'); git(dir, 'add', '-A'); git(dir, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'seed');
  return { root, tpl, dir };
}
const run = (tpl, dir) => execFileSync('bash', [SYNC, tpl, dir], { encoding: 'utf8' });

test('runtime files take the image copy and are committed alone; the app files and other changes stay', () => {
  const { root, tpl, dir } = setup();
  try {
    fs.writeFileSync(path.join(dir, 'notes.txt'), 'work in progress\n'); git(dir, 'add', 'notes.txt');   // staged, not runtime
    fs.writeFileSync(path.join(dir, 'dashboard.html'), '// my own Work tab\n');                      // changed, not staged
    const out = run(tpl, dir);
    assert.match(out, /runtime synced from the image \(unknown\): channel-core\.js server\.js agent-log\.js/);
    for (const f of ['channel-core.js', 'server.js', 'agent-log.js']) assert.equal(fs.readFileSync(path.join(dir, f), 'utf8'), `// new ${f}\n`, f);
    assert.equal(fs.readFileSync(path.join(dir, 'dashboard.html'), 'utf8'), '// my own Work tab\n', 'the app is the sandbox\'s');
    assert.equal(fs.readFileSync(path.join(dir, 'dashboard-api.js'), 'utf8'), '// old dashboard-api.js\n');
    assert.equal(fs.readFileSync(path.join(dir, 'work-ontology.js'), 'utf8'), '// old work-ontology.js\n');
    assert.match(git(dir, 'log', '-1', '--format=%s'), /^runtime: sync from image \(unknown\) — channel-core\.js server\.js agent-log\.js$/);
    assert.deepEqual(git(dir, 'show', '--name-only', '--format=', 'HEAD').split('\n').sort(), ['agent-log.js', 'channel-core.js', 'server.js']);
    assert.match(git(dir, 'status', '--porcelain'), /^A  notes\.txt$/m, 'a staged change stays staged, uncommitted');
    assert.match(git(dir, 'status', '--porcelain'), /^ ?M dashboard\.html$/m, 'changed, not committed');
    const rj = JSON.parse(fs.readFileSync(path.join(dir, '.ana', 'runtime.json'), 'utf8'));
    assert.deepEqual(rj.changed, ['channel-core.js', 'server.js', 'agent-log.js']); assert.equal(rj.image, 'unknown');
    // a second start with nothing new: no commit, nothing changed
    const head = git(dir, 'rev-parse', 'HEAD');
    assert.doesNotMatch(run(tpl, dir), /synced/);
    assert.equal(git(dir, 'rev-parse', 'HEAD'), head);
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dir, '.ana', 'runtime.json'), 'utf8')).changed, []);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('.ana/runtime-pin keeps the folder\'s own runtime; a folder without git still gets the files', () => {
  const { root, tpl, dir } = setup();
  try {
    fs.mkdirSync(path.join(dir, '.ana'), { recursive: true }); fs.writeFileSync(path.join(dir, '.ana', 'runtime-pin'), 'testing a change\n');
    assert.match(run(tpl, dir), /pinned/);
    assert.equal(fs.readFileSync(path.join(dir, 'channel-core.js'), 'utf8'), '// old channel-core.js\n');
    fs.rmSync(path.join(dir, '.ana', 'runtime-pin')); fs.rmSync(path.join(dir, '.git'), { recursive: true });
    run(tpl, dir);
    assert.equal(fs.readFileSync(path.join(dir, 'channel-core.js'), 'utf8'), '// new channel-core.js\n');
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('wired in: the entrypoint runs it after seeding, the image carries it and its source commit', () => {
  const ep = fs.readFileSync(path.join(__dirname, 'sandbox', 'entrypoint.sh'), 'utf8');
  assert.match(ep, /ana-runtime-sync \/opt\/ana-template "\$DIR"/);
  assert.ok(ep.indexOf('ana-runtime-sync') > ep.indexOf('.ana-seeded') && ep.indexOf('ana-runtime-sync') < ep.indexOf('tmux start-server'), 'after seeding, before the agent and the server');
  const df = fs.readFileSync(path.join(__dirname, 'sandbox', 'Dockerfile'), 'utf8');
  assert.match(df, /COPY sandbox\/runtime-sync\.sh \/usr\/local\/bin\/ana-runtime-sync/);
  assert.match(df, /RUN echo "\$ANA_REV" > \/etc\/ana-image-rev/);
  assert.match(fs.readFileSync(path.join(__dirname, 'machine', 'install.sh'), 'utf8'), /--build-arg "ANA_REV=\$REV"/);
});
