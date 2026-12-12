# Rationale: apps as a platform

Why an app is packaged, published, installed and shared the way it is.
[`agent-app.md`](agent-app.md) is the specification and
[`docs/writing-an-app.md`](../docs/writing-an-app.md) the how-to; this is the
record behind both: what was looked at, what was decided, what was taken
back out, and what was left.

## The question

An app that ships in this repository is easy to write. What would be worth
something is anyone being able to write one, publish it without asking, and
have anyone else install it the same way whatever kind of app it is — an
ecosystem of apps an agent and a person both work in, the way there is of
command-line tools.

Before this, "installing" was copying one JSON file into the host's home. It
had no version and no memory of where it came from, so nothing could be
updated; it belonged to one host; an app with code could not be installed
at all, because its imports resolve only inside this workspace; and an app
somebody else wrote had no person-side, because views are bundled into the
desktop when the desktop is built.

## What was looked at

| where | what it does | what transfers |
| --- | --- | --- |
| `gh extension install owner/repo` | the repository is the package; a tag is a release; discovery by a repository topic | publishing is `git push`, and nothing else has to exist for it to work |
| Obsidian, Claude Code marketplaces, Homebrew taps | an index is a file in a git repository listing names and sources; being listed is a pull request | curation is a layer over open install, never a gate in front of it |
| MCP registry (`server.json`) | metadata only, never code; `packages` run here, `remotes` are a URL | a remote app needs no code on this machine at all: its manifest can be a lone file the service itself hosts |
| MCPB, VS Code `contributes`, App Intents, `Info.plist` | what an app offers is declared as data the host reads without running the app | list, describe and ask for consent from the manifest alone |
| VS Code | an extension imports `vscode`, which the host supplies; extensions are unsandboxed and the host says so | a module app imports the contract by name and gets the host's copy; honesty about trust instead of a sandbox that is not there |
| Apple sandbox containers, Claude Code `${CLAUDE_PLUGIN_DATA}` | code is replaced by an update; data lives elsewhere and survives it | an app's state never sits beside its code |
| UIKit scenes, document-based apps | one app, many windows, each a view; state belongs to the document, not the window | a local app shared by two agents and a person is one document and three windows |
| clap, cobra, oclif | a command is declared once, and help, parsing and completion are derived | already here: a verb's schema is its tool, its text line and its catalog entry; now also the person's door |
| npm `--ignore-scripts`, lockfiles | installing executes nothing; what was fetched is recorded by content | the receipt holds the commit, and `update` is never implicit |

## What was decided

### A package is a directory with `agent-app.json`

One manifest, three kinds, told apart by one key that is the kind's name and
whose value says how the thing is reached — `cli` (a program and its
environment, `@bottega/cli`), `mcp` (an `mcpServers` entry as it stands in any
MCP client's configuration, `@bottega/mcp`), `module` (the file whose default
export is the `AppDef`). All three are the same thing to install, list, update
and remove.

The keys were `command`, `server` and `main` first: a program's name, a
role and a file, three naming principles for one job, with `command` meaning
"this is a CLI app" at the top and "the server's program" inside `server`,
and `env` at the top for one kind and nested for the other. An MCP app also
said where its answers go in four parallel fields — `tools`, `windows`,
`refresh`, `live` — while a CLI verb said the same three things of itself.
Now what a manifest says of a tool is one entry with a verb's own words
(`window`, `refresh`, `live`), and `offer` says whether the list is all a
session gets.

An envelope (`{"runs": {"kind": "cli", …}}`) was considered and dropped:
the three kinds already differ by exactly one key, and a manifest with two of
them is refused by name.

The apps that ship as manifests are this layout and nothing else:
`apps/linear/` holds `agent-app.json` and no other file. They used to be
workspace packages — an `index.ts` that read the JSON, so a host could
`import` it; the hosts now load them the way they load what a person
installs. So each is installable
from this repository as it stands (`bottega app add
botiverse/bottega/apps/linear --as linear-work`), which is also the test that
the format carries real apps.

### Publishing is `git push`

`add` takes a path, `owner/repo[/dir][@ref]`, any git URL, or a lone
manifest over HTTPS (spec §7.1). There is no upload, no account and no
build: what runs is TypeScript on Node's type stripping, which is how the
apps here already run.

A lone manifest over HTTPS matters more than it looks. An app over a remote
MCP server *is* its manifest — nothing of it runs here — so a service can
publish its own app by serving one JSON file, and "publish" becomes
"deploy". A manifest that names `module` is refused from a URL: code comes as
a repository, where it has a commit.

### Installed once for the machine, not once per host

Packages live under `~/.bottega/apps/<name>/` (`BOTTEGA_HOME` moves it), and
`@bottega/install` is a library both bottega and the pi extension load them
through. The apps on a machine are the person's, as programs on a `PATH`
are; a front end is a way of looking at them. So what belongs to an app
lives in four places, by who owns them:

