// Collaboration box (ANA Hub agreements, docs: the user-level rule "Working with other sandboxes"): sandboxes never
// reach each other or the Hub; each keeps an outbox the Hub collects and an inbox the Hub fills.
//   .ana/collab/outbox.jsonl  — what this ANA's agent sent (POST /api/collab/send, from inside the pod only)
//   .ana/collab/inbox.jsonl   — what the Hub brought (POST /api/share/collab/inbox, the Hub only)
//   .ana/collab/state.json    — { seq, noted } (last outbox number, last inbox line the agent was told of)
'use strict';
const fs = require('node:fs');
const path = require('node:path');

const TYPES = ['propose', 'reply', 'confirm', 'ack', 'progress', 'change', 'changed', 'end', 'api', 'api-request', 'api-list'];   // api*: the Hub's shared APIs, no agreement; changed: the giver's data changed (an agreement 'on change')
const MAX_LINE = 16 << 10, KEEP = 500;

function createCollabBox(dir) {
  const OUT = path.join(dir, 'outbox.jsonl'), IN = path.join(dir, 'inbox.jsonl'), ST = path.join(dir, 'state.json');
  const ensure = () => fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const read = (f) => { try { return fs.readFileSync(f, 'utf8').split('\n').filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean); } catch { return []; } };
  const state = () => { try { return JSON.parse(fs.readFileSync(ST, 'utf8')); } catch { return { seq: 0, noted: 0 }; } };
  const saveState = (s) => { ensure(); fs.writeFileSync(ST + '.tmp', JSON.stringify(s), { mode: 0o600 }); fs.renameSync(ST + '.tmp', ST); };
  const append = (f, items) => {
    ensure();
    fs.appendFileSync(f, items.map((x) => JSON.stringify(x) + '\n').join(''), { mode: 0o600 });
    const all = read(f); if (all.length > KEEP * 2) fs.writeFileSync(f, all.slice(-KEEP).map((x) => JSON.stringify(x) + '\n').join(''), { mode: 0o600 });
  };
  return {
    // the agent sends one message: { type, agreement?, … } — numbered, kept for the Hub to collect
    send(msg) {
      if (!msg || typeof msg !== 'object' || Array.isArray(msg)) throw new Error('a JSON object');
      if (!TYPES.includes(msg.type)) throw new Error(`type: ${TYPES.join(' | ')}`);
      if (msg.type === 'api' || msg.type === 'api-request') {
        if (!/^[a-z][a-z0-9-]*\.[a-z][a-z0-9-]*$/.test(String(msg.api || ''))) throw new Error('api: the API name, e.g. telegram.send (see {"type":"api-list"})');
        if (msg.type === 'api' && (!msg.args || typeof msg.args !== 'object' || Array.isArray(msg.args))) throw new Error('args: an object');
      } else if (msg.type !== 'propose' && msg.type !== 'api-list' && !/^ag-[0-9a-f]{8}$/.test(String(msg.agreement || ''))) throw new Error('agreement: the id the Hub gave (ag-xxxxxxxx)');
      const line = JSON.stringify(msg); if (line.length > MAX_LINE) throw new Error('too long (16 KB)');
      const s = state(); s.seq += 1; saveState(s);
      const item = { ...msg, seq: s.seq, at: new Date().toISOString() };
      append(OUT, [item]);
      return item;
    },
    outbox(after = 0) { return read(OUT).filter((x) => Number(x.seq) > Number(after)).slice(0, 100); },
    // what the Hub brought; returns how many were new
    inbox(items) {
      const list = (Array.isArray(items) ? items : []).filter((x) => x && typeof x === 'object' && typeof x.type === 'string').slice(0, 100)
        .map((x) => ({ ...x, got: new Date().toISOString() })).filter((x) => JSON.stringify(x).length <= MAX_LINE);
      if (list.length) append(IN, list);
      return list.length;
    },
    // for the agent: the latest of both
    view() { return { outbox: read(OUT).slice(-50), inbox: read(IN).slice(-50) }; },
    // inbox lines the agent has not been told of yet (by position), and marking them told
    unnoted() { const all = read(IN), n = state().noted || 0; return { items: all.slice(n), upto: all.length }; },
    noted(upto) { const s = state(); s.noted = upto; saveState(s); },
  };
}

module.exports = { createCollabBox, TYPES };
