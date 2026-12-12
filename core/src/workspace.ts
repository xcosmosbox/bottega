/** The workspace: a set of app windows and the token budget they share.
 *
 * This is the whole state of an agent. Beside it the context strategy keeps a
 * record of what was done and said, and that record gives way to these windows
 * drawn whole — so anything worth remembering past that has to be *written into
 * a window* by the agent itself.
 *
 * The logic is a tiling WM (PaperWM / niri); the geometry is not. A context is
 * one-dimensional, so there are no rows, no columns and no screen edge — a
 * window's size is simply how many **tokens** of it reach the model, and every
 * window is rendered every turn. Pressure is answered by shrinking a window and
 * then standing it down to a single line, never by hiding it.
 *
 * Persisted as one JSON file so the whole workspace can be diffed and hand-edited.
 */

import { randomBytes } from "node:crypto";
import { join, resolve } from "node:path";
import type { Usage } from "@earendil-works/pi-ai";
import type { SnapshotRecord } from "./context.ts";
import type { Disk } from "./disk.ts";
import type { Feature } from "./features.ts";
import type { InboxState } from "./inbox.ts";
import { allocateBudgets } from "./layout.ts";
import { diskOf, type Store } from "./store.ts";
import { ESTIMATED, type TokenCount, type TokenRatios, type TokenScale } from "./tokens.ts";

/**
 * How much *context* a run is meant to occupy, all in — a policy, not a limit —
 * when nothing chose one and nothing is known of the model's window.
 *
 * Stated as a whole context length rather than as a window budget, because that
 * is the number anyone actually reasons about ("run this at 256k") and the one
 * comparable to another agent's ceiling. What is left for windows is this minus
 * everything else in the request, which `screenFromContext` works out.
 *
 * A session on a model whose window is known gets that whole window when nobody
 * chose a size, as pi gives one: the screen is drawn again from the apps at
 * whatever size it is given, and a cold cache draws it again rather than send a
 * long history at full price. What the model can physically hold is read from
 * its own metadata by `affordableScreen`; Claude Opus 5 reports a million.
 */
export const DEFAULT_CONTEXT_BUDGET = 256_000;

/**
 * Room kept for the model's own turn when nothing is known about the model.
 *
 * It is a fallback and only a fallback. Where the model's real window *is*
 * known, `affordableScreen` subtracts what it may emit from what it can hold,
 * and that is the only place the reply needs paying for.
 */
export const UNKNOWN_MODEL_RESERVE = 32_000;

/**
 * The window budget a context policy leaves, once the request's fixed parts are
 * paid: the system prompt and every tool schema.
 *
 * Nothing is kept back for the reply, and that is the point. This design has no
 * transcript — the model's output is thrown away at the end of the turn and
 * never enters another prompt — so prompt space set aside for output is space
 * set aside against an accumulation that cannot happen here. What output really
 * costs is room inside the *model's* window, and that is subtracted from the
 * model's window by `affordableScreen`, which is the bound that binds.
 *
 * The old rule took a quarter of the context, which fell hardest exactly where
 * it hurt: at 32k it spent 8,000 tokens guarding against a 32k model that does
 * not exist, and a screen asked to be small is the case the whole experiment is
 * about. `--context 32000` now means the request costs about 32,000 tokens.
 *
 * Tokens as the provider counts them: the context and what is left of it are
 * the provider's, the overhead and the screen are estimates, and `ratios`
 * converts between them (`tokens.ts`). Taken at its word, the estimate let a
 * "64k" request on Claude cost 105,185 (2026-10-24).
 */
export function screenFromContext(
	contextTokens: number,
	overheadTokens: number,
	ratios: TokenRatios = ESTIMATED,
): number {
	return Math.max(MIN_WINDOW_BUDGET, Math.floor((contextTokens - ratios.overhead * overheadTokens) / ratios.screen));
}

/** What a runtime knows of the model's window, in the shape pi-ai's `Model` carries it. */
export interface ModelWindow {
	contextWindow?: number;
	maxTokens?: number;
}

