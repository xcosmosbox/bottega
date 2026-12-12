# Writing an app

An app owns windows: it decides what one shows, what can be done to it, and
what happens then. However it is written it is an **Agent App**, published
and installed one way ([below](#publishing-and-installing)); every field is
in the specification ([`spec/agent-app.md`](../spec/agent-app.md)). There are
four ways to write one, from least code to most. Pick the first that fits.

## A program on this machine: a CLI manifest

Most of what an agent reaches for already exists as a command line. A
manifest names the program, its verbs, and the window each verb's output
belongs in; `@bottega/cli` makes the app. This is `git` as it ships, cut
down:

```json
{
  "name": "git",
  "summary": "the repository: `status` and `log` are live windows, `diff` and `show` open one each",
  "cli": { "command": "git", "install": "brew install git" },
  "startup": "status",
  "verbs": [
    { "name": "status", "description": "The working tree.",
      "argv": ["status", "--short", "--branch"], "window": "status", "live": true },
    { "name": "show", "description": "One commit.",
      "params": { "ref": "A commit: a hash, HEAD~2, a tag." },
      "argv": ["show", "--stat", "--patch", "{ref}"], "window": "show {ref}" },
    { "name": "commit", "description": "Commit what is staged.",
      "params": { "message": "The message." },
      "argv": ["commit", "-m", "{message}"], "refresh": ["status", "log"] }
  ]
}
```

- `argv` is the command line after the program. `{ref}` is a parameter's
  value; an element holding `{name?}` is dropped when the optional parameter
  is absent, so `"--body={body?}"` goes only with a body; `{paths...}`
  splits its value on whitespace into several elements.
- `params` are strings, in the order a line gives them: `name` required,
  `name?` optional, and `{ "description": "…", "default": "20" }` for one
  with a default. The last required one takes the rest of the line, so
  `commit fix the build` needs no quotes.
- `stdin` is what the program reads: `"stdin": "{body}"`. Text of any
  length belongs there and not in `argv`, which has a limit and which every
  process on the machine can read. `ok` lists the exits that are answers —
  `"ok": [0, 1]` for a `grep`, whose 1 means "nothing matched".
- `window` is a title. The same title is the same window, redrawn; `issue
  {number}` is one window per issue. A verb without one answers with its
  first line of output and changes no window.
- `refresh` names windows to draw again after the verb runs — each reruns
  the command that drew it, or the verb that would draw it if it is not
  open yet. A verb that changes the world says which windows it changed.
- `live` draws the verb's window again after every step, so `git status` is
  current whoever edited the tree. Keep a live command quick: the step waits
  for every live window at once, ten seconds at most.
- `startup` names a verb to run when a session opens, so its window is
  there from step one. In `cli`, `install` is what the agent is told when
  the program is missing. `config` is the schema of the settings the
  program needs, and `cli.env` hands them over: `"env": { "GH_TOKEN":
  "{token}" }` — the environment, never the command line.

Every CLI app also gets `refresh`, which redraws all of its windows.

In this repository an app that ships as a manifest is that file and nothing
else — `apps/git/agent-app.json` — loaded the way an installed one is.

What a manifest cannot do: parse the program's output into structure (the
window is the program's own text, which is what the model reads anyway),
draw a person-side panel, or hold state beyond what the windows show. When
one of those is the point, write a backend or an app.

## A service with an MCP server: an MCP manifest

Most collaborative tools now run an MCP server of their own — Linear,
Notion, Atlassian, Google Workspace, GitHub, Slack — and a server's tools
are already verbs: a name, a description, a JSON schema. `@bottega/mcp`
takes a manifest naming the server and learns the tools when the server is
reached. What the manifest adds is the one thing the protocol never had to
say — which window a result belongs in:

```json
{
  "name": "linear",
  "summary": "Linear: the team's issues, projects and comments, through Linear's own server",
  "mcp": { "url": "https://mcp.linear.app/mcp" },
  "tools": {
    "list_issues": { "window": "issues" },
    "get_issue": { "window": "issue {id}" },
    "save_issue": { "refresh": ["issue {id}", "issues"] }
  }
}
```

- A tool the server marks read-only is a look: its answer is a window,
  named by the tool's `window` or, without one, after the call
  (`get_issue id=ENG-12`). Any other tool is an act: it answers in a line,
  and the open windows are drawn again — all of them, or the ones its
  `refresh` names. `window`, `refresh` and `live` mean what they mean on a
  CLI verb.
- A resource is a window outright (`resource <uri>`). A server that
  supports subscriptions says when it changed, and the window is drawn
  again at the next step.
- `mcp` is one entry of an `mcpServers` configuration, pasted as it stands:
  `{ "url" }` for a remote server or `{ "command", "args" }` for one run
  here on stdio. A remote server authorizes with OAuth: Sign in
  under Settings › Apps, or `bottega app auth <name>`, opens the browser,
  the person consents once, and the tokens stay in the store. A server that
  takes a key instead says where it goes — `"headers": { "Authorization":
  "Bearer {token}" }`, with `token` a secret in `config` — and is never
  signed in to. A server that does not register clients dynamically —
  Google's — takes a `clientId` and `clientSecret` through `config`.
- Every MCP app also has `refresh`, and `describe <verb>`, which opens a
  tool's description and every parameter in a window; the catalog line names
  only the first dozen. A parameter that is an object or a list goes in
  `args={…}` on the `app` call, or as one JSON object at the end of the
  line: `app(notion, "create-pages {\"pages\": […]}")`.
- The tools are remembered in the store, so the catalog is right even when
  the server is slow to answer. A tool set every tool of which shares a
  prefix (`notion-search`) is spelled without it (`search`).

Linear, Notion, Jira, Calendar and Gmail ship this way, at under seventy
lines of JSON each: the server, what is said of its tools, and for Linear
and Notion `"offer": "listed"`, so a session gets those tools and no others
(a server offers sixty; a session wants fifteen). Nothing of such an app
runs here, so the manifest is the whole package, and a service can publish
its own by serving that one file: `bottega app add https://…/agent-app.json`.

## A chat service or a tracker: a backend

Two kinds of app come up so often that the app is written once and the
service is the only variable. `channels` is the chat app — a list of
channels, a window per open channel, `post`, `reply`, `find` — and Slack
and Discord are it over two backends. `tracker` is the list of work — items
with a state and an acceptance check, `add`, `set`, `edit`, `remove` — and
the board and the plan are it over two. Linear could be a third; it ships
as an MCP manifest instead, because that is what signs the person in.

A backend answers the service's few questions in the library's shapes.
For a chat service: `channels`, `history`, `post`, and optionally
`replies`, `join`, `users`, `pins`. For a tracker: `list`, `add`, `update`,
`remove`. Each gets the hook's context, with `ctx.config` holding what the
person set — a token, a team — and reads nothing from the environment
itself. The transport is the backend's business; the ones that ship ask
through core's `request`, which is `curl` on a machine, with the token on
stdin rather than the command line, and `fetch` in a host that has none.

Discord is 179 lines including its `config` schema and `verify`, and the
app is then one line: `channelsApp(discordBackend)`.

## A new kind of window: an app

When the window is a new kind of thing — a file with regions, a command
with an exit code, a conversation — write the app itself. `index.ts`
declares the verbs, fills a window in `open`, projects it for the model in
`status`, `chrome` or `body`, and hands a front end its structure in
`snapshot`. `view.tsx` draws that structure for a person, with a `Panel`
when the person has hands in it. `shape.ts` is the snapshot's type, shared
by both sides and importing neither. The contract is `core/src/app.ts`, and
every helper an app may use is exported there; the boundaries are in
[`architecture.md`](architecture.md).

An app must have three things: a `name`, a `summary` and its `verbs`, each
written `verb({ name, description, params, run })` so that `run`'s arguments
are typed from `params` and were validated on the way in. The rest is
optional: `open` when a new window needs filling (absent, it is titled and
empty), `status` for the title bar, `pinned` for what the person pinned
(drawn on every step, paid for before the screen is divided, never stood
down), and `defaults` for a window that is not an ordinary one — a budget
other than 300 tokens, anchored at its end, locked.

The standard apps are the examples: the terminal (324 lines) for a program
whose output is the window, the editor (510) for a window that owns its
body, the chat (117 over the channels library) for a conversation.

## Publishing and installing

A package is a directory with `agent-app.json` at its root: one of the two
manifests above, or — for an app that is code — a manifest naming the module
whose default export is the `AppDef`:

```json
{
  "name": "handoff",
  "version": "0.1.0",
  "summary": "notes left for whoever works in this project next …",
  "about": "Notes that agents and people in one project leave for each other.",
  "author": "…", "license": "Apache-2.0",
  "module": { "main": "index.ts" }
}
```

A module is written exactly like the apps here: it imports
`@bottega/core/app.ts`, or a library such as `@bottega/tracker/index.ts`, by
name, and the host supplies them. It runs as TypeScript, unbuilt, and
nothing is installed from npm, so an app that needs a library is an MCP
server, in whatever language has it. [`examples/handoff`](../examples/handoff)
is a whole module in a hundred lines, and the place to start from.

`bottega app check` reads a package the way an install will: the catalog an
agent will see, what a person will be told it can reach, and what a reader
would want that is missing.

**To publish, push it.** A repository with `agent-app.json` at its root, or
in a directory of it, is a package; a tag is a release. Anyone installs it
with

```text
bottega app add owner/repo[/dir][@ref]      a GitHub repository, or the folder's address from the browser
bottega app add https://host/x.git//dir#ref any git remote
bottega app add https://host/agent-app.json a lone manifest: a CLI or MCP app
bottega app add ./my-app                    a directory or a manifest on this machine
```

and is shown, before anything is put in place, what it is and what it can
reach — one program, one host, or, for code, everything the person can.
`--as <name>` installs a CLI or MCP app under another name, which is how
one machine has two accounts of one service. `bottega app list`, `update
[name]`, `remove <name>`, `info <source>`.

Packages live under `~/.bottega/apps/<name>/`, for every host on the
machine (`BOTTEGA_HOME` moves it). An update replaces the directory whole, so
keep nothing in it: state goes where `ctx.dataDir` says, below. Settings and
secrets stay in each host's own store.

An installed app is reached through `app(name, "verb …")` and listed on the
screen, so installing one changes neither the tool schemas nor the system
prompt, and it can be added to a running session. The desktop gives the
person the same line to type, so it has a person-side from the start.
Why each of these is so is in [`spec/rationale.md`](../spec/rationale.md).

## What the framework gives every app

- **Windows, not results.** A verb's output lands in a window and stays;
  the agent never opens a window on purpose and never names one to work in.
- **Two doors, one verb.** A standard app's verbs are tools of their own; an
  installed app's go through `app(name, "verb …")`, parsed against the same
  schema. The person reaches the same verb from a panel, from `/<app> …` in the
  desktop's chat or `/act` in pi, and
  their action is recorded as theirs.
- **Settings and secrets.** An app declares what it needs as a schema; the
  host asks for it, keeps a secret where secrets go, and hands the app
  `ctx.config`. An app never reads the environment.
- **Shared state.** State that lives in a service is seen by everyone on the
  service. State that is local has a scope the app chooses —
  `ctx.dataDir("session" | "project" | "machine")` — and `shared(path, make,
  ctx.disk)` is a JSON document several sessions write safely and whose
  `stamp` a window compares in `onStep`: the agent is told nothing, it looks.
- **Running where there is no machine.** What an app keeps under `dataDir`
  it reads and writes through `ctx.disk`, and a service it asks through
  `request`; an app that does both, and nothing else outside its windows,
  runs in a Durable Object as it does here. An app that runs programs or
  works on the person's files says `machine: true`, and a host without one
  will not enable it.
- **Saying something changed.** `ctx.emit({ subject, line, urgency,
  refresh })` puts an event in the session's inbox, and may be kept and
  called from outside a step; `redraw(win, events)` draws a window an event
  named before the next step, without waiting. `urgency` is how much it
  asks: drawn again only, a line in the turn window, or an idle session
  woken. An MCP app does this for a resource its server says changed.
- **Saying what waits to be read.** `items(ctx)` answers which of the
  app's conversations or notices are unread now: an address, a count, who,
  one line of preview, and the call that reads the next page. The turn
  window lists them at every step until the app says they are read out, so
  an event the app emits is then only a doorbell. Answer from what the app
  holds; ask a server when the doorbell rings, not here.
- **Tests without the world.** `setExec` stands in for every program an
  app runs, `curl` included, and the assertion is the rendered screen; an MCP app is tested
  against a small server of its own on stdio.
