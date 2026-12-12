# How the repository is put together

The packages, the direction their dependencies run, and the rules at each
boundary. The root `README.md` says what bottega is; this says how the code is
divided so that it stays that. Why it is designed this way is
[`design.md`](design.md).

## Packages

| package | what it holds |
| --- | --- |
| `core/` | The world: a workspace of windows, the token budget they share, the render that composes them into one screen for the model, the tools it makes of the apps' verbs and the window controls, the two halves of a step around the model call, the recording of steps, and each session's inbox (`inbox.ts`), where what happens while the agent is not looking arrives. Owns one app, the turn (`turn.ts`), whose state is the world itself — what the user and the rest of the world did since the last step, what the agent did since, and `wait`, the verb that ends a turn — in every session and never chosen. Otherwise names no app, reaches no model, and reads nothing of the environment but the host contract (`BOTTEGA_RESULT_FILE`, `BOTTEGA_TRACE_DIR`, `BOTTEGA_TRACE_GIT`). The switches a person may turn on are `features.ts`, each documented there with what it measured; a workspace carries the names it turned on. |
| `ui/` | What a window is drawn with for a person: the view contract an app's `view.tsx` meets (`view.ts`), the components, the palette. React, loaded only by a host that has a page. |
| `framework/*` | What turns a declaration into an app, and a package into an installed one. `cli` and `mcp` make an app of a manifest — a command-line program on this machine, an MCP server; `channels` and `tracker` are an app written once over a backend — a chat service, a list of work; `install` fetches a package from a path, a repository or a URL, keeps it under `~/.bottega/apps/` and loads it ([`spec/agent-app.md`](../spec/agent-app.md), and why in [`spec/rationale.md`](../spec/rationale.md)); `host` is what every host on a machine shares — the home, the key file and the apps' settings as a `Store`, and the whole set of apps assembled once; `loop` is the step a host with a loop of its own takes — one model call, asked again for each way a provider fails it — with a `Driver` for where the model comes from and how the screen is sized. |
| `apps/*` | The apps that ship, and nothing else. One that is code is a package: `chat`, `files`, `editor`, `terminal`, `notes`, `tasks`, `journal`, `board`, `problem`, `browser`, `slack`, `discord`, `raft`. One that is a manifest is `apps/<name>/agent-app.json` and no other file: git, GitHub, Linear, Notion, Jira, Calendar, Gmail. `@bottega/apps` (`apps/standard`) is the standard set, where the shipped manifests are found, and the tests that need apps to render. |
| `examples/*` | An app somebody else might have written, outside the workspace on purpose: `handoff`. The installer's tests fetch it into a directory elsewhere and run it. |
| `bottega/` | The product, and a host with a loop of its own, `framework/loop` driven by bottega's model wiring and its keys and its screen sizing; the desktop that draws two screens, and the command line — what a person runs, and what a bench drives. |
| `headless/` | `@botiverse/bottega` on npm: the command line and `bottega serve`, bundled to JavaScript from `bottega/` and what it imports, with no desktop and no React, for a program that runs agents. Its build fails if the bundle imports a package it does not depend on, or if its declarations name the source tree. |
| `hosts/*` | A host other than bottega. `pi` borrows another program's loop: the same world inside pi's loop and terminal, as an extension, with the machine's apps and their settings and its sessions under pi's own directory. It is the check that the contract holds for a loop that is not bottega's, and the second host a bench measures. `workers` has no machine: a session in a Cloudflare Durable Object, stepped by `framework/loop`, written on the object's SQLite, with the apps the embedding Worker registers. |
| `bench/` | How hosts are measured: Terminal-Bench through Harbor, an earlier in-process A/B, and hand-written tasks with machine checks. |

## Dependencies run one way

```
bench → bottega  ─┐      headless → bottega (bundled)
        hosts/pi ─┴→ framework/host → apps → framework/{install, cli, mcp, channels, tracker} → core
        bottega → framework/loop ─────────────────────────────────────────────────────────────→ core
        bottega, apps/*/view.tsx → ui
  hosts/workers → framework/loop ─────────────────────────────────────────────────────────────→ core
```

