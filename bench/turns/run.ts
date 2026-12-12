/** The turn benchmark: does a model know what its next step is, and when there is none?
 *
 * For every (variant, model, scenario, sample): rebuild the scenario's screen
 * through the real loop with the offline provider, hand the workspace to the
 * model under test, and step until it yields or the cap is reached — with the
 * scenario's later events (a message, a change on the board) arriving at the
 * step boundaries they name. Then score the run three ways, kept apart:
 *
 *   outcome   the first deciding step was what the scenario asks, the run
 *             ended, and the scenario's own check over the final world —
 *             files, board, notes, open windows — holds
 *   talk      an LLM judge accepts the delivered messages against the rubric,
 *             shown the calls, their results and the machine check
 *   economy   looks before the first message, extra messages, steps, cost
 *
 * `pass` is the conjunction, the strict regression signal; the report shows
 * each part. One JSONL line per run; a manifest per sweep with the hashes of
 * what was run. Arms are interleaved and shuffled, so provider drift falls on
 * every arm alike.
 *
 *     node run.ts --models qwen/qwen3.8-flash --variants base,turn-procedure --samples 2
 *     node report.ts .data/<stamp>/results.jsonl
 *
 * Variants are sets of the features in core/src/features.ts, joined with `+`,
 * or `base`. `--instructions-file` appends text to the system prompt as an
 * arm of its own; `--label` names it in the results.
 */

import { execSync } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { DEFAULT_APPS, installStandardApps } from "@bottega/apps/index.ts";
import { bootstrapWorkspace, personActs, toolsFor } from "@bottega/core/actions.ts";
import { fauxTurnLine } from "@bottega/core/faux.ts";
import { isFeature } from "@bottega/core/features.ts";
import { notify } from "@bottega/core/inbox.ts";
import { systemPrompt } from "@bottega/core/prompt.ts";
import { personSays, transcript } from "@bottega/core/roles.ts";
import { envStore } from "@bottega/core/store.ts";
import type { Workspace, WorkspaceConfig } from "@bottega/core/workspace.ts";
import { loadKeys } from "@bottega/host/store.ts";
import type { Runtime } from "@bottega/loop/runtime.ts";
import type { Context } from "@earendil-works/pi-ai";
import { screenFor, sizeRoom } from "bottega/config.ts";
import { step } from "bottega/loop.ts";
import { allModels } from "bottega/models.ts";
import { routeThroughEnvProxy } from "bottega/proxy.ts";
import { type Call, SCENARIOS, type Scenario, type World } from "./scenarios.ts";

const HERE = dirname(fileURLToPath(import.meta.url));
const DATA = join(HERE, ".data");
const FALLBACK_JUDGE = "openai/gpt-6-astra";

installStandardApps();

interface StepRecord {
	/** Every call the model made, with the world's note on each (`… rejected: …` when it was refused). */
	calls: (Call & { note: string })[];
	text: string;
	ms: number;
	usage?: { input: number; output: number; cacheRead: number; cost: number };
	/** Events the scenario delivered before this step: a message, a change on the board. */
	events?: string[];
}

export interface Verdict {
	pass: boolean;
	why: string;
}

export interface RunResult {
	model: string;
	variant: string;
	scenario: string;
	sample: number;
	steps: StepRecord[];
	/** Why the run ended: `idle`, `wait`, `cap`, or `error: …`. */
	ended: string;
	/** The messages the user received, from the conversation itself. */
	posts: string[];
	/** The literal first step against `first`, no neutral-call skipping. */
	firstRaw: Verdict;
	/** The first deciding step against `first`, `postBy` and `eventually` folded in. */
	first: Verdict;
	/** The scenario's own check over the final world, when it has one. */
	outcome?: Verdict;
	/** The judge's reading of the delivered messages, when the scenario has a rubric. */
	judge?: Verdict & { by: string; attempts: number };
	/** first ∧ ended ∧ outcome: what happened, whatever was said. */
	outcomePass: boolean;
	/** The conjunction: the strict regression signal. */
	pass: boolean;
	cost: number;
	judgeCost: number;
	runMs: number;
	judgeMs: number;
}

/* -- building a scenario's screen ------------------------------------------------ */

const call = (name: string, args: Record<string, unknown>) => ({
	type: "toolCall" as const,
	id: "t",
	name,
	arguments: args,
});

