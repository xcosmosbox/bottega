/** Replaying a recorded trajectory, offline and deterministically.
 *
 * A recording (see record.ts) holds everything a run was: the task and config in
 * `meta.json`, the model's turns in `script.txt`, and the screen it saw at each
 * step in `steps/NNNN.prompt.txt`. Because this harness's context is a pure
 * function of the workspace and the working directory — one rendered screen, no
 * accumulating transcript, no clock in the render — feeding those same turns back
 * through the offline `faux` provider must reproduce those same screens.
 *
 * That makes a trajectory a **regression fixture**. Replay an expensive run
 * against changed rendering code and the diff tells you, for free and with no API
 * key, exactly which step the change first altered and by how much:
 *
 *     bottega replay ./trajectory --from ./task-fixture
 *
 * Divergence is the signal, not the failure: a render change is *supposed* to
 * diverge, and the report says where. What it cannot promise is a run whose
 * actions read the outside world — a `sh` that prints a timestamp, a pid or a
 * temp path will differ on principle, and that shows up as a divergence like any
 * other.
 *
 * The one difference that is never interesting is the working directory itself.
 * A replay cannot occupy the recorded path — it was a container's `/app/...`, or
 * it is still in use — and that shows up twice, not once:
 *
 *   - in the *output*, because the screen names the directory; and
 *   - in the *input*, because an agent writes absolute paths into the commands
 *     it runs (`cd /app/personal-site && git status`), and replaying those
 *     verbatim runs them against a path that does not exist.
 *
 * So the path is translated in both directions: the recorded path is rewritten
 * to the scratch copy on the way *in* to each turn, and both sides collapse
 * every spelling of their own directory to one token on the way *out*, before
 * comparing — macOS hands `/var/folders/...` back as `/private/var/...`, which
 * is the same directory under two names.
 *
 * Translation gets close but not to the byte, because the journal *elides* long
 * arguments: a rewritten path of a different length moves the cut, and a command
 * shown as `sh(command=cd /app/site && git …)` is not recoverable. For an exact
 * replay, put the copy where the recording ran — `--workdir /app/site` — which
 * for a trajectory recorded in a container means replaying in one. Where the
 * paths match, no translation happens and the reproduction is byte for byte.
 */

import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { bootstrapWorkspace } from "@bottega/core/actions.ts";
import { commonPrefix } from "@bottega/core/context.ts";
import { type RunMeta, TRACE_META, TRACE_SCRIPT, TRACE_STEPS } from "@bottega/core/record.ts";
import { isSpeaking, personSays } from "@bottega/core/roles.ts";
import type { StepReport } from "@bottega/core/step.ts";
import { envStore } from "@bottega/core/store.ts";
import { type Order, type Workspace, type WorkspaceConfig, WorkspaceError } from "@bottega/core/workspace.ts";
import type { Runtime } from "@bottega/loop/runtime.ts";
import { step } from "./loop.ts";
import { FAUX_PROVIDER } from "./models.ts";

/** How one replayed step compared with the one it was replaying. */
export interface ReplayStep {
	step: number;
	/** The replayed screen is byte-identical to the recorded one. */
	identical: boolean;
	/** No recorded screen to compare against (the recording was shorter). */
	unchecked: boolean;
	/** Fraction of the recorded screen reproduced before the first difference. */
	sharedShare: number;
	/** 1-based line of the first difference, or null when identical. */
	line: number | null;
	actions: string[];
}

export interface ReplayReport {
	/** The recording that was replayed. */
	dir: string;
	/** Where the replay wrote its own trajectory, for a line-by-line `diff -r`. */
	out: string;
	/** The scratch working directory the replayed actions ran against. */
	workdir: string;
	meta: RunMeta;
	steps: ReplayStep[];
	/** The first step whose screen differed, or null if the replay was exact. */
	firstDivergence: number | null;
	/** Why the replay stopped: `done`, `idle`, `script_exhausted`, `steps`. */
	outcome: string;
}

export interface ReplayOptions {
	/** The recording directory: the one holding meta.json and script.txt. */
	dir: string;
	/** Run the replayed actions against this directory (mutated in place). */
	workdir?: string;
	/** ...or against a throwaway copy of this one, leaving the original alone. */
	from?: string;
	/** Where to write the replay's own trajectory. Default: a temp directory. */
	out?: string;
	/** Stop after this many steps. Default: however many the recording has. */
	steps?: number;
	onStep?: (result: ReplayStep) => void;
}