A host depends on `framework/host` and not on another host: what pi wants of
bottega is the machine — where the home is, what the person told each app,
which apps there are — and none of its loop, its model wiring or its desktop.
A host with no machine depends on core and the loop alone: a Durable Object
has no home, no key file and no installed apps, so `hosts/workers` is handed
its secrets and its apps by the Worker it runs in. Core is a package of its
own because a second host is the proof that it knows no model and no host, and
a package boundary keeps the proof honest.

Nothing points back. Core does not know which apps exist, which host is
running it, or how a model is reached; a change that would teach it any of
those belongs in the package that knows. A host hands every workspace a
`Store` (where sessions live, what they are written on, whether there is a
machine, how a secret is answered for), so core owns no directory. The one
thing it reads from the environment is the host contract, because that belongs
to the world a bench sets up, not to any one host.

## An app has two sides

```
apps/<name>/
  index.ts    state, the verbs with what each does, and the window as the model reads it — runs anywhere
  shape.ts    the type of the app's snapshot, and a guard for it            — plain TS, both sides
  view.tsx    Window (the agent's screen) and Panel (the person's)          — runs in a page
  view.css    the app's layout, and its hue                                 — bundled with the view
```

The first side runs on Node's type stripping with no page anywhere — under
pi, on a bench — so it may not import React, the toolkit or the view. The
second is bundled into a page, so it may not import core, Node or the app's
own first side. A type both need lives in `shape.ts`, or in a library's
`model.ts`. Biome enforces both directions, and also that an app reaches core
only through `@bottega/core/app.ts` and never imports another app. What two
apps share is a library (`channels`, `tracker`) or the contract.

A person-side view belongs to the app, never to a library: a tracker over a
hosted service would have no panel here, because the person's side of that
service is the service. `board` draws its panel; `tasks`, the same library
over the session, draws only its window; `tracker` draws nothing.

## How a verb is reached

The first side declares what can be done to the app as `verbs` — each a
name, a description, a `Type.Object` schema for its parameters, from
`@bottega/core/app.ts`, and a `run(args, ctx)` that does it. `args` is the
schema's static type — an optional parameter is `T | undefined`, a fixed set
its union, a name the schema does not declare a compile error — and that type
is true at run time because arguments are checked against the schema in
`applyAction`, the one place the agent's tool call, a line of text and the
person's hand on a panel all arrive. `verb({...})` is an identity function:
in a list each verb has its own parameters, and only a call lets TypeScript
tie a handler's arguments to its schema one verb at a time.

Every hook takes its subject first and a context last: `Ctx` is the
workspace, the working directory, who is acting and the step; `ViewCtx` adds
what the model was shown; `ActCtx` adds the ways to reach a window of the
app (`door`, `windowFor`, `open`, `openWindow`, `focus`). An app registers no
tool of its own.

