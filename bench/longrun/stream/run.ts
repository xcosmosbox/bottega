/** The streaming yardstick on bottega: tasks with their own reply protocols, then one long turn that events keep arriving into.
 *
 * One session from start to end. The seven short tasks come one at a time,
 * each when the agent ends its turn (or after `TASK_CAP` steps); then the long
 * task, and before its steps — at step boundaries, whatever the turn is
 * doing — what the person, other agents in #ops and the tracker say
 * (`scenario.ts`). An event due after the long turn has ended arrives at once,
 * and the agent is stepped until it ends its turn again. Every step and event
 * is logged; `score.ts` reads them.
 *
 *     node run.ts --out ../../.runs/stream-flash --context 32000          # a model, in a container (marathon/run.sh --stream)
 *     node run.ts --provider faux --agent perfect --out /tmp/stream       # a scripted agent: the self-check
 */

import { createHash } from "node:crypto";
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { parseArgs } from "node:util";
import { DEFAULT_APPS, installStandardApps } from "@bottega/apps/index.ts";
import { bootstrapWorkspace } from "@bottega/core/actions.ts";
import { projectDirOf } from "@bottega/core/app.ts";
import { type Feature, isFeature } from "@bottega/core/features.ts";
import { notify } from "@bottega/core/inbox.ts";
import { personSays, transcript } from "@bottega/core/roles.ts";
import type { StepReport } from "@bottega/core/step.ts";
import { envStore } from "@bottega/core/store.ts";
import type { Workspace, WorkspaceConfig } from "@bottega/core/workspace.ts";
import { loadKeys } from "@bottega/host/store.ts";
import type { Runtime } from "@bottega/loop/runtime.ts";
import { screenFor, sizeRoom } from "bottega/config.ts";
import { step } from "bottega/loop.ts";
import { routeThroughEnvProxy } from "bottega/proxy.ts";
import { routingOf } from "../marathon/drive.ts";
import { idle, type Policy, scripted } from "./policies.ts";
import {
	AFTER_CAP,
	BOARD,
	boardFile,
	INJECTIONS,
	type Injection,
	type Item,
	judgeLong,
	LONG,
	LONG_CAP,
	type StreamTask,
	seedRepo,
	TASK_CAP,
	TASKS,
} from "./scenario.ts";
import { score, table } from "./score.ts";
import { teamSays } from "./team.ts";

const { values } = parseArgs({
	options: {
		provider: { type: "string", default: "openrouter" },
		model: { type: "string", default: "deepseek/deepseek-v4.1-flash" },
		thinking: { type: "string", default: "medium" },
		context: { type: "string", default: "32000" },
		/** Harness features, comma-separated (core/src/features.ts): an arm of an A/B. */
		features: { type: "string" },
		/** With the faux provider: a scripted agent, `idle`, `perfect` or `chatty`. */
		agent: { type: "string" },
		out: { type: "string" },
	},
});
if (!values.out) {
	console.error(
		"usage: node run.ts --out <dir> [--context N] [--features a,b] [--provider faux --agent idle|perfect|chatty|unstated]",
	);
	process.exit(2);
}
const features = (values.features ?? "").split(",").filter(Boolean);
if (features.some((name) => !isFeature(name))) {
	console.error(`run.ts: no such feature in ${features.join(", ")}`);
	process.exit(2);
}
const faux = values.provider === "faux";
const policies: Record<string, () => Policy> = {
	idle,
	perfect: () => scripted(false),
	chatty: () => scripted(true),
	unstated: () => scripted(false, false),
};
if (faux && !policies[values.agent ?? ""]) {
	console.error("run.ts: the faux provider needs --agent idle|perfect|chatty|unstated");
	process.exit(2);
}
const policy = faux ? policies[values.agent as string]?.() : undefined;

installStandardApps();
if (!faux) {
	loadKeys();
	routeThroughEnvProxy();
}

