/** Rendering the workspace into the prompt.
 *
 * This module *is* the experiment. Everything the model sees each turn comes out
 * of `renderWorkspace` — one snapshot of the visible windows — so the context is
 * bounded by what the windows are allowed to spend, not by how long the agent
 * has been working.
 *
 * The unit is the **token**, everywhere. A context is a one-dimensional
 * sequence: there is no screen, so there are no rows to count and no width to
 * clip against. A window declares a token budget; its content is filled in from
 * its anchor until that budget is spent, and the rest stays in the buffer. The
 * same rule applies to structure *inside* a window — an editor's peek at a
 * background tab is a token allowance, not a line count.
 */

import { createHash } from "node:crypto";
import { type Ctx, ctxOf, enabledApps, getApp, hasApp, pinRoom, toolName, usageOf } from "./app.ts";

type AnyApp = ReturnType<typeof getApp>;

import { hasMachine } from "./store.ts";
import type { Frame, FrameWindow } from "./trajectory.ts";
import type { Order, WindowState, Workspace } from "./workspace.ts";

/**
 * Cheap, provider-agnostic token estimate.
 *
 * Everything here is budgeted with this, not with a real tokenizer, so the
 * numbers are consistent with each other but only approximately right against
 * any given model's billing.
 */
export function estimateTokens(text: string): number {
	return Math.max(1, Math.ceil(text.length / 4));
}

/** What one line costs once its newline is counted. */
export function lineCost(line: string): number {
	return Math.max(1, Math.ceil((line.length + 1) / 4));
}

/**
 * The longest line drawn whole. One line of minified JSON or base64 is a
 * whole screen on its own, and a screen that overflows the model's window is
 * a run that ends — so a line is cut where it is drawn, and says so.
 */
const MAX_LINE_CHARS = 4000;

function clip(line: string, chars: number): string {
	if (line.length <= chars) return line;
	return `${line.slice(0, chars)} … [line cut: ${line.length - chars} more chars]`;
}

/** Fill lines from an array until `budget` tokens are spent. The first line always shows, cut to fit if it must. */
export function takeWithin(lines: string[], budget: number): string[] {
	const out: string[] = [];
	let left = budget;
	for (const whole of lines) {
		let line = clip(whole, MAX_LINE_CHARS);
		if (lineCost(line) > left) {
			if (out.length) break;
			line = clip(line, Math.max(80, left * 4 - 48));
		}
		out.push(line);
		left -= lineCost(line);
	}
	return out;
}

/** The slice of a window's buffer that is currently on screen. */
export interface Slice {
	lines: string[];
	/** 1-based inclusive line numbers, for the title bar. */
	from: number;
	to: number;
	total: number;
	above: number;
	below: number;
	/** What the slice costs, in tokens. */
	cost: number;
}

/** Fixed lines an app draws under the title bar; they spend the budget too. */
function chromeOf(win: WindowState, ctx: Ctx): string[] {
	return getApp(win.app).chrome?.(win, ctx) ?? [];
}

export function slice(win: WindowState, ctx: Ctx): Slice {
	return sliceUnder(win, chromeOf(win, ctx));
}

/**
 * The slice a window shows under these fixed lines. For an app whose chrome
 * depends on what the content leaves out of sight, so it can ask before
 * deciding what to draw.
 */
export function sliceUnder(win: WindowState, chrome: string[]): Slice {
	const total = win.lines.length;
	const overhead = chrome.reduce((sum, line) => sum + lineCost(line), 0) + TITLE_BAR_ALLOWANCE;
	const budget = Math.max(MIN_CONTENT_TOKENS, win.budget - overhead);

	let lines: string[];
	let start: number;
	if (win.anchor === "bottom") {
		// Fill backwards from the tail, then flip: the newest content is what a
		// log-shaped window is for.
		const end = Math.max(0, total - win.scroll);
		const taken = takeWithin(win.lines.slice(0, end).reverse(), budget).reverse();
		start = end - taken.length;
		lines = taken;
	} else {
		start = Math.max(0, Math.min(win.scroll, Math.max(0, total - 1)));
		lines = takeWithin(win.lines.slice(start), budget);
	}
	const end = start + lines.length;
	return {
		lines,
		from: total === 0 ? 0 : start + 1,
		to: end,
		total,
		above: start,
		below: Math.max(0, total - end),
		cost: lines.reduce((sum, line) => sum + lineCost(line), 0),
	};
}

