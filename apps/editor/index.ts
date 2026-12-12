/** editor — one window per file the agent has touched.
 *
 * The agent does not open tabs or switch between them; it calls `read`, `write`
 * or `edit` with a path, and the OS puts the result in a window for that file.
 * Cost control belongs in the *render*, not in the interaction.
 *
 * One file per window, never several in one. A window describing several files
 * needs a title that names *which* file and *how many*, and both change on every
 * read — and a title sits in front of its own content, so reading a sixth file
 * rewrote the five before it. Measured: the reusable prefix fell from 19% to 5%
 * as the agent worked. One file per window makes the header an immutable fact
 * about one thing, which is the property the whole screen wants.
 *
 *     ─── w4 editor · data.py · ln 34/40, 2 regions ───
 *      12│    return quantity * unit_price
 *     ⋯ 8 line(s) not shown ⋯
 *      49│def total(rows):
 */

import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, extname } from "node:path";
import {
	type ActCtx,
	type AppDef,
	appState,
	empty,
	human,
	lineCost,
	NO_ROOM,
	relativeTo,
	resolvePath,
	SNAPSHOT_LINES,
	stateString,
	Type,
	takeWithin,
	type Verb,
	verb,
	type WindowState,
} from "@bottega/core/app.ts";

/** Lines of context shown around the region an operation touched. */
const AROUND = 6;

/** Below this the pane is a tease; the name and a way back are worth more. */
const MIN_USEFUL = 900;

/** Rough allowance the window keeps for its own title bar. */
const TITLE_ALLOWANCE = 20;

/**
 * A region of a file the agent has looked at, as a half-open line range.
 *
 * Two reads at different offsets are two regions, not one that replaced the
 * other — the same thing a person does when they split a window to see a call
 * site and its definition at once. The agent has no memory outside this screen,
 * so a region it asked for is a region it still needs.
 */
interface Span {
	from: number;
	to: number;
}

/** Regions this close together are one region; the gap is not worth a marker. */
const SPAN_JOIN = 4;

interface FileState {
	path: string;
	lines: string[];
	spans: Span[];
	/** The file is a picture: its bytes, base64, for a model that can look; the lines stand in for it. */
	image?: { mimeType: string; data: string; bytes: number };
	/** The file on disk as this window last read or wrote it, to notice a change made elsewhere. */
	seen?: { mtime: number; size: number };
	/** Set when the file changed under the window, by a command or a person, until the window next reads or writes it. */
	disk?: "changed" | "deleted";
}

/** Files read as pictures rather than text, by extension. */
const IMAGE_TYPES: Record<string, string> = {
	".png": "image/png",
	".jpg": "image/jpeg",
	".jpeg": "image/jpeg",
	".gif": "image/gif",
	".webp": "image/webp",
};
/** Larger than this is not sent: providers refuse it, and the screen should not carry it. */
const MAX_IMAGE_BYTES = 4 * 1024 * 1024;

/** What an editor window keeps: the file, and where paths are shown from. */
type State = {
	/** The working directory, so a title is `src/utils.py` and not an absolute path or a basename naming two windows. */
	home: string;
	file: FileState;
};

/** The file state, made when missing: a workspace saved before this shape existed still opens. */
function file(win: WindowState): FileState {
	return appState<FileState>(
		win,
		"file",
		() => ({ path: "", lines: [], spans: [] }),
		(value) => typeof value === "object" && value !== null && Array.isArray((value as FileState).lines),
	);
}

/** Which file a window is showing, or "" if it is not an editor or is empty. */
export function pathOf(win: WindowState): string {
	return win.app === "editor" ? file(win).path : "";
}

/** The name a person knows the file by: relative to the working directory when it is under it. */
function nameOf(win: WindowState, path: string): string {
	const home = stateString(win, "home");
	return home ? relativeTo(home, path) : basename(path);
}

