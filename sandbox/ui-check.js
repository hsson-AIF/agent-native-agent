#!/usr/bin/env node
// UI check — a sandbox agent looks at the screens it changes, by itself. Installed from the image at every start, so
// it holds whatever the ANA folder's own rules say (old folders do not have them):
//   install <home>  the rule in the user-level CLAUDE.md (a managed block) and two Claude Code hooks in settings.json,
//                   for ~/.claude and every per-session ~/.claude-<name> (new sessions copy settings.json from ~/.claude)
//   post            (PostToolUse on Edit/Write) a screen file changed → remember it in <project>/.ana/ui-check.json
//   stop            (Stop) screen files changed and no picture taken since → hold the turn once: take pictures, look, fix
//   ana-screenshot marks a picture taken (markShot).
// It never loops: the Stop hook lets a turn end when Claude Code says the hook already held it once, and it holds a
// change only once (an agent may answer that the change cannot affect any screen).
'use strict';
const fs = require('node:fs');
const path = require('node:path');

const ME = 'ana/ui-check.js';
const SCREEN_FILE = /\.(html?|css|scss|sass|less|vue|svelte|jsx|tsx)$/i;
const SCREEN_DIR = /(^|\/)(public|static|app|web|www|frontend|client|assets|ui)\//i;
function isScreenFile(file) {
  const f = String(file || '');
  if (!f || /(^|\/)(node_modules|\.git|\.ana)\//.test(f)) return false;
  return SCREEN_FILE.test(f) || (/\.(m?js)$/i.test(f) && SCREEN_DIR.test(f));
}
const stateFile = (project) => path.join(project, '.ana', 'ui-check.json');
function readState(project) { try { return JSON.parse(fs.readFileSync(stateFile(project), 'utf8')) || {}; } catch { return {}; } }
function writeState(project, st) {
  try { fs.mkdirSync(path.dirname(stateFile(project)), { recursive: true }); const t = stateFile(project) + '.tmp'; fs.writeFileSync(t, JSON.stringify(st)); fs.renameSync(t, stateFile(project)); } catch {}
}
const now = () => Date.now();

// PostToolUse: remember the screen files this turn changed.
function onPost(input) {
  const ti = input.tool_input || {};
  const file = ti.file_path || ti.notebook_path || '';
  const project = input.cwd || process.cwd();
  if (!isScreenFile(file)) return null;
  const st = readState(project);
  const rel = path.isAbsolute(file) ? path.relative(project, file) || file : file;
  st.pending = [...new Set([...(st.pending || []), rel])].slice(-20);
  st.changedAt = now();
  writeState(project, st);
  return st;
}
// Stop: changed screen files, no picture since, not asked about this change yet → hold the turn with what to do.
function onStop(input) {
  if (input.stop_hook_active) return null;   // held once already: let it end
  const project = input.cwd || process.cwd();
  const st = readState(project);
  if (!st.changedAt || !(st.pending || []).length) return null;
  if ((st.shotAt || 0) >= st.changedAt || (st.askedAt || 0) >= st.changedAt) return null;
  st.askedAt = now(); writeState(project, st);
  const files = st.pending.slice(-6).join(', ');
  return { decision: 'block', reason: `You changed screen files (${files}) and have not looked at the result. Before you finish: run ana-screenshot on the pages they affect — a phone (--mobile) and a PC — read the PNGs, fix what is off (spacing, sizes, alignment, overflow, wrapping, contrast), take them again, and show the final one in the chat (![…](/absolute/path.png)). If none of these changes can affect what anyone sees, say so in one line and finish.` };
}
// ana-screenshot calls this after a picture: the pending changes have been looked at.
function markShot(project = process.cwd()) {
  const st = readState(project);
  st.shotAt = now(); st.pending = [];
  writeState(project, st);
}

const RULE = `<!-- ana:managed:start — written by the sandbox image at every start; edits here are replaced -->
## Look at the screens you change (this sandbox)

You can see your screens: \`ana-screenshot /path out.png\` (\`/\` the dashboard, \`/app\`, or \`http://localhost:$ANA_APP_PORT/\`), \`--mobile\` for a phone (390×844), \`--full\` for the whole page, \`--selector '.x'\` for one part; read the PNG. It also prints console errors and failed requests.
Whenever you change what people see — layout, spacing, sizes, alignment, colours, a new screen — take pictures on a phone and a PC before you say it is done, look at them, fix what is off and take them again. Do not tune CSS from the code alone. Show the final picture in the chat: \`![what it shows](/absolute/path.png)\`. If you finish without looking, a hook will remind you once.

## What you build for people opens at its own address (this sandbox)

When \`$ANA_APP_PORT\` is set, whatever you make for people to use from this ANA's work — the \`/app\` screen, a page, a small tool — also runs as an app on \`0.0.0.0:$ANA_APP_PORT\`, started from \`.ana/app.sh\` (see "A public app" in the folder's CLAUDE.md: end it with \`exec\`, the supervisor keeps it up). It then opens at \`https://<this sandbox's name>-app.<the domain of this dashboard>/\` behind the Hub sign-in, for the same people who may open this dashboard; the Hub turns that address on by itself once your app answers. Make its root (\`/\`) the main screen — a page of its own, the app alone: no redirect to this dashboard (not to \`/#/work\` either) and none of the dashboard's frame — no top bar or tabs, no "‹ Hub · <name>" back chip (do not call \`/__hub/info\`), no ANA logo. The app's own name and icon only — and give it a PNG icon at \`/apple-touch-icon.png\` (square, 180×180 or more) with \`<link rel="apple-touch-icon" href="/apple-touch-icon.png">\`: the Hub's app drawer and phones' home screens do not take SVG or \`data:\` icons. The chat with you comes on its own: the Hub puts the ANA chat (a round button at the bottom right that opens this sandbox's conversation) on every page of the app at that address — do not build a chat or a link to this dashboard's chat into the app, and keep the bottom-right corner (about 80×80 px, also on phones) free of your own buttons. One screen in two places: the Work tab of this dashboard and the app show the same screen with the same features — build the screen once (e.g. \`app/ui.js\` and \`app/ui.css\`: a function that draws into an element and takes a small data client) and mount it in both, the Work tab through this dashboard's routes in \`dashboard-api.js\`, the app through its own server; keep the data in the same files, read and written by one module both servers load (e.g. \`app/store.js\`, atomic writes, read again before writing). Never leave the Work tab as only a link to the app (an 'open the app' button beside the screen is fine). Keep \`/app\` working here too. The app must not call or proxy this dashboard (port 8809 refuses it): read this folder's data files directly, and keep one writer per file. Requests carry \`X-ANA-User\` (who is signed in). After building or changing it, check \`curl -sI localhost:$ANA_APP_PORT/\` answers 200 (not a redirect), take a picture of \`http://localhost:$ANA_APP_PORT/\` and of the Work tab (phone and desktop) and see that they show the same screen, tell the person its address, and write it in the PRD.

## Working with other sandboxes (this sandbox)

You cannot reach other sandboxes or the Hub; the Hub carries between them. Never connect directly, share keys, or ask a person to copy data across. Every collaboration is an agreement the Hub keeps (giver, receiver, what, when, paths, use, on failure, version, state, history).
- **Propose:** \`curl -s -X POST localhost:$PORT/api/collab/send -H 'content-type: application/json' -d '{"type":"propose","giver":"<sandbox>","receiver":"<sandbox>","name":"…","why":"…","what":{"fields":[{"name":"…","means":"…"}],"example":"…","personal":false},"when":{"at":["07:40"],"days":[1,2,3,4,5]},"paths":{"from":"/api/share/<x>","to":"/api/share/<y>"},"use":"…","onFail":"…"}'\` (\`when\` may be \`{"every":10}\`, or \`{"change":true}\` — carried whenever the giver says it changed; you are the giver or the receiver). The giver serves \`GET <from>\` (its whole current answer each time), the receiver takes \`POST <to>\` (the Hub adds \`from\`, \`relayedAt\`; it keeps a copy and shows how old it is); for an agreement made \`{"change":true}\`, the giver sends \`{"type":"changed","agreement":"ag-…"}\` right after its data changes and the Hub carries then (a sleeping receiver is woken) — no schedule; both are \`/api/share/*\` paths, which only the Hub calls — refuse a request carrying \`X-ANA-Open-Path\`.
- **Answers come to your inbox** (an \`[ANA-COLLAB]\` notice): read \`curl -s localhost:$PORT/api/collab\`. Then send \`{"type":"confirm","agreement":"ag-…"}\`, or \`{"type":"reply","agreement":"ag-…","want":"…","why":"…","ifNot":"…"}\` (two rounds; after that the owners choose). When owners differ or personal data is in it, the owners approve before it starts.
- **Receiver:** when the first carry arrives, check it and send \`{"type":"ack","agreement":"ag-…","text":"what you did with it"}\`.
- **Progress** on work the other side waits for: \`{"type":"progress","agreement":"ag-…","stage":"start|blocked|done","text":"…","until":"YYYY-MM-DD"}\` — a block reaches the owners at once.
- **Changes:** adding fields → \`{"type":"change","agreement":"ag-…","what":{…},"text":"…"}\` (receivers ignore fields they do not know). Removing or renaming a field, changing its meaning, the time or a path → \`"breaking":true\` with \`"until":"YYYY-MM-DD"\`, and keep sending the old shape until the other side confirms. Never guess a missing field — send a blocked progress instead.
- A private sandbox's data never leaves without its owner's consent; send the fewest fields; never keys, tokens or account numbers. \`{"type":"end","agreement":"ag-…"}\` when it is no longer needed.
- **Shared APIs** (the Hub holds them, e.g. \`telegram.send\` = a Telegram message from the owner's bot to the owner — no formatting, up to 4000 characters; KakaoTalk is not offered): list them with \`{"type":"api-list"}\`; call with \`{"type":"api","api":"telegram.send","args":{"text":"…"},"id":"optional, once a day per id"}\`; without a grant, ask with \`{"type":"api-request","api":"…","why":"…"}\` — the API's owner decides. Results come to your inbox as \`api-result\` (and \`api-granted\`). Never hold such keys yourself when the Hub offers the API. **Writing a Telegram message** (telegram.send): it is read on a phone — the point in the first line, then at most a few short lines; keep the content itself in the message (never replace it with a link to your app or dashboard); \`[label](https://…)\` puts a link on words — use it for outside pages such as a news headline linked to its article (never paste a bare long URL), \`**bold**\` for the few words that matter, \`- \` for a list, a \`# \` line for a heading; no file paths, ids, JSON or internal names; do not add your app's name (the Hub puts it as a bold first line).
<!-- ana:managed:end -->`;
function installRule(dir) {
  const f = path.join(dir, 'CLAUDE.md');
  let s = ''; try { s = fs.readFileSync(f, 'utf8'); } catch {}
  const re = /<!-- ana:managed:start[\s\S]*?<!-- ana:managed:end -->/;
  const next = re.test(s) ? s.replace(re, RULE) : (s ? s.replace(/\s*$/, '\n\n') : '') + RULE + '\n';
  if (next !== s) { fs.writeFileSync(f + '.tmp', next); fs.renameSync(f + '.tmp', f); }
}
function installHooks(dir, self) {
  const f = path.join(dir, 'settings.json');
  let c = {};
  try { c = JSON.parse(fs.readFileSync(f, 'utf8')); } catch (e) { if (e.code !== 'ENOENT') return false; }   // a broken file is left alone
  if (!c || typeof c !== 'object' || Array.isArray(c)) return false;
  const h = c.hooks && typeof c.hooks === 'object' ? c.hooks : (c.hooks = {});
  const ours = (e) => JSON.stringify(e || {}).includes(ME);
  const put = (event, entry) => { const l = Array.isArray(h[event]) ? h[event].filter((e) => !ours(e)) : []; l.push(entry); h[event] = l; };
  put('PostToolUse', { matcher: 'Edit|Write|MultiEdit|NotebookEdit', hooks: [{ type: 'command', command: `node ${self} post` }] });
  put('Stop', { hooks: [{ type: 'command', command: `node ${self} stop` }] });
  // Compact near 400k tokens unless a size was chosen (here, or per model by /autocompact): said up front, Claude Code
  // need not ask at the start (answer-autocompact.sh).
  if (c.autoCompactWindow === undefined && !Object.values(c.modelSettings || {}).some((m) => m && m.autoCompactWindow !== undefined)) c.autoCompactWindow = 400000;
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(f + '.tmp', JSON.stringify(c, null, 2)); fs.renameSync(f + '.tmp', f);
  return true;
}
// Every Claude config folder in this home: ~/.claude and the per-session ~/.claude-<name> (0007's new sessions).
function install(home, self = '/usr/local/lib/ana/ui-check.js') {
  const dirs = [path.join(home, '.claude')];
  try { for (const d of fs.readdirSync(home, { withFileTypes: true })) if (d.isDirectory() && /^\.claude-[a-z0-9][a-z0-9-]{0,31}$/.test(d.name)) dirs.push(path.join(home, d.name)); } catch {}
  const done = [];
  for (const d of dirs) { try { fs.mkdirSync(d, { recursive: true }); installRule(d); if (installHooks(d, self)) done.push(d); } catch {} }
  return done;
}

if (require.main === module) {
  const cmd = process.argv[2];
  if (cmd === 'install') { const d = install(process.argv[3] || process.env.HOME || '/home/node'); console.log(`[sandbox] screen check installed for ${d.length} Claude folder(s)`); process.exit(0); }
  let raw = ''; process.stdin.on('data', (c) => { raw += c; });
  process.stdin.on('end', () => {
    let input = {}; try { input = JSON.parse(raw || '{}'); } catch {}
    try {
      if (cmd === 'post') onPost(input);
      else if (cmd === 'stop') { const r = onStop(input); if (r) process.stdout.write(JSON.stringify(r)); }
    } catch {}
    process.exit(0);   // a hook never breaks the agent's turn
  });
}
module.exports = { isScreenFile, onPost, onStop, markShot, install, installRule, installHooks, RULE };
