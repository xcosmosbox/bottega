#!/usr/bin/env node

/** Run the polyglot exercises through one harness and score them.
 *
 *     node bench/polyglot/run.ts --harness bottega --model anthropic/claude-opus-5
 *     node bench/polyglot/run.ts --harness baseline --model anthropic/claude-opus-5
 *
 * Protocol, matching how the benchmark is normally run: give the agent the
 * instructions and the stub, let it work, then *the harness* runs the tests —
 * neither agent has a shell, so neither can run them itself. On a failure the
 * test output comes back as a second message and it gets one more attempt.
 *
 * Scoring is by the tests, never by what the agent says it did.
 */

import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { parseArgs } from "node:util";
import { installStandardApps } from "@bottega/apps/index.ts";
import { bootstrapWorkspace } from "@bottega/core/actions.ts";
import { personSays } from "@bottega/core/roles.ts";
import { envStore } from "@bottega/core/store.ts";
import type { Workspace, WorkspaceConfig } from "@bottega/core/workspace.ts";
import { loadKeys } from "@bottega/host/store.ts";
import type { Runtime } from "@bottega/loop/runtime.ts";
import type { Message } from "@earendil-works/pi-ai";
import { step } from "bottega/loop.ts";
import { allModels } from "bottega/models.ts";
import { runBaseline, runTests, type Usage } from "./baseline.ts";

installStandardApps();

const HERE = dirname(new URL(import.meta.url).pathname);
const EXERCISES = join(HERE, ".data", "python", "exercises", "practice");

interface Result {
	task: string;
	passed1: boolean;
	passed: boolean;
	attempts: number;
	steps: number;
	cost: number;
	peakInput: number;
	usage: Usage;
	note: string;
}

function addUsage(into: Usage, from: Usage): void {
	into.fresh += from.fresh;
	into.cacheRead += from.cacheRead;
	into.cacheWrite += from.cacheWrite;
	into.output += from.output;
}

function taskList(): string[] {
	return readFileSync(join(HERE, "tasks.txt"), "utf8")
		.split("\n")
		.map((line) => line.trim())
		.filter((line) => line && !line.startsWith("#"));
}

/** Copy an exercise into a fresh sandbox: instructions, stub, test. */
function setup(task: string, sandbox: string): { stub: string; testModule: string } {
	const source = join(EXERCISES, task);
	if (!existsSync(source)) throw new Error(`exercise '${task}' not found — run bench/polyglot/setup.sh first`);
	rmSync(sandbox, { recursive: true, force: true });
	mkdirSync(sandbox, { recursive: true });

	const files = readdirSync(source).filter((name) => name.endsWith(".py"));
	const test = files.find((name) => name.endsWith("_test.py"));
	const stub = files.find((name) => !name.endsWith("_test.py"));
	if (!test || !stub) throw new Error(`exercise '${task}' has no stub/test pair`);
	for (const name of [test, stub]) cpSync(join(source, name), join(sandbox, name));

	const docs = join(source, ".docs", "instructions.md");
	const extra = join(source, ".docs", "instructions.append.md");
	const body = [readFileSync(docs, "utf8"), existsSync(extra) ? readFileSync(extra, "utf8") : ""]
		.filter(Boolean)
		.join("\n\n");
	writeFileSync(join(sandbox, "instructions.md"), body);
	return { stub, testModule: basename(test, ".py") };
}

function firstMessage(stub: string, test: string): string {
	return (
		`Implement \`${stub}\` so that the tests in \`${test}.py\` pass. ` +
		`Read \`instructions.md\` first — it is the specification. ` +
		`Do not modify the test file. You cannot run the tests yourself; I will run them and tell you the result.`
	);
}

function retryMessage(output: string): string {
	return `The tests still fail. Here is the output:\n\n${output.slice(0, 6000)}\n\nFix the implementation.`;
}

// -- the two harnesses --------------------------------------------------------

