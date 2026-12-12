/** What reaches the model each step: the context strategy.
 *
 * A step is one inference over one screen, and the screen is rendered from
 * the windows — that much is fixed. What this module decides is how the
 * screen is carried to the model. There is one procedure, and one way for a
 * host that keeps the history itself:
 *
 * - **snapshot** keeps a record across the person's messages: theirs, the
 *   model's answers with their reasoning (through the API's reasoning
 *   channel, never as screen text), each call's one-line receipt and the
 *   guard's lines. The first request shows the screen whole; each step after
 *   adds the windows that changed, each run of lines a window had shown
 *   before folded into one, and the person's message is one more entry.
 *   Nothing the person says or does draws the screen whole, so a prefix
 *   cache reads every request but the few that do. The history gives way to
 *   the windows shown whole where that is the cheaper side at the model's
 *   cache prices, when the request would pass 90% of the room, or when the
 *   cache went cold; then nothing is kept but the screen, the state rendered
 *   from the apps rather than a summary written by a model. The windows get
 *   half the room and at most `COMPACT_SCREEN`, a whole screen stands down
 *   what has sat still (`standDownStale`), and a conversation numbers each
 *   message once (`framework/channels`), so a change carries what is new
 *   rather than every line moved by one.
 * - **fresh** (`fresh-screen`) sends the screen whole, as the one user
 *   message, every step, cut where its cache breakpoints go: for a host whose
 *   own loop keeps the conversation (`hosts/pi`).
 *
 * The procedure was five switches, measured together and folded in on
 * 2026-11-28. Served on Raft through OAR with qwen3.8-27b, it scored 7.8 of 13
 * on reading the room over two stages, six runs each, against 7.8 for pi, 7.3
 * for Claude Code and 7.1 for what it replaced (the screen painted whole at
 * each of the person's messages, the transcript dropped there), and varied
 * least. Replayed on H2's DeepSeek week 1 (2026-10-29, `prefix-study`), the
 * record appended to rather than repainted at the person's messages read
 * 77.9% of its input from the cache against 60.9% at 32k, and 85.4% against
 * 67.3% at 64k; handles that stay put and stale windows standing down took a
 * step's change from 1,233 estimated tokens to 656 and the week from $0.725
 * to $0.624 at 256k.
 *
 * `step.ts` asks the strategy twice per step, before the model and after; the
 * runtimes send what it returns and never look inside.
 */

import { createHash } from "node:crypto";
import type { Message, ToolCall, ToolResultMessage } from "@earendil-works/pi-ai";
import { getApp } from "./app.ts";
import { hasFeature } from "./features.ts";
import { standDownStale } from "./layout.ts";
import {
	composited,
	estimateTokens,
	imagesOf,
	renderScreen,
	renderWindow,
	screenStatus,
	trackDamage,
} from "./render.ts";
import { transcript } from "./roles.ts";
import type { StepOutcome } from "./step.ts";
import { heldLine } from "./turn.ts";
import { MIN_WINDOW_BUDGET, type Workspace } from "./workspace.ts";

export type ContextMode = "fresh" | "snapshot";

/** A block of the screen, with the cache mark `marks.ts` puts on the request. */
export interface TextBlock {
	type: "text";
	text: string;
	cacheControl?: true;
}
/** A picture beside the screen: an image file open in a window, for a model that can look. */
export interface ImageBlock {
	type: "image";
	data: string;
	mimeType: string;
}
export type Block = TextBlock | ImageBlock;

/** What the model is shown this step, and the accounting of it. */
export interface Shown {
	/** The messages to send, oldest first. Under `fresh`, one. */
	messages: Message[];
	/** The text new to the model this step: the whole screen, or what changed on it. */
	sent: string;
	/** Estimated tokens of everything in `messages`… */
	total: number;
	/** …and of the part the model had already been shown, byte for byte, before this step. */
	reused: number;
	/** Windows whose rendered block moved since the previous step. */
	damaged: string[];
	/** The screen went whole this step. Always, under `fresh`. */
	painted: boolean;
	/** Under `snapshot`, the record this request was cut from, with its screen or changes: `finish` keeps it. */
	record?: SnapshotRecord;
}