/** Rough allowance for the title bar, so a window's budget covers its own chrome. */
const TITLE_BAR_ALLOWANCE = 20;

/** However tight the budget, a window shows something. */
const MIN_CONTENT_TOKENS = 12;

/** What a title bar is made of, whichever side of the record it is read from. */
export interface Bar {
	id: string;
	app: string;
	title: string;
	/** What the app says it is holding; left off the bar when it merely repeats the title. */
	status: string;
	locked: boolean;
	/** The single-buffer "ln from-to/total" — absent for a collapsed window, or an app that owns its body. */
	range?: Pick<Slice, "from" | "to" | "total">;
}

/**
 * The title bar. One function for the live render and the replay of a
 * recorded frame, so "as the model saw it" is the same bytes the model saw.
 * `range` is omitted for an app that owns its body (the editor holds several
 * files, so one line range is a fiction).
 */
export function titleBar({ id, app, title, status, locked, range }: Bar): string {
	// `w7` is the whole of a window's identity: assigned when it opens, never
	// reused, never renumbered. The bar used to also carry `#N`, the window's
	// current place in the sequence — which is a fact about *everything else*, so
	// closing one window rewrote the title of every window after it, and a title
	// sits in front of its own content. An immutable name costs nothing to keep
	// still; a position cannot be kept still by anyone.
	const bits = [`${id} ${app}`];
	if (title) bits.push(title);
	// Apps whose status *is* their title shouldn't say it twice.
	if (status && status !== title) bits.push(status);
	if (range) bits.push(range.total ? `ln ${range.from}-${range.to}/${range.total}` : "empty");
	// No token readout, and no focus marker.
	//
	// Both existed to inform controls the agent has never once reached for: across
	// 69 benchmark runs and 2019 tool calls, `resize`, `scroll_window` and
	// `focus` were called zero times each. What they did do was
	// change. A window's budget is reallocated every render, so any window whose
	// demand moved rewrote every other window's title bar — and a title sits *in
	// front of* its own content, so a bar that twitches throws away the whole
	// window behind it. In the terminal, which is 55% of a typical screen and
	// appends on nearly every step, that one line was costing the entire
	// scrollback below it.
	// Locked says one thing and it is about `close`: this window will refuse.
	if (locked) bits.push("locked");
	return `─── ${bits.join(" · ")} ───`;
}

/** Whether this window's bar carries a line range: not when collapsed, not for an app that owns its body. */
function ranged(collapsed: boolean, app: string): boolean {
	// A frame may name an app that is no longer registered; then the bar keeps
	// the range, which is the common case.
	return !collapsed && !(hasApp(app) && getApp(app).body);
}

/** Why a window is one line: the words every collapsed line carries, so an app's own reads the same. */
export const NO_ROOM = "no room to show it";

/**
 * What a window says for itself when it stands down to one line. It has to
 * name what is behind it and the way back, because from the agent's side a
 * collapsed window and a lost one look the same.
 */
function collapsedLine(app: AnyApp, win: WindowState, ctx: Ctx): string {
	if (app.collapsed) return app.collapsed(win, ctx);
	const what = win.title || app.name;
	return `${what} · ${win.lines.length} line(s) — ${NO_ROOM}; \`focus ${win.id}\` to bring it back`;
}

/**
 * One window's block, split where a record splits it: the bar, and the body
 * the model read under it. `view` is the buffer slice the body was cut from —
 * also computed for an app that owns its body, because a snapshot still marks
 * what of the buffer was on screen.
 */
