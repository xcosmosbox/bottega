# Changelog

The packages version together. Each entry says what changed for a person
using bottega; the commit log says why.

## Unreleased

- **Core reaches the world through three seams.** What it keeps is written
  on the store's disk (`Store.disk`, the machine's files unless a host says
  otherwise), a service is asked through `request` (`curl` on a machine,
  `fetch` without one), and an app that needs the machine says
  `machine: true`, which a host without one refuses. Apps reach the disk as
  `ctx.disk`; `shared` takes it as a third argument. On a machine nothing
  moves: the same files in the same places, the same `curl`.
- **A session's snapshot is replaced whole.** `workspace.json` and every
  other file core writes whole are written beside and renamed over, so a
  write that fails leaves the last one.
- **A step whose answer the output limit cut no longer leaves every later
  request one token to answer in.** The answer that stood carried what all of
  the step's requests cost, and pi-ai reads the last answer's usage as the
  size of the prompt when it fits the output limit to the window. Two
  requests of half a million tokens read as more than a 1M window, so every
  request after was let write one token, and the session ended as cut at the
  output limit. The answer now keeps its own usage; the run's bill still
  counts every request.
- **bottega in a Cloudflare Durable Object.** `hosts/workers` holds one
  session for each object, written on the object's SQLite and stepped by
  bottega's own loop, so a session outlives an eviction or a deploy.
  `hosts/workers/example` is a whole Worker that runs without a key.

## 0.3.11 — 2026-12-01

- **`bottega.cjs` goes into a Latin-1 host.** Raft's single-file Computer
  keeps every file it carries in Latin-1 and refused 0.3.10's, because the
  trace viewer's page script held five characters above U+00FF. The script
  now writes them as escapes, so the page looks the same.

## 0.3.10 — 2026-12-01

- **bottega in one file.** The package now has `bottega.cjs`
  (`@botiverse/bottega/bottega.cjs`): the whole command line in one
  CommonJS file with its npm packages inside, which runs from any
  directory. A host that carries bottega in its own executable, such as a
  single-file Raft Computer, runs it with its own Node, so bottega needs no
  separate install there. The app manifests bottega ships are now part of
  its code, not files read from beside it.

## 0.3.9 — 2026-11-30

- **A send Raft holds shows why.** When a message comes in after the
  agent read a conversation, Raft keeps the agent's reply as a draft and
  prints the new message with the commands to send, change or drop the
  draft. bottega kept only the refusal, so the agent read the conversation
  again before it could answer. That text now shows in the conversation's
  window, for `send` and for `cli`, and the agent answers at its next step.

## 0.3.8 — 2026-11-30