/** Clamp to the file, drop the empty, merge what overlaps or nearly touches. */
function normalise(spans: Span[], total: number): Span[] {
	const clamped = spans
		.map((s) => ({ from: Math.max(0, Math.min(s.from, total)), to: Math.max(0, Math.min(s.to, total)) }))
		.filter((s) => s.to > s.from)
		.sort((a, b) => a.from - b.from);
	const out: Span[] = [];
	for (const span of clamped) {
		const last = out[out.length - 1];
		// Overlapping or near-adjacent regions become one, so a file read in two
		// passes does not render the same lines twice under the same numbers.
		if (last && span.from <= last.to + SPAN_JOIN) last.to = Math.max(last.to, span.to);
		else out.push({ ...span });
	}
	return out.length ? out : total > 0 ? [{ from: 0, to: total }] : [];
}

/**
 * Slide a region over the file, keeping its length — what `scroll_window` does.
 *
 * Only the first region moves. Scrolling is a request to look at a neighbouring
 * part of the thing you are looking at, and with one file per window "the thing"
 * is unambiguous; the later regions are places the agent asked for by name and
 * has no reason to lose because it scrolled somewhere else.
 */
function shifted(span: Span, by: number, total: number): Span {
	if (!by) return span;
	const length = span.to - span.from;
	const from = Math.max(0, Math.min(span.from + by, Math.max(0, total - 1)));
	return { from, to: Math.min(total, from + length) };
}

/** One region's numbered lines within a budget, and what it left out. */
function renderSpan(state: FileState, span: Span, budget: number): string[] {
	const total = state.lines.length;
	const width = String(Math.max(1, total)).length;
	const from = Math.max(0, Math.min(span.from, Math.max(0, total - 1)));
	const wanted = Math.max(0, span.to - from);
	// A line costs at least one token, so no more than `budget` of them can ever
	// fit — number only that many rather than the whole tail of a huge region.
	const numbered = state.lines
		.slice(from, from + Math.min(wanted, Math.max(1, budget)))
		.map((line, i) => `${String(from + i + 1).padStart(width)}│${line.replace(/\t/g, "    ")}`);
	const shown = takeWithin(numbered, Math.max(1, budget));
	const rest = wanted - shown.length;
	return rest > 0 ? [...shown, `⋯ ${rest} line(s) below, not shown ⋯`] : shown;
}

/** What a region costs drawn whole: its numbered lines, as `renderSpan` draws them. */
function spanCost(state: FileState, span: Span): number {
	const width = String(Math.max(1, state.lines.length)).length;
	return state.lines
		.slice(span.from, span.to)
		.reduce(
			(sum, line, i) => sum + lineCost(`${String(span.from + i + 1).padStart(width)}│${line.replace(/\t/g, "    ")}`),
			0,
		);
}

/**
 * A window's budget across its regions. The allocator granted the window what
 * its regions add up to, so each gets what it costs when they fit; when they
 * do not, the small ones are drawn whole and the large ones cut to one common
 * size. An even split cut the longer region however much room the window had.
 */
function regionBudgets(costs: number[], budget: number): number[] {
	const out = costs.map(() => 0);
	let left = budget;
	const order = costs.map((_, i) => i).sort((a, b) => (costs[a] ?? 0) - (costs[b] ?? 0));
	order.forEach((i, k) => {
		const share = Math.floor(left / (order.length - k));
		out[i] = Math.max(4, Math.min(costs[i] ?? 0, share));
		left -= out[i] ?? 0;
	});
	return out;
}

/**
 * Every region in order, each within its budget, with the lines skipped between
 * two of them marked so a jump is never mistaken for a cut. The first region is
 * the one `scroll` slides.
 */
function renderRegions(state: FileState, budget: number | number[], scroll = 0): string[] {
	const total = state.lines.length;
	return state.spans.flatMap((span, i) => {
		const before = state.spans[i - 1];
		const gap = before ? [`⋯ ${span.from - before.to} line(s) not shown ⋯`] : [];
		const own = typeof budget === "number" ? budget : (budget[i] ?? 4);
		return [...gap, ...renderSpan(state, i === 0 ? shifted(span, scroll, total) : span, own)];
	});
}

/** Remember the file as it is on disk now, so a later change by anything else is noticed. */
function stamp(state: FileState): void {
	try {
		const { mtimeMs, size } = statSync(state.path);
		state.seen = { mtime: mtimeMs, size };
	} catch {
		state.seen = undefined;
	}
	state.disk = undefined;
}

