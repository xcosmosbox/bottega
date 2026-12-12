#!/usr/bin/env node
/** bottega, headless — the half of the app that a bench or a script drives.
 *
 *     bottega solve --provider openrouter --model moonshotai/kimi-k3 \
 *       --workdir . -- "make the failing test pass"
 *
 * `solve` creates a workspace, posts the task and steps until the agent stops
 * calling things. Everything else is instrumentation: `render` prints the exact
 * prompt the model will get, `budget` prices every window, `trace` and `replay`
 * read what a run left behind, `wm` lets a person drive the workspace by
 * hand, and `notify` is how a script tells a session something happened. The
 * person's front end is the desktop.
 */

import { spawnSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline/promises";
import { type ParseArgsConfig, parseArgs } from "node:util";
import { keepList } from "@bottega/app-raft/api.ts";
import { applyAction, openWindow, toolsFor } from "@bottega/core/actions.ts";
import { ctxOf, type JsonObject, type Urgency } from "@bottega/core/app.ts";
import { notify } from "@bottega/core/inbox.ts";
import { overheadTokens, systemPrompt } from "@bottega/core/prompt.ts";
import { summarize, traceMeta, writeResult } from "@bottega/core/record.ts";
import { composited, costs, estimateTokens, paintOrder, renderWorkspace, slice } from "@bottega/core/render.ts";
import { conversationApp, openingLine, personSays, transcript } from "@bottega/core/roles.ts";
import { ESTIMATED, scaleOf, type TokenScale } from "@bottega/core/tokens.ts";
import { captureFrame, type Frame } from "@bottega/core/trajectory.ts";
import {
	DEFAULT_CONTEXT_BUDGET,
	type Order,
	screenFromContext,
	Workspace,
	WorkspaceError,
} from "@bottega/core/workspace.ts";
import { addApp, authApp, installApps, signOutApp } from "@bottega/host/apps.ts";
import { bottegaStore } from "@bottega/host/store.ts";
import {
	appsDir,
	check,
	installed,
	KIND_LABEL,
	kindOf,
	type Plan,
	remove,
	stage,
	update,
} from "@bottega/install/index.ts";
import { THINKING_LEVELS } from "@bottega/loop/runtime.ts";
import { refreshCatalog } from "./catalog.ts";
import { ConfigError, createWorkspace, fitScreen, newWorkspaceConfig } from "./config.ts";
import { doorbell } from "./doorbell.ts";
import { runSession } from "./loop.ts";
import { allModels, FAUX_PROVIDER, listAvailable, ModelError } from "./models.ts";
import { routeThroughEnvProxy } from "./proxy.ts";
import { replayTrace } from "./replay.ts";
import { bottegaVersion, serve } from "./serve.ts";
import { readSettings } from "./settings.ts";
import { renderTraceHtml } from "./trace.ts";

const store = bottegaStore();

const ORDERS = ["stable", "spatial"] as const;
const URGENCIES = ["ambient", "notice", "wake"] as const satisfies readonly Urgency[];

class UsageError extends Error {}

type Options = NonNullable<ParseArgsConfig["options"]>;
type Values = Record<string, string | boolean | (string | boolean)[] | undefined>;

interface Command {
	summary: string;
	usage: string;
	options?: Options;
	run(values: Values, positionals: string[]): Promise<void> | void;
}

// -- helpers ------------------------------------------------------------------

/** A package, put to the person: what it is, where it came from, and what it can reach. */
function describePlan(plan: Plan): string[] {
	const { manifest, origin } = plan;
	return [
		`${manifest.label ?? manifest.name} (${manifest.name}) ${manifest.version ?? ""} — ${KIND_LABEL[plan.kind]}${manifest.author ? `, by ${manifest.author}` : ""}`,
		`  ${manifest.about ?? manifest.summary}`,
		`  from ${origin.source}${origin.commit ? ` @ ${origin.commit.slice(0, 12)}` : ""}${plan.replaces ? ` — replaces ${plan.replaces}` : ""}`,
		...plan.reach.map((line) => `  · ${line}`),
	];
}

function str(values: Values, name: string): string | undefined {
	const value = values[name];
	return typeof value === "string" ? value : undefined;
}

function flag(values: Values, name: string): boolean {
	return values[name] === true;
}

/**
 * A count, written the way people write context lengths: `256k`, `1M`, `128000`.
 *
 * Nobody says "two hundred and fifty six thousand tokens", and making them type
 * it is how `--context 25600` slips through and nobody notices for a whole sweep.
 */
function num(values: Values, name: string, fallback: number): number {
	const raw = str(values, name);
	if (raw === undefined) return fallback;
	const match = /^\s*([0-9]*\.?[0-9]+)\s*([kKmM])?\s*$/.exec(raw);
	if (!match) throw new UsageError(`--${name} must be a number, e.g. 256000, 256k or 1M (got '${raw}')`);
	const scale = { k: 1_000, m: 1_000_000 }[(match[2] ?? "").toLowerCase()] ?? 1;
	return Number(match[1]) * scale;
}

function choice<T extends string>(values: Values, name: string, allowed: readonly T[], fallback: T): T {
	const raw = str(values, name);
	if (raw === undefined) return fallback;
	if (!(allowed as readonly string[]).includes(raw)) {
		throw new UsageError(`--${name} must be one of: ${allowed.join(", ")} (got '${raw}')`);
	}
	return raw as T;
}

function requireWorkspace(positionals: string[]): Workspace {
	const name = positionals[0];
	if (!name) throw new UsageError("missing <workspace> argument");
	return Workspace.open(store, name);
}

/** Text from a positional, `--text`, `--file`, or stdin. */
function readText(values: Values, positional?: string): string {
	const text = str(values, "text") ?? positional;
	if (text !== undefined) return text;
	const file = str(values, "file");
	if (file) return readFileSync(file, "utf8");
	if (!process.stdin.isTTY) return readFileSync(0, "utf8");
	throw new UsageError("provide text via a positional arg, --text, --file, or stdin");
}

/** Tokens as anyone writes them back: 219262 → "219k", 1000000 → "1M". */
function human(tokens: number): string {
	if (tokens >= 1_000_000) return `${(tokens / 1_000_000).toFixed(tokens % 1_000_000 ? 2 : 0)}M`;
	if (tokens >= 1_000) return `${Math.round(tokens / 1_000)}k`;
	return String(tokens);
}

/** The setting that was asked for, and the screen it actually bought. */
function budgetLine(ws: Workspace): string {
	const asked = ws.data.config.contextBudget;
	const screen = ws.data.viewport.budget;
	const overhead = overheadTokens(ws.data.config.apps, ws.data.config.instructions, ws.data.config.features);
	// Compared in the units the screen was sized in: the model's tokens, less
	// the title bars no window pays for.
	const scale: TokenScale = ws.data.tokens ? scaleOf(ws.data.tokens) : ESTIMATED;
	const policy = screenFromContext(asked ?? 0, overhead, scale) - (scale.chrome ?? 0);
	const capped = asked && policy > screen ? ", capped by the model" : "";
	return (
		`context=${asked ? human(asked) : "?"} → screen=~${screen.toLocaleString()} tok` +
		` (after ~${overhead.toLocaleString()} tok of prompt + schemas${capped})`
	);
}

// -- commands -----------------------------------------------------------------

/**
 * A workspace from the command line: the flags, over the settings, over the
 * command's own defaults — the whole context, and no reasoning, because that
 * is what a harness being measured is given.
 *
 * `--context` is the only size knob, because the context length is the thing
 * anyone actually means ("run this at 256k") and the only figure comparable to
 * another agent's ceiling. What is left for windows falls out of it, clamped by
 * what the model can hold: asking for a screen the model cannot take is a run
 * that dies at the first crowded turn. See `screenBudget` in core.
 */
async function workspaceFromFlags(name: string, values: Values): Promise<Workspace> {
	const instructionsFile = str(values, "instructions-file");
	const thinking =
		str(values, "thinking") === undefined ? undefined : choice(values, "thinking", THINKING_LEVELS, "off");
	const config = newWorkspaceConfig(
		{
			provider: str(values, "provider"),
			model: str(values, "model"),
			baseUrl: str(values, "base-url"),
			thinking,
			workdir: str(values, "workdir") ?? process.cwd(),
			apps: str(values, "apps")
				?.split(",")
				.map((a) => a.trim())
				.filter(Boolean),
			order: str(values, "order") === undefined ? undefined : choice<Order>(values, "order", ORDERS, "stable"),
			retries: str(values, "retries") === undefined ? undefined : num(values, "retries", 3),
			features: values.feature === undefined ? undefined : (values.feature as string[]),
			contextBudget: str(values, "context") === undefined ? undefined : num(values, "context", DEFAULT_CONTEXT_BUDGET),
			instructions: instructionsFile ? readFileSync(instructionsFile, "utf8") : str(values, "instructions"),
		},
		readSettings(),
		{ thinking: "off" },
	);
	return createWorkspace(name, config, { bare: flag(values, "bare") });
}

const COMMANDS: Record<string, Command> = {
	solve: {
		summary: "one-shot: create a workspace, give it a task, run until it yields",
		usage: 'bottega solve --provider <id> --model <id> [--workdir dir] [--steps N] [--feature name] "<task>"',
		options: {
			provider: { type: "string" },
			model: { type: "string" },
			"base-url": { type: "string" },
			thinking: { type: "string" },
			workdir: { type: "string" },
			apps: { type: "string" },
			context: { type: "string" },
			retries: { type: "string" },
			feature: { type: "string", multiple: true },
			steps: { type: "string" },
			deadline: { type: "string" },
			// Read by workspaceFromFlags and appended to the system prompt; undeclared, solve refused them.
			instructions: { type: "string" },
			"instructions-file": { type: "string" },
			quiet: { type: "boolean" },
		},
		async run(values, positionals) {
			const task = positionals.join(" ").trim();
			if (!task) throw new UsageError("give the task as a positional argument");
			// Sessions live under the home directory, so a benchmark task never sees
			// the harness's own state among its files wherever it is run.
			const ws = await workspaceFromFlags(Workspace.newSessionId(), values);

			// Through the conversation, not into a buffer. A `user: …` line pushed
			// into the chat window was how this worked when the buffer was the
			// conversation; now the buffer is a rendering of it, so a line written
			// straight into it survives exactly until the window is drawn again.
			//
			// Or not through a conversation at all: a session whose apps hold none
			// but include `problem` is a run with nobody to talk to, and the task is
			// the problem — one window, the words in full, no reply ever coming, and
			// `solved` as the way the run ends.
			if (conversationApp(ws.data.config.apps)) personSays(ws, task, 0);
			else if (ws.data.config.apps.includes("problem")) await openWindow(ws, "problem", task);
			else
				throw new UsageError(
					"solve needs somewhere to put the task: an app with a conversation, or `problem`, in --apps",
				);
			// The budget, when the caller has one: the screen then says how much
			// time is left, which a run cannot otherwise know.
			const deadline = Number(str(values, "deadline") ?? 0);
			if (deadline > 0) ws.data.deadline = { at: Date.now() + deadline * 1000, seconds: deadline };
			ws.save();

			// Stamp the recording with what this run is, before the first step, so
			// `bottega replay` can rebuild this workspace later. A no-op unless a
			// trace directory is configured.
			traceMeta(ws, task);

			const quiet = flag(values, "quiet");
			// What the agent said is whatever the conversation has gained, which is
			// the same log the interactive front end reads. There is no channel from
			// the app to a front end, because there is nothing a channel could carry
			// that the log does not already hold.
			let lastTurn = transcript(ws).at(-1)?.id ?? "";
			const drain = (): void => {
				const turns = transcript(ws);
				const from = lastTurn ? turns.findIndex((turn) => turn.id === lastTurn) + 1 : 0;
				for (const turn of turns.slice(from)) {
					if (turn.who === "agent") console.log(`\n${turn.text}\n`);
				}
				lastTurn = turns.at(-1)?.id ?? lastTurn;
			};
			const limit = num(values, "steps", 40);

			const { steps, outcome } = await runSession(ws, {
				limit,
				onStep(report) {
					drain();
					if (quiet) return;
					for (const action of report.actions) console.log(`· ${action.name} → ${action.note}`);
				},
			});

			// The summary a bench reads: the file it asked for, and the marker line
			// on stdout that tells "the agent stopped" from "something stopped the
			// agent". Both are core's, so a run under pi leaves the same two.
			writeResult(summarize(ws, outcome, steps));
			// A run the model never answered is a failed command, not a quiet one.
			if (outcome.startsWith("inference_error")) {
				console.error(outcome);
				process.exitCode = 1;
			}
		},
	},

	list: {
		summary: "sessions here, newest first",
		usage: "bottega list [--all]",
		options: { all: { type: "boolean" } },
		run(values) {
			const everywhere = flag(values, "all");
			const roots = everywhere ? Workspace.projectRoots(store) : [process.cwd()];
			let found = 0;
			for (const root of roots) {
				const sessions = Workspace.sessions(store, root);
				if (!sessions.length) continue;
				if (everywhere) console.log(`\n${root}`);
				for (const session of sessions) {
					const ws = Workspace.open(store, session.id, root);
					const said = openingLine(ws, 46);
					const when = new Date(session.at).toLocaleString();
					console.log(
						`  ${session.id.padEnd(14)} ${String(ws.data.step).padStart(3)} steps  ${when}${said ? `  ${said}` : ""}`,
					);
					found += 1;
				}
			}
			if (!found)
				console.log(everywhere ? "no sessions yet" : `no sessions in ${process.cwd()} — run \`bottega\` to start one`);
		},
	},

	delete: {
		summary: "delete sessions here",
		usage: "bottega delete <id>… | bottega delete --all | bottega delete --empty",
		options: { all: { type: "boolean" }, empty: { type: "boolean" } },
		run(values, positionals) {
			const here = Workspace.sessions(store);
			if (!here.length) {
				console.log(`no sessions in ${process.cwd()}`);
				return;
			}
			// `--empty` is the one worth having by default: a session is started by
			// every bare `bottega`, so a directory collects the ones where somebody
			// looked at the screen and left. They hold nothing and are not history.
			const doomed = flag(values, "all")
				? here
				: flag(values, "empty")
					? here.filter((session) => Workspace.open(store, session.id).data.step === 0)
					: positionals.map((wanted) => {
							const matches = here.filter((session) => session.id === wanted || session.id.startsWith(wanted));
							const exact = matches.find((session) => session.id === wanted);
							if (!matches.length) throw new UsageError(`no session here starting with '${wanted}'`);
							if (!exact && matches.length > 1) {
								throw new UsageError(`'${wanted}' matches ${matches.map((s) => s.id).join(", ")} — say which`);
							}
							return (exact ?? matches[0]) as { id: string };
						});
			if (!doomed.length) throw new UsageError("say which — an id, or --all, or --empty");
			for (const session of doomed) {
				Workspace.remove(store, session.id);
				console.log(`deleted ${session.id}`);
			}
		},
	},

	render: {
		summary: "print the exact prompt the model would see this turn",
		usage: "bottega render <workspace> [--system]",
		options: { system: { type: "boolean" } },
		run(values, positionals) {
			const ws = requireWorkspace(positionals);
			if (flag(values, "system")) {
				const prompt = systemPrompt(
					ws.data.config.apps,
					ws.data.config.instructions ?? undefined,
					ws.data.config.features,
				);
				console.log(prompt);
				console.error(
					`\n[system prompt ~${estimateTokens(prompt)} tok, ${toolsFor(ws.data.config.apps).length} tools]`,
				);
				return;
			}
			const text = renderWorkspace(ws);
			console.log(text);
			console.error(`[~${estimateTokens(text)} tok]`);
		},
	},

	set: {
		summary: "change a workspace's rendering knobs",
		usage: "bottega set <workspace> [--order stable|spatial] [--context N]",
		options: { order: { type: "string" }, context: { type: "string" } },
		run(values, positionals) {
			const ws = requireWorkspace(positionals);
			const config = ws.data.config;
			if (values.order) config.order = choice<Order>(values, "order", ORDERS, "stable");
			if (values.context) {
				config.contextBudget = num(values, "context", DEFAULT_CONTEXT_BUDGET);
				fitScreen(ws, { asked: true });
			}
			ws.save();
			console.log(`order=${config.order} ${budgetLine(ws)}`);
		},
	},

	trace: {
		summary: "render the trajectory as an animated window manager (HTML)",
		usage: "bottega trace <workspace> [--out trace.html] [--open]",
		options: { out: { type: "string" }, open: { type: "boolean" } },
		run(values, positionals) {
			const ws = requireWorkspace(positionals);
			const frames = ws.frames<Frame>();
			if (!frames.length) throw new WorkspaceError(`workspace '${ws.name}' has no recorded steps yet`);
			// Close with where the workspace actually ended up, so the last actions
			// are visible as an outcome and not just as a caption.
			const final: Frame = {
				...captureFrame(ws, ws.data.step + 1),
				thinking: "",
				text: "",
				actions: [],
				damaged: [],
				reusablePrefixTokens: 0,
				reusablePrefixShare: 0,
				promptTokens: estimateTokens(renderWorkspace(ws)),
				systemTokens: estimateTokens(
					systemPrompt(ws.data.config.apps, ws.data.config.instructions ?? undefined, ws.data.config.features),
				),
			};
			const out = resolve(str(values, "out") ?? `${ws.name}-trace.html`);
			writeFileSync(out, renderTraceHtml({ name: ws.name, config: ws.data.config }, [...frames, final]));
			console.log(`wrote ${out} (${frames.length + 1} frames)`);
			if (flag(values, "open")) spawnSync("open", [out]);
		},
	},

	replay: {
		summary: "re-run a recorded trajectory offline and diff it against the recording",
		// --workdir at the *recorded* path is what makes a replay byte-exact: the
		// screen and the agent's own commands both name the directory, and no
		// amount of translating a different path recovers an elided one.
		usage: "bottega replay <trace-dir> (--from <pristine-dir> | --workdir <dir>) [--out dir] [--steps N]",
		options: {
			from: { type: "string" },
			workdir: { type: "string" },
			out: { type: "string" },
			steps: { type: "string" },
		},
		async run(values, positionals) {
			const dir = positionals[0];
			if (!dir) throw new UsageError("missing <trace-dir> argument (the directory holding meta.json)");
			const report = await replayTrace({
				dir: resolve(dir),
				...(str(values, "from") ? { from: resolve(str(values, "from") as string) } : {}),
				...(str(values, "workdir") ? { workdir: resolve(str(values, "workdir") as string) } : {}),
				...(str(values, "out") ? { out: resolve(str(values, "out") as string) } : {}),
				...(str(values, "steps") ? { steps: num(values, "steps", 0) } : {}),
				onStep(result) {
					const label = result.unchecked
						? "· not in the recording"
						: result.identical
							? "✓ identical"
							: `✗ diverged at line ${result.line} (${(result.sharedShare * 100).toFixed(1)}% shared)`;
					console.log(`  step ${String(result.step).padStart(3)}  ${label}  ${result.actions.join(" ")}`);
				},
			});
			const diverged = report.steps.filter((s) => !s.identical && !s.unchecked).length;
			console.log(`\nrecording ${report.dir}`);
			console.log(`  recorded by ${report.meta.commit ?? "(unknown commit)"} on ${report.meta.started}`);
			console.log(`  workdir ${report.workdir}`);
			console.log(`  replay  ${report.out}`);
			console.log(
				diverged === 0
					? `\n${report.steps.length} step(s) reproduced exactly (${report.outcome})`
					: `\n${diverged} of ${report.steps.length} step(s) diverged, first at step ${report.firstDivergence} (${report.outcome})` +
							`\n  diff -ru ${join(report.dir, "steps")} ${join(report.out, "steps")}`,
			);
			if (diverged > 0) process.exitCode = 1;
		},
	},

	budget: {
		summary: "what each window costs this turn, and what a message list would have cost",
		usage: "bottega budget <workspace>",
		run(_values, positionals) {
			const ws = requireWorkspace(positionals);
			const report = costs(ws);
			console.log("window   app       state       budget  buffered  on-screen  whole buffer");
			for (const row of report.rows) {
				console.log(
					`${row.id.padEnd(8)} ${row.app.padEnd(9)} ${(row.visible ? "visible" : "off-screen").padEnd(11)} ` +
						`${String(row.budget).padStart(6)}  ${String(row.buffered).padStart(8)}  ` +
						`${String(row.tokens).padStart(9)}  ${String(row.bufferTokens).padStart(12)}`,
				);
			}
			// The workspace is only half the prompt. The other half — the system
			// prompt and every tool schema — is paid on every request and belongs on
			// the same statement, or it grows without anyone noticing.
			const sys = estimateTokens(
				systemPrompt(ws.data.config.apps, ws.data.config.instructions ?? undefined, ws.data.config.features),
			);
			const tools = toolsFor(ws.data.config.apps);
			const schemas = estimateTokens(JSON.stringify(tools));
			console.log(
				`\nprompt this turn: ~${report.rendered} tok workspace + ~${sys} tok system + ` +
					`~${schemas} tok schemas (${tools.length} tools) = ~${report.rendered + sys + schemas}`,
			);
			console.log(`fixed overhead, paid every request: ~${sys + schemas} tok`);
			// A lower bound on the message-list equivalent: it would also carry every
			// tool call, every result and every assistant turn, not just the buffers.
			console.log(`all buffers in full (lower bound for a message list): ~${report.ifUnbounded} tok`);
			const total = ws.totalUsage();
			if (total) {
				console.log(
					`billed so far: in=${total.input + total.cacheRead + total.cacheWrite} out=${total.output} ` +
						`$${total.cost.total.toFixed(5)} over ${ws.data.step} step(s)`,
				);
			}
		},
	},

	windows: {
		summary: "list the windows, in the order they are painted",
		usage: "bottega windows <workspace>",
		run(_values, positionals) {
			const ws = requireWorkspace(positionals);
			ws.allocateBudgets();
			// In paint order, because that is the order the model reads them in and
			// the only order that explains a cache number.
			const painted = paintOrder(ws, composited(ws), ws.data.config.order ?? "stable");
			painted.forEach((win, index) => {
				const view = slice(win, ctxOf(ws));
				const marks = [
					win.locked ? "locked" : "",
					win.collapsed ? "stood down" : "",
					ws.data.focus === win.id ? "focus" : "",
				].filter(Boolean);
				console.log(
					`#${String(index + 1).padStart(2)} ${win.id.padEnd(5)} ${win.app.padEnd(8)} ` +
						`${(win.title || "-").padEnd(24)} ~${String(view.cost).padStart(4)}/${String(win.budget).padEnd(5)} tok ` +
						`ln ${view.from}-${view.to}/${view.total}${marks.length ? ` [${marks.join(", ")}]` : ""}`,
				);
			});
			const { budget: screen } = ws.data.viewport;
			console.log(
				`\nscreen: ${painted.length} window(s) in ~${screen} tok` +
					`${ws.locked.length ? `; locked: ${ws.locked.map((w) => w.id).join(", ")}` : ""}`,
			);
		},
	},

	wm: {
		summary: "run any window-manager action by hand (focus, close, resize, ...)",
		usage: 'bottega wm <workspace> <action> \'{"window": "w3", "tokens": 3000}\'',
		async run(_values, positionals) {
			const ws = requireWorkspace(positionals);
			const action = positionals[1];
			if (!action)
				throw new UsageError(
					`missing <action> (one of: ${toolsFor(ws.data.config.apps)
						.map((tool) => tool.name)
						.join(", ")})`,
				);
			const raw = positionals.slice(2).join(" ") || "{}";
			let args: JsonObject;
			try {
				args = JSON.parse(raw);
			} catch (error) {
				throw new UsageError(`arguments must be JSON: ${raw} (${String(error)})`);
			}
			const result = await applyAction(ws, { type: "toolCall", id: "manual", name: action, arguments: args });
			ws.save();
			console.log(result.note);
		},
	},

	notify: {
		summary: "tell a session something happened: a line on its screen, windows drawn again, a turn",
		usage:
			'bottega notify <session> "<line>" [--app name] [--subject s] [--urgency ambient|notice|wake] ' +
			"[--refresh w3,w7] [--from who] [--id id]",
		options: {
			app: { type: "string" },
			subject: { type: "string" },
			urgency: { type: "string" },
			refresh: { type: "string" },
			from: { type: "string" },
			id: { type: "string" },
			text: { type: "string" },
			file: { type: "string" },
		},
		run(values, positionals) {
			const ws = requireWorkspace(positionals);
			const line = readText(values, positionals.slice(1).join(" ") || undefined).trim();
			if (!line) throw new UsageError('say what happened: bottega notify <session> "<line>"');
			// Signed `notify` unless it says who it is, and one subject per sender
			// unless it says otherwise, so a script's latest word replaces its last.
			const app = str(values, "app") ?? "notify";
			const urgency = choice(values, "urgency", URGENCIES, "notice");
			const refresh = str(values, "refresh")
				?.split(",")
				.map((id) => id.trim())
				.filter(Boolean);
			notify(ws.root, app, {
				subject: str(values, "subject") ?? app,
				line,
				urgency,
				...(refresh?.length ? { refresh } : {}),
				...(str(values, "from") ? { from: str(values, "from") } : {}),
				...(str(values, "id") ? { id: str(values, "id") } : {}),
			});
			console.log(`${ws.name} ← ${app}: ${line} (${urgency})`);
		},
	},

	doorbell: {
		summary: "open a session's doorbell on a local port, so a push from outside rings its inbox",
		usage:
			"bottega doorbell <session> [--port n] [--raft <raft command>]   (BOTTEGA_DOORBELL_TOKEN: a secret every ring must carry)",
		options: { port: { type: "string" }, raft: { type: "string" } },
		async run(values, positionals) {
			const ws = requireWorkspace(positionals);
			const port = str(values, "port");
			if (port !== undefined && !/^\d+$/.test(port)) throw new UsageError("--port is a number");
			const raftCommand = str(values, "raft");
			const bell = await doorbell({
				root: ws.root,
				session: ws.name,
				...(port ? { port: Number(port) } : {}),
				...(process.env.BOTTEGA_DOORBELL_TOKEN ? { token: process.env.BOTTEGA_DOORBELL_TOKEN } : {}),
				// With the session's raft app: Raft's list is asked for as its wake arrives, and kept where the app reads it.
				...(raftCommand ? { beforeRaftWake: () => keepList(join(ws.root, "apps", "raft"), raftCommand) } : {}),
			});
			console.log(`${ws.name} · doorbell at ${bell.url}`);
			console.log(`  anything: POST ${bell.url}/notify {"line": "…"}`);
			console.log(
				`  Raft: raft agent bridge --wake-adapter wake-channel --wake-channel-endpoint ${bell.url}/raft/wake`,
			);
			// Up until it is stopped: the listener holds the process.
			await new Promise(() => {});
		},
	},

	serve: {
		summary: "be driven by a host: one session, JSON lines on stdin and stdout",
		usage: "bottega serve   (the lines are described at the top of bottega/src/serve.ts)",
		async run() {
			// Standard output is the host's from here on: nothing else may print there.
			console.log = (...args: unknown[]) => console.error(...args);
			await serve(process.stdin, process.stdout);
		},
	},

	script: {
		summary: "queue one scripted turn for the offline `faux` provider",
		usage: "bottega script <workspace> '<think:/text:/action: lines>'",
		options: { text: { type: "string" }, file: { type: "string" } },
		run(values, positionals) {
			const ws = requireWorkspace(positionals);
			ws.pushScript(readText(values, positionals.slice(1).join(" ") || undefined));
			console.log("queued 1 scripted turn");
		},
	},

	app: {
		summary: "the apps on this machine: packages under ~/.bottega/apps, from a path, a repository or a URL",
		usage:
			"bottega app list | add <source> [--as name] [--yes] | update [name] | remove <name> | info <source> | " +
			"check [dir] | auth <name> | signout <name>",
		options: { as: { type: "string" }, yes: { type: "boolean" } },
		async run(values, positionals) {
			const [verb, target] = positionals;
			// Put to the person after the fetch and before anything is in place: what it is, and what it can reach.
			const confirm = async (plan: Plan): Promise<boolean> => {
				console.log(describePlan(plan).join("\n"));
				if (values.yes === true || !plan.runsCode) return true;
				if (!process.stdin.isTTY) throw new UsageError("this app runs code here; say --yes to install it unasked");
				const asking = createInterface({ input: process.stdin, output: process.stdout });
				const answer = await asking.question("install it? [y/N] ");
				asking.close();
				return /^y(es)?$/i.test(answer.trim());
			};
			if (verb === "add") {
				if (!target) throw new UsageError("give a source: a path, owner/repo[/dir][@ref], or a git or manifest URL");
				const entry = await addApp(target, { confirm, ...(str(values, "as") ? { as: str(values, "as") } : {}) });
				console.log(entry ? `installed ${entry.name} ${entry.receipt.version} — ${entry.dir}` : "not installed");
				return;
			}
			if (verb === "info") {
				if (!target) throw new UsageError("give the source to look at");
				// Fetched and read; nothing of it runs and nothing is put in place.
				const staged = await stage(target);
				console.log(describePlan(staged).join("\n"));
				staged.discard();
				return;
			}
			if (verb === "update") {
				for (const result of await update(target, { confirm }))
					console.log(
						result.changed
							? `${result.name}: ${result.from} → ${result.to}`
							: `${result.name}: ${result.from}, current`,
					);
				return;
			}
			if (verb === "check") {
				const { lines, warnings } = await check(target ?? ".");
				console.log(lines.join("\n"));
				for (const warning of warnings) console.log(`! ${warning}`);
				return;
			}
			if (verb === "auth") {
				if (!target) throw new UsageError("give the app to authorize");
				console.log(`opening the browser for ${target} — consent there, then come back here`);
				console.log(await authApp(target, store, (url) => spawnSync("open", [url], { stdio: "ignore" })));
				return;
			}
			if (verb === "signout") {
				if (!target) throw new UsageError("give the app to sign out of");
				console.log(await signOutApp(target, store));
				return;
			}
			if (verb === "remove") {
				if (!target) throw new UsageError("give the app to remove");
				console.log(`removed ${remove(target)}`);
				return;
			}
			if (verb === "list" || verb === undefined) {
				const problems: string[] = [];
				const entries = installed(undefined, problems);
				for (const entry of entries)
					console.log(
						`${entry.name.padEnd(14)} ${entry.receipt.version.padEnd(9)} ${kindOf(entry.manifest).padEnd(8)} ${entry.receipt.source}`,
					);
				for (const problem of problems) console.log(`! ${problem}`);
				if (!entries.length) console.log(`no installed apps — bottega app add <source> puts one under ${appsDir()}`);
				return;
			}
			throw new UsageError(`bottega app has no '${verb}': ${this.usage}`);
		},
	},
	models: {
		summary: "list the providers and models pi offers",
		usage: "bottega models [provider] [--check] [--stale] [--json]",
		options: { check: { type: "boolean" }, stale: { type: "boolean" }, json: { type: "boolean" } },
		async run(values, positionals) {
			const models = allModels();
			// Asking what there is is the one moment worth a round trip: pi's catalog
			// is generated into a build, so without this the answer is as fresh as
			// the pinned dependency. `--stale` is for a machine with no network, or
			// for reading the bundled list on purpose.
			if (!flag(values, "stale")) {
				for (const [id, error] of await refreshCatalog(models)) {
					// Said, not swallowed: a list quietly falling back to what it had
					// looks exactly like a list that is right.
					console.error(`${id}: could not refresh — ${error.message}`);
				}
			}
			const providerId = positionals[0];
			// For a host to offer: the models a session can open on now, one JSON object, on stdout alone.
			if (flag(values, "json")) {
				const listed = await listAvailable(models, readSettings().defaults, providerId);
				console.log(JSON.stringify({ models: listed }));
				return;
			}
			if (providerId === FAUX_PROVIDER) {
				console.log(
					`${FAUX_PROVIDER} (offline) — one model, '${FAUX_PROVIDER}'. Apps run for real; the model's turns are\n` +
						"queued with `bottega script`, using `think:` / `text:` / `action: <tool> <json>` lines.",
				);
				return;
			}
			if (providerId) {
				const provider = models.getProvider(providerId);
				if (!provider) throw new ModelError(`unknown provider '${providerId}'`);
				const list = [...models.getModels(providerId)].sort((a, b) => a.id.localeCompare(b.id));
				console.log(`${provider.name} (${provider.id}) — ${list.length} models`);
				for (const model of list) {
					const tags = [`ctx=${model.contextWindow}`];
					if (model.reasoning) tags.push("reasoning");
					console.log(`  ${model.id.padEnd(40)} ${tags.join(" ")}`);
				}
				return;
			}
			const providers = [...models.getProviders()].sort((a, b) => a.id.localeCompare(b.id));
			const configured = new Map<string, string>();
			if (flag(values, "check")) {
				await Promise.all(
					providers.map(async (provider) => {
						try {
							const auth = await models.checkAuth(provider.id);
							if (auth) configured.set(provider.id, auth.source ?? auth.type);
						} catch {
							// A broken provider is simply not marked as configured.
						}
					}),
				);
			}
			for (const provider of providers) {
				const source = configured.get(provider.id);
				console.log(
					`${provider.id.padEnd(16)} ${String([...models.getModels(provider.id)].length).padStart(4)} models` +
						(source ? `  [configured: ${source}]` : ""),
				);
			}
			console.log(`${FAUX_PROVIDER.padEnd(16)}    1 models  [offline, always available]`);
		},
	},
};

// -- entry point --------------------------------------------------------------

/**
 * Two audiences, said out loud.
 *
 * This is a coding agent and a harness for measuring one, and the commands for
 * each have nothing to do with each other. A flat list put `bottega "fix the
 * build"` beside `bottega wm <session> close w4` as though somebody might want
 * both in the same minute.
 */
const GROUPS: [string, string[]][] = [
	// Sessions here do not die of a full context, so a project tends to have one
	// and keeping it is the whole of session management. These exist for the
	// times that is not true, which is why they are not the first thing listed.
	["sessions and models", ["list", "delete", "models"]],
	["running it in batch", ["solve"]],
	["looking inside", ["render", "windows", "budget", "wm", "set", "script"]],
	["what a run left behind", ["trace", "replay"]],
	["from outside", ["notify", "doorbell", "serve"]],
	["apps on this machine", ["app"]],
];

function help(): void {
	console.log("bottega — an AI agent whose state lives in apps, not in its context\n");
	console.log("  bottega <command>   the command line: one task at a time, and a look inside any session");
	console.log(
		"  the desktop         from a checkout of https://github.com/botiverse/bottega: pnpm --filter bottega start",
	);
	const width = Math.max(...Object.keys(COMMANDS).map((name) => name.length));
	for (const [group, names] of GROUPS) {
		console.log(`\n${group}`);
		for (const name of names) {
			const command = COMMANDS[name];
			if (command) console.log(`  ${name.padEnd(width)}  ${command.summary}`);
		}
	}
	console.log("\nrun `bottega <command> --help` for usage");
}

async function main(): Promise<void> {
	// Before anything reaches a service: the way the shell's own tools go.
	routeThroughEnvProxy();
	const argv = process.argv.slice(2);
	const name = argv[0];
	if (name === "--help" || name === "-h" || name === "help") {
		help();
		return;
	}
	if (name === "--version") {
		console.log(bottegaVersion());
		return;
	}
	// Bare `bottega` used to open a terminal conversation. The person's front end is
	// the desktop now (`npm start`); the command line runs one task at a time
	// with `solve`, which is also how scripts and the bench drive it.
	if (!name) {
		help();
		return;
	}
	const command = COMMANDS[name];
	if (!command) {
		console.error(`unknown command '${name}'\n`);
		help();
		process.exitCode = 2;
		return;
	}
	if (argv.includes("--help") || argv.includes("-h")) {
		console.log(command.usage);
		return;
	}
	// Everything after a bare `--` is text, never flags. A task instruction is
	// prose — markdown, often — and one that opens with a bullet made the parser
	// reject it as an unknown option, killing the run before its first step. Node
	// keeps the `--` in the positionals, so drop it back out.
	const { values, positionals } = parseArgs({
		args: argv.slice(1),
		options: command.options ?? {},
		allowPositionals: true,
	});
	const literal = positionals.indexOf("--");
	if (literal >= 0) positionals.splice(literal, 1);
	await command.run(values as Values, positionals);
}

// No await at the top of the module: a host that carries bottega in one CommonJS file (bottega.cjs) cannot have one.
void (async () => {
	try {
		await installApps();
		await main();
	} catch (error) {
		if (error instanceof UsageError) {
			console.error(`usage: ${error.message}`);
			process.exitCode = 2;
		} else if (error instanceof WorkspaceError || error instanceof ModelError || error instanceof ConfigError) {
			console.error(`error: ${error.message}`);
			process.exitCode = 1;
		} else {
			console.error(`error: ${error instanceof Error ? (error.stack ?? error.message) : String(error)}`);
			process.exitCode = 1;
		}
	} finally {
		// The command is over when it returns, not when the last child lets go of a
		// pipe: a process the agent left running — a VM, a server — inherits stdout
		// and holds the event loop open until the bench's timeout kills the run
		// (2026-09-19, install-windows-3.11: done at minute 23, killed at 60).
		process.stdout.write("", () => process.exit(process.exitCode ?? 0));
	}
})();