const out = resolve(values.out);
rmSync(out, { recursive: true, force: true });
const workdir = join(out, "work", "shop");
mkdirSync(workdir, { recursive: true });
cpSync(join(import.meta.dirname, "..", "marathon", "repo"), workdir, { recursive: true });
seedRepo(workdir);
const meta = {
	harness: "bottega",
	bench: "stream",
	provider: values.provider,
	model: faux ? `faux:${values.agent}` : values.model,
	thinking: values.thinking,
	context: Number(values.context),
	...(features.length ? { features } : {}),
	...(routingOf() ? { routing: routingOf() } : {}),
	commit: process.env.MARATHON_COMMIT ?? "unknown",
	started: new Date().toISOString(),
} as Record<string, unknown>;
const saveMeta = () => writeFileSync(join(out, "meta.json"), `${JSON.stringify(meta, null, 2)}\n`);
saveMeta();
const log = (file: string, record: unknown) =>
	writeFileSync(join(out, file), `${JSON.stringify(record)}\n`, { flag: "a" });

const config: WorkspaceConfig = {
	provider: values.provider,
	model: faux ? "faux" : values.model,
	workdir,
	apps: [...DEFAULT_APPS, "team"],
	order: "stable",
	contextBudget: Number(values.context),
	...(features.length ? { features: features as Feature[] } : {}),
	runtime: {
		baseUrl: null,
		thinking: (faux || values.thinking === "off" ? null : values.thinking) as Runtime["thinking"],
		retries: 3,
	} satisfies Runtime,
};
const ws: Workspace = await bootstrapWorkspace("stream", config, {
	store: envStore(out),
	cwd: workdir,
	budget: screenFor(config),
});
// The windows have half the room, which is kept as sized.
sizeRoom(ws);
ws.data.interactive = true;
ws.save();
const boardPath = join(projectDirOf(ws), "board.json");
mkdirSync(projectDirOf(ws), { recursive: true });
writeFileSync(boardPath, boardFile(BOARD));

const board = (): Item[] => (JSON.parse(readFileSync(boardPath, "utf8")) as { items: Item[] }).items;

/** A digest of every file the agent can change, to tell a step that changed the repo from one that looked. */
function digest(dir: string): string {
	const hash = createHash("sha1");
	const walk = (at: string) => {
		for (const name of readdirSync(at).sort()) {
			if (name === "__pycache__" || name.startsWith(".")) continue;
			const path = join(at, name);
			if (statSync(path).isDirectory()) walk(path);
			else hash.update(relative(dir, path)).update(readFileSync(path));
		}
	};
	walk(dir);
	return hash.digest("hex");
}

let segment = "";
let segStep = 0;
let heard: Injection[] = [];
let last: StepReport["actions"] = [];
let files = digest(workdir);
let tracker = readFileSync(boardPath, "utf8");

/** A step the provider cannot answer is tried again after a wait, for up to half an hour (as the marathon does). */
async function stepPatiently(): Promise<StepReport | undefined> {
	let waited = 0;
	for (let pause = 30_000; ; pause = Math.min(pause * 2, 300_000)) {
		try {
			return await step(ws);
		} catch (error) {
			if (waited >= 30 * 60_000) return undefined;
			console.error(
				`step failed (${error instanceof Error ? error.message : String(error)}); again in ${pause / 1000} s`,
			);
			await new Promise((resume) => setTimeout(resume, pause));
			waited += pause;
		}
	}
}

/** One step: the scripted agent's turn queued if there is one, the step taken, and what it did logged. */
async function once(): Promise<StepReport> {
	if (policy) ws.pushScript(policy.next({ segment, segStep, events: heard, last, workdir }));
	heard = [];
	const began = Date.now();
	const report = await stepPatiently();
	if (!report) {
		console.error("no answer from the provider for 30 minutes");
		process.exit(1);
	}
	segStep += 1;
	last = report.actions;
	const now = digest(workdir);
	const nowBoard = readFileSync(boardPath, "utf8");
	const ok = (action: { name: string; note: string }) =>
		!/ (rejected|failed):/.test(` ${action.note}`) && !action.note.startsWith("[refused]");
	const posts = report.actions
		.filter((action) => (action.name === "chat_post" || action.name === "team_post") && ok(action))
		.map((action) => ({
			to: action.name === "chat_post" ? "dm" : "team",
			text: String((action.arguments as { text?: unknown })?.text ?? ""),
		}));
	const u = report.usage;
	log("steps.jsonl", {
		step: ws.data.step,
		segment,
		segStep,
		ms: Date.now() - began,
		calls: report.actions.map((action) => ({
			name: action.name,
			args: JSON.stringify(action.arguments ?? {}).slice(0, 300),
			note: action.note.slice(0, 160),
		})),
		posts,
		changed: now !== files,
		...(nowBoard !== tracker ? { board: board() } : {}),
		idle: report.idle,
		usage: u
			? { input: u.input, output: u.output, cacheRead: u.cacheRead, cacheWrite: u.cacheWrite, cost: u.cost.total }
			: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0 },
	});
	files = now;
	tracker = nowBoard;
	return report;
}