/**
 * The screen budget the model can physically afford, or null when nothing is
 * known about it.
 *
 * A constant cannot be right for both a 200k model and a 1M one: 200k of window
 * content plus the system prompt and tool schemas *overflows* the smaller model,
 * and wastes four fifths of the larger. Both numbers are in the model's own
 * metadata, so the bound is derived rather than picked.
 *
 * The reserve is the whole of `maxTokens`, because that is what the model may
 * emit — thinking included — and a prompt that leaves no room for the answer is
 * a prompt that fails at the last moment. A runtime that caps what its requests
 * ask for passes that cap here, not the catalog's allowance: where a catalog
 * lists an allowance near the whole window, the allowance would leave the screen
 * almost nothing.
 */
export function affordableScreen(
	model: ModelWindow | null | undefined,
	overheadTokens: number,
	ratios: TokenRatios = ESTIMATED,
): number | null {
	const context = model?.contextWindow;
	if (!model || !context) return null;
	const room = (context - (model.maxTokens ?? 0) - ratios.overhead * overheadTokens) / ratios.screen;
	// A model whose metadata leaves no room at all is metadata to distrust, not a
	// reason to render nothing.
	return room > 2000 ? Math.floor(room) : null;
}

/**
 * The screen budget for a run: the smaller of what was asked for and what the
 * model can hold.
 *
 *   policy   what `contextBudget` asked the request to cost, less the fixed parts
 *   physics  what the model can hold, less what it may emit
 *
 * Every runtime combined the two by hand — bottega from its catalog, pi from the
 * model pi handed it — which is two chances to disagree about what a context
 * setting means. The combination is the interesting part, so it lives here;
 * a runtime passes what it knows of the model, and nothing when it knows
 * nothing. Only then, with no physics to clamp against, is anything held back
 * for the reply.
 *
 * `tokens` is how the model counts, as far as anyone knows: what a session has
 * learned from the provider, or a host's prior for the model before it has.
 * Absent, the estimate is taken at its word.
 */
export function screenBudget(run: ScreenRun, overheadTokens: number): number {
	const { scale, context, policy, affordable } = screenBounds(run, overheadTokens);
	const reserve = Math.min(UNKNOWN_MODEL_RESERVE, Math.floor(context * 0.25));
	const screen = affordable
		? Math.min(policy, affordable)
		: screenFromContext(context - reserve, overheadTokens, scale);
	return Math.max(MIN_WINDOW_BUDGET, screen - (scale.chrome ?? 0));
}

/** What `screenBudget` sizes a screen from: the context asked for, the model, and how the model counts. */
export interface ScreenRun {
	contextBudget?: number | null;
	model?: ModelWindow | null;
	tokens?: TokenScale | null;
}

/** The two bounds `screenBudget` takes the smaller of, before the chrome comes off. */
function screenBounds(run: ScreenRun, overheadTokens: number) {
	const scale: TokenScale = run.tokens ?? ESTIMATED;
	const asked = run.contextBudget ?? DEFAULT_CONTEXT_BUDGET;
	const context = scale.ceiling ? Math.min(asked, scale.ceiling) : asked;
	const policy = screenFromContext(context, overheadTokens, scale);
	return { scale, context, policy, affordable: affordableScreen(run.model, overheadTokens, scale) };
}

/**
 * Both bounds, where what the model can hold sizes the screen below what the
 * context asks for; null where the context's own bound holds.
 *
 * A model whose window is many times the context asked for never binds, so
 * one that does usually means a catalog's numbers moved: pi-ai 1.7 listed
 * qwen3.8-27b's reply allowance at 235,929 of its 262,144, and a 64k session
 * drew a quarter of its screen through three releases before a benchmark
 * showed it. A runtime keeps this where a session's settings are read.
 */
export function modelBound(run: ScreenRun, overheadTokens: number): { policy: number; model: number } | null {
	// A context asked at the model's whole window has its reply taken out of the
	// window, as any agent's does: the model sizes the screen, and that is the ask.
	const window = run.model?.contextWindow;
	if (window && (run.contextBudget ?? DEFAULT_CONTEXT_BUDGET) >= window) return null;
	const { policy, affordable } = screenBounds(run, overheadTokens);
	return affordable !== null && affordable < policy ? { policy, model: affordable } : null;
}