Core turns a verb into what the model calls. For a standard app it is a tool
named `<app>_<verb>` — `tasks_add`, `board_set` — or the bare name the prompt
teaches for seven of them (`read write edit ls glob grep sh`), listed under
the app in the system prompt. For an installable app (`installable: true`:
Slack, Discord, the browser, and every app that is installed) it is one tool
for all of them, `app(app, input)`: `callFromText` parses the line against
the verb's schema — required parameters positional in declared order, the
last taking the rest of the line when it is free text, optional ones
`key=value` (quoted when they hold a space) before it or after it, a list
with commas or as JSON — and reaches the same `run`; a call that names the
app itself as a tool (`gmail{input}`) is read as this one. Its catalog is
the `apps` block at the top of the screen, not the prompt; why there are two
doors is in
[`design.md`](design.md#a-verb-and-the-two-doors-to-it).

The person reaches the same verb through `personActs`: a panel calls the tool
by name (`board_add {text}`), pi's `/act board add …` goes through
`callFromText`, and either lands in the journal as `[user]` and in the
session's inbox, from which the turn window reports it. Which app holds
the conversation, and which keeps findings, core finds by role
(`core/src/roles.ts`), not by name.

## An app's settings

An app that needs something from the person — a token, an endpoint —
declares it as `config`, a `Type.Object` schema in the same vocabulary as its
verbs: each property with a `title`, a `description`, maybe a `default`, and
`secret: true` when it must never be shown again. The app reads the values as
`ctx.config` in every hook, typed *from that schema* — `AppDef<State, typeof
config>`; it never reads the environment or a file. The manifest's form of
the same declaration is §6 of [the specification](../spec/agent-app.md).

Core resolves them: a secret from the store (`BOTTEGA_KEY_<APP>_<FIELD>` in an
environment), a plain field from `BOTTEGA_<APP>_<FIELD>`, then the store's
settings, then the default. A required field still missing means the app
cannot be enabled, and `setApps` says which. A host with a page draws the
form from the schema; a host without one is configured by its environment.
An optional `verify(config)` lets the app try the settings against the
service when a person saves them.

## Where an app keeps things

Local state has a scope the app chooses: `ctx.dataDir("session" | "project" |
"machine")` is the app's own directory at that reach — under the session, or,
for the other two, under `store.shared`, which bottega and pi both point at
`~/.bottega` so that a project's state is one thing whichever host opened
it. It is never beside the app's code, which an update replaces.
`shared(path, make, ctx.disk)` is a JSON document written under the disk's
lock and whole, with a `stamp` a window compares in `onStep`. The scopes and
the reasons are §9 of the specification and
[`spec/rationale.md`](../spec/rationale.md).

## What runs where there is no machine

Core reaches the world through three seams, and a host says what is behind
each. **The disk** (`disk.ts`): every path core and an app keep — the
snapshot, the logs, what an app keeps under `dataDir` — is read and written
through `store.disk`, which is the machine's files, laid out as they always
were, unless the host says otherwise. **Programs** (`exec.ts`): `run` spawns
one, and `setExec` stands in for all of them. **Services** (`http.ts`):
`request` is `curl` through `run` on a machine and `fetch` where
`setSend(fetched)` says so. An app that keeps to its windows, the disk and
`request` runs wherever a session does; one that runs programs or works on the
person's files says `machine: true`, and a store with `machine: false` refuses
it and shows the agent no working directory. Core's own `node:` imports stay,
because workerd offers them; what no longer holds is any assumption that a
path is a file.

## What happens while the agent is not looking

Anything else that changes the world tells a session through its inbox: an
`AppEvent` appended to `inbox.jsonl` beside the session. An app writes one
with `ctx.emit`, which it may keep and call from outside a step — the MCP app
does, for a resource its server says changed; anything that knows only the
session's directory writes one with core's `notify` — `bottega notify` does;
the person's acts are written by `personActs`. A push from outside has no
command to run here, only an address to deliver to: `bottega doorbell` opens
one for a session on a local port, and a request there becomes one event. It
is the wake endpoint Raft's bridge calls for an external agent
(`bottega/src/doorbell.ts`). A program that runs the session itself holds
it through `bottega serve`, JSON lines on stdin and stdout
(`bottega/src/serve.ts`): what it sends as a person's is a line of the
conversation, and what it sends as its own report is an event here. Core settles the inbox at the
top of `beginStep` — each window an event names is drawn again by its app's
`redraw`, which must not wait — and the turn window points at every event
that asked to be said.

What is waiting to be read is not read off those events. Core asks every app
that has an `items` hook each time the screen is drawn (`waitingItems`), and
`formatInbox` writes the rows wherever they are shown, the turn window first.
Raft's inbox works the same way: a list derived from what a
receiver is tied to and how far it has read, with a wake that may be lost. A
list worked out again cannot go missing with an event, a compaction or a
restart, and seeing it is not reading it.

Starting a turn for an event is the host's: bottega's `Session` does, core
never does, and the pi extension does not. Why an event may change when the
agent looks and never what it sees is in [`design.md`](design.md#an-event-changes-when-the-agent-looks-never-what-it-sees).

## What a host is

A host is three things: a loop that takes a step through core's `beginStep`
and `finishStep` with a model call in between, a `Store`, and whatever it
shows a person. bottega has all three of its own, and is what a person
installs. The pi extension borrows pi's loop and pi's terminal and adds a
store: the same world for someone who lives in pi. The Workers host steps
through bottega's loop, `framework/loop`, with a driver of its own, and its
store is a Durable Object's: its SQLite, and no machine. What it shows a
person is the Worker's to draw. What every host does around the step — sizing
the screen, stamping a recording, sorting the model's answer, naming how a run
ended — is core's as well. So any host that steps through core leaves the same
record — frames, journal, trace — and a bench reads it without knowing which
host wrote it. What a bench sets and what it reads is the host contract in
[`bench/README.md`](../bench/README.md).

## Two recordings, on purpose

A session keeps `frames.jsonl` — one frame a step, what the screen looked
like and what was done to it — which the desktop scrubs. A bench run
additionally leaves a trace directory (`BOTTEGA_TRACE_DIR`): the raw prompt
and response of every step, plus what `bottega replay` needs to run the
trajectory again offline. They serve different readers; folding one into the
other would mean every frame carrying the whole prompt.

## What comes from pi

`pi-ai` does the model layer, the part that is not this experiment: provider
catalogs and auth (`builtinModels`, `checkAuth`), the wire protocols
(`streamSimple`), tool schemas (`Type`, `StringEnum`) and their validation
(`validateToolCall`), JSON repair for the `faux` provider's scripted turns
(`parseJsonWithRepair`), **retry** (`retryAssistantCall`, which classifies
which failures are worth repeating and owns the backoff) and **context
overflow detection** (`isContextOverflow`, so the one failure this design
exists to prevent is reported as itself rather than as a generic provider
error). `pi-tui` drew a terminal front end until the desktop replaced it;
`hosts/pi`, being a pi extension, still imports it and `pi-coding-agent`.

The call is streamed even though only the finished message is used, because
two things need the events: a watchdog that tells a working call from a dead
one by the gaps between them (`BOTTEGA_IDLE_TIMEOUT_MS`), and the desktop's
busy line, which names the tool as soon as the provider does.

Deliberately not used: `pi-agent-core`, which is an agent loop with state
management — the one thing this experiment exists to replace.

## The model catalog is fetched, not built

pi generates its model list into its own `dist/` and ships it, so what bottega
could reach used to be whatever its pinned version was built against: the day
this was measured OpenRouter listed 417 models and the freshest pi knew 351.
The catalog is a **gate**, not a display — `resolveTarget` looks a
workspace's model up in it and throws when it is missing — which is how
`qwen/qwen3.8-27b` was unusable while OpenRouter was serving it.

`bottega/src/catalog.ts` **decorates** pi's provider rather than replacing
it. A `Provider` may implement `refreshModels`, which `Models.refresh()`
drives with the stored entry, an abort signal and a transactional publish;
pi's OpenRouter provider did not implement one. A `Provider` does not expose
the `api` it was built with, so rebuilding it is impossible, and a fork of
pi's definition would have to track pi's auth and base URL forever. The
decorator answers `getModels()` with the built-in list plus whatever the
service last said, implements the hook, and delegates everything else.

The built-in entry wins for an id both know: it is curated, and it carries the
aliases pi invents (`~anthropic/claude-opus-latest`) that no service lists, so
a fetch buys reach and never a regression.

`bottega models` refreshes, because asking what there is is the one moment
worth a round trip; `--stale` reads what is on disk. What was fetched is
cached under `~/.bottega/catalog/`, so a second process knows what the first
learned, and an `ETag` makes the check cheap when nothing has moved. A service
that cannot be reached degrades to what it last said **and prints why** — a
list quietly falling back looks exactly like a list that is right.

## OpenRouter is asked for fp8 or finer

OpenRouter spreads an open model over many providers, and left to itself it
sent 24% of qwen3.8-27b's calls and 52% of deepseek-v4.1-flash's to 4-bit
endpoints, in a mix that followed the hour. So every request bottega and the
Workers host send there asks for `quantizations: [fp8, fp16, bf16, fp32]` and
leaves OpenRouter free to fall back among the providers that match. Against
OpenRouter's own routing over an IM Monday, three runs a model, it kept every
task, rule and answer, and billed 0.91× for qwen and 0.97× for DeepSeek.

The floor is a **preference**, not a gate. A closed model names no precision,
so OpenRouter refuses it with a 404 rather than route past the filter; the step
is asked again without the floor, and that model is not floored again in the
process. `BOTTEGA_OPENROUTER_ROUTING` replaces it for a bench: JSON is sent as
written, and `default` sends nothing.
