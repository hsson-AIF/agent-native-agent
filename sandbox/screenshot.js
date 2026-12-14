#!/usr/bin/env node
// ana-screenshot — let the agent see its own screens. Opens a page in headless Chromium (in the image) and saves a PNG
// the agent can read (Claude reads images) and show in the chat (![…](/absolute/path.png)).
//   ana-screenshot <url or /path> <out.png> [--mobile] [--full] [--width N] [--height N] [--wait ms] [--selector css] [--dark]
//   /path is this ANA (http://localhost:$PORT/path). --mobile = a phone (390×844, touch, 2×). --full = the whole page.
// It also prints the page's console errors and failed requests — often the reason a screen looks wrong.
'use strict';
const fs = require('node:fs');
const path = require('node:path');

const USAGE = 'usage: ana-screenshot <url or /path> <out.png> [--mobile] [--full] [--width N] [--height N] [--wait ms] [--selector css] [--dark]';
function parseArgs(argv, env = process.env) {
  const o = { mobile: false, full: false, dark: false, width: null, height: null, wait: 500, selector: null };
  const pos = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--mobile') o.mobile = true;
    else if (a === '--full') o.full = true;
    else if (a === '--dark') o.dark = true;
    else if (['--width', '--height', '--wait'].includes(a)) { const v = Number(argv[++i]); if (!Number.isFinite(v) || v < 0) throw new Error(`${a} needs a number`); o[a.slice(2)] = v; }
    else if (a === '--selector') { o.selector = argv[++i]; if (!o.selector) throw new Error('--selector needs a CSS selector'); }
    else if (a.startsWith('--')) throw new Error(`unknown option ${a}`);
    else pos.push(a);
  }
  if (pos.length !== 2) throw new Error(USAGE);
  let [url, out] = pos;
  if (url.startsWith('/')) url = `http://localhost:${env.PORT || 8809}${url}`;
  if (!/^https?:\/\//.test(url)) throw new Error('the page must be http(s)://… or /path (this ANA)');
  if (!/\.png$/i.test(out)) throw new Error('the output must be a .png file');
  o.url = url; o.out = path.resolve(out);
  o.viewport = o.mobile
    ? { width: o.width || 390, height: o.height || 844, deviceScaleFactor: 2, isMobile: true, hasTouch: true }
    : { width: o.width || 1280, height: o.height || 900, deviceScaleFactor: 1 };
  return o;
}
const CHROMIUM = ['/usr/bin/chromium', '/usr/bin/chromium-browser', '/usr/bin/google-chrome'];
// gVisor (and an unprivileged pod) has no room for Chromium's own sandbox; the sandbox around it is the pod.
const ARGS = ['--no-sandbox', '--disable-dev-shm-usage', '--disable-gpu', '--hide-scrollbars', '--no-first-run', '--no-default-browser-check', '--font-render-hinting=none'];

async function shoot(o, { puppeteer = require('puppeteer-core'), executablePath = process.env.ANA_CHROMIUM || CHROMIUM.find((p) => fs.existsSync(p)) } = {}) {
  if (!executablePath) throw new Error('no Chromium here (expected /usr/bin/chromium in the sandbox image)');
  const userDataDir = fs.mkdtempSync(path.join(process.env.TMPDIR || '/tmp', 'ana-shot-'));
  const notes = [];
  const browser = await puppeteer.launch({ executablePath, headless: true, args: ARGS, userDataDir, timeout: 30e3 });
  try {
    const page = await browser.newPage();
    if (o.mobile) await page.setUserAgent('Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1');
    await page.setViewport(o.viewport);
    await page.emulateMediaFeatures([{ name: 'prefers-color-scheme', value: o.dark ? 'dark' : 'light' }]);
    page.on('console', (m) => { if (m.type() === 'error') notes.push(`console error: ${m.text().slice(0, 300)}`); });
    page.on('pageerror', (e) => notes.push(`page error: ${String(e.message || e).slice(0, 300)}`));
    page.on('requestfailed', (r) => notes.push(`request failed: ${r.url().slice(0, 200)} (${(r.failure() || {}).errorText || ''})`));
    page.on('response', (r) => { if (r.status() >= 400) notes.push(`HTTP ${r.status()}: ${r.url().slice(0, 200)}`); });
    const res = await page.goto(o.url, { waitUntil: 'networkidle2', timeout: 30e3 });
    if (o.wait) await new Promise((r) => setTimeout(r, o.wait));
    fs.mkdirSync(path.dirname(o.out), { recursive: true });
    if (o.selector) {
      const el = await page.$(o.selector);
      if (!el) throw new Error(`no element matches ${o.selector}`);
      await el.screenshot({ path: o.out });
    } else await page.screenshot({ path: o.out, fullPage: o.full });
    try { require(path.join(__dirname, 'ui-check.js')).markShot(process.cwd()); } catch {}   // the changed screens have been looked at
    return { status: res ? res.status() : null, notes, size: fs.statSync(o.out).size };
  } finally {
    await browser.close().catch(() => {});
    fs.rmSync(userDataDir, { recursive: true, force: true });
  }
}

if (require.main === module) {
  let o;
  try { o = parseArgs(process.argv.slice(2)); } catch (e) { console.error(e.message); process.exit(2); }
  shoot(o).then((r) => {
    console.log(`${o.out} (${o.viewport.width}×${o.viewport.height}${o.mobile ? ' mobile' : ''}${o.full ? ', whole page' : ''}, HTTP ${r.status}, ${Math.round(r.size / 1024)} KB)`);
    for (const n of r.notes.slice(0, 20)) console.log('  ' + n);
    console.log(`Look at it, then show it in the chat with: ![what it shows](${o.out})`);
  }, (e) => { console.error(`ana-screenshot: ${e.message}`); process.exit(1); });
}
module.exports = { parseArgs, shoot, ARGS };
