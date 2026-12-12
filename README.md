# Bottega

**An AI agent whose state lives in apps, not in its context.** What the model
sees is a screen of those apps' windows, which can be drawn again from them
at any moment, so the context never has to be compressed.

[![ci](https://github.com/botiverse/bottega/actions/workflows/ci.yml/badge.svg)](https://github.com/botiverse/bottega/actions/workflows/ci.yml)
[![npm](https://img.shields.io/npm/v/@botiverse/bottega.svg)](https://www.npmjs.com/package/@botiverse/bottega)
[![license](https://img.shields.io/badge/license-Apache--2.0-blue.svg)](LICENSE)

Give it a project folder or a team chat and a job. It reads and edits files,
runs commands, answers people, and keeps its own notes, plan and journal,
each in an app. The desktop shows you what it is looking at: a window for
each app, with what each costs.

![the bottega desktop: a conversation on the left, the agent's windows on the right, in the order they are painted into the prompt](docs/desktop.png)

> **This is an agent that runs shell commands and edits files on your
> machine, as you, without asking.** Run it in a container or a disposable
> checkout, give it a key with a spending limit, and read
> [`SECURITY.md`](SECURITY.md) before pointing it at anything you care about.

## Why it is different

A model sees only what is sent to it on each call: its context. Most agents
make that context the agent's memory. Everything the agent did and saw piles
up in one conversation, and when it no longer fits, a model compresses it: a
long call, after which whatever the summary left out is gone. An agent that
runs for days does this again and again.

bottega keeps none of the agent's state in the context. State lives in apps:
a file as it is now, a command's output, the chat, the agent's notes and
plan. The context is a screen, each app's window drawn from that state, the
way a desktop draws its windows. Since the screen can be drawn again from the
apps at any moment, nothing ever needs compressing; bottega only chooses when
to rebuild it, and the choice can follow different rules at different times.

Today, between rebuilds, each step adds only the windows that changed and a
one-line note of what was done, so the provider's cache reads the rest. The
screen is rebuilt when that is cheaper than carrying on, when the context is
nearly full, or when the provider's cache has gone cold anyway. Rebuilding
takes milliseconds and no model call. So:

- **It keeps the thread.** Its notes, plan and journal, and what you asked
  it, are on every screen, and it cannot close them.
- **It does not stall.** Over a week of team work on a small open model,
  pi spent 569 minutes summarizing; bottega spent none.
- **It costs what it should.** No request passes the context you give it,
  counted the way the provider bills.
- **It speaks on purpose.** It talks by posting into a chat window; text it
  writes anywhere else goes nowhere, so it can also choose to say nothing.

## Use it

### The command line

```sh
npm install -g @botiverse/bottega
```

Node 24 or later. A key goes in `~/.bottega/.env` or the environment: any one
of `OPENROUTER_API_KEY`, `ANTHROPIC_API_KEY`, `OPENAI_API_KEY`,
`GEMINI_API_KEY`. A ChatGPT Plus or Pro plan needs no key: once the Codex CLI
is signed in, its models are the `openai-codex` provider. `solve` takes one
task in one working directory and works until it is done:

```sh
bottega solve --provider openrouter --model moonshotai/kimi-k3 \
  --workdir ~/some/project -- "make the failing test pass, then tell me what was wrong"
```

```text
solve                        one task, run until the agent stops
list · delete · models       sessions here, and the providers and models on offer
render · windows · budget    the exact prompt this turn; the windows in paint order; what each costs
trace · replay               a run as an animated window manager (HTML); re-run a recording and diff it
app                          add an app from a path, a repository or a URL; list, update, remove, auth
serve                        one session another program drives, over JSON lines
```

`bottega <command> --help` for each; [`bottega/`](bottega/) has the rest:
the knobs, custom endpoints, where sessions live. Apps are installed for the
machine — `bottega app add owner/repo` — and every host finds them.

### The desktop

From a checkout, with pnpm 11 (`corepack enable` picks the pinned version):

```sh
git clone https://github.com/botiverse/bottega.git && cd bottega
pnpm install                    # links the packages, installs the hooks
pnpm --filter bottega start     # run it from this checkout
pnpm --filter bottega run app   # or install ~/Applications/Bottega.app, for the Dock
```

`Open a folder…`, then `＋` starts a chat about it; a sheet asks for the
model and which apps it has. Your screen holds the conversation and the
board you and the agent both work from; the agent's screen holds its
windows, with the cost of each, and a strip of steps that scrubs back through
what it saw. Settings (⌘,) holds the keys, an endpoint of your own, the
defaults for a new chat, and each app's settings and sign-in.
[`bottega/desktop/`](bottega/desktop/) is the tour.

### Inside another program

`bottega serve` runs one session that a program drives over stdin and
stdout; [`headless/`](headless/) has the protocol. The same apps also run
inside [pi](https://github.com/earendil-works/pi-mono)'s loop and terminal:
`pi -e hosts/pi/bottega.ts`. A Cloudflare Worker holds a session in a
Durable Object through [`hosts/workers/`](hosts/workers/), with the apps that
need no machine.

## How it works

Each app owns windows and verbs. The verbs are the model's tools — `read` is
the editor's, `sh` the terminal's, `chat_post` the chat's — and a call's
result lands in the window it belongs to, not in the conversation. Apps ship
as code (files, editor, terminal, chat, notes, tasks, journal, board, Slack,
Raft) or as one `agent-app.json` describing a CLI or an MCP server (git,
GitHub, Linear, Notion and more).

```
     ┌──────────────────── the screen: every window, drawn from its app ──────────────────┐
     │ files  project/  3 entries       editor  SPEC.md  ln 1-7/7     terminal  $ pytest │
     │ notes  (what you learned)        tasks  (the plan)             journal  s1.1 …   │
     │ chat   user: make the tests pass                               turn   user: …    │
     └────────────────────────────────────────────────────────────────────────────────┘
                     │                                                    ▲
                     ▼  one completion                                    │  windows change
              read / write / edit / sh / chat_post / tasks_add  ──────────┘
```

Between rebuilds a session keeps a record: the person's messages, the
model's answers with their reasoning, and a one-line receipt for each call.
The first request carries the screen, every window painted into one block of
text against a token budget; each step after appends the windows that
changed, behind everything sent before. The screen is rebuilt and the record
dropped when that costs less at the model's cache prices than carrying on,
when the request would pass 90% of the context, or when the cache has
expired.

Under pressure a window shows less of itself, then stands down to one line
naming what is behind it; the state stays in the app. The agent cannot close
its notes, plan or journal, so it writes down what it learned before it
closes the window it learned it from. [`docs/design.md`](docs/design.md) has
the argument and the measurement behind each choice.

## Status

Interfaces may change before 1.0. One run an arm unless said.

**A month of scripted team work**: 338 tasks over 20 working days, sent
through a team chat, later tasks resting on earlier days' facts and
decisions, against pi with a reply guard and pinned instructions. The week
it is built from, and how it is checked, are in
[`bench/longrun`](bench/longrun/).

| Model | Tasks passed | Cost |
| --- | --- | --- |
| Claude Opus 5.5 | 333 against 332 | $60.88 against $78.84 |
| DeepSeek V4.1 Flash | 329 against 323 | $2.79 against $4.52 |
| qwen3.8-27b at 32k, one week (89 tasks) | 89 against 89 | 243 minutes against 1,116 |

Stock pi passed 61 and 75 of that qwen week.

**A working day on Raft**, a workspace people and agents share, with
qwen3.8-27b, judged on 13 things a good teammate would do or not do, six
runs each: bottega 7.8, pi 7.8, Claude Code 7.3.

**Terminal-Bench 2.1**, coding tasks with DeepSeek V4.1 Flash, measured
before the record described above: of the 84 tasks every harness finished
cleanly, bottega solved 46, Claude Code 53 and pi 60, at $13.8 against $9.7
and $3.4. Short coding tasks are where it trails;
[`bench/terminal_bench/results/`](bench/terminal_bench/results/) has every
run.

## What is here

| | |
| --- | --- |
| [`bottega/`](bottega/) | Bottega itself: the desktop app, the command line, and the loop that asks a model. Everything below is what it is made of, or what is built on it. |
| [`core/`](core/) | The world: windows, the render, the app contract, the two halves of a step. Knows no model and no app. |
| [`framework/`](framework/) | What turns a declaration into an app and a package into an installed one: a CLI or MCP app from a manifest, `install`, and `host` — the home, the settings and the set of apps every host shares. |
| [`apps/`](apps/) | The apps that ship. |
| [`ui/`](ui/) | The components a window is drawn with for a person. |
| [`headless/`](headless/) | The command line and `bottega serve` as one npm package, `@botiverse/bottega`. |
| [`hosts/`](hosts/) | The same world somewhere else: under [`pi`](hosts/pi/)'s loop, as an extension, and in a Cloudflare Durable Object, [`workers`](hosts/workers/). |
| [`examples/`](examples/) | An app somebody else might have written: [`handoff`](examples/handoff). |
| [`spec/`](spec/) | The [Agent App specification](spec/agent-app.md): what a package is, what `agent-app.json` holds, how one is published and installed — and [why](spec/rationale.md). |
| [`bench/`](bench/) | The benchmarks above, and the smaller ones the design was tuned on. |
| [`docs/`](docs/) | [Writing an app](docs/writing-an-app.md); [how the code is divided](docs/architecture.md); and the [design](docs/design.md), with the argument and the measurements behind each decision. |

Contributions: [`CONTRIBUTING.md`](CONTRIBUTING.md). Agents changing this
code read [`AGENTS.md`](AGENTS.md). Licensed under
[Apache 2.0](LICENSE).