/**
 * The budget a running session keeps, given the one its count now points to.
 *
 * Refitted every step, the budget moved every step: on a DeepSeek marathon at
 * 21,400 it changed on 109 of 113 steps, each change re-cut the windows already
 * shown, and the share of each screen the previous one had paid for fell from
 * 54.5% to 41.6%. So it moves only when the target leaves a band: at once when
 * the target falls below it, since a budget over the target is a request over
 * the context; when the target rises 5% past it, since room left unused costs
 * nothing but room. It lands 2% under the target, so the next small drift is
 * absorbed rather than chased. Replayed on those steps: 13 changes rather than
 * 109, 2% of the screen given up, no step over.
 */
export function steadyBudget(current: number, target: number): number {
	if (target >= current && target <= current * 1.05) return current;
	return Math.max(MIN_WINDOW_BUDGET, Math.floor(target * 0.98));
}

/** Window content a screen shows when nothing has worked out a real budget. */
export const DEFAULT_SCREEN_BUDGET = 200_000;

/** No visible window is rendered smaller than this, however many are open. */
export const MIN_WINDOW_BUDGET = 300;
/** What a window is given when its app does not say: enough for a list, a status, a page of text. */
export const DEFAULT_WINDOW_BUDGET = 300;

/**
 * A safety ceiling on any single window, far above any real context window. It is
 * *not* a policy limit: a window's real bound is the screen budget, applied by
 * the allocator, so a lone editor may fill the whole context window when nothing
 * else competes for it. This only stops a pathological demand (a gigabyte file)
 * from producing an absurd buffer, and never bites in practice.
 */
export const MAX_WINDOW_BUDGET = 1_000_000;

/** What a collapsed window costs: its title bar and the one line standing in. */
export const COLLAPSED_BUDGET = 40;

/** Hard cap on a window's scrollback, in lines. Old lines fall off the top. */
const MAX_BUFFER_LINES = 4000;

export class WorkspaceError extends Error {}

/**
 * Keep a window budget readable at the low end and sane at the high end. The high
 * end is the screen budget itself — a window can grow to fill the whole context
 * window, but not exceed it — with the safety ceiling as a backstop when no screen
 * budget is passed.
 */
export function clampBudget(tokens: number, max: number = MAX_WINDOW_BUDGET): number {
	return Math.round(Math.min(max, Math.max(MIN_WINDOW_BUDGET, tokens)));
}

/** Which end of the buffer a window sticks to when new content arrives. */
export type Anchor = "top" | "bottom";

/** In what order visible windows are serialized into the prompt. */
export type Order = "stable" | "spatial";

export interface WorkspaceConfig {
	provider: string;
	model: string | null;
	/**
	 * The runtime's own knobs — an endpoint, a reasoning level, a retry count —
	 * carried with the workspace so a session reopens the way it was made, and
	 * never read here: what they are is the runtime's to say, and one runtime's
	 * knobs are not another's. pi has none; bottega's are `Runtime` in `bottega/src`.
	 */
	runtime?: Record<string, unknown>;
	/** Working directory every app resolves paths and commands against. */
	workdir: string;
	/** Apps this workspace may open — the experimental control over what is reachable. */
	apps: string[];
	/**
	 * Paint order: `stable` puts the least recently changed windows first,
	 * `spatial` follows the sequence.
	 */
	order: Order;
	/**
	 * The context length this run was asked to occupy, all in — what `--context`
	 * was set to. The screen budget is derived from it, so this is the number a
	 * sweep groups by, and recording it means a trajectory says which setting
	 * produced it instead of leaving it to be inferred from a job name.
	 */
	contextBudget?: number;
	/** Appended to the system prompt: task-specific instructions. */
	instructions?: string | null;
	/** The features turned on for this workspace, by name (`features.ts`). Absent, none. */
	features?: Feature[];
}

