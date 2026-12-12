/** The marathon on bottega: one session, the working week (`week.ts`), every task checked as it ends.
 *
 * The person's messages arrive one at a time; the agent works until it ends
 * its turn (or the task's step cap), the task is judged (`drive.ts`), and the
 * next message arrives — into the same session, the same screen, the same
 * windows, across all five days. A day's interruption is delivered in the
 * middle of that task's work. Nothing is reset between tasks or days: that
 * is the point.
 *
 *     node run.ts --context 16000 --out ../.runs/flash-16k            # the week
 *     node run.ts --context 16000 --days 1 --out ../.runs/smoke       # Monday only: the smoke test
 *     node run.ts --provider faux --out /tmp/x --tasks 3                # offline: the plumbing, with a model that does nothing
 *
 * Writes `meta.json`, `steps.jsonl` (one line per step), `tasks.jsonl` (one
 * line per task) and the session itself (`projects/…/frames.jsonl`, readable by
 * `../replay.ts` and `../probe.ts`) under `--out`. Run it in a container: the
 * agent runs shell commands (`run.sh`).
 */

import { existsSync } from "node:fs";
import { parseArgs } from "node:util";
import { DEFAULT_APPS, installStandardApps } from "@bottega/apps/index.ts";
import { bootstrapWorkspace } from "@bottega/core/actions.ts";
import { type Feature, isFeature } from "@bottega/core/features.ts";
import { personSays, transcript } from "@bottega/core/roles.ts";
import { envStore } from "@bottega/core/store.ts";
import type { Workspace, WorkspaceConfig } from "@bottega/core/workspace.ts";
import { loadKeys } from "@bottega/host/store.ts";
import type { Runtime } from "@bottega/loop/runtime.ts";
import { screenFor, sizeRoom } from "bottega/config.ts";
import { step } from "bottega/loop.ts";
import { routeThroughEnvProxy } from "bottega/proxy.ts";
import { addUsage, dropFiles, judge, noUsage, prepare, routingOf } from "./drive.ts";
import { snapshot, type Task } from "./week.ts";

const { values } = parseArgs({
	options: {
		provider: { type: "string", default: "openrouter" },
		model: { type: "string", default: "deepseek/deepseek-v4.1-flash" },
		thinking: { type: "string", default: "medium" },
		context: { type: "string", default: "32000" },
		days: { type: "string", default: "5" },
		steps: { type: "string", default: "30" },
		/** Harness features to turn on, comma-separated (core/src/features.ts): an arm of an A/B. */
		features: { type: "string" },
		out: { type: "string" },
		/** Only the first N tasks: a short rehearsal of the plumbing. */
		tasks: { type: "string" },
	},
});

if (!values.out) {
	console.error(
		"usage: node run.ts --out <dir> [--context N] [--days N] [--features a,b] [--provider id --model id --thinking level]",
	);
	process.exit(2);
}
const features = (values.features ?? "").split(",").filter(Boolean);
const unknown = features.filter((name) => !isFeature(name));
if (unknown.length) {
	console.error(`run.ts: no such feature: ${unknown.join(", ")}`);
	process.exit(2);
}

installStandardApps();
if (values.provider !== "faux") {
	loadKeys();
	routeThroughEnvProxy();
}

const faux = values.provider === "faux";
const run = prepare(
	values.out,
	{
		harness: "bottega",
		mode: "im",
		provider: values.provider,
		model: faux ? "faux" : values.model,
		thinking: values.thinking,
		context: Number(values.context),
		days: Number(values.days),
		...(features.length ? { features } : {}),
		...(routingOf() ? { routing: routingOf() } : {}),
	},
	values.tasks ? Number(values.tasks) : undefined,
);

const config: WorkspaceConfig = {
	provider: values.provider,
	model: faux ? "faux" : values.model,
	workdir: run.workdir,
	apps: [...DEFAULT_APPS],
	order: "stable",
	contextBudget: Number(values.context),
	...(features.length ? { features: features as Feature[] } : {}),
	runtime: {
		baseUrl: null,
		// "off" is no effort at all, as the command line has it: sent as an effort, Anthropic refuses it.
		thinking: (faux || values.thinking === "off" ? null : values.thinking) as Runtime["thinking"],
		retries: 3,
	} satisfies Runtime,
};
const ws: Workspace = await bootstrapWorkspace("marathon", config, {
	store: envStore(run.out),
	cwd: run.workdir,
	budget: screenFor(config),
});
// The windows have half the room, which is kept as sized.
sizeRoom(ws);
// A person is attached: the conversation changes when they speak, and is painted accordingly.
ws.data.interactive = true;
ws.save();

