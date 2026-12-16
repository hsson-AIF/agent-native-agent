// gzipWhenAccepted (channel-core.js): pages, scripts and JSON go out gzipped when the browser asks; the event
// stream, other encodings, non-200s, HEAD and clients that do not ask get the body as it is.
const { test } = require('node:test');
const assert = require('node:assert');
const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const zlib = require('node:zlib');
const { gzipWhenAccepted } = require('./channel-core.js');

test('gzip: JSON, piped files and implicit headers compressed; SSE, 404, HEAD and plain clients not', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gz-'));
  const page = path.join(dir, 'page.html');
  fs.writeFileSync(page, '<!doctype html>' + '<p>안녕 hello</p>'.repeat(20000));
  const big = { items: Array.from({ length: 2000 }, (_, i) => ({ i, text: '할 일 ' + i })) };
  const srv = http.createServer((req, res) => {
    gzipWhenAccepted(req, res);
    if (req.url === '/json') { res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' }); return res.end(JSON.stringify(big)); }
    if (req.url === '/page') { res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-cache' }); return fs.createReadStream(page).pipe(res); }
    if (req.url === '/implicit') { res.setHeader('content-type', 'text/plain'); res.setHeader('content-length', '5'); return res.end('hello'); }
    if (req.url === '/sse') { res.writeHead(200, { 'content-type': 'text/event-stream' }); res.write('data: 1\n\n'); return setTimeout(() => res.end('data: 2\n\n'), 20); }
    if (req.url === '/png') { res.writeHead(200, { 'content-type': 'image/png' }); return res.end(Buffer.from([1, 2, 3])); }
    if (req.url === '/pre') { res.writeHead(200, { 'content-type': 'application/json', 'content-encoding': 'br' }); return res.end('x'); }
    res.writeHead(404, { 'content-type': 'application/json' }); res.end('{"error":"not found"}');
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const get = (p, { gzip = true, method = 'GET' } = {}) => new Promise((resolve, reject) => {
    http.get({ host: '127.0.0.1', port: srv.address().port, path: p, method, headers: gzip ? { 'accept-encoding': 'gzip, deflate, br' } : {} }, (res) => {
      const c = []; res.on('data', (b) => c.push(b)); res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, raw: Buffer.concat(c) }));
    }).on('error', reject);
  });
  try {
    let r = await get('/json');
    assert.strictEqual(r.headers['content-encoding'], 'gzip'); assert.match(r.headers.vary, /Accept-Encoding/);
    assert.deepStrictEqual(JSON.parse(zlib.gunzipSync(r.raw)), big);
    assert.ok(r.raw.length < JSON.stringify(big).length / 4, 'much smaller');
    r = await get('/page');
    assert.strictEqual(r.headers['content-encoding'], 'gzip'); assert.strictEqual(r.headers['cache-control'], 'no-cache');
    assert.strictEqual(zlib.gunzipSync(r.raw).toString(), fs.readFileSync(page, 'utf8'), 'a piped file, whole');
    r = await get('/implicit');
    assert.strictEqual(r.headers['content-encoding'], 'gzip'); assert.strictEqual(r.headers['content-length'], undefined, 'the old length is dropped');
    assert.strictEqual(zlib.gunzipSync(r.raw).toString(), 'hello');
    r = await get('/sse');
    assert.strictEqual(r.headers['content-encoding'], undefined); assert.strictEqual(r.raw.toString(), 'data: 1\n\ndata: 2\n\n');
    for (const p of ['/png', '/nope']) { r = await get(p); assert.strictEqual(r.headers['content-encoding'], undefined, p); }
    r = await get('/pre'); assert.strictEqual(r.headers['content-encoding'], 'br', 'already encoded: left alone');
    r = await get('/json', { gzip: false });
    assert.strictEqual(r.headers['content-encoding'], undefined); assert.deepStrictEqual(JSON.parse(r.raw), big);
    r = await get('/json', { method: 'HEAD' }); assert.strictEqual(r.headers['content-encoding'], undefined);
  } finally { srv.close(); fs.rmSync(dir, { recursive: true, force: true }); }
});