/** A window. `S` is the app's own state shape; core stores it and never reads inside it. */
export interface WindowState<S extends Record<string, unknown> = Record<string, unknown>> {
	id: string;
	app: string;
	/** Short subtitle in the title bar: a path, a URL, a task name. */
	title: string;
	/**
	 * Effective token budget: how much of this window reaches the model this
	 * turn. It is *computed* before every render (see `allocateBudgets`), not
	 * stored — a fixed per-window budget left a workspace using a fraction of the
	 * context it was given, an editor showing 54 lines of an 800-line file and
	 * making the agent scroll for the rest. Which is spent steps, for nothing.
	 */
	budget: number;
	/**
	 * The window's share of the context budget, relative to the other visible
	 * windows. An editor weighs more than a chat because seeing a whole file is
	 * worth more than seeing the whole conversation. Only meaningful when the
	 * window is not `fixed`.
	 */
	weight: number;
	/**
	 * When set, the window keeps exactly this many tokens regardless of what else
	 * is on screen — the agent pinned it with `resize`. It stops sharing and
	 * starts taking: a large fixed window crowds out the dynamic ones, which is
	 * the cost of pinning.
	 */
	fixed: number | null;
	anchor: Anchor;
	/** Lines scrolled away from the anchor. 0 = follow the anchor. */
	scroll: number;
	/**
	 * Set by the allocator when the screen could not afford this window's full
	 * form, so it renders as one line instead. Recomputed every turn: it is a fact
	 * about this turn's budget and nothing else.
	 */
	collapsed?: boolean;
	/**
	 * The window cannot be closed and there is only ever one of it: the agent's
	 * own memory — its notes, its plan, its journal.
	 *
	 * Only that. It used to mean "and painted last, after everything else",
	 * because a log that grows every step had to be kept from pushing the work off
	 * the top. But that is what `volatile` says, and saying it twice cost the
	 * other two: notes and a plan are usually the *stillest* things on the screen,
	 * and nailing them behind every window that moved meant they could never sit
	 * in the cached prefix they had earned. Unclosable and last are different
	 * claims; a window may make either, or both.
	 */
	locked: boolean;
	/** The window's full content. Only a `budget`-sized slice ever reaches the model. */
	lines: string[];
	/**
	 * The app's own state, and only the app's. What the world needs to know
	 * about a window is on the window itself, below.
	 */
	state: S;
	/**
	 * Damage tracking, borrowed from compositors. `blockHash` is a digest of the
	 * window's last rendered block and `changedAt` the step at which that digest
	 * last moved. A compositor uses damage to avoid repainting pixels; here it
	 * decides paint order, so that unchanged windows stay in a byte-identical
	 * prefix the provider can cache.
	 */
	blockHash: string;
	changedAt: number;
	/** The app's front door: where an action addressed to the app lands when it has several windows. */
	primary?: boolean;
	/**
	 * Set when this window holds the answer to one question — a search, a
	 * listing — keyed by the question, so asking it again refreshes this window
	 * rather than opening another. Absent on a window that is the app itself.
	 */
	result?: string;
}

/** One thing the agent did, as the world remembers it: enough to see a stall. */
export interface ActionRecord {
	step: number;
	tool: string;
	args: string;
	note: string;
}