const cap = Number(values.steps);

/**
 * A step the provider cannot answer — a network outage — is tried again after a
 * wait, for up to half an hour; past that the run stops rather than record
 * tasks the agent never saw. The loop already retries a failed call a few
 * times; this is for an outage that outlasts those.
 */
async function stepPatiently(): Promise<Awaited<ReturnType<typeof step>> | undefined> {
	let waited = 0;
	for (let wait = 30_000; ; wait = Math.min(wait * 2, 300_000)) {
		try {
			return await step(ws);
		} catch (error) {
			if (waited >= 30 * 60_000) return undefined;
			console.error(
				`step failed (${error instanceof Error ? error.message : String(error)}); again in ${wait / 1000} s`,
			);
			await new Promise((resume) => setTimeout(resume, wait));
			waited += wait;
		}
	}
}
const started = Date.now();
console.log(
	`marathon on bottega · ${config.model} · context ${config.contextBudget} · screen ${ws.data.viewport.budget} · ` +
		`${run.tasks.length} tasks · ${run.meta.commit}`,
);
for (const [at, { day, task }] of run.tasks.entries()) {
	const before = snapshot(run.workdir);
	const heard = transcript(ws).length;
	const startedAt = Date.now();
	personSays(ws, task.say, ws.data.step);
	ws.save();
	let steps = 0;
	let ended = "cap";
	let interrupted: { at: number; midWork: boolean } | undefined;
	const usage = noUsage();
	const deliver = (pending: Task["interrupt"], midWork: boolean) => {
		if (!pending) return;
		dropFiles(run.workdir, pending.append);
		personSays(ws, pending.say, ws.data.step);
		ws.save();
		interrupted = { at: steps, midWork };
	};
	let wrongPath = 0;
	while (steps < cap) {
		if (task.interrupt && !interrupted && steps + 1 >= task.interrupt.beforeStep) deliver(task.interrupt, true);
		const began = Date.now();
		const report = await stepPatiently();
		if (!report) {
			ended = "error: no answer from the provider for 30 minutes";
			break;
		}
		const ms = Date.now() - began;
		steps += 1;
		const u = report.usage;
		const spent = u
			? { input: u.input, output: u.output, cacheRead: u.cacheRead, cacheWrite: u.cacheWrite, cost: u.cost.total }
			: noUsage();
		addUsage(usage, spent);
		// Words for the person written outside chat_post: they reach nobody.
		const stray = report.text.trim().length >= 40 && !report.actions.some((action) => action.name === "chat_post");
		if (stray) wrongPath += 1;
		run.log("steps.jsonl", {
			task: task.id,
			day,
			index: at + 1,
			step: ws.data.step,
			taskStep: steps,
			ms,
			...(stray ? { wrongPath: true } : {}),
			calls: report.actions.map((action) => ({
				name: action.name,
				args: JSON.stringify(action.arguments ?? {}).slice(0, 200),
				note: action.note.slice(0, 160),
			})),
			screen: ws.data.viewport.budget,
			promptTokens: report.promptTokens,
			usage: spent,
		});
		if (report.idle) {
			// The turn ended before the interruption came: it arrives as the next word instead.
			if (task.interrupt && !interrupted) {
				deliver(task.interrupt, false);
				continue;
			}
			ended = "yielded";
			break;
		}
	}
	const posts = transcript(ws)
		.slice(heard)
		.filter((turn) => turn.who === "agent")
		.map((turn) => turn.text);
	judge(run, day, at + 1, task, before, { posts, steps, ended, usage, startedAt, interrupted, extra: { wrongPath } });
	if (ended.startsWith("error")) {
		console.error(ended);
		process.exit(1);
	}
}
run.finish();
console.log(`done in ${Math.round((Date.now() - started) / 60000)} min; session at ${ws.root}`);
if (!existsSync(ws.framesPath)) console.log("(no frames recorded)");