/** Settle the window after its content changed. */
function refresh(win: WindowState): void {
	const state = file(win);
	state.spans = normalise(state.spans, state.lines.length);
	// Set once, from the file this window was opened for, and never followed
	// anywhere: a window is one file for its whole life. The path relative to
	// the working directory, not the basename: `close` resolves a name against
	// titles, and `src/utils.py` and `tests/utils.py` must not share one.
	win.title = state.path ? nameOf(win, state.path) : "(empty)";
	// The flat buffer is what `scroll_window` and the off-screen listing read.
	win.lines = renderRegions(state, Number.MAX_SAFE_INTEGER);
	// A read or an edit re-anchors the view on what it just touched.
	win.scroll = 0;
}

/**
 * Read a file, or a region of one, into this window.
 *
 * The same file read twice at different places keeps *both* regions. The agent
 * remembers nothing outside this screen, so dropping the first look is dropping
 * the reason it read the second.
 */
export function showFile(win: WindowState, path: string, offset?: number, limit?: number): string {
	if (!existsSync(path) || !statSync(path).isFile()) throw new Error(`not a readable file: ${path}`);
	const state = file(win);
	const mime = IMAGE_TYPES[extname(path).toLowerCase()];
	if (mime) {
		// A picture: one line on the screen says so, and the bytes go beside the
		// screen for a model that can look at them (`media`, below).
		const bytes = statSync(path).size;
		state.path = path;
		state.spans = [{ from: 0, to: 1 }];
		if (bytes > MAX_IMAGE_BYTES) {
			state.image = undefined;
			state.lines = [`(image ${basename(path)}, ${human(bytes)} — too large to show; convert or shrink it first)`];
			refresh(win);
			return `read ${basename(path)}: an image of ${human(bytes)}, too large to show`;
		}
		state.image = { mimeType: mime, data: readFileSync(path).toString("base64"), bytes };
		stamp(state);
		state.lines = [`(image ${basename(path)}, ${human(bytes)} — shown to you as a picture beside the screen)`];
		refresh(win);
		return `read ${basename(path)}: an image, ${human(bytes)}, shown as a picture`;
	}
	state.image = undefined;
	const body = readFileSync(path, "utf8").split("\n");
	const total = body.length;
	const fresh = state.path !== path;
	state.path = path;
	state.lines = body;
	stamp(state);

	const asked: Span =
		offset === undefined
			? { from: 0, to: total }
			: { from: Math.max(0, offset - 1), to: Math.min(total, Math.max(0, offset - 1) + (limit ?? 1)) };
	state.spans = normalise(fresh ? [asked] : [...state.spans, asked], total);
	refresh(win);

	const shown = state.spans.reduce((sum, s) => sum + (s.to - s.from), 0);
	const where = state.spans.length > 1 ? ` in ${state.spans.length} regions` : "";
	return `read ${basename(path)}, ${shown}/${total} line(s) shown${where}`;
}

/**
 * Write a file and show it. Creating and overwriting are the same operation.
 *
 * Overwriting reports what moved, not just how long the result is. An agent that
 * rewrites a file has otherwise no way to know whether it changed three lines or
 * dropped thirty, short of reading it back.
 */
export function writeFile(win: WindowState, path: string, content: string): string {
	const before = existsSync(path) ? readFileSync(path, "utf8").split("\n") : null;
	mkdirSync(dirname(path), { recursive: true });
	writeFileSync(path, content);
	const after = content.split("\n");
	showFile(win, path);
	if (!before) return `created ${basename(path)}, ${after.length} lines`;
	const kept = new Set(before);
	const added = after.filter((line) => !kept.has(line)).length;
	const now = new Set(after);
	const removed = before.filter((line) => !now.has(line)).length;
	const delta = added || removed ? ` (+${added} −${removed})` : " (unchanged)";
	return `wrote ${basename(path)}, ${after.length} lines${delta}`;
}