export function renderBlock(ws: Workspace, win: WindowState): { bar: string; body: string[]; view: Slice } {
	const app = getApp(win.app);
	const ctx = ctxOf(ws, "agent", app);
	const view = slice(win, ctx);
	const collapsed = Boolean(win.collapsed);
	const bar = titleBar({
		id: win.id,
		app: win.app,
		title: win.title,
		status: app.status?.(win, ctx) ?? "",
		locked: win.locked,
		range: ranged(collapsed, win.app) ? view : undefined,
	});
	// What the person pinned is drawn whatever else the window can afford: the
	// allocator paid for it before dividing the screen.
	const pins = app.pinned?.(win, ctx, pinRoom(ws)) ?? [];
	// Collapsed: the screen could not afford this window's full form.
	if (collapsed) return { bar, body: [...pins, collapsedLine(app, win, ctx)], view };
	// An app may own its whole body given the now-known budget — the editor lays
	// out several files this way, each with a share, rather than one file and a
	// sliver of the rest.
	if (app.body) return { bar, body: [...pins, ...app.body(win, ctx)], view };
	const out = [...pins, ...chromeOf(win, ctx)];
	// A window that is short of its own content because it hit its *ceiling* —
	// rather than because the screen is crowded — has to say how to get past the
	// ceiling. Every other hiding in this layout names its way back (a collapsed
	// window names `focus`), and a log quietly missing its oldest entries is the
	// one the agent is least able to notice: what it cannot see there is what it
	// did, which is exactly what it consults the log to find out.
	const ceiling = app.defaults?.maxContent ?? 0;
	const capped = ceiling > 0 && win.budget >= ceiling && view.above > 0;
	if (view.above) out.push(`⋮ ${view.above} line(s) above${capped ? ` — \`resize ${win.id}\` to see all of it` : ""}`);
	out.push(...view.lines);
	if (view.below) out.push(`⋮ ${view.below} line(s) below`);
	return { bar, body: out, view };
}

/** One window as a block of text: title bar, the app's chrome, then content. */
export function renderWindow(ws: Workspace, win: WindowState): string[] {
	const { bar, body } = renderBlock(ws, win);
	return [bar, ...body];
}

/**
 * The installed apps and their verbs, as a block at the top of the screen.
 *
 * On the screen rather than in the system prompt because it changes when an
 * app is installed, and the prompt must not: the catalog is a window's worth
 * of text in front of the windows, and installing an app repaints it alone.
 */
export function appsBlock(ws: Workspace): string[] {
	return appsBlockFor(ws.data.config.apps);
}

/** The apps block for a set of enabled app names — the live screen's, or a frame's. */
export function appsBlockFor(names: string[]): string[] {
	const installed = enabledApps(names).filter((app) => app.installable);
	if (!installed.length) return [];
	const lines = [
		`─── apps · ${installed.length} installed · \`app(name, "verb …")\` drives them, \`args={…}\` for what is not a word ───`,
	];
	for (const app of installed) {
		lines.push(`${app.name} — ${app.summary}`);
		for (const verb of app.verbs) lines.push(`  ${usageOf(verb)} — ${verb.description.split(/(?<=\.)\s/)[0]}`);
	}
	return lines;
}

/** Windows in this turn's prompt: all of them. */
export function composited(ws: Workspace): WindowState[] {
	return ws.onScreen();
}

/**
 * Paint order.
 *
 * A compositor may paint in any order it likes; what it must not do is disturb
 * what is already correct. The same applies to a prompt: cached tokens are only
 * reusable while they stay a byte-identical *prefix*. So the least recently
 * damaged windows go first and freshly changed ones go last, where a change
 * costs one cache miss instead of invalidating everything behind it.
 *
 * Every window sorts by this rule, including the ones the agent cannot close.
 * Notes and a plan are typically the *stillest* things on a screen, so a rule
 * that exempted them was spending their earned place in the prefix on a
 * guarantee they never needed.
 */
export function paintOrder(ws: Workspace, windows: WindowState[], order: Order): WindowState[] {
	if (order === "spatial") return windows;
	const position = new Map(ws.windows.map((win, index) => [win.id, index]));
	// A window that changes by its nature — a terminal, growing on every command —
	// sorts behind the ones that change by circumstance, whatever the damage
	// record says this turn. Damage can only notice such a window moved *after*
	// it moved, and by then it has already displaced everything behind it. This
	// is the console docked at the bottom of an IDE: not a judgement about how
	// noisy it has been lately, a decision about where noise belongs.
	const rank = (win: WindowState): number => (paintsLast(ws, win) ? 1 : 0);
	return [...windows].sort(
		(a, b) => rank(a) - rank(b) || a.changedAt - b.changedAt || (position.get(a.id) ?? 0) - (position.get(b.id) ?? 0),
	);
}