export interface WorkspaceData {
	config: WorkspaceConfig;
	/** The step the person last acted at by hand, through a panel or `/act`; what the agent did since is measured from it. */
	lastAct?: number;
	/** How far this session has read its inbox (`inbox.ts`). Absent until something arrives. */
	inbox?: InboxState;
	/** The sequence, in order. */
	windows: WindowState[];
	/**
	 * The one bound on a screen: the total token budget shared out across
	 * everything visible. There is no second one. A count of windows used to sit
	 * beside it and was the only one that ever bit — hiding windows while 95% of
	 * the budget went unspent — because a count cannot know what a window costs.
	 */
	/**
	 * The windows' budget, and the room the context leaves for messages, of
	 * which the windows have a share (`context.ts`); no room under a host's
	 * fresh screen. `cache`: what the provider charges for a token of its
	 * prefix cache, read and written, in dollars, when the host knows the
	 * model's prices. Absent where it does not: a local model. `bound`: the
	 * screen the model's own window allows, where that and not the context
	 * asked for sizes it (`modelBound`); absent where the context does.
	 */
	viewport: { budget: number; room?: number; cache?: { read: number; write: number; output?: number }; bound?: number };
	focus: string | null;
	step: number;
	/**
	 * The cache entries recent requests wrote inside the screen, by offset and
	 * digest. Carried between turns because a breakpoint only reads an entry an
	 * earlier request wrote at the same offset. See `placeMarks` in `context.ts`.
	 */
	cacheEntries?: { at: number; hash: string }[];
	nextWindow: number;
	/**
	 * A person is attached to this session, rather than a task handed to it once.
	 *
	 * Not a preference: it changes how often the conversation window changes, from
	 * twice in a whole run to twice every few steps, and that decides where the
	 * window should be painted. See `volatile` in `app.ts`.
	 */
	interactive?: boolean;
	/** The last few actions, newest last — the world's own record, read for stall detection. */
	recent: ActionRecord[];
	/** The last step on which something with consequences happened. */
	lastChangeStep: number | null;
	/**
	 * How this session's model counts tokens, learned from what the provider
	 * reported step by step (`tokens.ts`). Absent where the host started no
	 * count: the offline provider, whose usage is made up.
	 */
	tokens?: TokenCount;
	/** Consecutive provider failures on the step now being retried, and the last message; absent once a step succeeds. */
	inferenceFailures?: { count: number; last: string; step: number };
	/**
	 * Answers to the step now being taken that the output limit cut, over every
	 * try of it; absent once a step stands. A runtime bounds a step by it.
	 */
	cutAnswers?: { step: number; count: number };
	/** The run's time budget, when the runtime was told one: when it is up (epoch ms) and how long it was; the turn window shows the time left. */
	deadline?: { at: number; seconds: number };
	/**
	 * The agent has posted to the person, at some step of this workspace.
	 *
	 * Kept by `finishStep` so that how a run ended is the world's to say and not
	 * each runtime's to tally: an agent that reported before it stopped is `done`,
	 * one that stopped without ever saying anything is `idle`. Persisted, because
	 * a run that spans two processes is still one run.
	 */
	spoke?: boolean;
	/**
	 * The last time a turn that owed the person a reply tried to end without
	 * one and was held open: the step their message arrived at, the step that
	 * tried, and how many times for that message. See `holdSilentEnd` in `turn.ts`.
	 */
	held?: { message: number; step: number; count: number };
	/**
	 * The person's message whose reply was waived: they asked for none, and the
	 * agent quoted them saying so (`wait` with `quiet`).
	 */
	quiet?: { message: number };
	/**
	 * The record kept across the person's messages: theirs, the model's
	 * answers, the receipts, the guard's lines, and the screen and its changes
	 * since it last went whole. Absent under a host's fresh screen. See
	 * `context.ts`.
	 */
	record?: SnapshotRecord;
}

export class Workspace {
	readonly root: string;
	/** The runtime's store this session lives in. Not saved: it is where the file is, not what is in it. */
	readonly store: Store;
	/** What the session is written on: the store's. */
	readonly disk: Disk;
	readonly name: string;
	readonly dataPath: string;
	readonly usagePath: string;
	readonly fauxPath: string;
	readonly promptPath: string;
	readonly framesPath: string;
	data: WorkspaceData;
	/**
	 * What the agent has done so far in the step under way, before `recordStep`
	 * files it in `data.recent`. Calls in one step run in order, so a verb that
	 * asks "what was done last" has to see the earlier calls of its own step too.
	 */
	stepSoFar: ActionRecord[] = [];

	private constructor(root: string, data: WorkspaceData, store: Store) {
		this.store = store;
		this.disk = diskOf(store);
		this.root = root;
		this.name = root.split("/").filter(Boolean).at(-1) ?? root;
		this.dataPath = join(root, "workspace.json");
		this.usagePath = join(root, "usage.jsonl");
		this.fauxPath = join(root, "faux.jsonl");
		this.promptPath = join(root, "last-prompt.txt");
		this.framesPath = join(root, "frames.jsonl");
		this.data = data;
	}

	// -- lifecycle -----------------------------------------------------------