/** Focus the region an edit landed in, with a little context around it. */
function afterEdit(win: WindowState, line: number, replacement: string): void {
	const state = file(win);
	const grown = replacement ? replacement.split("\n").length : 0;
	state.spans = normalise(
		[...state.spans, { from: Math.max(0, line - AROUND), to: line + grown + AROUND }],
		state.lines.length,
	);
	refresh(win);
}

/** Replace an exact snippet, once or everywhere. */
export function editFile(win: WindowState, path: string, snippet: string, given: string, all = false): string {
	if (!existsSync(path)) throw new Error(`no such file: ${basename(path)}`);
	if (!snippet) throw new Error("edit needs `old` (the text to replace) or `offset`/`limit`");
	const body = readFileSync(path, "utf8");
	// A file with Windows line endings: the agent writes `\n` and sees no `\r`, so
	// its snippet would never match. Matched, and written back, in the file's own endings.
	const crlf = body.includes("\r\n") && !snippet.includes("\r");
	const old = crlf ? snippet.replaceAll("\n", "\r\n") : snippet;
	const replacement = crlf ? given.replaceAll("\n", "\r\n") : given;
	const at = body.indexOf(old);
	if (at < 0) throw new Error(`that text is not in ${basename(path)}${nearestHint(body, old)}`);
	if (!all && body.indexOf(old, at + 1) >= 0) {
		const times = body.split(old).length - 1;
		throw new Error(`\`old\` occurs ${times} times in ${basename(path)} — give more surrounding text, or pass \`all\``);
	}
	const next = all ? body.split(old).join(replacement) : body.slice(0, at) + replacement + body.slice(at + old.length);
	writeFileSync(path, next);
	const state = file(win);
	state.path = path;
	state.lines = next.split("\n");
	stamp(state);
	afterEdit(win, body.slice(0, at).split("\n").length - 1, replacement);
	const line = body.slice(0, at).split("\n").length;
	const more = all ? body.split(old).length - 2 : 0;
	return `edited ${basename(path)} at line ${line}${more > 0 ? ` and ${more} more` : ""}`;
}

/** Replace lines by number — the cheap edit, when the shape is already known. */
export function replaceLines(
	win: WindowState,
	path: string,
	offset: number,
	limit: number,
	replacement: string,
): string {
	if (!existsSync(path)) throw new Error(`no such file: ${basename(path)}`);
	const body = readFileSync(path, "utf8").split("\n");
	const from = Math.max(0, offset - 1);
	if (from >= body.length) {
		throw new Error(`${basename(path)} has ${body.length} line(s); offset ${offset} is past the end`);
	}
	const count = Math.max(0, Math.min(limit, body.length - from));
	const next = [
		...body.slice(0, from),
		...(replacement === "" ? [] : replacement.split("\n")),
		...body.slice(from + count),
	];
	writeFileSync(path, next.join("\n"));
	const state = file(win);
	state.path = path;
	state.lines = next;
	stamp(state);
	afterEdit(win, from, replacement);
	const added = replacement === "" ? 0 : replacement.split("\n").length;
	return `replaced ${count} line(s) at ${offset} with ${added} in ${basename(path)}`;
}

/**
 * When an exact-match edit misses, name the line the agent probably meant.
 *
 * Failing with "not found" sends it back to `write` the whole file, which is the
 * most expensive possible recovery from a whitespace difference.
 */
function nearestHint(body: string, wanted: string): string {
	const target = wanted.trim().split("\n")[0]?.trim() ?? "";
	if (target.length < 3) return "";
	const lines = body.split("\n");
	let best = { score: 0, at: -1 };
	for (let i = 0; i < lines.length; i += 1) {
		const line = (lines[i] ?? "").trim();
		if (!line) continue;
		// Longest shared run of characters from the start — cheap, and enough to
		// find "the line you meant" for a whitespace or one-token difference.
		let shared = 0;
		while (shared < line.length && shared < target.length && line[shared] === target[shared]) shared += 1;
		const score = shared / Math.max(line.length, target.length);
		if (score > best.score) best = { score, at: i };
	}
	if (best.score < 0.5 || best.at < 0) return "";
	const shown = (lines[best.at] ?? "").trim().slice(0, 90);
	return `. Line ${best.at + 1} is the closest: ${JSON.stringify(shown)} — edit by line with offset/limit if that is the one`;
}