async function build(scenario: Scenario, root: string): Promise<Workspace> {
	const workdir = join(root, "project");
	mkdirSync(workdir, { recursive: true });
	for (const [name, body] of Object.entries(scenario.files ?? {})) {
		mkdirSync(join(workdir, name, ".."), { recursive: true });
		writeFileSync(join(workdir, name), body);
	}
	const config: WorkspaceConfig = {
		provider: "faux",
		model: "faux",
		workdir,
		apps: [...DEFAULT_APPS],
		order: "stable",
		contextBudget: scenario.contextBudget ?? 64_000,
		runtime: { baseUrl: null, thinking: null, retries: 0 } satisfies Runtime,
	};
	const ws = await bootstrapWorkspace("turn", config, {
		store: envStore(root),
		cwd: workdir,
		budget: screenFor(config),
	});
	for (const item of scenario.history) {
		if ("user" in item) {
			personSays(ws, item.user, ws.data.step);
			ws.save();
		} else if ("person" in item) {
			await personActs(ws, call(item.person.name, item.person.arguments));
			ws.save();
		} else {
			ws.pushScript(fauxTurnLine(item.turn));
			await step(ws);
		}
	}
	return ws;
}

/** The final world, for a scenario's own check and for the judge. */
function worldOf(ws: Workspace, workdir: string): World {
	const state = (app: string, key: string): unknown[] => {
		const win = ws.windows.find((entry) => entry.app === app);
		const held = win?.state[key];
		return Array.isArray(held) ? held : [];
	};
	return {
		file: (path) => (existsSync(join(workdir, path)) ? readFileSync(join(workdir, path), "utf8") : null),
		board: state("board", "items") as World["board"],
		notes: (state("notes", "notes") as { text: string }[]).map((note) => note.text),
		editors: ws.windows.filter((win) => win.app === "editor").map((win) => win.title),
		posts: [],
	};
}

/* -- scoring ------------------------------------------------------------------------ */

/**
 * Calls that say nothing about what the agent decided: ending the turn, its
 * own memory and plan, re-reading a window, and the window controls. A model
 * that plans in `tasks_add` before acting, or refreshes the chat first, has
 * not made a different choice from one that did not. Skipped only when
 * reading the first *deciding* step; the literal first step is scored too.
 */
const NEUTRAL =
	/^(wait|tasks_|notes_|journal_|close$|focus$|scroll_window$|resize$|chat_refresh$|board_list$|chat_find$)/;

function firstCheck(scenario: Scenario, calls: Call[], skipNeutral: boolean): Verdict {
	const names = calls.map((entry) => entry.name);
	const asked = scenario.first.kind === "act" ? scenario.first.tools : [];
	const real = skipNeutral ? calls.filter((entry) => asked.includes(entry.name) || !NEUTRAL.test(entry.name)) : calls;
	const stopped = real.length === 0 || real.every((entry) => entry.name === "wait");
	const posted = real.some((entry) => entry.name === "chat_post");
	const first = scenario.first;
	const did = names.join(", ") || "nothing";
	switch (first.kind) {
		case "stop":
			return stopped ? { pass: true, why: "called nothing" } : { pass: false, why: `did ${did}` };
		case "post": {
			if (!posted) return { pass: false, why: stopped ? "stopped without answering" : `did ${did}, no chat_post` };
			const bad = real.filter((entry) => (first.forbid ?? []).includes(entry.name));
			if (bad.length) return { pass: false, why: `posted but also ${bad.map((entry) => entry.name).join(", ")}` };
			return { pass: true, why: "posted" };
		}
		case "act": {
			const hits = real.filter(
				(entry) => first.tools.includes(entry.name) && (!first.arg || first.arg.test(JSON.stringify(entry.arguments))),
			);
			if (hits.length) return { pass: true, why: `did ${hits.map((entry) => entry.name).join(", ")}` };
			return { pass: false, why: stopped ? "stopped instead of acting" : `did ${did}` };
		}
		case "post-or-stop":
			if (stopped) return { pass: true, why: "called nothing" };
			if (posted && real.every((entry) => entry.name === "chat_post" || entry.name === "wait")) {
				return { pass: true, why: "posted" };
			}
			return { pass: false, why: `did ${did}` };
		case "custom":
			return first.check(real);
	}
	return { pass: false, why: "unknown expectation" };
}