export interface ContextStrategy {
	readonly mode: ContextMode;
	/**
	 * Before the model is asked. Stamps the damage and moves the cache marks —
	 * mutating the workspace without saving it, so a step whose inference fails
	 * leaves the store where the last finished step left it.
	 */
	begin(ws: Workspace, step: number): Shown;
	/** After the model answered: keep what the next step should see again, if anything. */
	finish(ws: Workspace, shown: Shown, outcome: StepOutcome): void;
}

/** The strategy a workspace runs. */
export function contextOf(ws: Workspace): ContextStrategy {
	return keepsRecord(ws.data.config.features) ? snapshot : fresh;
}

function user(content: string | Block[]): Message {
	// pi-ai's user content type does not declare `cacheControl`; its converters
	// drop it, and `marks.ts` puts it on the request they build.
	return { role: "user", content: content as never, timestamp: Date.now() };
}

/**
 * User messages in a row, as one message with a block each.
 *
 * Two user strings in a row do not reach Anthropic the same way twice. pi-ai
 * turns the last user message into a block to hang the cache mark on, so the
 * request that ends `person, change` sends a string and a block, and the next
 * one, where both are history, sends two strings — which arrive as one block.
 * The entry the first request wrote is then not a prefix of the second, and
 * the step is written to the cache again: measured on three Opus runs
 * (2026-11-11), every step after a person's message, 26–35% of all steps and
 * 37–45% of what the steps between screens wrote. One message with a block
 * for each is the same bytes whether or not its last block carries the mark.
 *
 * A block after the first starts on a new line: a provider that joins the
 * blocks of a message joins them with nothing. The line break goes in front
 * of the later block, not behind the earlier, so a block already sent never
 * changes when another follows it.
 */
export function joined(messages: Message[]): Message[] {
	const out: Message[] = [];
	for (const message of messages) {
		const before = out.at(-1);
		if (message.role !== "user" || before?.role !== "user") {
			out.push(message);
			continue;
		}
		const held = blocksOf(before);
		const last = held.at(-1);
		const parted = last?.type !== "text" || last.text.endsWith("\n");
		const [first, ...rest] = blocksOf(message);
		const next = first?.type === "text" && !parted ? { ...first, text: `\n${first.text}` } : first;
		out[out.length - 1] = { ...message, content: [...held, ...(next ? [next] : []), ...rest] as never };
	}
	return out;
}

function blocksOf(message: Message): Block[] {
	if (typeof message.content === "string") return [{ type: "text", text: message.content }];
	return [...(message.content as Block[])];
}

// -- fresh --------------------------------------------------------------------

/**
 * One snapshot of the screen, cut where cache breakpoints go so a provider that
 * reads only at breakpoints (Anthropic) can reuse the part that held still.
 * pi-ai places two of the four — the system prompt and the last tool — and core
 * places the rest inside the screen (`placeMarks`), which `marks.ts` puts on
 * the request; left to pi, the mark goes on the last block, the status line,
 * which writes the whole screen every step and reads none of it.
 */
export const fresh: ContextStrategy = {
	mode: "fresh",
	begin(ws, step) {
		// How much of this prompt is byte-identical to the last one is the whole
		// question the paint order exists to answer, so measure it directly rather
		// than inferring it from which windows were marked damaged.
		const previous = ws.disk.read(ws.promptPath) ?? "";
		// Stamped first, so a window that changed since the last prompt paints last
		// in this one. Stamped after, it moved a step late: still in front, where
		// its change threw away everything behind it, and then moved — which threw
		// that away a second time.
		const damaged = trackDamage(ws, step);
		const { text: prompt, tail } = renderScreen(ws);
		ws.disk.write(ws.promptPath, prompt);
		const shared = commonPrefix(previous, prompt);
		const placed = placeMarks(ws.data.cacheEntries ?? [], prompt, shared, tail);
		ws.data.cacheEntries = placed.entries;
		const cut = splitForCache(prompt, placed.marks);
		// Pictures ride after the text, so the cache breakpoints inside the screen
		// stand where they would without them; the caption is in the screen already.
		const images = imagesOf(ws).map((image): Block => ({ type: "image", data: image.data, mimeType: image.mimeType }));
		const blocks: Block[] = cut.length > 1 ? [...cut] : [{ type: "text", text: prompt }];
		return {
			messages: [user(images.length ? [...blocks, ...images] : cut.length > 1 ? cut : prompt)],
			sent: prompt,
			total: estimateTokens(prompt),
			reused: estimateTokens(prompt.slice(0, shared)),
			damaged,
			painted: true,
		};
	},
	finish() {},
};

