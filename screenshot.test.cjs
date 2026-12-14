// ana-screenshot (sandbox/screenshot.js): the agent sees its own screens. Arguments, and the flow against a fake
// puppeteer (the image has Chromium; a test machine may not) — viewport, phone, whole page, one element, notes.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'); const os = require('node:os'); const path = require('node:path');
const { parseArgs, shoot, ARGS } = require('./sandbox/screenshot.js');

test('arguments: /path is this ANA; phone and PC sizes; only .png; unknown options refused', () => {
  let o = parseArgs(['/app', 'a.png'], { PORT: '8809' });
  assert.equal(o.url, 'http://localhost:8809/app'); assert.equal(o.out, path.resolve('a.png'));
  assert.deepEqual(o.viewport, { width: 1280, height: 900, deviceScaleFactor: 1 });
  o = parseArgs(['http://localhost:3000/', '/tmp/x.png', '--mobile', '--full', '--dark', '--wait', '0']);
  assert.deepEqual(o.viewport, { width: 390, height: 844, deviceScaleFactor: 2, isMobile: true, hasTouch: true });
  assert.ok(o.full && o.dark); assert.equal(o.wait, 0);
  o = parseArgs(['/', 'b.png', '--width', '800', '--selector', '.card']);
  assert.equal(o.viewport.width, 800); assert.equal(o.selector, '.card');
  for (const bad of [['/'], ['/', 'a.jpg'], ['ftp://x/', 'a.png'], ['/', 'a.png', '--zoom'], ['/', 'a.png', '--width', 'x'], ['/', 'a.png', '--selector']])
    assert.throws(() => parseArgs(bad), undefined, bad.join(' '));
  assert.ok(ARGS.includes('--no-sandbox') && ARGS.includes('--disable-dev-shm-usage'), 'runs under gVisor (the pod is the sandbox)');
});

function fakePuppeteer(log) {
  const handlers = {};
  const page = {
    setUserAgent: async (ua) => log.push(['ua', ua.includes('iPhone')]),
    setViewport: async (v) => log.push(['viewport', v]),
    emulateMediaFeatures: async (f) => log.push(['media', f[0].value]),
    on: (ev, fn) => { handlers[ev] = fn; },
    goto: async (url) => {
      log.push(['goto', url]);
      handlers.console({ type: () => 'error', text: () => 'TypeError: x is undefined' });
      handlers.response({ status: () => 404, url: () => 'http://localhost:8809/app.css' });
      return { status: () => 200 };
    },
    $: async (sel) => (sel === '.card' ? { screenshot: async ({ path: p }) => { log.push(['element', sel]); fs.writeFileSync(p, 'PNG'); } } : null),
    screenshot: async ({ path: p, fullPage }) => { log.push(['shot', !!fullPage]); fs.writeFileSync(p, 'PNGDATA'); },
  };
  return { launch: async (o) => { log.push(['launch', o.args, o.headless]); return { newPage: async () => page, close: async () => log.push(['closed']) }; } };
}

test('a phone picture of the whole page, with the page\'s errors; one element; the browser always closes', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ana-shot-test-'));
  try {
    const log = [];
    const o = parseArgs(['/app', path.join(dir, 'shots', 'm.png'), '--mobile', '--full', '--wait', '0'], { PORT: '8809' });
    const r = await shoot(o, { puppeteer: fakePuppeteer(log), executablePath: '/usr/bin/chromium' });
    assert.equal(r.status, 200); assert.equal(r.size, 7);
    assert.deepEqual(r.notes, ['console error: TypeError: x is undefined', 'HTTP 404: http://localhost:8809/app.css']);
    assert.deepEqual(log.map((x) => x[0]), ['launch', 'ua', 'viewport', 'media', 'goto', 'shot', 'closed']);
    assert.deepEqual(log[0][1], ARGS); assert.equal(log[1][1], true, 'a phone user agent');
    assert.equal(log[5][1], true, 'the whole page');
    const log2 = [];
    await shoot(parseArgs(['/', path.join(dir, 'e.png'), '--selector', '.card', '--wait', '0']), { puppeteer: fakePuppeteer(log2), executablePath: '/usr/bin/chromium' });
    assert.ok(log2.some((x) => x[0] === 'element') && !log2.some((x) => x[0] === 'ua'));
    const log3 = [];
    await assert.rejects(shoot(parseArgs(['/', path.join(dir, 'n.png'), '--selector', '.none', '--wait', '0']), { puppeteer: fakePuppeteer(log3), executablePath: '/usr/bin/chromium' }), /no element matches/);
    assert.equal(log3.at(-1)[0], 'closed', 'closed after a failure too');
    await assert.rejects(shoot(o, { puppeteer: fakePuppeteer([]), executablePath: undefined }), /no Chromium here/);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('wired in: the image has Chromium, Korean fonts, puppeteer-core and the command; agents are told to look', () => {
  const df = fs.readFileSync(path.join(__dirname, 'sandbox', 'Dockerfile'), 'utf8');
  assert.match(df, /apt-get install -y --no-install-recommends chromium fonts-noto-cjk fonts-noto-color-emoji/);
  assert.match(df, /npm install -g --no-audit --no-fund puppeteer-core@22\.15\.0/);
  assert.match(df, /COPY sandbox\/screenshot\.sh \/usr\/local\/bin\/ana-screenshot/);
  assert.match(fs.readFileSync(path.join(__dirname, 'sandbox', 'screenshot.sh'), 'utf8'), /NODE_PATH=\/usr\/local\/lib\/node_modules exec node \/usr\/local\/lib\/ana\/screenshot\.js "\$@"/);
  for (const f of ['AGENTS.md', 'CLAUDE.md']) assert.match(fs.readFileSync(path.join(__dirname, f), 'utf8'), /take a picture before you say it is done/);
});