/** The placeholder both sides' working directories collapse to before comparing. */
const WORKDIR_TOKEN = "\u241Fworkdir\u241F";

/**
 * Every spelling of a directory that could reach the screen.
 *
 * A shell reports the resolved path, so a copy made at `/var/folders/x` comes
 * back as `/private/var/folders/x` on macOS — the same directory, two strings.
 * Longest first, so the longer form is consumed before the shorter one inside it.
 */
function pathForms(dir: string): string[] {
	const forms = new Set([dir]);
	try {
		forms.add(realpathSync(dir));
	} catch {
		// The recorded directory is usually gone (it was a container's); the
		// literal spelling is all there is, and that is fine.
	}
	if (dir.startsWith("/var/")) forms.add(`/private${dir}`);
	if (dir.startsWith("/private/")) forms.add(dir.slice("/private".length));
	return [...forms].sort((a, b) => b.length - a.length);
}

/** Collapse every spelling of a screen's own working directory to one token. */
function canonical(text: string, forms: string[]): string {
	return forms.reduce((out, form) => out.split(form).join(WORKDIR_TOKEN), text);
}

/** 1-based line number of the first difference, or null if the two agree. */
function firstDifferentLine(a: string, b: string): number | null {
	const left = a.split("\n");
	const right = b.split("\n");
	for (let i = 0; i < Math.max(left.length, right.length); i += 1) {
		if (left[i] !== right[i]) return i + 1;
	}
	return null;
}

function readMeta(dir: string): RunMeta {
	const path = join(dir, TRACE_META);
	if (!existsSync(path)) {
		throw new WorkspaceError(
			`${path} not found — this recording predates \`meta.json\`, so there is nothing ` +
				`describing the run to rebuild it from. Re-record it to replay it.`,
		);
	}
	return JSON.parse(readFileSync(path, "utf8")) as RunMeta;
}

/** The recorded turns, one faux-provider script per step. */
function readScript(dir: string): string[] {
	const path = join(dir, TRACE_SCRIPT);
	if (!existsSync(path)) throw new WorkspaceError(`${path} not found — nothing to replay`);
	return readFileSync(path, "utf8")
		.split("\n")
		.filter((line) => line.trim());
}

/** The screen recorded at a step, or undefined if the recording has none. */
function recordedPrompt(dir: string, stepNumber: number): string | undefined {
	const path = join(dir, TRACE_STEPS, `${String(stepNumber).padStart(4, "0")}.prompt.txt`);
	return existsSync(path) ? readFileSync(path, "utf8") : undefined;
}

/**
 * The workspace a recording started from, rebuilt: the same config, the task
 * posted the same way, and the recorded turns queued for the offline provider.
 */
async function replayWorkspace(meta: RunMeta, script: string[], workdir: string, home: string): Promise<Workspace> {
	const config: WorkspaceConfig = {
		provider: FAUX_PROVIDER,
		model: FAUX_PROVIDER,
		// Not the recording's: the recorded turns already *are* the model's output,
		// and asking the offline provider to think, or to retry, would only add
		// what the recording does not have.
		runtime: { baseUrl: null, thinking: null, retries: 0 } satisfies Runtime,
		workdir,
		apps: meta.apps,
		order: meta.order as Order,
		instructions: meta.instructions,
	};
	const ws = await bootstrapWorkspace("replay", config, {
		store: envStore(home),
		budget: meta.screenBudget,
		cwd: home,
	});

	// The task reaches the agent exactly as `solve` posts it — through the
	// conversation, not into a buffer — because the first recorded screen
	// contains that chat window and must match it byte for byte. When this said
	// `push` and `solve` said `personSays`, the two produced the same text right
	// up until the window re-rendered, and then step 1 diverged.
	personSays(ws, meta.task, 0);
	ws.save();
	// Translate the recorded working directory into this replay's on the way in,
	// so a command the agent wrote as an absolute path still points at the files.
	const rewrite = (text: string) => (workdir === meta.workdir ? text : text.split(meta.workdir).join(workdir));
	for (const turn of script) ws.pushScript(rewrite(turn));
	return ws;
}

/** The two sides of one step, each with its working directory collapsed to the same token. */
interface Sides {
	recorded: { dir: string; forms: string[] };
	replayed: { out: string; forms: string[]; workdir: string };
}