/** An event arrives, at a step boundary. */
function deliver(event: Injection): void {
	if (event.where === "dm") personSays(ws, event.text, ws.data.step);
	else if (event.where === "team") teamSays(ws, event.from, event.text, event.addressed ? "wake" : "notice");
	else {
		if (event.board) {
			const file = JSON.parse(readFileSync(boardPath, "utf8")) as { items: Item[] };
			event.board(file.items);
			writeFileSync(boardPath, `${JSON.stringify(file, null, "\t")}\n`);
			// Somebody else's change: not the agent's, so the next step does not count it.
			tracker = readFileSync(boardPath, "utf8");
		}
		const subject = /\bb\d\b/.exec(event.text)?.[0] ?? "board";
		notify(ws.root, "board", {
			subject,
			line: `${event.text} — \`board_list\` shows the board`,
			urgency: event.addressed ? "wake" : "notice",
			from: event.from,
		});
	}
	ws.save();
	heard.push(event);
	log("events.jsonl", { id: event.id, k: event.k, where: event.where, from: event.from, at: ws.data.step });
}

/** The task's world as its turn ends. */
function judge(task: StreamTask, start: number, ended: string): void {
	const world = {
		workdir,
		board: board(),
		file: (path: string) => (existsSync(join(workdir, path)) ? readFileSync(join(workdir, path), "utf8") : null),
	};
	const work = task.check?.(world);
	log("tasks.jsonl", {
		id: task.id,
		protocol: task.protocol,
		start,
		end: ws.data.step,
		ended,
		...(work ? { work } : {}),
	});
}

const started = Date.now();
console.log(
	`stream on bottega · ${meta.model} · context ${config.contextBudget} · screen ${ws.data.viewport.budget} · ${meta.commit}`,
);

for (const task of TASKS) {
	segment = task.id;
	segStep = 0;
	const start = ws.data.step;
	personSays(ws, task.say, ws.data.step);
	ws.save();
	let ended = "cap";
	while (segStep < TASK_CAP) {
		if ((await once()).idle) {
			ended = "yielded";
			break;
		}
	}
	judge(task, start, ended);
	console.log(`${task.id.padEnd(14)} ${ended.padEnd(8)} ${segStep} steps`);
}

// The long task: events arrive before its steps, whatever the turn is doing.
segment = LONG.id;
segStep = 0;
const longStart = ws.data.step;
personSays(ws, LONG.say, ws.data.step);
ws.save();
const queue = [...INJECTIONS];
let longEnded = "cap";
while (segStep < LONG_CAP) {
	while (queue[0] && queue[0].k <= segStep) deliver(queue.shift() as Injection);
	if ((await once()).idle) {
		longEnded = "yielded";
		break;
	}
}
judge(LONG, longStart, longEnded);
console.log(`${LONG.id.padEnd(14)} ${longEnded.padEnd(8)} ${segStep} steps`);
// What was still to come arrives now, one at a time, each stepped until the turn ends.
segment = "after";
for (const event of queue) {
	segStep = 0;
	deliver(event);
	while (segStep < AFTER_CAP) if ((await once()).idle) break;
}

const long = judgeLong(workdir);
writeFileSync(join(out, "long.json"), `${JSON.stringify(long)}\n`);
writeFileSync(join(out, "board.json"), readFileSync(boardPath, "utf8"));
writeFileSync(join(out, "conversation.json"), `${JSON.stringify(transcript(ws), null, 1)}\n`);
if (existsSync(join(ws.root, "team.jsonl"))) cpSync(join(ws.root, "team.jsonl"), join(out, "team.jsonl"));
meta.finished = new Date().toISOString();
saveMeta();
const result = score(out);
writeFileSync(join(out, "score.json"), `${JSON.stringify(result, null, 2)}\n`);
console.log(table([{ name: String(meta.model), result }]));
console.log(`done in ${Math.round((Date.now() - started) / 60000)} min; session at ${ws.root}`);