| what | where | whose |
| --- | --- | --- |
| the package: `agent-app.json`, code, the receipt | `~/.bottega/apps/<name>/` | the machine's; replaced whole by `update` |
| what the app keeps for a project or the machine | `~/.bottega/projects/<project>/apps/<name>/`, `~/.bottega/data/<name>/` | the machine's; never touched by `update` |
| what it keeps for one session | `<session>/apps/<name>/` | the host's, with the session |
| settings and secrets | the host's store (`~/.bottega/apps.json`, `~/.bottega/.env`) | the host's, with every other app's |

The second row was wrong in the first version, and the way it was wrong is
worth keeping: state went under each host's own store, so an app
"installed once for the machine" kept one list for the desktop and another
for pi in the same project. A store now names a `shared` root beside its own,
and pi names `~/.bottega`; the desktop's own root is `~/.bottega`, so for it
the two are one directory.

Beside the manifest, `add` writes a receipt (spec §8.4), and `update`
compares against it. Nothing updates on its own: what runs on this machine
changes when the person says so.

### The name is the address, and it is local

The name is the word the agent types, so it is short, and short names
collide. They are therefore local, as a Homebrew formula's is: the source is
the identity, the name is what it is called here, and `--as` installs a
CLI or MCP app under another. That is also how one machine holds two
accounts of one service — `linear` and `linear-work`, each with its own
settings and its own sign-in — which [`docs/design.md`](../docs/design.md) had already argued for
("one app per service, not one app with a switch").

A module names itself in its code, where its windows are found by that name,
so it cannot be renamed from outside. Verifiable global names
(`io.github.owner/app`, as the MCP registry proves them) are what an index
with many publishers would need, and there is no index.

### What an app can reach is derived, not declared

A `permissions` block was considered and not written. For two of the three
kinds the manifest *is* what runs, so what the app can reach follows from it
and cannot be understated: a CLI app runs that one program; a remote
MCP app talks to that one host and runs nothing here. `add` fetches, reads
the manifest, and puts that to the person before anything is copied into
place or imported:

```text
Linear (linear-work) 0.1.0 — an MCP app, by …
  from botiverse/bottega/apps/linear @ 96402a6790bc
  · talks to mcp.linear.app and runs nothing here
  · signs in through your browser; what it may do there is what you consent to there
```

A module, or an MCP server started on this machine, is code with the
person's own reach. The manifest can only say so, and `add` asks before
installing one (`--yes` for a script). A declared permission that nothing
enforces is worse than none. Enforcing one means running the module out of
process; the contract allows it — hooks take a window and a context and
return text — and it has not been built. The way to write an app in another
language, or one that is confined, exists today and is the MCP kind.

Installing executes nothing of a package, and installs nothing from npm: a
module runs on Node's own modules and the contract, the way the apps here
reach a service with `curl` rather than an SDK. The package must load — be
the app its manifest names — before it replaces one that does.

### A module imports the contract by name, and gets the host's

An installed module is written exactly like one that ships:
`import { type AppDef, Type } from "@bottega/core/app.ts"`, and
`@bottega/tracker/index.ts` for a library. Out in `~/.bottega/apps` those names
resolve to nothing, so `@bottega/install` registers a resolve hook
(`module.registerHooks`, three lines) that answers `@bottega/*` from the
host and only from the host, because two copies of core would be two
registries. It is what `vscode` is to an extension. It was tried before it
was relied on: a module in a temporary directory, type-stripped, registered
into the host's registry.

Passing the contract in as an argument (`export default (kit) => ({…})`) was
the alternative. It needs no hook, and it makes a third-party app a different
thing to write from a first-party one, which is the wrong trade.

### An installed app never moves a cached prefix

Whatever a package says, its verbs go through the text door and are listed
on the screen, not in the system prompt (`installable: true`, forced by the
loader). That is what lets a package be installed into a running session.

### State: a service's, or a scope's

Two kinds of app, by where the truth is:

- **A service holds it** — Linear, GitHub, Slack. A window is a view, drawn
  again after an act, on a notification, or when asked. Several agents and
  people sharing the app is the service's business, and it already does it.
- **It is local.** Then the question is who else sees it, and the app answers
  by choosing a scope: `ctx.dataDir("session" | "project" | "machine")` is a
  directory that is this app's alone at that reach, never beside the code,
  and `shared(path, make, ctx.disk)` is a JSON document several processes
  work on — `update` is read-change-write under a lock and written whole;
  `stamp` is cheap and moves when the document does.

Nobody is told when another writes. A window compares the stamp in `onStep`
and draws itself again, which is the rule the rest of the design already
follows — *the agent is told nothing, it looks* — applied between sessions.
`examples/handoff` is the example and the test: two sessions and the
person work one list, and each sees who left what.

What this does not reach is another machine. A local app shared over a
network is an MCP server, which is what the MCP kind is for.