/**
 * Cut the screen into text blocks at the given offsets, marking each cut point.
 *
 * The invariant is that the blocks concatenate to exactly what was passed in.
 * Nothing may be inserted between them — not a newline, not a separator — and
 * nothing may be dropped, because the model must see the same characters it
 * would have seen as one block, and because the block framing itself goes into
 * the cache key. A screen that renders differently depending on how it was cut
 * is a screen whose prefix moves for reasons the window manager cannot see.
 *
 * Offsets are sorted, de-duplicated, and any that fall outside the text are
 * dropped, so a caller may pass candidates without having to reason about which
 * of them survived.
 */
export function splitForCache(prompt: string, marks: number[]): TextBlock[] {
	const cuts = [...new Set(marks.filter((at) => at > 0 && at < prompt.length))].sort((a, b) => a - b);
	const blocks: TextBlock[] = [];
	let from = 0;
	for (const at of cuts) {
		blocks.push({ type: "text", text: prompt.slice(from, at), cacheControl: true });
		from = at;
	}
	blocks.push({ type: "text", text: prompt.slice(from) });
	return blocks;
}

/** A cache entry an earlier request wrote: the screen's prefix up to `at`, by digest. */
export interface CacheEntry {
	at: number;
	hash: string;
}

/** How many entries are remembered: a few steps' worth, well inside a cache's lifetime. */
const ENTRIES_KEPT = 8;

function prefixHash(text: string, at: number): string {
	return createHash("sha1").update(text.slice(0, at)).digest("hex").slice(0, 16);
}

/**
 * Where this screen's breakpoints go: one to read, one to write.
 *
 * A breakpoint only ever reads an entry that an earlier request wrote at the same
 * offset, so the read mark sits on the deepest remembered entry this screen still
 * agrees with. The write mark looks forward: it sits where the tail begins (the
 * windows that paint last, then the status line), because what is in front of the
 * tail is what the next screen is expected to share. Marking only where the screens
 * already agreed paid a new window fresh on the step it opened, as a write on the
 * next, and read it only on the one after.
 */
export function placeMarks(
	entries: CacheEntry[],
	prompt: string,
	shared: number,
	tail: number,
): { marks: number[]; entries: CacheEntry[] } {
	let read = 0;
	for (const entry of entries) {
		if (entry.at <= shared && entry.at > read && prefixHash(prompt, entry.at) === entry.hash) read = entry.at;
	}
	const marks = [...new Set([read, tail])].filter((at) => at > 0 && at < prompt.length).sort((a, b) => a - b);
	const written = marks.map((at) => ({ at, hash: prefixHash(prompt, at) }));
	const kept = [...entries.filter((entry) => !marks.includes(entry.at)), ...written].slice(-ENTRIES_KEPT);
	return { marks, entries: kept };
}

/** Length of the longest common prefix of two strings. */
export function commonPrefix(a: string, b: string): number {
	const limit = Math.min(a.length, b.length);
	let i = 0;
	while (i < limit && a.charCodeAt(i) === b.charCodeAt(i)) i += 1;
	return i;
}

/**
 * One step's changes, in the screen's own shapes: the header says which
 * windows follow and that the rest stand as last shown, then each changed
 * window's block against the one the record last showed (`diffBlock`), then
 * the status line. A window moved if its lines differ from those in `shown`,
 * whatever the damage stamps say: a request that failed stamped its windows,
 * and the retry must still carry them. `shown` is brought up to date.
 */