	/**
	 * Where every session lives: one directory per project, under the home.
	 *
	 * It used to be a `.bottega/` found by walking up from the working directory the
	 * way git finds `.git`. That is right for something that belongs to a
	 * checkout, and a session does not: it is a conversation someone had, not a
	 * property of the code. Walking up also has a failure that is invisible until
	 * it bites — a project with no directory of its own inherits the first one
	 * above it, so a session started in one project quietly landed in the home
	 * directory, next to the key file that made the home directory a candidate.
	 *
	 * Under the home, keyed by the project's absolute path, is where pi and Claude
	 * Code both keep theirs, and for the same reasons: nothing to add to
	 * `.gitignore`, nothing to leak in a commit, and it still works in a directory
	 * you cannot write to.
	 */
	static projectDir(store: Store, cwd: string = process.cwd()): string {
		const slug = resolve(cwd)
			.replace(/^[/\\]/, "")
			.replace(/[/\\:]/g, "-");
		return join(store.root, "projects", slug);
	}

	/**
	 * Sessions for a project, newest first.
	 *
	 * By the directory's own timestamp rather than by name, because the name is a
	 * label and the question being asked is "which one was I last in".
	 */
	static sessions(store: Store, cwd?: string): { id: string; root: string; at: number }[] {
		const dir = Workspace.projectDir(store, cwd);
		const disk = diskOf(store);
		return disk
			.list(dir)
			.flatMap((id) => {
				const saved = disk.stat(join(dir, id, "workspace.json"));
				return saved ? [{ id, root: join(dir, id), at: saved.modified }] : [];
			})
			.sort((a, b) => b.at - a.at);
	}

	/**
	 * Every project that has a session, as the paths they were held for.
	 *
	 * The slug is lossy — a path is encoded by replacing separators, so it cannot
	 * be decoded — so each project directory records the path it stands for. This
	 * reads those back, which is what makes a `--all` listing say where something
	 * was rather than showing a mangled name.
	 */
	static projectRoots(store: Store): string[] {
		const base = join(store.root, "projects");
		const disk = diskOf(store);
		const roots: string[] = [];
		for (const slug of disk.list(base)) {
			const marker = disk.read(join(base, slug, "project.txt"));
			if (marker !== undefined) roots.push(marker.trim());
		}
		return roots.sort();
	}

	/** Throw a session away, with everything it accumulated. */
	static remove(store: Store, id: string, cwd?: string): boolean {
		const project = Workspace.projectDir(store, cwd);
		const root = join(project, id);
		const disk = diskOf(store);
		if (!disk.stat(join(root, "workspace.json"))) return false;
		disk.remove(root);
		// The last session out takes the project with it. A directory holding
		// nothing but the note of which path it stood for is litter, and it is
		// litter in the one place a person is shown a list of their projects.
		if (!Workspace.sessions(store, cwd).length) disk.remove(project);
		return true;
	}

	/** A name for a session: when it started, which is how people look for one. */
	static newSessionId(): string {
		const now = new Date();
		const stamp = [
			String(now.getMonth() + 1).padStart(2, "0"),
			String(now.getDate()).padStart(2, "0"),
			"-",
			String(now.getHours()).padStart(2, "0"),
			String(now.getMinutes()).padStart(2, "0"),
		].join("");
		return `${stamp}-${randomBytes(2).toString("hex")}`;
	}

	static create(store: Store, name: string, config: WorkspaceConfig, cwd?: string): Workspace {
		const project = Workspace.projectDir(store, cwd);
		const disk = diskOf(store);
		// What the slug stands for, since the slug itself cannot be decoded back
		// into a path. Written once per project rather than per session.
		const marker = join(project, "project.txt");
		if (!disk.stat(marker)) disk.write(marker, `${resolve(cwd ?? process.cwd())}\n`);
		const root = join(project, name);
		if (disk.stat(root) || disk.list(root).length) {
			throw new WorkspaceError(`workspace '${name}' already exists at ${root}`);
		}
		const ws = new Workspace(
			root,
			{
				config,
				windows: [],
				viewport: { budget: DEFAULT_SCREEN_BUDGET },
				focus: null,
				step: 0,
				nextWindow: 1,
				recent: [],
				lastChangeStep: null,
				spoke: false,
			},
			store,
		);
		ws.save();
		return ws;
	}