- **A fired Raft reminder wakes the agent again.** Its row counts
  `1 fired, not acked`, not `1 unread`, so the raft app listed nothing
  and the wake started no turn. The app now takes every count Raft gives
  (a reminder's, `3 unread (1 from while muted)`, `2 new, not yet
  delivered`). It also lists an App item of the Computer's, such as a
  cleaner's note, which has no `read:` line, only `do:` and `dismiss:`.
  Reading one shows its row, with what to do and how to put it away.

## 0.3.7 — 2026-11-30

- **The raft app reads Raft's current inbox rows.** Raft now writes a wake
  in the rows `raft inbox check` prints, and puts a row's preview on a line
  of its own above its `read:` command. bottega read neither: on a Computer
  from staging, an agent saw no direct message and no app item, and `check`
  answered "nothing waiting" with an onboarding task in the list. Both
  writings are read now, the older one too, with apps' items and the framed
  previews behind `│ `. A muted conversation's `(oldest first)` is no longer
  taken into its command, and `latest just now` no longer names a sender.

## 0.3.6 — 2026-11-30

- **A session nobody gave a size gets its model's whole window, as pi gives
  one.** A new session under `bottega serve` with no `context` and no
  `defaults.context` had 64,000 tokens, and `bottega run` 256,000, whatever
  the model could hold. Both now take the model's window from the catalog:
  262,144 for qwen3.8-27b, a million for DeepSeek V4 Flash and Claude Opus
  5.5. A model with no known window keeps 256,000. A host's `context`,
  `defaults.context`, `--context` and `bottega set --context` still choose a
  size.
- **A session taken up again works within the size its host names then.**
  `resume` takes the host's `context`, else the home's `defaults.context`,
  else the default, as `open` does; a session keeps no size of its own
  between two lives. A host that removes `defaults.context` puts its
  sessions back on the default at their next `resume`, where before they
  stayed at the last size it named.
- **A pause past the cache's five minutes draws the screen whole on every
  model.** On a model priced per token, a cold cache gave the history way
  only once sending it again cost more than two cents, so a cheap model
  could send a long history again at full prefill time after every pause.
  Now a cold cache draws the screen whole wherever it happens, as it already
  did on a local model.
- **A warm history gives way by each model's own prices, with no fixed
  amount.** It was kept until reading it again cost more than writing a
  screen plus two cents, the same two cents on every model. Now it is kept
  until what the requests since the last screen paid to read it again
  reaches what a screen costs: writing it, and the model's answers and
  reasoning it drops, priced at the model's output price, since no app holds
  them. At 600 tokens a step, 180 of them the model's, the history now gives
  way after about 24 steps on qwen3.8-27b (34 before), 141 on DeepSeek V4
  Flash (about 260) and 79 on Claude Opus 5.5 (41).

## 0.3.5 — 2026-11-29

- **A context at the model's whole window no longer warns that the model
  sizes the screen.** Its reply comes out of that window, as any agent's
  does.
- **`defaults.context` in `~/.bottega/settings.json` sets the context a new
  session works within**, in tokens. A session's own choice still wins, and
  without either a session under `bottega serve` keeps 64,000. A session
  taken up again under `bottega serve` takes the context its home names then,
  or the host's `context` on `resume`, so a host that keeps an agent's
  settings in a home of its own can change the size between two lives of a
  session.

## 0.3.4 — 2026-11-29

- **The screen gets the room the context asks for again.** Since 0.3.0, a
  model whose catalog entry allows a very long reply had that whole
  allowance held back from the screen, though no request asks for more
  than 32,000 tokens. qwen3.8-27b, listed at 235,929 in a 262,144 window,
  was left a screen of about 7,800 tokens in a 64k context instead of about
  34,000, and scored 6.63 instead of 7.88 on Raft's reading-the-room stage.
  The reply's reserve is now what a request can produce. Where a model's own
  window still sizes the screen below the context, a session says so once
  when it starts.

## 0.3.3 — 2026-11-29

- **A host's session taken up again takes the host's first input.** Under
  `bottega serve`, a session resumed while it held an event no step had seen
  (its process ended mid-step) started a turn of its own, so the host's first
  `prompt` was refused as `busy`, and Raft reported the agent as failing to
  start. The session now waits for the host's first input, and the turn that
  input starts shows the old event too.
- **`bottega serve` says what the agent saw.** After each step's `step` line
  comes a `screen` line: the windows the model read for that step, each with
  its app, its title, whether it changed since the step before, and the lines
  under its title bar as the model read them. A session taken up again sends
  the screen its last step was taken from, so a host can show it before the
  next step.
- **A turn has no step cap in the desktop, or under a host that gives none.**
  A chat in the desktop stopped every message at 30 steps, and under
  `bottega serve` so did a turn whose host named no `maxSteps`; Raft showed
  that as a failed turn, even one that had just posted its answer. A turn now
  runs until it ends itself, as Raft's built-in pi does. A turn that repeats
  one call with one result a dozen times, past the screen's warnings, is
  stopped and says so; under a host it ends `failed`.

## 0.3.2 — 2026-11-29

- **An endpoint's model can say it reads images**, with `"images": true` in
  its entry under `endpoints` in `~/.bottega/settings.json`; images in the
  conversation then reach it. A model that does not say is sent text only, as
  before.

## 0.3.1 — 2026-11-28

- **`bottega --help` says the desktop runs from a checkout**, instead of
  telling an npm install to start it with pnpm.
- **Published from this repository's release workflow**, through npm's trusted
  publishing, so the package carries provenance that ties it to the commit it
  was built from.

## 0.3.0 — 2026-11-28

- **One way of carrying the screen, the measured one.** Every session, the
  desktop's, `bottega solve`'s and a host's under `bottega serve`, keeps a
  record of what was done and said, shows the screen whole at its start and
  then only what changed, until the history gives way to the screen drawn
  whole again: where that is cheaper at the model's cache prices, near the
  context's limit, or after the provider's cache went cold. That was five
  `--feature` switches (`snapshot-increment`, `screen-compaction`,
  `stable-handles`, `stand-down-stale`, `compact-on-cost`). They are gone,
  with what they replaced, the screen drawn whole at each of the person's
  messages and the transcript dropped there, and the experiments that only
  served it (`keep-answers-1`, `keep-answers-3`, `repaint-on-cost`). A saved
  session that names them runs the record; `fresh-screen` stays, for a host
  whose loop keeps the history.
- **`@botiverse/bottega`, bottega without its window, as one npm package.**
  `headless/` bundles the command line and `bottega serve` to JavaScript for
  Node 24; `import { serve, CLI } from "@botiverse/bottega"` runs a session
  in-process or names the file to start one with.
- **pi-ai 1.7, unpatched.** The screen's cache marks are put on the request
  pi-ai built, through its `onPayload` hook (`core/src/marks.ts`), instead of
  by a patch to its converters. Under long cache retention over the OpenAI
  chat format the marks now carry the request's one hour, where the patch
  gave them five minutes ahead of pi-ai's one-hour mark on the last message,
  an order Anthropic refuses. The app contract's `StringEnum` is TypeBox's,
  as pi-ai's was before 1.7.
- **`bottega models --json`**, the models a session can open on now, for a
  host to offer: provider, id, context window, reasoning levels and the
  settings' default.
- **A served session runs the thinking level it says.** `bottega serve`
  refuses a level the model cannot run (`unsupported_thinking`) instead of
  pi running another in its place, and `resume` takes a new `thinking`.
- **An event brings its app.** Under `bottega serve`, an event signed by an
  app bottega has (`origin.source`, as Raft's daemon signs its wakes `raft`)
  turns that app on in a session that lacks it, so a session a host opens
  without naming apps reads Raft through the Raft app.

- **`bottega serve`**: one session that another program drives, over JSON
  lines on stdin and stdout (`open`, `resume`, `prompt`, `steer`, `cancel`,
  `dispose`), which is how OAR runs bottega.
- **A Raft app**, and `bottega doorbell`, which opens a session's inbox on a
  local port so something outside can ring it.
- **An app lists what waits to be read.** An event leaves a pointer, and the
  turn window asks the app for its waiting items each time rather than
  keeping what the event said.
- **A ChatGPT Plus or Pro plan needs no key.** Once the Codex CLI is signed
  in, its models are the `openai-codex` provider.
- **`--context` is in the provider's tokens.** A session learns how its model
  counts from the usage it reports, so a 32k setting costs about 32k as the
  provider bills it.
- **What the person said is pinned**: drawn every step and paid for before
  anything else, in at most half the screen, their oldest lines giving way
  first.
- **A turn that owes the person a reply** and ends with nothing sent is held
  open, up to four times. A person who asked for no reply can be answered by
  none: `wait` with `quiet`, quoting them.
- **Answers that end a turn by accident are asked again**: one cut at the
  output limit, and one with neither a call nor text. A step costs at most
  eight answers at the output limit, however its tries fail. A run stopped at
  the step cap says so, and in a session a failed step is asked again as a
  headless run asks it.
- **An operator can run the agent's commands as another account**
  (`BOTTEGA_RUN_AS`) and close places to it (`BOTTEGA_CLOSED`).
- **Open models on OpenRouter** are asked for a provider serving them at fp8
  or finer.
- **A new chat on the desktop asks only for the model and the apps**: the
  procedure, the size of the screen and the reasoning are bottega's to set.
- **Fixed**: a program that exits before reading its input no longer takes
  the process down (EPIPE); a step after a person's message is no longer
  written to Anthropic's cache twice; a `wait` the repeat guard refused no
  longer ends the turn; the app door reads options after free text.

## 0.2.0 — 2026-09-23

- **The repository is `botiverse/bottega`.** Clone from
  `https://github.com/botiverse/bottega.git`; the old address redirects.
- **One manifest shape for three kinds of app.** In `agent-app.json` the key
  is the kind and its value says how the thing is reached: `"cli": {
  "command", "env"?, "install"? }` beside `verbs`; `"mcp": { … }`, one entry of
  an `mcpServers` configuration pasted as it stands (`type` accepted, `port`
  for a remote one); `"module": { "main" }`. What a manifest says of an MCP
  tool is one entry of `tools`, keyed by the server's name for it or by the
  verb it becomes, in a CLI verb's own words — `window`, `refresh`, `live` —
  and `"offer": "listed"` gives a session those tools and no others.
  **Breaking for every manifest:** `command` → `cli.command`, `install` →
  `cli.install`, `env` → `cli.env`; `server` → `mcp`; `main` → `module.main`;
  `windows`/`refresh`/`live` → per-tool entries of `tools`; the old `tools`
  list → `tools` entries plus `"offer": "listed"`. The kinds are called CLI,
  MCP and module everywhere, including `bottega app list`.
- **The docs answer one reader's one question each.** The root README gets
  you running — desktop and command line — and its Status reports the
  Terminal-Bench 2.1 result on file (bottega 46, Claude Code 53, pi 60 of
  84 tasks clean for every arm, DeepSeek V4.1 Flash) rather than August's
  2.0 numbers. `spec/rationale.md` (was `docs/app-platform.md`) sits beside
  the specification it explains; `framework/` has a README; `docs/design.md`
  keeps the argument and `docs/architecture.md` the map; `docs/verbs.md`,
  `docs/cache.md`, `docs/stall-signals.md` and `spec/README.md` are gone,
  their live content folded in and the rest — dated records nothing
  depended on — deleted. `AGENTS.md` now states the rules the docs follow.
- **Bench result files are proper CSV.** `write_csv` uses the `csv` module,
  so a provider's error message with commas, quotes or a newline no longer
  splits a row; three malformed records on file were repaired from their own
  text.
- **The project is Bottega, and only Bottega.** A bottega was a Renaissance
  master's workshop, where master and apprentices worked on the same piece;
  this is that, for a person and their agents. The core was called `umwelt`
  and the runtime `blit`; both names are gone from the code, the packages
  (`@bottega/*`, `bottega`), the command (`bottega`), the desktop
  (`Bottega.app`), the environment (`BOTTEGA_*`) and the documentation. What
  a person has to do, once:
  `mv ~/.blit ~/.bottega` (sessions, keys, settings — one home now, with
  installed apps and what they keep beside them); in `~/.bottega/.env`,
  `UMWELT_KEY_` becomes `BOTTEGA_KEY_`; an environment that set `UMWELT_*` or
  `BLIT_*` sets `BOTTEGA_*`; the pi extension is `pi -e hosts/pi/bottega.ts` and
  keeps its sessions under `~/.pi/agent/bottega`. The repository keeps its
  address. Bench recordings keep the names they were made under, and
  `trials.FORMER` is the one place that reads them.
- **Agent App is a specification.** [`spec/agent-app.md`](spec/agent-app.md)
  says what a package is, what `agent-app.json` holds (the manifest's new
  name; `app.json` collided with other tools'), how one is published,
  installed and updated, where its state goes, and what a host must do with
  it — with a JSON Schema beside it, and every manifest that ships naming it.
- **A verb does its own work, and its arguments are typed.** An app is a
  name, a summary and verbs; each verb carries `run(args, ctx)`, with `args`
  typed from its `params` schema, and `act` — one function switching on a
  verb's name over untyped arguments — is gone. Arguments are validated for
  every caller, where before only the agent's tool calls were: a person's
  action with a wrong argument is now refused. `defaults`, `open`, `status`
  and a verb's `params` are optional. `shared().update` returns what the
  change returns. **Breaking for a module app:** move each `case` of `act`
  into its verb's `run`.
- **What you tell an app, you tell it once.** The pi extension reads the same
  app settings and app secrets the desktop writes (`~/.bottega`), where it
  used to be configured by its environment alone; its sessions stay under
  pi's directory, and a provider's key is never loaded into pi. The
  repository is laid out by role: `framework/` (manifests into apps,
  `install`, and `host`, which every host shares), `apps/` (what ships),
  `examples/`, `hosts/pi`. `bottega app add` also takes the address of a
  folder on GitHub as the browser shows it.
- **An app that is a manifest is one file.** The seven that ship —
  git, GitHub, Linear, Notion, Jira, Calendar, Gmail — are each
  `apps/<name>/agent-app.json` and nothing beside it, loaded the way an
  installed package is.
- **A live window no longer stops the world.** An app's `onStep` may take its
  time, and a step waits for every window's at once; the program and browser
  apps redrew theirs with a blocking call that froze the process — the
  desktop with it — once per window, one after another.
- **A picture an MCP tool returns is seen.** A screenshot or a chart in a
  tool's answer rides beside the screen for a model that can look, where it
  used to be the words `[image image/png]`.
- **An MCP server that went away comes back.** A dropped connection is
  reached again by the next verb; it used to be gone for the session.
- **An older MCP server is still reached.** One that refuses streamable HTTP
  is asked over HTTP+SSE at the same URL.
- **An MCP server knows where it is working.** A server started here runs in
  the session's working directory and is told it is the root (`roots/list`);
  two sessions in two projects are two connections, where they shared one.
- **An MCP server that takes a key.** `"mcp": { "url", "headers": {
  "Authorization": "Bearer {token}" } }` sends a setting as a header, the way
  a program's `env` hands one over; such a server is never sent to OAuth.
- **A program is fed on its standard input, and may say "no" with a 1.** A
  CLI verb's `stdin` is a template over its parameters, for text a
  command line should not carry; `ok` lists the exit codes that are answers.
- **A program is handed the person's settings.** A CLI app's `cli.env` maps
  an environment variable to a template over its `config` — `"GH_TOKEN":
  "{token}"` — the way a server's already did. Before, a program app could
  ask for a key and never receive it.
- **An app is a package, published by pushing it.** A directory with
  `agent-app.json` — a program, an MCP server, or now a module of code — installs
  from a path, `owner/repo[/dir][@ref]`, or a git or manifest URL: `bottega app
  add`, which shows what the app is and what it can reach
  before anything is put in place, and asks before installing code. Packages
  live under `~/.bottega/apps/` for every runtime, bottega and pi alike, with a
  receipt of the commit fetched; `bottega app update`, `remove`, `info`, and
  `check` for writing one. `--as` installs a second
  account of a service under another name. A module imports
  `@bottega/core/app.ts` by name like the apps that ship, and the host supplies
  it. **Breaking:** manifests under `~/.bottega/apps/*.json` are no longer read —
  `bottega app add` each again; the shipped manifests are now `apps/*/agent-app.json`.
- **Local state has a scope, and sessions share it safely.**
  `ctx.dataDir("session" | "project" | "machine")` is an app's own directory,
  apart from its code, and beyond a session under `~/.bottega` for every
  runtime; `shared()` is a JSON document several sessions write
  under a lock, with a stamp a window checks after every step — so two agents
  and the person work one list and each sees the other's changes.
- **Every installed app has a person-side.** The desktop draws, for an app
  with no panel of its own, the line the agent would write, with the app's
  verbs as its hint; what is typed is recorded as the person's.
- **A program on this machine is an app, from a manifest.** `@bottega/cli`
  turns a declaration — the command, its verbs with their parameters, the
  window each verb's output belongs in — into an app: the same title is the
  same window redrawn, a verb that changes the world names the windows to
  draw again, and a window marked live is drawn again after every step.
  Three ship as manifests: `git` (status and log as live windows), `github`
  (issues and pull requests through `gh`) and `browser` (a page the agent
  drives through agent-browser, as a tree of elements with refs). `bottega app
  add` installs one; `bottega app list` and `remove`.
- **An MCP server is an app, from a manifest.** `@bottega/mcp` reaches a
  server — remote by URL, or a program on stdio — and its tools are the
  verbs: one the server marks read-only is a look whose answer stays in a
  window, named by the manifest's rule (`issue {id}`) or after the call;
  any other is an act that answers in a line and draws the windows again. A
  resource is a window, redrawn when the server says it changed. A remote
  server signs in with OAuth once, `bottega app auth <name>`, tokens in the
  store. Five ship this way: Linear, Notion, Jira & Confluence, Google
  Calendar, Gmail. `bottega app add` takes this kind of manifest too.
- **The browser is one window per tab.** Written by hand over
  `agent-browser`, which is already shaped like this harness: a tab is a
  window, its body the page's elements with refs, the active tab drawn
  again after every step; `newtab`, `tab`, `close` for more than one page.
- **Discord.** The channels app over Discord's API, a backend of under two
  hundred lines and a one-line app. A tracker backend now sees the hook's
  context, so one over a service reads its key as every other app does.
- **One seam for every program an app runs.** `run` and `setExec` in the app
  contract: stdin for what must not be on a command line, the harness's own
  secrets kept out of the environment, one stand-in for the tests of every
  adapter. A program that is missing says which PATH it was not on.
- **The desktop has your shell's PATH.** Launched from the Dock it had the
  system's, and every program installed with brew or npm was "not
  installed" to the apps that run one — a session spent fourteen steps on
  that. The login shell is asked once at start.
- **The text door takes what a line cannot hold.** `app(name, "verb …")`
  accepts `args={…}` for an object, a list or a long text, or one JSON
  object at the end of the line; a value may be single-quoted; a word no
  parameter takes is passed over rather than ending the line. The catalog
  names a verb's first twelve optional parameters, and an MCP app's
  `describe <verb>` opens the rest.
- **An expanded journal entry is a window.** `journal_expand` used to open
  the entry in place, above the tail the journal shows, where nothing saw
  it; now it is a window of its own, and a search result draws as text on
  the desktop rather than as an empty log. A failed action's line keeps its
  whole error, so what went wrong is read without expanding.
- **A stream that broke mid-answer is asked again.** pi's retry did not see
  a provider that started answering and lost the connection; the step is
  tried again, up to the retry count, since the workspace is untouched.
- **The READMEs are written for a reader.** The root README is one page:
  what bottega is, why, how to try it, what is here. A package README says
  what the package is and how to use it, and an index — the apps, the
  benchmarks — gives each entry a heading of its own rather than a row in a
  table. The design record that lived in `bottega/README.md`, with the
  measurements behind each decision, is `docs/design.md`; the notes on the
  cache, the stall signals and the verb matrix moved beside it. File maps are
  gone from the READMEs; `docs/architecture.md` says how the code is divided.
- **How the screen reaches the model is one decision, made in one place.**
  `core/src/context.ts` holds the two strategies and both runtimes send what
  it returns. `fresh` is what every session did before: one user message
  holding the whole screen, cut at the cache marks. `incremental` is the
  conventional shape, behind the `incremental-context` feature: the screen
  whole once, then each step one message with only the windows that changed,
  after the model's own answer and its tools' results, which stay — until
  what is kept reaches the screen budget, when the screen goes whole again
  and the transcript before it is dropped. Nothing is summarized. A recorded
  frame says which strategy sent it, how many tokens were new, and whether
  the screen went whole. A window can declare itself the transcript
  (`transcript` in its defaults; the journal does), and then goes only with
  the whole screen, since in a delta it would repeat what the kept messages
  say. Measured in `bench/layout`: live on the task set with
  deepseek-v4.1-flash, the same 8/10 for 41–50% less per run (63% of input
  read from the provider's cache against 23%); on the turn benchmark 74%
  against 75% over three models, with deepseek up nine points and qwen down
  eleven; offline over 933 recorded steps it costs more than the fresh
  screen unless the journal stays out of the deltas — see the README there.
- **The paint order, measured against hindsight.** `bench/layout/replay.ts`
  re-emits every recorded screen under other orders: the renderer's own
  (volatile last, least recently changed first) reuses 55% of each screen
  byte for byte, the same as an order that knows which window changes next;
  opening order reuses 11%. Ordering is done; what remains is content.
- **The journal keeps what the agent wrote, not only what it did.** Two new
  kinds of entry: `s12.r think …`, the model's reasoning when the provider
  returns it, and `s12.0 unsent …`, the text it wrote outside any tool call —
  which the world drops, so an answer written there reached nobody; the name
  says so, and the journal is now the one place the agent and a person
  watching can see that it was written. Each keeps up to 2,000 characters;
  `journal_expand` shows them in full. Before, the text was filed as `think`
  and only its first line kept.
- **The system prompt says nothing twice, and nothing wrong.** 3,158 → 2,351
  tokens with the standard apps; a request's fixed overhead (prompt plus tool
  schemas) 7,502 → 6,676. Gone: the per-tool lines under each app in the
  catalog, which were the tool schemas' own descriptions sent on the same
  request; the paragraph that paraphrased `close`, `scroll_window` and
  `resize`; and four sentences that were wrong — "that is the only unusual
  thing here", a benchmark's "the grader checks the letter" in the tasks
  advice, "the user cannot see anything but what you say" (the board and the
  desktop are shared), and the journal's "always the last window". One
  sentence is new, at the head of "Your turn" where it measures best: a
  window is the result — answer from it rather than fetching it again.
  Measured on `bench/turns` (six models, 420 runs each, Fable-judged): 82%
  against the full prompt's 81%, every model within its own spread; a deeper
  cut to 1,150 tokens also held overall (80%) but cost MiniMax twelve
  points, so only what is certainly said elsewhere or wrong went.
- **Features: switches a person may turn on.** `core/src/features.ts` lists
  them, each with what it changes and what it measured; all are off by
  default. `bottega solve --feature <name>`, `defaults.features` in
  `~/.bottega/settings.json`, and *Advanced › Configure* under Settings › New
  chats. The first is `turn-procedure`, which turns the prompt's closing
  section into a numbered decision procedure (+9 points for qwen3.8-flash,
  −4 for gpt-5.6-luna, −5 for MiniMax-M3).
- **The agent knows when its turn is over.** A new window at the end of every
  screen, `turn`, states the exchange: what the user said or did since the
  agent's last step, what the agent has done since the user's last input with
  the results, when it last spoke, and — past three silent steps — that the
  user has heard nothing. `wait` is its one verb and ends the turn, the same
  way a step with no calls does; it is refused while the user's last input
  has not been acted on at all. Measured on six inexpensive models over 420
  runs each (`bench/turns`): an agent that had answered and been given
  nothing new acted again in 27 of 132 runs before, 4 after; overall pass
  rate 71% → 81%. The window is part of every session, cannot be closed, and
  is not offered where apps are chosen.
- **Any model on OpenRouter works, not only the ones pi bundles.** A model
  taken from the live catalog carried nothing about how pi reaches the
  service, and the first request to one (deepseek-v4.1-flash,
  gemini-3.8-flash) failed inside pi-ai. It now takes the wire shape of a
  bundled sibling.
- **Apps have settings of their own.** An app declares what it needs — a
  token, an endpoint, a region, a flag — and the desktop's **Settings › Apps**
  gives each app two things: whether a new chat gets it, and `Configure`,
  which opens the app's own settings drawn from that declaration: a password
  field for anything marked secret (shown only as set or not), a list for a
  choice, a checkbox for a flag, with the app's own titles and descriptions;
  what the app marked advanced waits behind an `Advanced` toggle. `Save`
  keeps a secret in `~/.bottega/.env` as `BOTTEGA_KEY_<APP>_<FIELD>` and the rest
  in `~/.bottega/apps.json`; `BOTTEGA_<APP>_<FIELD>` in the environment wins over
  the file, as a key in the shell wins over `.env`; `Check`, where the app
  offers it, asks the service who the settings belong to before they are
  kept. An app still missing a required setting cannot be added to a chat,
  and the chat sheet says what it needs and where — `Slack needs token —
  Settings › Apps`. Slack is configured once per machine, in that pane or
  with `BOTTEGA_KEY_SLACK_TOKEN` and `BOTTEGA_SLACK_BASE_URL`: the per-chat
  Slack account picker, the Accounts pane and `bottega solve --slack` are gone,
  and `SLACK_BOT_TOKEN`/`SLACK_TOKEN` are no longer read.
- **Both runtimes end a run in the same words, and leave the same line.** How
  a run ended is the world's to say: `done` when the agent stopped after
  speaking, `idle` when it stopped without a word, `looping: …` when it
  repeated one call with one result past the stall guard — and the pi
  extension now stops such a run through pi's abort, as bottega's own loop
  breaks. Both print one `BOTTEGA_RESULT {…}` line on stdout beside the
  result file, so a log tells a run that stopped from one that was stopped.
  Under pi the screen goes to the model cut at core's cache marks, so the
  settled prefix is cached there as it is under bottega.
- **A provider that goes quiet mid-answer is given up on** after 90 seconds
  of silence — silence between chunks, not total time, so a long answer that
  keeps arriving is never cut off. `BOTTEGA_IDLE_TIMEOUT_MS` sets it.
- **Gone:** `bottega watch`, which parsed a title-bar format core no longer
  emits; the terminal front end's `/exit`, `/quit`, `/delete` and `/help`,
  which outlived the front end; and the `input-history.txt` a session kept
  for it. `bottega --help` lists what is left.
- **Scrubbing moves only the agent's screen.** Picking a past step shows what
  the model saw then; the person's screen stays on now, so the board can be
  ticked and the conversation continued while looking back. Panels no longer
  take a `frozen` flag.
- **bottega goes through your proxy.** Node's `fetch` ignores `HTTPS_PROXY`
  unless told to, so from some networks bottega connected directly and was
  refused where `curl` got through — OpenRouter answers a direct connection
  from some regions with "not available in your region". The command line
  now honours `HTTPS_PROXY`/`HTTP_PROXY`/`NO_PROXY`; the desktop asks the
  system for its proxy when the environment names none. `bottega solve` also
  says so and exits 1 when the model never answered, instead of printing
  nothing.
- **The system prompt names no app.** What an app has to say about using it
  well — how `read` keeps regions, that every `sh` starts fresh, how to plan
  with `tasks_add` — is the app's own `guidance`, printed under its tools in
  the catalog and only while the app is enabled. Swap the app set and the
  prompt stays true; the fixed overhead for the default apps is 7,282 tokens
  (3,051 prompt, 4,231 schemas).
- **One action contract, and a tool for every verb.** An app declares
  `verbs` — a name, a description and a typed parameter schema each — and
  does them in one `act(call, ctx)`; core makes each verb of a standard app a
  tool named `<app>_<verb>`, so the model calls `tasks_add`, `board_set`,
  `notes_add` (was `note_add`), `chat_post`, with `read write edit ls glob
  grep sh` keeping their bare names. An app added to a session — Slack — is
  `installable`: its verbs are reached through the one text tool `app(app,
  input)`, parsed against the same schema, and listed in an `apps` block at
  the top of the screen rather than in the system prompt, so installing one
  moves neither the tool schemas nor the cached prefix. `tasks` is the same
  app as `board` — the tracker over a list kept with the session instead of
  with the project — with no projects in it, and `tasks_set` / `board_set`
  take `id, status (todo|doing|done|dropped), note?`. `screen_budget` is
  gone; `resize` pins a window. Every hook an app implements takes its
  subject first and a context last. What a person sees: the prompt's app
  catalog names a tool under each app, an empty window says which tool
  fills it (`(nothing planned — tasks_add to start)`), the journal writes
  `[user] board_add(…)` for a tick on the board and `[user] app(app=board
  input=…)` for pi's `/act`, and the fixed overhead before any window is
  drawn is 7,282 tokens for the default apps (3,051 prompt, 4,231 schemas;
  measured 2026-09-09), held under 8,000 by `bottega/src/overhead.test.ts`.
- **apps** — every app is a package of its own under `apps/`
  (`@bottega/app-editor`, `@bottega/app-chat`, …), built on the contract in
  `@bottega/core/app.ts` and on nothing else of core. `@bottega/apps` is the
  standard set; a runtime installs it, or registers its own. Core ships no
  apps and names none: it finds the conversation and the memory by role.
  Each app projects its window for a person as well as for the model, so
  the desktop draws what the app says rather than reading its state.
- **core** — the `syscall` vocabulary is gone: the agent's actions are the
  window controls and whatever the enabled apps contribute.
- **A board the person and the agent share.** `tasks` stays the agent's own
  plan; `board` is a list of work both sides act on, built on `@bottega/tracker`
  — a list as an app over a backend, the way `channels` is a conversation —
  over a file kept with the project, so every chat in a directory opens onto
  the same board. Both sides act on it: the person from a panel on their
  screen, the agent with verbs, each attributed. A person's action goes
  through the same door as the agent's (`personActs`), lands in the journal
  as theirs, and wakes the agent to look. It is in the default set, since it
  is local and the agent alone can keep it; the bench's own set leaves it out.
- **The chat window counts nothing.** Its title bar no longer says how many
  messages there are, on the prompt or on either screen: what a conversation
  is about is what was said, and whether there is more above or below than
  fits is already in the `[n]` handles, the clip marks and the chrome line
  that says the buffer starts in the middle. Every card on the agent's screen
  carries the prompt's clip marks, `⋮ N line(s) above` and `below`, drawn by
  the page in the prompt's words, so an app's view draws only content. The
  cards on the person's screen fold from their header like the agent's.
- **Every line says whose it is.** The chat window names the agent
  `agent (you)` and the person `user`; the journal marks each action
  `[agent (you)]` or `[user]`. The desktop's cards use the same words.
- **The runtime contract names the apps.** `BOTTEGA_APPS` joins
  `BOTTEGA_RESULT_FILE` and `BOTTEGA_TRACE_DIR`: the bench hands every runtime
  one app set — the local apps, no board — and `bottega solve` and the pi
  extension both honour it.
- **The pi extension runs every app.** The whole standard set is on, Slack
  too when `SLACK_BOT_TOKEN` is in the environment, and nothing is
  configured. `/act <app> <input>` is the person's hands on an app from pi's
  prompt; `/screen` puts the agent's screen in the transcript.
- **Two screens.** The desktop's stage is the person's screen — the
  conversation and the panels of the apps that give them a hand — beside the
  agent's, which holds the steps, the meter and the windows as the model sees
  them. Each app draws its own window and, when it has a person-side, its own
  panel (`view.tsx` and `view.css`, on the contract in `@bottega/ui`); the conversation is
  the chat app's panel, and the desktop draws no app itself. Both screens are
  made of the same card: on the person's it is tinted with its app and has
  their hands in it, on the agent's it carries its cost and folds. A step
  scrubbed back is drawn from its frame by the same code that draws now, so
  "as the model saw it" is what the model saw.
- **One kit, `@bottega/ui`.** The button, field, checkbox, chip and tag the
  desktop's own pages are drawn with are a package, with the palette, and an
  app's view draws with the same ones — a box to tick on the board is the box
  in the settings. An app's hue is declared in its own stylesheet, so the page
  around the windows knows none of them.
- **Apps have names for people.** An app declares a `label` (Editor, Slack) and
  an `about` beside the summary it gives the model; the desktop uses those
  everywhere it names an app, and its text is in one style: sentence case,
  app names in title case, readouts in monospace.
- **The desktop's chrome is ink, paper, grey and brown.** The accent is a
  brown and code is highlighted by weight and shade; the apps keep their
  hues, because a window coloured by its app is the mechanism made visible.
- **The desktop's page is React and TypeScript**, on Base UI's headless
  dialogs, selects, combobox and tabs, with the same look as before; esbuild
  bundles it, the repository's one build step. Every dialog has a Cancel
  beside its action, a list's add-row is its last row, and the settings gear
  sits at the foot of the rail.
- **The desktop has a settings page** (the gear, or ⌘,): providers and keys,
  accounts, what a new chat starts with, which apps it gets. The chat sheet
  asks for the apps and the accounts too, on a new chat and
  on a running one, where changing them takes effect on the next screen. Its
  model list is asked of the services again when the cached catalog is six
  hours old or more, as `bottega models` asks every time.
- **bottega has a settings file.** `~/.bottega/settings.json` holds what is not a
  secret: the endpoints you added (was `providers.json`), which of a brand's
  services a shared key is for (was a variable in the key file), and
  what a new session starts with — provider, model, reasoning effort, context
  budget, apps. The default provider and model are honoured by the desktop
  and by `bottega solve` alike, from one `config.ts`; a `solve` session is keyed
  by `--workdir` like every other. The key file holds keys and nothing else.
- **The store belongs to the runtime.** Core owns no directory and reads no
  environment: a runtime hands each workspace a `Store` (its root, and how to
  answer for a secret). bottega's is `~/.bottega` — `BOTTEGA_HOME` now names that
  directory itself — with `.env` beside the sessions, read from there and from
  the environment only, never from the working directory. The pi extension
  keeps its sessions under `~/.pi/agent/bottega`. The spellings the harness
  used under its first name, `VIEWPORT_TRACE_*` among them, are gone.

## 0.1.0 — 2026-09-04

The first tagged state, and the first one meant for other people's machines.

- **core** — the world as a package: a workspace of windows, the apps that own
  them (files, editor, terminal, notes, tasks, journal, chat and Slack), the
  render that projects them into one screen against a token budget, the
  window controls, and the two halves of a step around the
  model call. Imported as `@bottega/core/*.ts`.
- **bottega** — the app: an Electron desktop with its own loop inside, and the
  headless `bottega solve` the benchmarks drive. Renders sandboxed; refuses
  navigation and foreign frames; shows raw HTML in a reply as text.
- **pi-bottega** — the same world inside pi, as an extension: pi's loop and
  terminal, one screen per model call, no compaction. Honours the runtime
  contract, so the bench measures it beside bottega.
- **bench** — Terminal-Bench 2.0 through Harbor with bottega, pi-bottega, Claude
  Code, Codex and pi on identical tasks, containers and model; the earlier
  in-process A/B; five hand-written tasks with machine checks.
- **The runtime contract** — `BOTTEGA_RESULT_FILE` and `BOTTEGA_TRACE_DIR`: a
  runtime that steps through core leaves a summary and a trajectory a bench
  can read without knowing which runtime it was.
- **The store** is `~/.bottega` (an existing `~/.bottega` keeps working) and keys
  are `BOTTEGA_KEY_<id>` (old names still read). `BOTTEGA_HOME` moves it.
- Apache-2.0. Conventional Commits, checked on commit and in CI. Biome for
  TypeScript, ruff for Python. 181 tests, all offline.