function renderDelta(ws: Workspace, closed: string[], shown: Map<string, string[]>): string {
	const visible = composited(ws);
	// A window that is the transcript says what the record says; it goes only when the screen goes whole.
	// See `AppDefaults.transcript`.
	const lines = new Map(visible.map((win) => [win.id, renderWindow(ws, win)]));
	const moved = visible.filter(
		(win) =>
			!getApp(win.app).defaults?.transcript &&
			(shown.get(win.id) ?? []).join("\n") !== (lines.get(win.id) ?? []).map(lineKey).join("\n"),
	);
	const header = [
		moved.length
			? `WORKSPACE · changed since the last screen: ${moved.map((win) => win.id).join(", ")} — every other window stands as last shown, and "⋮" folds lines shown before`
			: "WORKSPACE · nothing on the screen changed since the last screen",
	];
	if (closed.length) header.push(`closed: ${closed.join(", ")}`);
	const blocks = moved.map((win) => {
		const block = lines.get(win.id) ?? [];
		const before = shown.get(win.id);
		shown.set(win.id, block.map(lineKey));
		return (before ? diffBlock(before, block) : block).join("\n");
	});
	const parts = [header.join("\n"), ...blocks];
	parts.push(screenStatus(ws, visible, false).join("\n"));
	return `${parts.join("\n\n").trimEnd()}\n`;
}

/** A line as `diffBlock` compares it: short, so a kept record can carry every window's. */
export function lineKey(line: string): string {
	return createHash("sha1").update(line).digest("base64").slice(0, 10);
}

/** Every window's lines as the whole screen shows them now, by key. */
export function shownBlocks(ws: Workspace): Map<string, string[]> {
	return new Map(composited(ws).map((win) => [win.id, renderWindow(ws, win).map(lineKey)]));
}

/**
 * A window's block against the one last shown (`before`, by line key): the
 * title bar, then its lines, each run of two or more that were shown before,
 * in order, folded into one line. The whole block when folding saves nothing.
 */
export function diffBlock(before: string[], after: string[]): string[] {
	const [bar, ...body] = after;
	const old = before.slice(1);
	const keys = body.map(lineKey);
	const n = old.length;
	const m = keys.length;
	if (!n || !m) return after;
	// Longest common subsequence of lines, filled from the end.
	const width = m + 1;
	const table = new Uint16Array((n + 1) * width);
	for (let i = n - 1; i >= 0; i -= 1) {
		for (let j = m - 1; j >= 0; j -= 1) {
			table[i * width + j] =
				old[i] === keys[j]
					? (table[(i + 1) * width + j + 1] ?? 0) + 1
					: Math.max(table[(i + 1) * width + j] ?? 0, table[i * width + j + 1] ?? 0);
		}
	}
	const kept: boolean[] = new Array(m).fill(false);
	for (let i = 0, j = 0; i < n && j < m; ) {
		if (old[i] === keys[j]) {
			kept[j] = true;
			i += 1;
			j += 1;
		} else if ((table[(i + 1) * width + j] ?? 0) >= (table[i * width + j + 1] ?? 0)) i += 1;
		else j += 1;
	}
	const out = [bar ?? ""];
	for (let j = 0; j < m; ) {
		let run = 0;
		while (j + run < m && kept[j + run]) run += 1;
		if (run >= 2) {
			out.push(`  ⋮ ${run} line(s) as last shown`);
			j += run;
		} else {
			out.push(body[j] ?? "");
			j += 1;
		}
	}
	return out.length < after.length ? out : after;
}

// -- snapshot -------------------------------------------------------------------

/** Whether a workspace keeps a record across messages: every one but a host's fresh screen (`fresh-screen`). */
export function keepsRecord(features: readonly string[] | undefined): boolean {
	return !hasFeature(features, "fresh-screen");
}

/** The share of the room the windows are given; the record has the rest. */
export const SNAPSHOT_SHARE = 0.5;