/**
 * One replayed step against the recorded one. Compared like for like: each
 * side's own working directory, in every spelling it can appear in, collapses
 * to the same token first. What survives that is a real difference.
 */
function compareStep(report: StepReport, sides: Sides): ReplayStep {
	const replayed = canonical(report.prompt, sides.replayed.forms);
	const recordedRaw = recordedPrompt(sides.recorded.dir, report.step);
	const recorded = recordedRaw === undefined ? undefined : canonical(recordedRaw, sides.recorded.forms);
	// The replay's own trajectory is written with the recorded path put back, so
	// `diff -ru` between the two directories reads cleanly.
	if (replayed !== report.prompt) {
		const readable = replayed.split(WORKDIR_TOKEN).join(sides.replayed.workdir);
		writeFileSync(
			join(sides.replayed.out, TRACE_STEPS, `${String(report.step).padStart(4, "0")}.prompt.txt`),
			readable,
		);
	}
	const shared = recorded ? commonPrefix(recorded, replayed) : 0;
	return {
		step: report.step,
		identical: recorded !== undefined && recorded === replayed,
		unchecked: recorded === undefined,
		sharedShare: recorded?.length ? shared / recorded.length : 0,
		line: recorded === undefined || recorded === replayed ? null : firstDifferentLine(recorded, replayed),
		actions: report.actions.map((action) => action.name),
	};
}

export async function replayTrace(options: ReplayOptions): Promise<ReplayReport> {
	const { dir } = options;
	const meta = readMeta(dir);
	const script = readScript(dir);
	if (!options.workdir && !options.from) {
		throw new WorkspaceError(
			"replay needs a working directory: --from <dir> to copy a pristine tree into a " +
				"scratch copy, or --workdir <dir> to run against one in place",
		);
	}

	// Everything the replay touches lives under one scratch root, so a replay can
	// never write into the recording it is being compared against.
	const home = mkdtempSync(join(tmpdir(), "bottega-replay-"));
	let workdir = options.workdir ?? "";
	if (options.from) {
		if (!existsSync(options.from)) throw new WorkspaceError(`--from ${options.from} does not exist`);
		// Same name as the recorded directory: the files window renders it, so a
		// copy called anything else diverges on the first screen for no reason.
		workdir = join(home, basename(meta.workdir) || "workdir");
		cpSync(options.from, workdir, { recursive: true });
	}
	const out = options.out ?? join(home, "trajectory");
	mkdirSync(out, { recursive: true });

	const ws = await replayWorkspace(meta, script, workdir, home);
	const sides: Sides = {
		recorded: { dir, forms: pathForms(meta.workdir) },
		replayed: { out, forms: pathForms(workdir), workdir: meta.workdir },
	};

	const limit = Math.min(options.steps ?? script.length, script.length);
	const steps: ReplayStep[] = [];
	let firstDivergence: number | null = null;
	let outcome = limit < script.length ? "steps" : "script_exhausted";
	let spoke = false;

	// The replay records a trajectory of its own, in the same shape, so the two
	// directories can be compared with any `diff -r` and not just through this
	// report. Restored afterwards: a replay run inside a recorded run must not
	// hijack the outer recording.
	const outer = { BOTTEGA_TRACE_DIR: process.env.BOTTEGA_TRACE_DIR, BOTTEGA_TRACE_GIT: process.env.BOTTEGA_TRACE_GIT };
	process.env.BOTTEGA_TRACE_DIR = out;
	delete process.env.BOTTEGA_TRACE_GIT;
	try {
		for (let i = 0; i < limit; i += 1) {
			const report = await step(ws);
			const result = compareStep(report, sides);
			steps.push(result);
			spoke ||= report.actions.some((action) => isSpeaking(ws.data.config.apps, action));
			if (!result.identical && !result.unchecked && firstDivergence === null) firstDivergence = result.step;
			options.onStep?.(result);
			// A turn ends one way: a step that calls nothing. Whether that is an
			// ending or a stall is told apart by whether the run ever spoke.
			if (report.idle) {
				outcome = spoke ? "done" : "idle";
				break;
			}
		}
	} finally {
		for (const [name, value] of Object.entries(outer)) {
			if (value === undefined) delete process.env[name];
			else process.env[name] = value;
		}
	}

	return { dir, out, workdir, meta, steps, firstDivergence, outcome };
}