### Every app has a person-side the day it is installed

A view is React, bundled into the desktop when the desktop is built; a
package cannot bring one yet. So an app behind the text door is reached from
the conversation's own box: a line that starts with the app's name —
`/handoff leave bump the changelog` — sends what the agent would send, and is
recorded as the person's like any panel's action. Settings › Apps lists the
lines each such app takes. It is the least a person-side can be, and every
app has it without its author writing anything. The first version drew a
card per such app on the person's screen, an input with the verbs as its
hint; three empty cards then sat over the conversation whenever git, GitHub
and the browser were on, so the door moved into the one box a person is
already typing into.

### The names

The format is **Agent App**, the manifest `agent-app.json`, and the project
— core, host, command, desktop, home directory, environment — is
**Bottega**, and nothing else.

- *Agent App* is two plain words whose second is a countable noun, the way
  "MCP server" and "Agent Skill" are; nobody will abbreviate it, and inside
  the ecosystem it is just "an app". `app.json` was the manifest's first name
  and collides with other tools' at a repository's root, so the file says the
  category.
- The core's first name was a biologist's word for the world as an organism
  perceives and acts on it — which is the idea, and was hard to say; the
  host's was a graphics term for painting onto a screen, which is an
  implementation detail. A *bottega* was a Renaissance master's workshop,
  where master and apprentices worked on the same piece (Verrocchio set
  aside zones of a painting for his apprentices; the young Leonardo's angel
  in the *Baptism of Christ* is the usual example). That is the collaboration
  this is for — a person and their agents, on the same work, either of them
  the master at a given moment.
- One name rather than three, because the distinction between a core, a
  host and a product is the author's and not the reader's. Inside the
  repository the packages are `@bottega/*` and the host's is `bottega`.
- The module kind is the one place the format is not neutral: a module
  imports `@bottega/core/app.ts`. The specification says so, as a
  conformance level, rather than pretending otherwise.

## What was taken back out

The first version of `@bottega/install` was 820 lines and is now 650. Each of
these was written, then removed, and the test suite and the walk-through
(write, check, push, add, update, run in two sessions) were run without it:

| removed | lines | what was lost |
| --- | --- | --- |
| an index: `search`, `add <name>`, a default index URL | 60 | nothing that exists. The URL had no repository behind it, and `owner/repo` is already an address; `gh` has shipped for years on a repository topic. An index is worth writing the day there are apps to list in it, and its format is one line: `{ "apps": [{ name, summary, source }] }`. |
| `init`, with a template for each kind | 95 | a second copy of the example app, which would have had to be kept true separately. The how-to has the two manifests, and `examples/handoff` is the module. |
| `npm install --ignore-scripts` for a module's dependencies | 20 | untested, and used by nothing. It also quietly made the trust statement false: "runs `index.ts`" is not what a package with forty transitive dependencies does. An app that needs a library is an MCP server. |
| a version stamp on the module's import URL, so an update is seen without a restart | 2 | half a feature: it reloaded the entry file and none of what the entry file imports. |
| a fallback in the resolve hook to the package's own `@bottega/*` | 6 | with nothing installed from npm, it could never be taken. |
| `add` refusing by throwing, and `info` and `update` matching the message | 25 | an inelegance, not a feature: `info` was an install that was told no. `stage()` now fetches and reads, and returns the plan with `install()` and `discard()` on it; `add`, `info` and `update` are each a few lines over it. |

And what was tested by removal and kept:

| kept | measured without it |
| --- | --- |
| the lock in `shared().update` | six processes, 150 writes each: 291 of 900 survive |
| write-then-rename | with neither: 33 of 900. A reader that catches half a file takes it for a new document and writes that back |
| `--as` | 12 lines; without it two accounts of one service cannot be said |
| a lone manifest over HTTPS | 15 lines; without it a remote app, which is nothing but its manifest, needs a repository to hold one file |
| asking before code is installed | the only place the person learns that a package is code |
| the person's line on the desktop | without it no installed app has a person-side at all |

## What was left

- **Views in a package.** The shape is known: `view` in the manifest,
  bundled at install with React and `@bottega/ui` supplied by the host, loaded
  by app id. For a remote app the honest form is MCP Apps' `ui://` resources
  in a sandboxed frame. Neither is built.
- **Out-of-process modules**, which is what would make a declared permission
  mean something.
- **Discovery.** There is no index and no search; the table above says why
  not yet.
- **npm dependencies for a module.** Left out on purpose until a confined
  way to run one exists.
- **Verbs declared statically for a module**, so a store can list what an app
  does without importing it. `bottega app check` prints the catalog; writing it
  into the manifest and holding the code to it is the next step.
- **Signatures.** A receipt records a commit, which says what was fetched and
  not who wrote it.
- **The desktop has no "install from…" sheet**; `bottega app add` is the way in.