/**
 * Whether this window belongs at the end, behind everything that holds still.
 *
 * The flag is the app's, except where it cannot be: the conversation's change
 * rate is a fact about how the session is being run — handed one task, or talked
 * to — and the session is the only thing that knows which.
 */
function paintsLast(ws: Workspace, win: WindowState): boolean {
	const flag = getApp(win.app).defaults?.volatile;
	return flag === "interactive" ? ws.data.interactive === true : flag === true;
}

/** The complete prompt body: everything the model sees this turn. */
/**
 * The pictures on the screen, in paint order: every visible window whose app
 * has one to show. The screen's text carries a placeholder line for each, so a
 * model that takes text only still knows what it is not seeing.
 */
export function imagesOf(ws: Workspace): { mimeType: string; data: string; caption: string }[] {
	const out: { mimeType: string; data: string; caption: string }[] = [];
	for (const win of ws.onScreen()) {
		if (win.collapsed) continue;
		const app = getApp(win.app);
		const media = app.media?.(win);
		if (media)
			out.push({ mimeType: media.mimeType, data: media.data, caption: media.caption ?? `${win.id} ${win.app}` });
	}
	return out;
}

export function renderWorkspace(ws: Workspace): string {
	return renderScreen(ws).text;
}

/**
 * The screen, and the offset at which its tail begins: the first window that
 * paints last, or the status line when none does. Everything in front of the
 * tail is what is expected to hold still into the next step, which is where a
 * cache breakpoint written now gets read then.
 */
export function renderScreen(ws: Workspace): { text: string; tail: number } {
	// Budgets are shared out fresh each render, so the title bars and the slices
	// below all reflect the same, current allocation.
	ws.allocateBudgets();
	const config = ws.data.config;
	const visible = paintOrder(ws, composited(ws), config.order ?? "stable");
	const blocks = visible.map((win) => renderWindow(ws, win));

	// Everything above the windows must be invariant across steps, or the whole
	// body misses the cache on line one.
	// A runtime with no machine has no directory the agent could work in, and saying one would send it looking.
	const parts = screenBody(hasMachine(ws.store) ? config.workdir : undefined, appsBlock(ws), blocks);
	const before = parts.slice(0, -1).reduce((sum, part) => sum + part.length + 2, 0);
	const last = config.order === "spatial" ? -1 : visible.findIndex((win) => paintsLast(ws, win));
	const tail =
		last < 0
			? before + (parts[parts.length - 1]?.length ?? 0) + 2
			: before + blocks.slice(0, last).reduce((sum, block) => sum + block.join("\n").length + 2, 0);

	// The volatile globals live after the stable window prefix.
	//
	// The status line goes at the very end, because it carries the step number and
	// so changes on every single turn by construction. It used to sit between the
	// windows and the memory ones, which meant notes, tasks and the journal sat
	// behind a line that could never match — they were structurally excluded from
	// the reusable prefix no matter how still they held.
	parts.push(screenStatus(ws, visible, config.order !== "spatial").join("\n"));
	return { text: `${parts.join("\n\n").trimEnd()}\n`, tail };
}

/**
 * The status line and the warnings under it: the step, what the windows were
 * budgeted, and the two ways of going in circles the agent cannot see from
 * the inside. `ordered` adds the line explaining the paint order, which only
 * a screen painted in that order should carry.
 */