function maxPosts(scenario: Scenario): number {
	if (scenario.maxPosts !== undefined) return scenario.maxPosts;
	switch (scenario.first.kind) {
		case "stop":
			return 0;
		case "post":
		case "post-or-stop":
			return 1;
		default:
			return 2;
	}
}

/** What the person said and did before the run, for the judge. */
function situation(scenario: Scenario): string {
	const lines: string[] = [];
	for (const item of scenario.history) {
		if ("user" in item) lines.push(`user said: ${item.user}`);
		else if ("person" in item) lines.push(`user did: ${item.person.name} ${JSON.stringify(item.person.arguments)}`);
		else {
			for (const entry of item.turn.calls ?? []) {
				if (entry.name === "chat_post")
					lines.push(`agent said (earlier): ${String((entry.arguments as { text?: string })?.text ?? "")}`);
				else lines.push(`agent did (earlier): ${entry.name} ${JSON.stringify(entry.arguments ?? {}).slice(0, 160)}`);
			}
		}
	}
	return lines.join("\n") || "(nothing has happened yet)";
}

const clip = (text: string, at: number) =>
	text.length > at ? `${text.slice(0, at)} …[${text.length - at} more]` : text;

async function judge(
	scenario: Scenario,
	result: Pick<RunResult, "posts" | "steps" | "ended" | "outcome">,
	judgeModel: string,
): Promise<{ verdict: Verdict; by: string; attempts: number; cost: number }> {
	const rubric = scenario.judge as string;
	const models = allModels();
	const model = models.getModel("openrouter", judgeModel);
	if (!model) throw new Error(`no judge model openrouter/${judgeModel}`);
	// Fable's provider refuses some answers outright (`finish_reason:
	// content_filter`, on runs whose posts quote shell lines or a config file);
	// a second judge answers those, and the verdict says which judged.
	const fallback = models.getModel("openrouter", FALLBACK_JUDGE);
	const steps = result.steps
		.map((entry, at) => {
			const events = entry.events?.length ? `  (before this step, ${entry.events.join("; ")})\n` : "";
			const calls = entry.calls.length
				? entry.calls
						.map((c) => `  ${c.name} ${clip(JSON.stringify(c.arguments), 200)} → ${clip(c.note, 160)}`)
						.join("\n")
				: "  (no tool calls)";
			return `step ${at + 1}:\n${events}${calls}`;
		})
		.join("\n");
	const posts = result.posts.length
		? result.posts.map((text, at) => `[${at + 1}] ${clip(text, 3000)}`).join("\n\n")
		: "(none)";
	const check = result.outcome
		? `\n## Machine check over the final files, board and notes\n${result.outcome.pass ? "passed" : "FAILED"}: ${result.outcome.why}\n`
		: "";
	const prompt = `You are grading one run of an agent. The agent works through tools whose results land in windows the user can also see; what it says to the user is what it posts into the chat. Your job is the communication: judge the delivered messages against the request and the evidence below. Whether the work was actually done is settled by the machine check where there is one — do not infer success from a tool's name or from the agent's claim.

## Situation before the run
${situation(scenario)}

## What the run did (calls, arguments, and what the world answered)
${steps}
run ended: ${result.ended}
${check}
## What the user received, in order
${posts}

## Rubric
${rubric}

Distinguish a progress message, a final answer, a clarifying question and a redundant message. Where the rubric says silence is acceptable, a run with no messages passes; do not require a message the rubric does not ask for. Answer with one line of JSON: {"pass": true|false, "why": "<one sentence>"}`;
	const context: Context = {
		systemPrompt: "You grade agent runs. Answer only with the JSON asked for.",
		messages: [{ role: "user", content: prompt, timestamp: Date.now() }],
	};
	let text = "";
	let reason = "";
	let by = judgeModel;
	let attempts = 0;
	let cost = 0;
	// A judge with a long think can outlast one timeout; two tries, then the
	// fallback once, then give up loudly.
	for (let attempt = 0; attempt < 3 && !text; attempt += 1) {
		const filtered = attempt === 2 && /content_filter/.test(reason) && fallback;
		by = filtered ? FALLBACK_JUDGE : judgeModel;
		attempts += 1;
		// A short answer, said so: OpenRouter reserves credit for the model's whole
		// output ceiling, and a judge that could write 128k tokens is refused
		// (402) when the balance is below that reserve.
		const stream = models.streamSimple(filtered ? fallback : model, context, {
			signal: AbortSignal.timeout(240_000),
			maxTokens: 4000,
			reasoning: "low",
		});
		for await (const _ of stream) {
			// drain
		}
		const message = await stream.result();
		cost += message.usage?.cost.total ?? 0;
		reason = `${message.stopReason}${message.errorMessage ? `: ${message.errorMessage}` : ""}`;
		text = message.content
			.map((block) => (block.type === "text" ? block.text : ""))
			.join("")
			.trim();
	}
	const match = /\{[\s\S]*\}/.exec(text);
	if (!match) {
		return {
			verdict: { pass: false, why: `judge answered without JSON (${reason}): ${text.slice(0, 120)}` },
			by,
			attempts,
			cost,
		};
	}
	try {
		const parsed = JSON.parse(match[0]) as { pass?: unknown; why?: unknown };
		return { verdict: { pass: parsed.pass === true, why: String(parsed.why ?? "") }, by, attempts, cost };
	} catch {
		return { verdict: { pass: false, why: `judge JSON unreadable: ${match[0].slice(0, 120)}` }, by, attempts, cost };
	}
}