	static open(store: Store, name: string, cwd?: string): Workspace {
		const root = join(Workspace.projectDir(store, cwd), name);
		const saved = diskOf(store).read(join(root, "workspace.json"));
		if (saved === undefined) {
			throw new WorkspaceError(
				`no session '${name}' for ${resolve(cwd ?? process.cwd())} in ${Workspace.projectDir(store, cwd)}`,
			);
		}
		const data = JSON.parse(saved) as WorkspaceData;
		// Fields added after a workspace was created: fill them in rather than
		// letting `undefined` leak into geometry or sort keys.
		data.config.order ??= "stable";
		data.recent ??= [];
		data.lastChangeStep ??= null;
		data.spoke ??= false;
		// The person's acts were a list here, every one kept for good; the inbox
		// holds them now, and the workspace only the step of the last.
		const legacy = data as { fromUser?: { step: number }[] };
		if (legacy.fromUser) {
			data.lastAct ??= legacy.fromUser.at(-1)?.step;
			delete legacy.fromUser;
		}
		for (const win of data.windows) {
			win.locked ??= false;
			// weight seeds from whatever fixed budget the window used to carry.
			win.weight ??= (win as { budget?: number }).budget ?? 300;
			win.fixed ??= null;
			win.blockHash ??= "";
			win.changedAt ??= 0;
		}
		return new Workspace(root, data, store);
	}

	save(): void {
		this.disk.write(this.dataPath, `${JSON.stringify(this.data, null, 2)}\n`);
	}

	// -- windows -------------------------------------------------------------

	get windows(): WindowState[] {
		return this.data.windows;
	}

	find(id: string): WindowState {
		const win = this.data.windows.find((w) => w.id === id);
		if (!win) {
			const known = this.data.windows.map((w) => w.id).join(", ") || "none";
			throw new WorkspaceError(`no window '${id}' (open windows: ${known})`);
		}
		return win;
	}

	/** The window an action applies to when none is named. */
	focused(): WindowState | undefined {
		const id = this.data.focus;
		return id ? this.data.windows.find((w) => w.id === id) : undefined;
	}

	/** Resolve an optional window id against the focused window. */
	target(id?: string): WindowState {
		if (id) return this.find(id);
		const win = this.focused();
		if (!win) throw new WorkspaceError("no window is focused — pass an explicit window id");
		return win;
	}

	/** Append a window immediately to the right of the focused column. */
	insert(win: WindowState): WindowState {
		const focusIndex = this.data.windows.findIndex((w) => w.id === this.data.focus);
		const at = focusIndex < 0 ? this.data.windows.length : focusIndex + 1;
		this.data.windows.splice(at, 0, win);
		this.data.nextWindow += 1;
		this.focus(win.id);
		return win;
	}

	remove(id: string): void {
		const index = this.data.windows.findIndex((w) => w.id === id);
		if (index < 0) throw new WorkspaceError(`no window '${id}'`);
		this.data.windows.splice(index, 1);
		if (this.data.focus === id) {
			const next = this.data.windows[Math.min(index, this.data.windows.length - 1)];
			this.data.focus = next?.id ?? null;
		}
	}

	newId(): string {
		return `w${this.data.nextWindow}`;
	}

	// -- viewport ------------------------------------------------------------

	/** Windows outside the sequence: always rendered, never packed. */
	get locked(): WindowState[] {
		return this.data.windows.filter((win) => win.locked);
	}

	/** Every window, in the order they opened. */
	get sequence(): WindowState[] {
		return this.data.windows;
	}

	/**
	 * Windows currently on screen: all of them.
	 *
	 * There is no fourth rung below "one line". A window manager can see how long
	 * ago something changed, which is enough to decide what to *shrink*; it cannot
	 * see whether a file still matters, so it must not decide what to drop. The
	 * agent decides that, with `close`, which is why `close` takes a list and an
	 * app's name — putting down a phase of work has to be one call, or nobody will
	 * do it.
	 *
	 * The one thing that does need a ceiling is a window that grows without the
	 * agent choosing to grow it: the journal appends on every step whatever the
	 * agent does. That is `maxContent`, applied to its demand, and it is the
	 * opposite end of the same rule as `minContent` rather than a new mechanism.
	 */
	onScreen(): WindowState[] {
		return this.sequence;
	}

