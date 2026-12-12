/** Per-step frames: what the screen looked like, and what the agent did to it.
 *
 * A frame is captured *before* the actions are applied, so it is literally what
 * the model was looking at when it decided. Replaying frames in order therefore
 * animates the workspace the way the agent experienced it: this screen, this
 * decision, the next screen.
 *
 * Geometry is recorded for every window, on-screen or not, because the whole
 * point is to see windows leave and re-enter the context.
 */

import { type Action, ctxOf, getApp } from "./app.ts";
import type { ContextMode } from "./context.ts";
import { composited, estimateTokens, paintOrder, renderBlock } from "./render.ts";
import { hasMachine } from "./store.ts";
import type { Workspace } from "./workspace.ts";

export interface FrameWindow {
	id: string;
	app: string;
	/**
	 * The window's own title, as `win.title`. Frames written before 2026-09-09
	 * stored the title *or* the status here, whichever the bar showed, so in
	 * those `title` may equal `holding`; a reader that hides one when they match
	 * draws both generations right.
	 */
	title: string;
	/** The window's declared token budget. */
	budget: number;
	/** What it actually spent this turn. */
	cost: number;
	/** Position in the order the windows opened, 0-based. */
	column: number;
	/** Position in the *prompt*, 0-based — the paint order for this turn. */
	paint: number;
	onScreen: boolean;
	locked: boolean;
	focused: boolean;
	/** Total lines in the buffer, versus the visible range. */
	buffered: number;
	from: number;
	to: number;
	/**
	 * The block under the title bar, as the model read it: the app's chrome,
	 * the "⋮ N line(s) above" markers and the content between them, or the body
	 * an app laid out for itself, or the one line a collapsed window stood down
	 * to. Empty for a window that was not in the prompt. Frames from before
	 * 2026-09-09 hold only the buffer slice — no chrome, no markers.
	 */
	lines: string[];
	/** What this window contributed to this turn's prompt. */
	tokens: number;
	/** Its share when budgets are divided — the flex weight. */
	weight: number;
	/** Pinned to a size by `resize`, or null when it shares. */
	fixed: number | null;
	/** The step at which this window's rendered block last moved. */
	changedAt: number;
	/**
	 * What the app is holding, in its own terms — the editor's open regions, the
	 * terminal's command count, the tasks still open. The geometry says how big a
	 * window is; this says what is *in* it, which is the part a person watching
	 * the run actually wants to follow.
	 */
	holding: string;
	/** Stood down to one line this turn. */
	collapsed?: boolean;
	/**
	 * The window as its app projects it for a person, and its full buffer.
	 *
	 * `lines` is only the slice that reached the model, because that is what a
	 * prompt reconstruction needs. A GUI drawing the window *as that app* needs
	 * what the window holds — the file, the command, the plan — and which of it
	 * was off-screen. Older frames omit these; the reader then has only the slice.
	 */
	data?: unknown;
	buffer?: string[];
}

export interface Frame {
	step: number;
	at: number;
	viewport: { budget: number };
	/** What the screen's header named; older frames omit it. */
	workdir?: string;
	/** The apps enabled at the time, so the apps block can be drawn again; older frames omit it. */
	apps?: string[];
	windows: FrameWindow[];
	promptTokens: number;
	systemTokens: number;
	thinking: string;
	text: string;
	actions: Action[];
	/**
	 * Whether this step ended the agent's turn: it yielded, or stopped without
	 * a call and was not held. A run whose last step did not end it was cut off
	 * by its host's step limit. Frames from before 2026-10-27 omit it.
	 */
	ended?: boolean;
	/** Windows repainted since the previous prompt. */
	damaged: string[];
	reusablePrefixTokens: number;
	reusablePrefixShare: number;
	/**
	 * How the screen reached the model: the strategy, the tokens new this step,
	 * and whether the screen went whole. Frames from before 2026-09-13 omit it
	 * and were all fresh; frames from before 2026-11-28 may name the retired
	 * `incremental` strategy, with how many of the model's own answers a repaint
	 * kept (`kept`).
	 */
	context?: { mode: ContextMode | "incremental"; sent: number; painted: boolean; kept?: number };
	/**
	 * What the provider counted. The prompt is `input + cacheRead + cacheWrite`;
	 * frames from before 2026-10-24 omit `cacheWrite`, which on Claude is most
	 * of the screen, and `usage.jsonl` beside them has it.
	 */
	usage?: { input: number; output: number; cacheRead: number; cacheWrite?: number; cost: number };
	/**
	 * The provider's id for the answer (OpenRouter's `gen-…`), when it gave one:
	 * what the service billed is looked up by it. `usage.cost` is the catalog's
	 * price times the tokens, which is not what every route charges. Only the
	 * last try of a step asked more than once. Frames from before 2026-10-27
	 * omit it.
	 */
	responseId?: string;
}

/**
 * Every window of the workspace, described once and for all.
 *
 * This is the one place a window is turned into a record: the frame writer
 * takes it as is, and a GUI drawing the live workspace maps the same record
 * to its own shape — so a step scrubbed back to and the step under way are
 * described by the same code, and cannot disagree about what the model saw.
 */
export function describeWindows(ws: Workspace): FrameWindow[] {
	ws.allocateBudgets();
	const onScreen = new Set(ws.onScreen().map((w) => w.id));
	// Where each window actually landed in the prompt this turn. Recomputed here
	// rather than stored, exactly as the renderer does it.
	const painted = new Map(
		paintOrder(ws, composited(ws), ws.data.config.order ?? "stable").map((win, index) => [win.id, index]),
	);
	return ws.windows.map((win) => {
		const app = getApp(win.app);
		const ctx = ctxOf(ws, "agent", app);
		const { body, view } = renderBlock(ws, win);
		// Must match `composited()`: every window is in the prompt.
		const rendered = onScreen.has(win.id);
		return {
			id: win.id,
			app: win.app,
			title: win.title,
			budget: win.budget,
			cost: rendered ? view.cost : 0,
			column: ws.sequence.findIndex((w) => w.id === win.id),
			paint: painted.get(win.id) ?? -1,
			onScreen: rendered,
			locked: win.locked,
			focused: ws.data.focus === win.id,
			buffered: view.total,
			from: view.from,
			to: view.to,
			lines: rendered ? body : [],
			tokens: rendered ? estimateTokens(body.join("\n")) : 0,
			weight: win.weight,
			fixed: win.fixed,
			changedAt: win.changedAt,
			holding: app.status?.(win, ctx) ?? "",
			collapsed: Boolean(win.collapsed),
			data: app.snapshot?.(win, { ...ctx, view: { from: view.from, to: view.to, total: view.total, cost: view.cost } }),
			buffer: [...win.lines],
		};
	});
}

/** Snapshot the current screen. `step` is the step this screen led to. */
export function captureFrame(
	ws: Workspace,
	step: number,
): Omit<Frame, "thinking" | "text" | "actions" | "usage" | "damaged" | "reusablePrefixTokens" | "reusablePrefixShare"> {
	return {
		step,
		at: Date.now(),
		viewport: { ...ws.data.viewport },
		...(hasMachine(ws.store) ? { workdir: ws.data.config.workdir } : {}),
		apps: [...ws.data.config.apps],
		windows: describeWindows(ws),
		promptTokens: 0,
		systemTokens: 0,
	};
}