const path = Type.String({ description: "Path, absolute or relative to the working directory." });

/**
 * Every verb lands in the window showing that file, opened if there is none:
 * nobody opens an editor, they read a file and there is one.
 */
async function inWindowOf(
	ctx: ActCtx<Record<string, unknown>, State>,
	given: string,
	does: (win: WindowState<State>, target: string) => string,
): Promise<string> {
	const target = resolvePath(ctx, given);
	const win = await ctx.windowFor((w) => pathOf(w) === target, target);
	const note = does(win, target);
	ctx.focus(win);
	return note;
}

// Bare tool names, not `editor_read`: the system prompt teaches these three by
// the names every agent already knows them by.
const verbs: Verb<any, State>[] = [
	verb({
		name: "read",
		tool: "read",
		navigation: true,
		description:
			"Read a file, or part of one. It appears in the editor window and stays there. Reading a second part of " +
			"the same file keeps both — the editor shows each region, with the skipped lines marked — so you never " +
			"lose the first part by looking at the second, and never need to re-read what is already on screen. " +
			"An image file (png, jpg, gif, webp) is shown to you as a picture.",
		params: Type.Object({
			path,
			offset: Type.Optional(Type.Number({ description: "First line to read (1-based). Omit to read the whole file." })),
			limit: Type.Optional(Type.Number({ description: "How many lines to read from `offset`." })),
		}),
		run: ({ path, offset, limit }, ctx) => inWindowOf(ctx, path, (win, target) => showFile(win, target, offset, limit)),
	}),
	verb({
		name: "write",
		tool: "write",
		description: "Write a file, creating or replacing it. The result appears in the editor window.",
		params: Type.Object({
			path,
			content: Type.String({ description: "The complete file content." }),
		}),
		run: ({ path, content }, ctx) => inWindowOf(ctx, path, (win, target) => writeFile(win, target, content)),
	}),
	verb({
		name: "edit",
		tool: "edit",
		description:
			"Change part of a file, either by exact snippet (`old`) or by line range (`offset`/`limit`) — the line " +
			"numbers are the ones shown in the editor. The window is left showing the region that changed, so no " +
			"separate read is needed to confirm it. Costs the lines you are changing, where `write` costs the whole " +
			"file, so it is the cheaper way to make a small change to a large one.",
		params: Type.Object({
			path,
			new: Type.String({ description: "Replacement text." }),
			old: Type.Optional(Type.String({ description: "Exact text to replace; must occur once unless `all` is set." })),
			offset: Type.Optional(Type.Number({ description: "First line to replace (1-based), instead of `old`." })),
			limit: Type.Optional(Type.Number({ description: "How many lines from `offset` to replace. Default 1." })),
			all: Type.Optional(Type.Boolean({ description: "With `old`: replace every occurrence." })),
		}),
		run: ({ path, new: replacement, old, offset, limit, all }, ctx) =>
			inWindowOf(ctx, path, (win, target) => {
				if (offset !== undefined && old) throw new Error("edit takes either `old` or `offset`/`limit`, not both");
				return offset !== undefined
					? replaceLines(win, target, offset, limit ?? 1, replacement)
					: editFile(win, target, old ?? "", replacement, all === true);
			}),
	}),
];