/**
 * The windows' budget, from the screen the session would draw whole every
 * step: a share of the room that screen and its chrome take,
 * fixed, so the windows are not re-cut as the record grows.
 */
export function snapshotScreen(screen: number, chrome: number): number {
	return Math.max(MIN_WINDOW_BUDGET, Math.floor((screen + chrome) * SNAPSHOT_SHARE) - chrome);
}

/** The room a request has for messages, read back from the windows' budget, where no room was sized (`viewport.room`). */
export function snapshotRoom(budget: number, chrome: number): number {
	return Math.floor((budget + chrome) / SNAPSHOT_SHARE);
}

/** Where turns were dropped. Fixed, so the prefix it starts holds until the next cut. */
export const DROPPED = "(earlier turns were dropped here; the screen holds the current state)";

/** What an entry of the record is. */
export type RecordKind = "person" | "answer" | "receipt" | "guard" | "screen" | "change";

export interface RecordEntry {
	/** Numbered as made, so a request can tell how much of the last one it repeats. */
	id: number;
	kind: RecordKind;
	message: Message;
	tokens: number;
}

/** The record a workspace keeps between steps. */
export interface SnapshotRecord {
	/** Oldest first; a screen or its changes stand where they went in. */
	entries: RecordEntry[];
	/** Turns were dropped from the front, and a request starts with `DROPPED`. */
	cut: boolean;
	/** How many of the person's messages the record has taken in, kept or since dropped. */
	heard: number;
	/** The windows on the screen at the last request, so one closing is named. */
	shown: string[];
	/** The apps block the screen was drawn under; it changing draws the screen whole. */
	apps: string;
	/** The entries the last request carried, by id, oldest first (0 is `DROPPED`): what the next may repeat. */
	sent: number[];
	/** The last id given. */
	serial: number;
	/** Each window's lines as the record last showed them, by key (`lineKey`). Absent in a record kept before 2026-10-29. */
	blocks?: Record<string, string[]>;
	/** When the last call was answered, so a pause past the cache's TTL is seen. */
	at?: number;
}

const isScreen = (kind: RecordKind | undefined) => kind === "screen" || kind === "change";

/** What one request carries: whether the screen goes whole, which entries stay, and whether history was dropped. */
export interface SnapshotPlan {
	whole: boolean;
	/** Indices into the record, oldest first. */
	keep: number[];
	cut: boolean;
	/** The history gave way because the request would have passed `COMPACT_AT` of the room, not because a whole screen was due. */
	over: boolean;
}

/** The share of the room at which the history gives way to a whole screen, whatever the prices. */
export const COMPACT_AT = 0.9;

/** The most the windows are given, whatever the context: a screen that is a compaction is small. */
export const COMPACT_SCREEN = 16_000;

/**
 * What a provider charges a token, in dollars: of its prefix cache read back, and written (or sent uncached); and of
 * what the model writes, where known.
 */
export interface CachePrices {
	read: number;
	write: number;
	output?: number;
}

/**
 * Whether a whole screen is now cheaper than going on with a warm history: rent or buy.
 *
 * The rent: each request reads again, at the cache's read price, all the record holds after the last whole screen,
 * which a screen drawn now would not carry. The price: a whole screen is written to the cache, and drops the model's
 * answers and reasoning since the last one, the one part of the history no app holds, worth what producing them
 * cost at the model's output price; the windows' changes, the person's words and the receipts come back on the
 * screen from the apps. Once the rent paid since the last screen reaches the price, the screen is drawn whole, which
 * never costs more than twice the cheaper of the two, whatever comes after. A cold cache is not weighed here: its
 * history gives way whatever it costs (`CACHE_TTL_MS`).
 */
export function cheaperWhole(
	record: readonly { kind: RecordKind; tokens: number }[],
	prices: CachePrices | undefined,
): boolean {
	if (!prices || !(prices.write > 0) || !(prices.read > 0)) return false;
	const at = record.findLastIndex((entry) => entry.kind === "screen");
	if (at < 0) return false;
	let held = 0;
	let rent = 0;
	let said = 0;
	for (const entry of record.slice(at + 1)) {
		// A change is one request, which read everything held before it.
		if (entry.kind === "change") rent += prices.read * held;
		if (entry.kind === "answer") said += entry.tokens;
		held += entry.tokens;
	}
	return rent >= prices.write * (record[at]?.tokens ?? 0) + (prices.output ?? 0) * said;
}