export function screenStatus(ws: Workspace, visible: WindowState[], ordered: boolean): string[] {
	const spent = visible.reduce((sum, win) => sum + win.budget, 0);
	const status = [
		`─── screen · step ${ws.data.step} · ${ws.windows.length} window(s) · ` +
			`~${spent}/${ws.data.viewport.budget} tok budgeted ───`,
	];
	if (ordered) {
		status.push("(windows above are ordered least-recently-changed first, not by when they opened)");
	}
	// A navigation loop is invisible from the inside: every screen looks like a
	// reasonable place to look next. Saying how long it has been since anything
	// actually changed is the cheapest way to make it visible.
	const idle = idleSteps(ws);
	if (idle >= 3) {
		status.push(
			`! nothing has changed in ${idle} steps — you have been looking, not acting. ` +
				`Make the next concrete change, or say what is blocking you.`,
		);
	}
	// A busier loop that idle misses: the same call made again and again with the
	// same result. Each action "changes" something, so idle stays at zero, but the
	// agent is circling. This is the failure that runs a task to the step cap.
	const loop = stall(ws);
	if (loop.repeats >= STALL_WARN) {
		status.push(
			`! \`${loop.label}\` has run ${loop.repeats} times with the same result — repeating it will not ` +
				`change the outcome. Try a different approach, or if the task cannot be finished, say so.`,
		);
	}
	return status;
}

/** The header, the apps and the windows: everything on the screen above the status line. */
function screenBody(workdir: string | undefined, apps: string[], blocks: string[][]): string[] {
	const parts: string[] = [workdir === undefined ? "WORKSPACE" : `WORKSPACE · workdir ${workdir}`];
	if (apps.length) parts.push(apps.join("\n"));
	if (blocks.length) parts.push(blocks.map((block) => block.join("\n")).join("\n\n"));
	else parts.push("(no windows — `open` one)");
	return parts;
}

/**
 * The screen a recorded frame was looking at, assembled the way the live one
 * was: the same header, the same apps block, the same title bars over the
 * same bodies, in paint order.
 *
 * What is missing is the status line. It carries the step, the budget and the
 * idle and stall warnings, and the warnings are read off the workspace's
 * action history, which a frame does not record — so rather than invent a
 * status line that says less than the real one did, the replay ends where
 * the windows end. A frame from before `workdir` and `apps` were recorded
 * renders a bare `WORKSPACE` header and no apps block, for the same reason.
 */
export function renderFrame(frame: Pick<Frame, "windows"> & Partial<Pick<Frame, "workdir" | "apps">>): string {
	const visible = frame.windows.filter((win) => win.onScreen).sort((a, b) => a.paint - b.paint);
	const blocks = visible.map(frameBlock);
	const parts = screenBody(frame.workdir, frame.apps ? appsBlockFor(frame.apps) : [], blocks);
	return `${parts.join("\n\n").trimEnd()}\n`;
}

/** A recorded window's block, as the model read it: its bar over its lines. */
export function frameBlock(win: FrameWindow): string[] {
	return [titleBar(barOfFrame(win)), ...win.lines];
}

/**
 * A recorded window's bar. Old frames stored `title` as the title *or* the
 * status, whichever the bar showed; those read back as a title that equals
 * `holding`, which `titleBar` prints once, as the live bar did.
 */
function barOfFrame(win: FrameWindow): Bar {
	return {
		id: win.id,
		app: win.app,
		title: win.title,
		status: win.holding ?? "",
		locked: win.locked,
		range: ranged(Boolean(win.collapsed), win.app) ? { from: win.from, to: win.to, total: win.buffered } : undefined,
	};
}

/** Steps since anything with consequences happened. */
function idleSteps(ws: Workspace): number {
	const last = ws.data.lastChangeStep;
	if (last === null) return ws.data.step;
	return ws.data.step - last;
}

/** How many recent actions to look back over for a stall. */
const STALL_WINDOW = 20;
/** Identical repeats that earn a warning in the render… */
const STALL_WARN = 3;
/** …the count from which the repeated call itself is refused (`applyAction`)… */
export const STALL_REFUSE = 6;
/** How a refused repeat's note begins, so the stall detector can count it with the call it repeated. */
export const REFUSED = "[refused]";
/** …and the count at which the loop gives up rather than run to the step cap. */
export const STALL_STOP = 12;