export const editor: AppDef<State> = {
	name: "editor",
	label: "Editor",
	about: "The files the agent reads and changes, one window each.",
	machine: true,
	summary: "one window per file you have read or changed; the OS opens them, you never do",
	guidance: `\`read\` puts a file, or a region of it, in an editor window and keeps it
there: reading a second region keeps the first, so both stay on screen and
neither has to be read again. \`write\` and \`edit\` land the same way, and the
window shows the region that changed, so you never need a read to check that an
edit landed. \`edit\` re-emits only the lines it changes where \`write\` re-emits
the whole file. An edit is written to disk the moment you make it; there is no
save step.`,
	defaults: { budget: 2600, minContent: MIN_USEFUL },
	verbs,

	open(arg, win, ctx) {
		win.state.home = ctx.workdir;
		win.state.file = { path: "", lines: [], spans: [] };
		win.title = arg ? relativeTo(ctx.workdir, arg) : "(empty)";
	},

	status(win) {
		const state = file(win);
		const total = state.lines.length;
		if (state.disk === "deleted") return "deleted from disk";
		if (!state.path || total === 0) return "empty";
		// Which lines, not how many: the agent uses these numbers to decide where
		// to read next and what to give `edit` an offset of.
		const ranges = state.spans
			.map((span, i) => (i === 0 ? shifted(span, win.scroll, total) : span))
			.map((span) => `${span.from + 1}-${span.to}`)
			.join(", ");
		// Bytes, not characters: `length` counts UTF-16 units, and a file of Chinese
		// would be reported at a third of its size. Per line rather than over a
		// joined copy, so a large file is not rebuilt to be measured.
		const bytes = state.lines.reduce((sum, line) => sum + Buffer.byteLength(line) + 1, 0);
		const disk = state.disk === "changed" ? " · reloaded: changed on disk" : "";
		return `ln ${ranges}/${total} · ${human(bytes)}${disk}`;
	},

	/**
	 * The regions of this one file, sharing the window's budget. Whether the
	 * window is worth rendering at all is the allocator's decision, made against
	 * `minContent` like any other window's.
	 */
	body(win) {
		const state = file(win);
		if (!state.path) return [empty("no file open")];
		if (!state.spans.length) return [empty("empty file")];
		const budget = Math.max(8, win.budget - TITLE_ALLOWANCE);
		const total = state.lines.length;
		const spans = state.spans.map((span, i) => (i === 0 ? shifted(span, win.scroll, total) : span));
		return renderRegions(
			state,
			regionBudgets(
				spans.map((span) => spanCost(state, span)),
				budget,
			),
			win.scroll,
		);
	},

	/**
	 * A file changed by anything but this window — a command, a build, the
	 * person — is read again after the step, so the window shows the file as it
	 * is now. Left alone, it showed what was there when it was read, and an
	 * agent that edited by line number from it replaced the wrong line.
	 */
	onStep(win) {
		const state = file(win);
		if (!state.path || state.image) return;
		let now: { mtimeMs: number; size: number };
		try {
			now = statSync(state.path);
		} catch {
			if (state.disk === "deleted") return;
			state.disk = "deleted";
			state.lines = [];
			state.seen = undefined;
			refresh(win);
			return;
		}
		const seen = state.seen;
		if (seen && seen.mtime === now.mtimeMs && seen.size === now.size) return;
		// A window saved before windows kept a stamp: take one, and reload nothing.
		if (!seen && state.disk !== "deleted") {
			stamp(state);
			return;
		}
		state.lines = readFileSync(state.path, "utf8").split("\n");
		stamp(state);
		state.disk = "changed";
		refresh(win);
	},

	media(win) {
		const state = file(win);
		return state.image ? { mimeType: state.image.mimeType, data: state.image.data, caption: state.path } : undefined;
	},

	collapsed(win) {
		const state = file(win);
		const name = state.path ? nameOf(win, state.path) : "a file";
		return `${name}, ${state.lines.length} line(s) — ${NO_ROOM}; \`read ${name}\` to bring it back`;
	},

	snapshot(win, ctx) {
		const state = file(win);
		let cursor = 0;
		const regions = state.spans.map((span, index) => {
			const previous = state.spans[index - 1];
			const gap = index > 0 && previous ? span.from - previous.to : 0;
			if (index > 0) cursor += 1; // the `⋯ N line(s) not shown ⋯` marker
			const start = cursor;
			const body = state.lines.slice(span.from, span.to);
			cursor += body.length;
			return {
				gap,
				from: span.from,
				to: span.to,
				// Buffer indices, so `view.from`/`view.to` can be applied per line.
				bufferFrom: start,
				lines: body.slice(0, SNAPSHOT_LINES),
				clipped: Math.max(0, body.length - SNAPSHOT_LINES),
			};
		});
		return {
			path: state.path,
			relative: state.path ? nameOf(win, state.path) : "",
			total: state.lines.length,
			regions,
			view: ctx.view,
		};
	},
};
