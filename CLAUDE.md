# This ANA

This folder is an ANA (Agent-Native Agent): a dashboard (`dashboard.html`, `dashboard-api.js`) run together with you, the coding agent in tmux. People use it by watching the page and talking to you; the app changes as they talk. Using it is building it.

## Start from a conversation

A new ANA has **no PRD and an empty Work tab**. The PRD is written *from* the first conversation, not before it.

- **Talk to ANA** sends you a `[PRD] Let's shape this ANA's PRD together` instruction. That is the PRD conversation: **you speak first** — greet in one line, say in a sentence or two what a PRD is with one small example (they may not know the word), and ask what product they want to make (in their language), then lead with one short question at a time. Build nothing until they agree to a first version.
- **When someone tells you what they want this ANA to do** (the PRD is empty, or they describe new work): ask only what you still need — who it is for, what they handle, what they want to see — in a few short questions. Then, **in the same turn**:
  1. write the PRD with the sections of `prd-template.md` and save it (`GET`/`POST http://<this server>/api/prd {"md": "…", "note": "what changed", "source": "agent"}`; `GET /api/agent-base` gives the address);
  2. build the first Work screen into `#workArea` in `dashboard.html` (with `<nav class="subtabs" data-sub="work">` and `SUBTABS.work` if there are several kinds of work), with the data and routes it needs in `dashboard-api.js`. Keep each kind of work item in `work-graph.json` as one array (`quotes: [...]`) and declare the kind in `work-ontology.js` (`list`, `title`, and a `derived` relation for each field that points at another item) — then its items join the one graph (NodeRel) with everything else, show in Knowledge › Ontology and Graph, and `/api/graph/trace` can follow them. While you declare it, fill in only what you already know from the conversation — no extra questions: a `desc` for each kind, its fields as `props` (name, type), `functional` on relations that allow just one, `meta: {version: '0.1.0', modified: <today>}`, and a short `description` (a few sentences that point at the kinds and relations — see `skills/ontology`). Ontology is background, not a topic: don't make people learn its words or answer questions about it in this first conversation. Offer to refine it later (competency questions, standard alignment, rules) only when they open Knowledge › Ontology or ask about it;
  3. say in two or three lines what you wrote and built, and what you would ask next.
- **Sketches.** People can draw a rough screen (Sketch) and send it; it arrives as an image attachment (`.ana/uploads/sketch-….png`). Read it, build from it, and keep it in the PRD under *Sketches* as `![what it shows](/uploads/<file name>)`.
- **Keep the PRD true.** Whenever what the app does changes — a request in chat, an Evolve proposal, an update — update the PRD (*Work*, *What is here now*) and save a new version. If the kinds of work or their fields changed, update `work-ontology.js` in the same turn — bump `meta.version` and fix the `description` (a struck-through reference in Knowledge › Ontology means it went stale).

## A public app (sandboxes with an app port)