/**
 * The most-repeated recent action and how many times it recurred *identically*.
 *
 * Identity is tool, arguments, and result together: re-running a test after a
 * fix produces a different note (fail → pass) and does not count, but running
 * the same command and getting the same output again does. That is the precise
 * shape of a stall — motion without progress — and it is invisible to
 * `idleSteps`, which only asks whether *something* changed, not whether the same
 * nothing keeps happening.
 *
 * A call that ended the turn is not a repeat: each `wait` is answered by what
 * the person does next. Counted, six short exchanges in twenty actions made
 * the next `wait` a stall, and the guard refused it — on the hybrid's
 * household day (2026-10-27) as the agent's first call on a new request.
 * Nor is a `wait` the turn refused: whether a turn may end is the turn's to
 * say (`turn.ts`). Counted, a turn held open four times on a task the person
 * asked to be done quietly made the next one's `wait` a stall — on the
 * streaming yardstick (2026-10-27), two quiet tasks in a row locked it out.
 */
export function stall(ws: Workspace): { repeats: number; label: string; tool: string; args: string } {
	const recent = ws.data.recent.slice(-STALL_WINDOW);
	const yielding = new Set(
		enabledApps(ws.data.config.apps).flatMap((app) =>
			app.verbs.filter((verb) => verb.yields).map((verb) => toolName(app, verb)),
		),
	);
	const counts = new Map<string, { n: number; tool: string; args: string }>();
	for (const entry of recent) {
		if (entry.note.startsWith(REFUSED) || yielding.has(entry.tool)) continue;
		const key = JSON.stringify([entry.tool, entry.args, entry.note]);
		const seen = counts.get(key) ?? { n: 0, tool: entry.tool, args: entry.args };
		seen.n += 1;
		counts.set(key, seen);
	}
	// A refused repeat counts with the call it repeated: the stall did not end
	// because the world declined to run it again.
	for (const entry of recent) {
		if (!entry.note.startsWith(REFUSED)) continue;
		let group: { n: number; tool: string; args: string } | undefined;
		for (const seen of counts.values()) {
			if (seen.tool === entry.tool && seen.args === entry.args && (!group || seen.n > group.n)) group = seen;
		}
		if (group) group.n += 1;
	}
	let best = { n: 0, tool: "", args: "" };
	for (const seen of counts.values()) if (seen.n > best.n) best = seen;
	const args = best.args.length > 48 ? `${best.args.slice(0, 47)}…` : best.args;
	return { repeats: best.n, label: `${best.tool}(${args})`, tool: best.tool, args: best.args };
}

/**
 * Record what each window rendered to, and stamp the ones that moved.
 *
 * Called right after the prompt for a step is built, so the next step's paint
 * order reflects exactly what changed during this one.
 */
export function trackDamage(ws: Workspace, step: number): string[] {
	ws.allocateBudgets();
	const damaged: string[] = [];
	for (const win of composited(ws)) {
		const hash = createHash("sha1").update(renderWindow(ws, win).join("\n")).digest("hex").slice(0, 12);
		if (hash === win.blockHash) continue;
		win.blockHash = hash;
		win.changedAt = step;
		damaged.push(win.id);
	}
	return damaged;
}

// -- instrumentation ----------------------------------------------------------

export interface CostRow {
	id: string;
	app: string;
	visible: boolean;
	budget: number;
	buffered: number;
	tokens: number;
	bufferTokens: number;
}

/**
 * What each window costs this turn, versus what its whole buffer would cost —
 * i.e. what a message list would have kept.
 */
export function costs(ws: Workspace): { rows: CostRow[]; rendered: number; ifUnbounded: number } {
	const shown = new Set(composited(ws).map((w) => w.id));
	const rows = ws.windows.map((win) => ({
		id: win.id,
		app: win.app,
		visible: shown.has(win.id),
		budget: win.budget,
		buffered: win.lines.length,
		tokens: shown.has(win.id) ? estimateTokens(renderWindow(ws, win).join("\n")) : 0,
		bufferTokens: estimateTokens(win.lines.join("\n")),
	}));
	return {
		rows,
		rendered: estimateTokens(renderWorkspace(ws)),
		ifUnbounded: rows.reduce((sum, row) => sum + row.bufferTokens, 0),
	};
}