async function bottegaAttempt(
	name: string,
	sandbox: string,
	message: string,
	maxSteps: number,
	existing: Workspace | undefined,
	model: string,
	provider: string,
): Promise<{ ws: Workspace; steps: number; cost: number; peakInput: number; usage: Usage }> {
	const ws =
		existing ??
		(await (async () => {
			const config: WorkspaceConfig = {
				provider,
				model,
				workdir: sandbox,
				// The set this A/B was measured with. Left as it was on purpose: the
				// numbers in bench/README.md are from these four apps, and quietly
				// adding `terminal`, `notes` and `tasks` would compare a new harness
				// against an old baseline and call the difference a result.
				apps: ["chat", "files", "editor", "journal"],
				order: "stable",
				runtime: { baseUrl: null, thinking: "low", retries: 3 } satisfies Runtime,
			};
			// The store is pinned here, so the benchmark cannot land in the repo's own
			// and collide with whatever is already there.
			const store = envStore(join(HERE, ".data", ".bottega"));
			mkdirSync(store.root, { recursive: true });
			rmSync(join(store.root, name), { recursive: true, force: true });
			return bootstrapWorkspace(name, config, { store, cwd: join(HERE, ".data") });
		})());

	// Through the conversation. A line pushed into the buffer is wiped the
	// moment the window renders, because the buffer is a rendering of the
	// conversation and not the conversation itself — so this benchmark was
	// handing the agent an empty chat window and asking why it did nothing.
	personSays(ws, message, 0);
	ws.save();

	let steps = 0;
	let cost = 0;
	let peakInput = 0;
	const usage: Usage = { fresh: 0, cacheRead: 0, cacheWrite: 0, output: 0 };
	for (; steps < maxSteps; steps += 1) {
		const report = await step(ws);
		cost += report.usage?.cost.total ?? 0;
		usage.fresh += report.usage?.input ?? 0;
		usage.cacheRead += report.usage?.cacheRead ?? 0;
		usage.cacheWrite += report.usage?.cacheWrite ?? 0;
		usage.output += report.usage?.output ?? 0;
		const input = (report.usage?.input ?? 0) + (report.usage?.cacheRead ?? 0) + (report.usage?.cacheWrite ?? 0);
		peakInput = Math.max(peakInput, input);
		if (report.idle) {
			steps += 1;
			break;
		}
	}
	return { ws, steps, cost, peakInput, usage };
}

// -- main ---------------------------------------------------------------------