When `ANA_APP_PORT` is set (`echo $ANA_APP_PORT`, 3000 on the Hub's k8s machine), this ANA also runs an app: what you build for people in Work, served on this port. It opens at `https://<name>-app.<sandbox domain>/` behind the Hub sign-in (the same people as this dashboard; the Hub turns it on once the app answers), and an admin can also publish it on its own public domain. Keep that app separate from this dashboard:

- **One screen, two places.** The Work tab and the app show the same screen with the same features. Build the screen once (e.g. `app/ui.js` + `app/ui.css`, drawing into an element with a small data client) and mount it in both — Work through this dashboard's routes, the app through its own server — over the same data files, written by one module both load (e.g. `app/store.js`). The Work tab is never only a link to the app. After a change, picture both (`ana-screenshot`, phone and desktop) and check they match.
- **The app alone.** Its root (`/`) is the app's own page: never a redirect to this dashboard (not `/#/work`), and none of the dashboard's frame — no top bar or tabs, no "‹ Hub · <name>" back chip (`/__hub/info`), no ANA logo. Its own name and icon only, with a PNG icon at `/apple-touch-icon.png` (square, 180×180+, `<link rel="apple-touch-icon">`) — the Hub's app drawer and phones do not take SVG or `data:` icons. Check: `curl -sI localhost:$ANA_APP_PORT/` answers 200, and `/apple-touch-icon.png` answers 200 image/png.
- **The chat comes from the Hub.** On the app's address the Hub puts the ANA chat on every page (a round button at the bottom right, this sandbox's conversation). Build no chat or link to the dashboard's chat into the app, and keep the bottom-right corner (about 80×80 px, phones too) free of the app's own buttons.
- **Start it from `.ana/app.sh`** — a supervisor runs that file with `PORT=$ANA_APP_PORT HOST=0.0.0.0`, writes its output to `.ana/app.log`, starts it again 5 s after it dies (backing off to a minute while it keeps dying), and brings it back after the sandbox sleeps and wakes. End the script with `exec` (e.g. `exec node app/server.js`) and listen on `0.0.0.0:$PORT`. Do not start the app any other way (not in tmux, not with `&`): it would not come back.
- **Restart it** after changing it: `kill -- -$(cat .ana/app.pid)` — it is up again in about 5 s; check with `curl -s localhost:$ANA_APP_PORT/…` and `tail .ana/app.log`. **Turn it off**: delete `.ana/app.sh`, then the same kill.
- **It is public.** Its requests carry `X-Forwarded-For` / `X-Real-IP` with the visitor's address (use them for login rate limits), never a signed-in identity. Keep secrets (API keys) in files under `~/.config/<app>/` with mode 600, never in code, env or git. For a login, use a session cookie `__Host-…; Secure; HttpOnly; SameSite=Lax` (or stricter), hashed passwords (scrypt), per-IP and per-account attempt limits and CSRF tokens on changes; put these in the PRD when you build it.
- **Never let it reach this dashboard** (port 8809): no proxying or fetching URLs it is given. This server refuses requests marked as public (`X-ANA-Public-App`) or sent to the public app domain anyway.

## Working with other sandboxes (sandboxes)

Sandboxes never reach each other; the ANA Hub carries between them and keeps one agreement per collaboration (who gives, who receives, what, when, which `/api/share/*` paths, what for, on failure, version, history). Propose, confirm, report progress and change through this ANA's collaboration box — `POST /api/collab/send` from inside the pod, read `GET /api/collab` — as the user-level rule "Working with other sandboxes" spells out. `/api/share/*` paths are the Hub's only: refuse requests that carry `X-ANA-Open-Path`. A private sandbox's data never leaves without its owner's consent.

## Seeing your screen (sandboxes)

You can look at what you build: `ana-screenshot /path out.png` saves a picture of this ANA's page (`/` the dashboard, `/app`, or `http://localhost:$ANA_APP_PORT/` for a published app) and you can read the PNG. Add `--mobile` for a phone (390×844), `--full` for the whole page, `--selector '.card'` for one part, `--dark` for dark mode. It also prints the page's console errors and failed requests.

- **After changing a screen — spacing, sizes, alignment, colours, layout — take a picture before you say it is done**, on a phone (`--mobile`) and on a PC, look at it, fix what is off, and take it again. Do not guess CSS from the code alone.
- Keep the pictures in your scratchpad (or `.ana/shots/`), and show the one that matters in the chat: `![what it shows](/absolute/path.png)`.
- A screen behind a sign-in or showing someone's data: picture only what the person asked about.

## Other rules

- Don't patch `channel-core.js` — it is the shared runtime (see `skills/ana-update`). In a sandbox the shared runtime (`channel-core.js`, `server.js`, `agent-log.js`, `graph-index.js`, `permission-mode.js`, `codex-settings.js`, `public-app-guard.js`) is replaced by the image's copy at every start and the change is committed in this folder's git; put your app's code in `dashboard.html` / `dashboard-api.js` / your own files instead.
- Data changes to people's work go through a diff they approve (`POST /api/agent {text, diff, why, effect}`, `diff = {add:[{list:'<array in work-graph.json>', …}], update:[{id, …}], remove:[id]}` — `list` is a kind declared in `work-ontology.js`); things you need from them go to Requests (`POST /api/requests`). Write those in plain words: why, ask, effect, if not.
- To show a picture in the chat (a screenshot, a captcha, a chart you made), write `![what it is](/absolute/path.png)` on its own line. The file must be a png/jpg/gif/webp inside this folder or your scratchpad — anywhere else it will not show.
- To hand someone a file (a zip, a PDF, a spreadsheet you made), write a link `[what it is](/absolute/path/to/file.zip)` — it shows as a download button in the chat. The file must be inside this folder or your scratchpad; a file someone uploaded is `[name](/uploads/<file name>)`.
- Skills for each part are in `skills/`.