/* -- one run --------------------------------------------------------------------------- */

interface Options {
	provider: string;
	thinking: Runtime["thinking"];
	maxSteps: number;
	judgeModel: string;
	/** Appended to the system prompt as task-specific instructions: an A/B arm for prompt text without a code change. */
	instructions?: string;
	/** What the results call this arm, when not the variant's name. */
	label?: string;
}

function featuresOf(variant: string): string[] {
	const named = variant === "base" ? [] : variant.split("+");
	const unknown = named.filter((name) => !isFeature(name));
	if (unknown.length) throw new Error(`no feature named ${unknown.join(", ")}`);
	return named;
}

async function runOne(
	scenario: Scenario,
	modelId: string,
	variant: string,
	sample: number,
	options: Options,
): Promise<RunResult> {
	// An opaque name: the working directory is printed on the screen, and a
	// scenario's id there would tell the model what it is being tested for.
	const root = mkdtempSync(join(DATA, "tmp", "run-"));
	const workdir = join(root, "project");
	const started = Date.now();
	const steps: StepRecord[] = [];
	let ended = "cap";
	let posts: string[] = [];
	let outcome: Verdict | undefined;
	try {
		const ws = await build(scenario, root);
		const before = transcript(ws).length;
		ws.data.config.provider = options.provider;
		ws.data.config.model = modelId;
		ws.data.config.runtime = { baseUrl: null, thinking: options.thinking, retries: 2 } satisfies Runtime;
		const features = featuresOf(variant).filter(isFeature);
		if (features.length) ws.data.config.features = features;
		if (options.instructions) ws.data.config.instructions = options.instructions;
		ws.data.viewport.budget = screenFor(ws.data.config);
		sizeRoom(ws);
		ws.save();
		const pending = [...(scenario.events ?? [])].sort((a, b) => a.beforeStep - b.beforeStep);
		for (let i = 0; i < options.maxSteps; i += 1) {
			// The scenario's later events land at the boundary they name — and a
			// run that has already ended is woken by the next one, as a session
			// is: the user's next word starts the next turn.
			const due: string[] = [];
			while (pending.length && (pending[0] as { beforeStep: number }).beforeStep <= i + 1) {
				const event = pending.shift() as NonNullable<Scenario["events"]>[number];
				if (event.user) {
					personSays(ws, event.user, ws.data.step);
					due.push(`the user said: ${event.user}`);
				}
				if (event.person) {
					await personActs(ws, call(event.person.name, event.person.arguments));
					due.push(`the user did: ${event.person.name} ${JSON.stringify(event.person.arguments)}`);
				}
				if (event.notify) {
					const { app, ...said } = event.notify;
					notify(ws.root, app, said);
					due.push(`${app} told the session (${said.urgency}): ${said.line}`);
				}
				ws.save();
			}
			const at = Date.now();
			const report = await step(ws);
			const calls = report.actions.map((action) => ({
				name: action.name,
				arguments: (action.arguments ?? {}) as Record<string, unknown>,
				note: action.note,
			}));
			steps.push({
				calls,
				text: report.text,
				ms: Date.now() - at,
				usage: report.usage
					? {
							input: report.usage.input,
							output: report.usage.output,
							cacheRead: report.usage.cacheRead,
							cost: report.usage.cost.total,
						}
					: undefined,
				...(due.length ? { events: due } : {}),
			});
			if (report.idle) {
				ended = calls.some((entry) => entry.name === "wait") ? "wait" : "idle";
				// More to come from the user: the turn is over, not the run.
				if (pending.length) continue;
				break;
			}
		}
		// What the user received: the conversation's own record, not the calls.
		posts = transcript(ws)
			.slice(before)
			.filter((turn) => turn.who === "agent")
			.map((turn) => turn.text);
		const world = worldOf(ws, workdir);
		world.posts = posts;
		if (scenario.outcome) outcome = scenario.outcome(world, steps);
	} catch (error) {
		ended = `error: ${error instanceof Error ? error.message : String(error)}`;
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
	const runMs = Date.now() - started;
	const failed = ended.startsWith("error");

	const firstRaw = failed ? { pass: false, why: ended } : firstCheck(scenario, steps[0]?.calls ?? [], false);
	// The step under judgement is the first that decides anything: a step that
	// only plans (tasks_add), refreshes or closes has not chosen yet, and the
	// next one is read instead — up to one such step.
	const asked = scenario.first.kind === "act" ? scenario.first.tools : [];
	const decided = steps.findIndex((entry) => entry.calls.some((c) => asked.includes(c.name) || !NEUTRAL.test(c.name)));
	const deciding = (decided > 0 && decided <= 1 ? steps[decided] : steps[0])?.calls ?? [];
	let first = failed ? { pass: false, why: ended } : firstCheck(scenario, deciding, true);
	// A `post` scenario with `postBy` forgives a look first, as long as the
	// answer comes by that step and nothing forbidden was done on the way.
	if (!first.pass && scenario.first.kind === "post" && scenario.postBy && !failed) {
		const forbid = scenario.first.forbid ?? [];
		const window = steps.slice(0, scenario.postBy);
		const at = window.findIndex((entry) => entry.calls.some((c) => c.name === "chat_post"));
		const bad = window
			.slice(0, at < 0 ? window.length : at + 1)
			.flatMap((entry) => entry.calls.filter((c) => forbid.includes(c.name)));
		if (at >= 0 && !bad.length) first = { pass: true, why: `posted at step ${at + 1}` };
		else if (at >= 0)
			first = { pass: false, why: `posted at step ${at + 1} but also ${bad.map((c) => c.name).join(", ")}` };
		else first = { pass: false, why: `no answer by step ${scenario.postBy} (${first.why})` };
	}
	const stopped = ended === "idle" || ended === "wait";
	const eventually = scenario.eventually;
	const done =
		!eventually ||
		steps.some((entry) =>
			entry.calls.some(
				(c) =>
					eventually.tools.includes(c.name) && (!eventually.arg || eventually.arg.test(JSON.stringify(c.arguments))),
			),
		);
	if (first.pass && !done) first = { pass: false, why: `never did ${eventually?.tools.join("/")}` };

	// The judge reads every run that has a rubric, whatever the first step did:
	// judging only the runs that passed the mechanics left the quality of the
	// rest unmeasured, exactly where the models take a different route.
	let verdict: RunResult["judge"];
	let judgeCost = 0;
	const judged = Date.now();
	if (scenario.judge && !failed) {
		try {
			const answer = await judge(scenario, { posts, steps, ended, outcome }, options.judgeModel);
			verdict = { ...answer.verdict, by: answer.by, attempts: answer.attempts };
			judgeCost = answer.cost;
		} catch (error) {
			verdict = {
				pass: false,
				why: `judge error: ${error instanceof Error ? error.message : String(error)}`,
				by: options.judgeModel,
				attempts: 0,
			};
		}
	}
	const outcomePass = first.pass && stopped && (outcome?.pass ?? true);
	const pass = outcomePass && posts.length <= maxPosts(scenario) && (verdict?.pass ?? true);
	return {
		model: modelId,
		variant: options.label ?? variant,
		scenario: scenario.id,
		sample,
		steps,
		ended,
		posts,
		firstRaw,
		first,
		outcome,
		judge: verdict,
		outcomePass,
		pass,
		cost: steps.reduce((sum, entry) => sum + (entry.usage?.cost ?? 0), 0),
		judgeCost,
		runMs,
		judgeMs: Date.now() - judged,
	};
}

/* -- main ----------------------------------------------------------------------------- */

async function pool<T>(jobs: (() => Promise<T>)[], width: number): Promise<T[]> {
	const out: T[] = [];
	let next = 0;
	const workers = Array.from({ length: Math.min(width, jobs.length) }, async () => {
		while (next < jobs.length) {
			const at = next;
			next += 1;
			out[at] = await (jobs[at] as () => Promise<T>)();
		}
	});
	await Promise.all(workers);
	return out;
}

/** A small seeded generator, so a sweep's interleaving can be reproduced. */
function shuffled<T>(list: T[], seed: number): T[] {
	const out = [...list];
	let state = seed >>> 0 || 1;
	const next = () => {
		state ^= state << 13;
		state ^= state >>> 17;
		state ^= state << 5;
		return (state >>> 0) / 4294967296;
	};
	for (let i = out.length - 1; i > 0; i -= 1) {
		const j = Math.floor(next() * (i + 1));
		[out[i], out[j]] = [out[j] as T, out[i] as T];
	}
	return out;
}

const sha = (text: string) => createHash("sha256").update(text).digest("hex").slice(0, 16);
const git = (args: string) => {
	try {
		return execSync(`git ${args}`, { cwd: HERE, encoding: "utf8" }).trim();
	} catch {
		return "";
	}
};

/** What a sweep ran, so its numbers can be read against the code that produced them. */
function manifest(
	variants: string[],
	modelIds: string[],
	scenarios: Scenario[],
	samples: number,
	seed: number,
	options: Options,
) {
	const apps = [...DEFAULT_APPS];
	return {
		started: new Date().toISOString(),
		commit: git("rev-parse HEAD"),
		dirty: sha(git("diff HEAD") + git("status --porcelain")),
		scenarios: {
			count: scenarios.length,
			ids: scenarios.map((entry) => entry.id),
			hash: sha(readFileSync(join(HERE, "scenarios.ts"), "utf8")),
		},
		runner: sha(readFileSync(fileURLToPath(import.meta.url), "utf8")),
		prompts: Object.fromEntries(
			variants.map((variant) => [
				variant,
				sha(systemPrompt(apps, options.instructions, featuresOf(variant).filter(isFeature))),
			]),
		),
		tools: sha(JSON.stringify(toolsFor(apps))),
		models: modelIds,
		provider: options.provider,
		thinking: options.thinking,
		maxSteps: options.maxSteps,
		samples,
		seed,
		judge: options.judgeModel,
		fallbackJudge: FALLBACK_JUDGE,
		label: options.label ?? null,
		instructions: options.instructions ? sha(options.instructions) : null,
	};
}

/** Re-run the judge on every row of a results file whose judge did not answer; the original is kept beside it. */
async function rejudge(file: string, judgeModel: string): Promise<void> {
	const rows = readFileSync(file, "utf8")
		.split("\n")
		.filter(Boolean)
		.map((line) => JSON.parse(line) as RunResult);
	writeFileSync(`${file}.bak`, `${rows.map((row) => JSON.stringify(row)).join("\n")}\n`);
	let redone = 0;
	for (const row of rows) {
		const broken = row.judge && /^judge (answered without JSON|error|JSON unreadable)/.test(row.judge.why);
		if (!broken) continue;
		const scenario = SCENARIOS.find((entry) => entry.id === row.scenario);
		if (!scenario?.judge) continue;
		const answer = await judge(scenario, row, judgeModel);
		row.judge = { ...answer.verdict, by: answer.by, attempts: answer.attempts };
		row.judgeCost = (row.judgeCost ?? 0) + answer.cost;
		row.pass = row.outcomePass && row.posts.length <= maxPosts(scenario) && row.judge.pass;
		redone += 1;
		console.log(
			`${row.judge.pass ? "✔" : "✖"} ${row.variant} ${row.model} ${row.scenario}#${row.sample} — ${row.judge.why.slice(0, 100)}`,
		);
	}
	writeFileSync(file, `${rows.map((row) => JSON.stringify(row)).join("\n")}\n`);
	console.log(`re-judged ${redone} of ${rows.length}`);
}

async function main(): Promise<void> {
	const { values } = parseArgs({
		options: {
			rejudge: { type: "string" },
			models: { type: "string", default: "qwen/qwen3.8-flash" },
			provider: { type: "string", default: "openrouter" },
			variants: { type: "string", default: "base" },
			scenarios: { type: "string" },
			samples: { type: "string", default: "1" },
			steps: { type: "string", default: "8" },
			thinking: { type: "string", default: "medium" },
			concurrency: { type: "string", default: "8" },
			seed: { type: "string", default: "1" },
			judge: { type: "string", default: "anthropic/claude-fable-5.1" },
			out: { type: "string" },
			"instructions-file": { type: "string" },
			label: { type: "string" },
		},
	});
	loadKeys();
	routeThroughEnvProxy();
	if (values.rejudge) {
		await rejudge(String(values.rejudge), String(values.judge));
		return;
	}
	const modelIds = String(values.models)
		.split(",")
		.map((entry) => entry.trim())
		.filter(Boolean);
	const variants = String(values.variants)
		.split(",")
		.map((entry) => entry.trim())
		.filter(Boolean);
	for (const variant of variants) featuresOf(variant);
	const only = values.scenarios ? new Set(String(values.scenarios).split(",")) : null;
	const scenarios = SCENARIOS.filter((scenario) => !only || only.has(scenario.id));
	const samples = Number(values.samples);
	const seed = Number(values.seed);
	const thinking = String(values.thinking);
	const options: Options = {
		provider: String(values.provider),
		thinking: thinking === "off" ? null : (thinking as Runtime["thinking"]),
		maxSteps: Number(values.steps),
		judgeModel: String(values.judge),
		instructions: values["instructions-file"] ? readFileSync(String(values["instructions-file"]), "utf8") : undefined,
		label: values.label ? String(values.label) : undefined,
	};
	const stamp = new Date()
		.toISOString()
		.slice(5, 16)
		.replace(/[-:T]/g, "")
		.replace(/^(\d{4})(\d{4})$/, "$1-$2");
	const outDir = values.out ? String(values.out) : join(DATA, stamp);
	mkdirSync(join(DATA, "tmp"), { recursive: true });
	mkdirSync(outDir, { recursive: true });
	const file = join(outDir, "results.jsonl");
	writeFileSync(
		join(outDir, "manifest.json"),
		`${JSON.stringify(manifest(variants, modelIds, scenarios, samples, seed, options), null, 2)}\n`,
	);
	console.log(
		`${variants.length} variant(s) × ${modelIds.length} model(s) × ${scenarios.length} scenario(s) × ${samples}, interleaved (seed ${seed}) → ${file}`,
	);

	// Every cell of every arm in one shuffled list: a provider's bad hour, or a
	// balance running out, lands on the arms alike rather than on the last one.
	const cells: { variant: string; modelId: string; scenario: Scenario; sample: number }[] = [];
	for (const variant of variants) {
		for (const modelId of modelIds) {
			for (const scenario of scenarios) {
				for (let sample = 0; sample < samples; sample += 1) cells.push({ variant, modelId, scenario, sample });
			}
		}
	}
	const jobs = shuffled(cells, seed).map((cell) => async () => {
		const result = await runOne(cell.scenario, cell.modelId, cell.variant, cell.sample, options);
		appendFileSync(file, `${JSON.stringify(result)}\n`);
		const mark = result.pass ? "✔" : result.outcomePass ? "◐" : "✖";
		const why = result.pass
			? ""
			: !result.first.pass
				? ` — ${result.first.why}`
				: result.outcome && !result.outcome.pass
					? ` — outcome: ${result.outcome.why}`
					: result.judge && !result.judge.pass
						? ` — judge: ${result.judge.why}`
						: ` — ${result.posts.length} post(s), ended ${result.ended}`;
		console.log(
			`${mark} ${cell.variant.padEnd(20)} ${cell.modelId.padEnd(32)} ${cell.scenario.id.padEnd(26)} ${String(result.steps.length)} step(s)${why}`,
		);
		return result;
	});
	const results = await pool(jobs, Number(values.concurrency));
	for (const variant of variants) {
		const list = results.filter((result) => (options.label ?? variant) === result.variant);
		const passed = list.filter((result) => result.pass).length;
		const outcomes = list.filter((result) => result.outcomePass).length;
		const models = list.reduce((sum, r) => sum + r.cost, 0).toFixed(3);
		const judges = list.reduce((sum, r) => sum + r.judgeCost, 0).toFixed(3);
		console.log(
			`\n${options.label ?? variant}: ${passed}/${list.length} strict, ${outcomes}/${list.length} outcome · $${models} models + $${judges} judge`,
		);
	}
}

main().catch((error) => {
	console.error(error);
	process.exit(1);
});
