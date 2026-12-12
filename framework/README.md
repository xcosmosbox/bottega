# framework

What turns a declaration into an app, and a package into an installed one.
An app uses `cli`, `mcp`, `channels` or `tracker` instead of writing windows
by hand; a host uses `install` and `host` instead of deciding for itself
which apps exist, and `loop` instead of meeting every way a provider fails
again. These packages depend on core and nothing above them:
[`docs/architecture.md`](../docs/architecture.md) has the rule.

Each is imported by name, `@bottega/<package>/index.ts`, and runs unbuilt.

## cli

A command-line program as an app. `cliApp(spec)` takes a `CliSpec` — the
program, and for each verb its command line and the window its output
belongs in — and returns the app. The spec is data, so a CLI manifest
(`agent-app.json` with `cli`) is one, and `isCliSpec` tells. The fields
are in [`spec/agent-app.md`](../spec/agent-app.md) §5.1; writing one is in
[`docs/writing-an-app.md`](../docs/writing-an-app.md).

## mcp

An MCP server as an app: its tools are the verbs, and the spec says which
window each answer belongs in. `mcpApp(spec)` takes an `McpSpec` — a
manifest with `mcp` — and returns the app; `isMcpSpec` tells.
`authorize(spec, store, config, openUrl)` signs a person in to a remote
server with OAuth, and `signOut(spec, store)` forgets the tokens; both keep them in the
host's store. The fields are in the specification, §5.2.

## channels

A chat service as an app, written once. A `Backend` answers `channels`,
`history` and `post` — and `replies`, `join` and `users` when the service
has them — and `channelsApp(backend)` is the app: the channel list, a window
per channel and thread, the verbs.

```ts
import { channelsApp } from "@bottega/channels/index.ts";
import { discordBackend } from "./api.ts";

export const discord = channelsApp(discordBackend);
```

`chat`, `slack` and `discord` in [`../apps/`](../apps/) are this. A backend
that shells out calls `run(argv)` from `backend.ts`, and its tests replace
every program with `setExec`.

## tracker

A list of work as an app, written once. A `Backend` answers `list`, `add`,
`update` and `remove`, and `trackerApp(backend)` is the app; `tasks` keeps
its items in the session and `board` in a file with the project.
`@bottega/tracker/view.tsx` is the person's side, which both apps draw with.

## install

Packages: `agent-app.json`, sources, and what is installed on this machine.
It implements the specification's §7–§9, and is what
`bottega app` calls.

```ts
import { stage } from "@bottega/install/index.ts";

const staged = await stage("owner/repo/dir@v1", { as: "linear-work" });
staged.reach; // what it can reach, in lines a person reads
staged.runsCode; // whether installing means trusting code
await staged.install(); // or staged.discard()
```

`stage` fetches and reads a source and executes nothing of it; `add` is
`stage`, an optional `confirm(plan)`, then `install`. `update(name?)` fetches
each receipt's source again, `remove(name)` deletes a package,
`installed()` lists them, and `check(dir)` is what an author runs on a
package before pushing it. `readManifest`, `kindOf` and `reachOf` read a
manifest without loading it; `loadPackage(dir)` returns the `AppDef`, and
`registerPackages(root)` registers every package under a directory.
Packages live under `appsDir()`, `~/.bottega/apps/`, which `BOTTEGA_HOME`
moves. Why it is this way is in [`spec/rationale.md`](../spec/rationale.md).

## host

What every host on a machine shares, so that two hosts cannot disagree about
which apps exist or what a person told them. `installApps()` registers the
standard set, the apps that ship, and the installed packages.
`bottegaStore()` is the machine's `Store` — sessions, the key file, the apps'
settings, under `~/.bottega` — and `hostStore(sessions)` is the same store
for a host that keeps its sessions elsewhere and loads no provider keys.

```ts
import { installApps } from "@bottega/host/apps.ts";
import { bottegaStore } from "@bottega/host/store.ts";

await installApps();
const store = bottegaStore();
```

`addApp(source, options)` installs a package and registers it now, refusing
one that would take a shipped app's name; `authApp` and `signOutApp` sign a
person in to and out of an app over a remote MCP server by name.

## loop

The step a host with a loop of its own takes through core: draw the screen,
ask the model once, apply the calls. A provider that fails a step is asked
again after a wait; an answer cut at the output limit, or one that says
nothing, is asked again; a stream that goes quiet is ended by a watchdog; and
OpenRouter is asked for fp8 or finer (`routing.ts`). What is the host's own is
a `Driver`: the model a step asks and its key, and how the screen is sized
for it. `runtime.ts` reads the loop's knobs on a workspace — thinking,
retries, an endpoint.

```ts
import { runSession } from "@bottega/loop/loop.ts";

const { outcome } = await runSession(ws, driver, { limit: 20 });
```

bottega drives it with its machine's keys and what earlier sessions taught it
about a model (`bottega/src/loop.ts`).

## Tests

```sh
pnpm test        # in cli/, mcp/, install/ or host/; `pnpm -r test` for all
```

`channels` and `tracker` have no suite of their own: the apps over them do,
and `loop` has bottega's (`bottega/src/loop.test.ts`).