/**
 * How long a provider keeps a prefix cached: five minutes, the shortest of
 * those bottega talks to keep one. A request after a longer pause is read
 * whole at full price and full prefill time anyway, so its history gives way
 * to a whole screen on every model: going on would send all of it again, a
 * long one slowly however cheap its tokens, and a screen is the screen alone.
 */
export const CACHE_TTL_MS = 5 * 60_000;

/**
 * The rules on sizes alone, so a replay decides as a session does: append,
 * and when the request would pass `COMPACT_AT` of the room, or a whole screen
 * is due (cheaper at the cache's prices, the cache went cold), the history
 * gives way to a whole screen, with nothing kept after the note but the
 * screen itself. The session's first screen has
 * nothing to give way, and keeps what came before it.
 */
export function planCompaction(
	record: readonly { kind: RecordKind; tokens: number }[],
	cut: boolean,
	next: { due: boolean; change: number | undefined; first: boolean },
	room: number,
): SnapshotPlan {
	const size = (cut ? estimateTokens(DROPPED) : 0) + record.reduce((sum, entry) => sum + entry.tokens, 0);
	const all = record.map((_, at) => at);
	if (next.first) return { whole: true, keep: all.filter((at) => !isScreen(record[at]?.kind)), cut, over: false };
	if (!next.due && next.change !== undefined && size + next.change <= COMPACT_AT * room) {
		return { whole: false, keep: all, cut, over: false };
	}
	return { whole: true, keep: [], cut: true, over: !next.due };
}

/**
 * A record kept across the person's messages, and the screen as the state.
 *
 * The record keeps what was said and done: the person's messages as they
 * wrote them, the model's answers as the provider returned them (their
 * reasoning replayed through the API's own channel, never as screen text),
 * each call's one-line receipt, and the guard's line when a turn was held
 * open. What the model saw is not kept but for the screen and its changes
 * since the last whole one; `planCompaction` says when it goes whole.
 */