	/**
	 * Focus a window: the agent's way of saying *this one*.
	 *
	 * Nothing has to be scrolled to, because nothing is off screen for reasons of
	 * position any more. What it does do is bring a window back from standing
	 * down, and that is the only signal that can: a collapsed window renders one
	 * line, so its render hash stops changing, and anything keyed on *damage*
	 * would leave it collapsed forever while its own line promised the way back.
	 * Every action focuses the window its result landed in, so "the agent acted
	 * on it" is exactly this call.
	 */
	focus(id: string): void {
		this.data.focus = id;
		const win = this.data.windows.find((w) => w.id === id);
		if (win) {
			win.collapsed = false;
		}
	}

	/** Size every window for the screen. The algorithm lives in layout.ts. */
	allocateBudgets(): void {
		allocateBudgets(this);
	}

	// -- usage ---------------------------------------------------------------

	recordUsage(usage: Usage): void {
		this.disk.append(this.usagePath, `${JSON.stringify({ step: this.data.step, ...usage })}\n`);
	}

	totalUsage(): Usage | undefined {
		const rows = (this.disk.read(this.usagePath) ?? "")
			.split("\n")
			.filter((line) => line.trim())
			.map((line) => JSON.parse(line) as Usage);
		if (!rows.length) return undefined;
		return rows.reduce((sum, u) => ({
			input: sum.input + u.input,
			output: sum.output + u.output,
			cacheRead: sum.cacheRead + u.cacheRead,
			cacheWrite: sum.cacheWrite + u.cacheWrite,
			totalTokens: sum.totalTokens + u.totalTokens,
			cost: {
				input: sum.cost.input + u.cost.input,
				output: sum.cost.output + u.cost.output,
				cacheRead: sum.cost.cacheRead + u.cost.cacheRead,
				cacheWrite: sum.cost.cacheWrite + u.cost.cacheWrite,
				total: sum.cost.total + u.cost.total,
			},
		}));
	}

	// -- trajectory ----------------------------------------------------------

	appendFrame(frame: unknown): void {
		this.disk.append(this.framesPath, `${JSON.stringify(frame)}\n`);
	}

	frames<T>(): T[] {
		return (this.disk.read(this.framesPath) ?? "")
			.split("\n")
			.filter((line) => line.trim())
			.map((line) => JSON.parse(line) as T);
	}

	// -- faux script queue ---------------------------------------------------

	/** Enqueue one scripted turn for the offline `faux` provider. */
	pushScript(script: string): void {
		this.disk.append(this.fauxPath, `${JSON.stringify(script)}\n`);
	}

	/** Pop the next scripted turn, if any. */
	shiftScript(): string | undefined {
		const lines = (this.disk.read(this.fauxPath) ?? "").split("\n").filter((line) => line.trim());
		const first = lines.shift();
		if (first === undefined) return undefined;
		this.disk.write(this.fauxPath, lines.map((line) => `${line}\n`).join(""));
		return JSON.parse(first) as string;
	}
}

// -- buffer helpers -----------------------------------------------------------

/**
 * Append text (possibly multi-line) to a window's buffer, capped at the top.
 *
 * Nothing is wrapped or clipped: there is no screen width to clip against, and
 * a long line simply costs more of the window's token budget than a short one.
 */
export function push(win: WindowState, text: string): void {
	for (const raw of text.split("\n")) win.lines.push(raw.replace(/\t/g, "    "));
	if (win.lines.length > MAX_BUFFER_LINES) {
		win.lines.splice(0, win.lines.length - MAX_BUFFER_LINES);
	}
	// `scroll` is left alone: a window that was scrolled back stays put, one
	// that was following its anchor keeps following.
}

/** Replace a window's whole buffer (editor reopening a file, browser navigating). */
export function replaceBuffer(win: WindowState, text: string): void {
	win.lines = [];
	win.scroll = 0;
	push(win, text);
}
