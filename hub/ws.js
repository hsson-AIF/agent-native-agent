'use strict';
// Minimal WebSocket server side (RFC 6455) for the Hub ↔ Machine agent link.
// Text and binary messages, ping/pong, close. No extensions. Dependency-free like the rest of ANA.
const crypto = require('crypto');
const { EventEmitter } = require('events');

const GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const MAX_MESSAGE = 4 * 1024 * 1024; // stream chunks are ≤64 KiB (base64 ~88 KiB); setup logs are lines
const MAX_FRAGMENTS = 1024;

function accept(req, socket, head) {
  const key = req.headers['sec-websocket-key'];
  if (!key || String(req.headers.upgrade || '').toLowerCase() !== 'websocket') {
    socket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n');
    return null;
  }
  const acceptKey = crypto.createHash('sha1').update(key + GUID).digest('base64');
  socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n' +
    `Sec-WebSocket-Accept: ${acceptKey}\r\n\r\n`);
  socket.setNoDelay(true);
  const ws = new Socket(socket);
  if (head && head.length) ws._onData(head);
  return ws;
}

class Socket extends EventEmitter {
  constructor(socket) {
    super();
    this.socket = socket;
    this.buf = Buffer.alloc(0);
    this.frags = [];
    this.fragOp = 0;
    this.open = true;
    socket.on('data', (d) => this._onData(d));
    socket.on('close', () => this._closed());
    socket.on('error', () => this._closed());
  }
  _closed() {
    if (!this.open) return;
    this.open = false;
    this.emit('close');
  }
  _onData(d) {
    if (!this.open) return;
    this.buf = this.buf.length ? Buffer.concat([this.buf, d]) : d;
    if (this.buf.length > MAX_MESSAGE + 14) return this.close(1009);
    for (;;) {
      const b = this.buf;
      if (b.length < 2) return;
      const fin = (b[0] & 0x80) !== 0;
      const op = b[0] & 0x0f;
      const masked = (b[1] & 0x80) !== 0;
      let len = b[1] & 0x7f;
      let off = 2;
      if (len === 126) { if (b.length < 4) return; len = b.readUInt16BE(2); off = 4; }
      else if (len === 127) {
        if (b.length < 10) return;
        const hi = b.readUInt32BE(2);
        if (hi !== 0) return this.close(1009);
        len = b.readUInt32BE(6); off = 10;
      }
      if (len > MAX_MESSAGE) return this.close(1009);
      if (!masked) return this.close(1002); // clients must mask
      if (op >= 0x8 && (len > 125 || !fin)) return this.close(1002); // control frames are short and unfragmented
      if (b.length < off + 4 + len) return;
      const mask = b.subarray(off, off + 4);
      const payload = Buffer.from(b.subarray(off + 4, off + 4 + len));
      for (let i = 0; i < payload.length; i++) payload[i] ^= mask[i & 3];
      this.buf = b.subarray(off + 4 + len);
      this._frame(fin, op, payload);
      if (!this.open) return;
    }
  }
  _frame(fin, op, payload) {
    if (op === 0x8) { this.close(); return; }
    if (op !== 0x0 && op !== 0x1 && op !== 0x2 && op !== 0x9 && op !== 0xA) { this.close(1002); return; }
    if (op === 0x9) { this._send(0xA, payload); return; }
    if (op === 0xA) { this.emit('pong'); return; }
    if (op === 0x1 || op === 0x2) {
      if (fin) { this.emit('message', op === 0x1 ? payload.toString('utf8') : payload); return; }
      this.fragOp = op; this.frags = [payload]; this.fragBytes = payload.length; return;
    }
    if (op === 0x0) {
      if (!this.fragOp) return this.close(1002);
      this.frags.push(payload);
      this.fragBytes += payload.length;
      if (this.fragBytes > MAX_MESSAGE || this.frags.length > MAX_FRAGMENTS) return this.close(1009);
      if (fin) {
        const all = Buffer.concat(this.frags);
        const op0 = this.fragOp;
        this.frags = []; this.fragOp = 0; this.fragBytes = 0;
        this.emit('message', op0 === 0x1 ? all.toString('utf8') : all);
      }
    }
  }
  _send(op, payload) {
    if (!this.open) return false;
    const len = payload.length;
    let header;
    if (len < 126) { header = Buffer.from([0x80 | op, len]); }
    else if (len < 65536) { header = Buffer.alloc(4); header[0] = 0x80 | op; header[1] = 126; header.writeUInt16BE(len, 2); }
    else { header = Buffer.alloc(10); header[0] = 0x80 | op; header[1] = 127; header.writeUInt32BE(0, 2); header.writeUInt32BE(len, 6); }
    return this.socket.write(Buffer.concat([header, payload]));
  }
  send(text) { return this._send(0x1, Buffer.from(String(text), 'utf8')); }
  ping() { return this._send(0x9, Buffer.alloc(0)); }
  get bufferedAmount() { return this.socket.writableLength; }
  close(code = 1000) {
    if (!this.open) return;
    const p = Buffer.alloc(2); p.writeUInt16BE(code, 0);
    try { this._send(0x8, p); } catch {}
    this.open = false;
    this.socket.end();
    setTimeout(() => this.socket.destroy(), 1000).unref();
    this.emit('close');
  }
}

module.exports = { accept };