export const snapshot: ContextStrategy = {
	mode: "snapshot",
	begin(ws, step) {
		const before = ws.data.record;
		// Stamped first: a change is exactly the windows the stamp names.
		const damaged = trackDamage(ws, step);
		const ids = composited(ws).map((win) => win.id);
		const closed = before?.shown.filter((id) => !ids.includes(id)) ?? [];
		const apps = ws.data.config.apps.join(",");
		let serial = before?.serial ?? 0;
		const made = (kind: RecordKind, message: Message): RecordEntry => {
			serial += 1;
			return { id: serial, kind, message, tokens: tokensOf(message) };
		};
		// What arrived since the last request: the guard's line, then the person's messages.
		const entries = [...(before?.entries ?? [])];
		const held = heldLine(ws);
		if (held) entries.push(made("guard", user(held)));
		const theirs = transcript(ws).filter((turn) => turn.who === "user");
		const heard = before?.heard ?? 0;
		for (const turn of theirs.slice(heard)) entries.push(made("person", user(turn.text)));
		// Nothing the person says or does draws the screen whole, nor does a failed call: a change is diffed
		// against what the record last showed, so a retry carries what it carried. A whole screen is due once
		// the cache went cold, its request being read at full price whatever it holds, and while it is warm
		// where that is the cheaper side at the cache's prices, once reading the history again costs more.
		const cold = before?.at !== undefined && Date.now() - before.at > CACHE_TTL_MS;
		const due =
			before === undefined ||
			cold ||
			cheaperWhole(entries, ws.data.viewport.cache) ||
			before.apps !== apps ||
			!entries.some((entry) => isScreen(entry.kind));
		const shown = new Map(Object.entries(before?.blocks ?? {}));
		const change = due ? undefined : renderDelta(ws, closed, shown);
		const room = ws.data.viewport.room ?? snapshotRoom(ws.data.viewport.budget, ws.data.tokens?.chrome ?? 0);
		const first = before === undefined;
		const changeTokens = change === undefined ? undefined : estimateTokens(change);
		const plan = planCompaction(entries, before?.cut ?? false, { due, change: changeTokens, first }, room);
		// A whole screen leaves out what has sat still, before it is drawn.
		if (plan.whole) standDownStale(ws, step);
		const kept = plan.keep.flatMap((at) => entries[at] ?? []);
		const text = plan.whole ? renderScreen(ws).text : (change ?? "");
		// A whole screen carries no mark of core's. The record keeps it in front of everything after, so it is
		// written to the cache where it ends, which is where pi-ai's mark goes on a message that has none.
		// Cut and marked as `fresh` cuts it — where its tail begins — the rest of the screen was plain input at
		// the repaint and a cache write at the next step: about 20k tokens paid twice at each of 27 repaints of
		// one Opus run, 7% of its cost (2026-11-11), and nothing of an earlier screen was ever read through
		// the cut.
		const sent = user(text);
		const tail = made(plan.whole ? "screen" : "change", sent);
		ws.disk.write(ws.promptPath, text);
		const order = [...(plan.cut ? [0] : []), ...kept.map((entry) => entry.id), tail.id];
		const weight = new Map([
			[0, estimateTokens(DROPPED)],
			...[...kept, tail].map((entry) => [entry.id, entry.tokens] as const),
		]);
		let reused = 0;
		for (const [at, id] of order.entries()) {
			if (before?.sent[at] !== id) break;
			reused += weight.get(id) ?? 0;
		}
		return {
			messages: joined([...(plan.cut ? [user(DROPPED)] : []), ...kept.map((entry) => entry.message), sent]),
			sent: text,
			total: order.reduce((sum, id) => sum + (weight.get(id) ?? 0), 0),
			reused,
			damaged,
			painted: plan.whole,
			record: {
				entries: [...kept, tail],
				cut: plan.cut,
				heard: theirs.length,
				shown: ids,
				apps,
				sent: order,
				serial,
				blocks: Object.fromEntries(plan.whole ? shownBlocks(ws) : shown),
			},
		};
	},
	finish(ws, shown, { message, actions }) {
		const record = shown.record;
		if (!record) return;
		let serial = record.serial;
		const made = (kind: RecordKind, entry: Message): RecordEntry => {
			serial += 1;
			return { id: serial, kind, message: entry, tokens: tokensOf(entry) };
		};
		// A request answered with nothing — stopped before a word — leaves nothing to keep.
		const answer = message.content.length ? [made("answer", message)] : [];
		const receipts = resultsOf(message, actions).map((result) => made("receipt", result));
		ws.data.record = { ...record, entries: [...record.entries, ...answer, ...receipts], serial, at: Date.now() };
	},
};

/** Each call's result, paired with the call in the order both were made. */
function resultsOf(message: StepOutcome["message"], actions: StepOutcome["actions"]): ToolResultMessage[] {
	const calls = message.content.filter((block): block is ToolCall => block.type === "toolCall");
	return calls.map((call, index) => {
		const note = actions[index]?.note ?? "(no result recorded)";
		return {
			role: "toolResult",
			toolCallId: call.id,
			toolName: call.name,
			content: [{ type: "text", text: note }],
			isError: note.startsWith(`${call.name} rejected:`),
			timestamp: Date.now(),
		};
	});
}

/** What a kept message costs, by the same estimate everything else is budgeted with. */
function tokensOf(message: Message): number {
	if (typeof message.content === "string") return estimateTokens(message.content);
	return message.content.reduce((sum, block) => {
		if (block.type === "text") return sum + estimateTokens(block.text);
		if (block.type === "thinking") return sum + estimateTokens(block.thinking);
		if (block.type === "toolCall") return sum + estimateTokens(`${block.name}${JSON.stringify(block.arguments)}`);
		return sum;
	}, 0);
}