async function main(): Promise<void> {
	const { values } = parseArgs({
		options: {
			harness: { type: "string", default: "bottega" },
			provider: { type: "string", default: "openrouter" },
			model: { type: "string", default: "anthropic/claude-opus-5" },
			steps: { type: "string", default: "30" },
			attempts: { type: "string", default: "2" },
			tasks: { type: "string" },
			only: { type: "string" },
			runner: { type: "string", default: "host" },
		},
	});
	loadKeys();

	const harness = String(values.harness);
	const provider = String(values.provider);
	const model = String(values.model);
	const maxSteps = Number(values.steps);
	const maxAttempts = Number(values.attempts);
	const runner = String(values.runner) === "docker" ? "docker" : "host";
	let tasks = taskList();
	if (values.only) tasks = tasks.filter((t) => String(values.only).split(",").includes(t));
	if (values.tasks) tasks = tasks.slice(0, Number(values.tasks));

	const models = allModels();
	const resolved = models.getModel(provider, model);
	if (!resolved) throw new Error(`unknown model ${provider}/${model}`);

	const outDir = join(HERE, ".data", `run-${harness}`);
	rmSync(outDir, { recursive: true, force: true });
	mkdirSync(outDir, { recursive: true });
	const results: Result[] = [];
	console.log(
		`${harness} · ${provider}/${model} · ${tasks.length} exercise(s), ${maxAttempts} attempt(s) each · tests on ${runner}\n`,
	);
	console.log("exercise        1st   final  steps  peak-in  $      note");
	console.log("-".repeat(72));

	for (const task of tasks) {
		const sandbox = join(outDir, task);
		const { stub, testModule } = setup(task, sandbox);
		let passed1 = false;
		let passed = false;
		let steps = 0;
		let cost = 0;
		let peakInput = 0;
		let attempts = 0;
		let note = "";
		const usage: Usage = { fresh: 0, cacheRead: 0, cacheWrite: 0, output: 0 };
		let ws: Workspace | undefined;
		const history: Message[] = [];

		for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
			attempts = attempt + 1;
			const message = attempt === 0 ? firstMessage(stub, testModule) : retryMessage(note);
			try {
				if (harness === "bottega") {
					const run = await bottegaAttempt(`${task}-${attempt}`, sandbox, message, maxSteps, ws, model, provider);
					ws = run.ws;
					steps += run.steps;
					cost += run.cost;
					peakInput = Math.max(peakInput, run.peakInput);
					addUsage(usage, run.usage);
				} else {
					// See the same cast in baseline.ts: the API is known at runtime, not to the type.
					const run = await runBaseline(models, resolved as never, sandbox, history, message, maxSteps);
					steps += run.steps;
					cost += run.cost;
					peakInput = Math.max(peakInput, run.finalInput);
					addUsage(usage, run.usage);
				}
			} catch (error) {
				note = `harness error: ${error instanceof Error ? error.message : String(error)}`;
				break;
			}

			const test = runTests(sandbox, testModule, runner);
			if (attempt === 0) passed1 = test.passed;
			passed = test.passed;
			note = test.passed ? "" : lastFailure(test.output);
			if (test.passed) break;
		}

		results.push({ task, passed1, passed, attempts, steps, cost, peakInput, usage, note });
		console.log(
			`${task.padEnd(15)} ${(passed1 ? "PASS" : "fail").padEnd(5)} ${(passed ? "PASS" : "FAIL").padEnd(6)} ` +
				`${String(steps).padStart(5)}  ${String(peakInput).padStart(7)}  ${cost.toFixed(2).padStart(5)}  ${note.slice(0, 46)}`,
		);
	}

	const pass1 = results.filter((r) => r.passed1).length;
	const pass2 = results.filter((r) => r.passed).length;
	const total = results.reduce((sum, r) => sum + r.cost, 0);
	const peak = Math.max(0, ...results.map((r) => r.peakInput));
	const all: Usage = { fresh: 0, cacheRead: 0, cacheWrite: 0, output: 0 };
	for (const r of results) addUsage(all, r.usage);
	const steps = results.reduce((sum, r) => sum + r.steps, 0);
	console.log("-".repeat(72));
	console.log(
		`${harness}: ${pass1}/${results.length} first try, ${pass2}/${results.length} with one retry · ` +
			`${steps} steps · $${total.toFixed(2)} · peak prompt ${peak} tok`,
	);
	// Cache misses, not prompt length, are usually what makes input expensive.
	const billedIn = all.fresh + all.cacheRead + all.cacheWrite;
	console.log(
		`  input ${billedIn} tok = ${all.fresh} fresh + ${all.cacheWrite} cache-write + ${all.cacheRead} cache-read ` +
			`(${((100 * all.cacheRead) / Math.max(1, billedIn)).toFixed(0)}% served from cache) · output ${all.output}`,
	);
	writeFileSync(join(outDir, "results.json"), `${JSON.stringify({ harness, model, results }, null, 2)}\n`);
}

/** The one line of unittest output worth putting in a table. */
function lastFailure(output: string): string {
	const counts = output.match(/^(FAILED \(.*\)|Ran \d+ tests?.*)$/gm);
	const error = output.match(/^(\w+Error): (.*)$/m);
	return counts?.at(-1)?.replace(/^FAILED /, "") ?? error?.[0] ?? output.split("\n").at(-1) ?? "";
}

await main();
