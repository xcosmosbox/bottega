/** The inbox: what the world did while the agent was not looking.
 *
 * A session used to move only when the person typed a line or acted on a
 * panel. An event is how anything else says "look" — a server whose resource
 * changed, a CI run that failed, a script — and it keeps the screen's rule: an
 * event changes *when* the agent looks, never *what* it sees. It may have
 * windows drawn again from their state before the next step, leave one
 * pointer line in the turn window, and wake an idle session. Content never
 * rides in it; the window it points at holds that.
 *
 * The inbox is a file, `inbox.jsonl` beside the session, appended to by
 * whoever has something to say, in this process or another (`bottega
 * notify`), on the disk the session is written on (`disk.ts`). A record is one short line written in one call, which an append
 * keeps whole, so writers take no lock. The workspace keeps two offsets into
 * it: how far it has been settled — its windows drawn again — and how far the
 * agent has seen, meaning a step was taken from a screen that showed it. The
 * person's own acts arrive here too, so the turn window reads one record of
 * everything that happened since the agent's last step.
 *
 * What is waiting to be read is another matter, and is not read off this
 * file. It is asked of the apps each time (`waitingItems`), as Raft derives
 * an inbox from what a receiver is tied to and how far it has read: a list
 * that is worked out again cannot be lost with an event, a compaction or a
 * restart, and seeing it is not reading it. One formatter (`formatInbox`)
 * writes the list wherever it is shown: the turn window, and a host's wake.
 */

import { join } from "node:path";
import { type AppEvent, ctxOf, getApp, type InboxItem } from "./app.ts";
import { type Disk, files } from "./disk.ts";
import type { Workspace } from "./workspace.ts";

const FILE = "inbox.jsonl";
/** The longest a field is kept: a record stays one short write. */
const FIELD_LIMIT = 1000;
const REFRESH_LIMIT = 20;
/** How often a listener looks at the file itself, in case the file system did not say. */
const POLL_MS = 1000;
/** Ids remembered after they are seen, to know the same event said again. */
const IDS_KEPT = 200;

/** An event as the inbox keeps it: which app said it, and when (epoch ms). */
export interface Arrival extends AppEvent {
	app: string;
	at: number;
}

/** The workspace's place in its inbox, in bytes. */
export interface InboxState {
	/** Everything before this has had its windows drawn again. */
	settled: number;
	/** Everything before this was on a screen the agent took a step from. */
	seen: number;
	/** Ids of events already seen, newest last. */
	ids?: string[];
}

/** Rows the list shows; the rest are counted. */
const INBOX_ROWS = 5;
/** A preview's width, as Raft bounds one. */
const PREVIEW_WIDTH = 120;

/**
 * In-process listeners, by disk and then by session directory: a notification
 * wakes a session here without waiting on the disk to say so. By disk first,
 * because two disks in one process can hold the same path for two sessions —
 * two Durable Objects in one isolate.
 */
const listeners = new WeakMap<Disk, Map<string, Set<() => void>>>();

/**
 * A session as a place to say something: its directory, and what it is
 * written on. A path alone is a directory on this machine, which is all a
 * process that has only a session's name — `bottega notify` — can give.
 */
export type Place = string | Pick<Workspace, "root" | "disk">;

function placeOf(where: Place): { root: string; disk: Disk } {
	return typeof where === "string" ? { root: where, disk: files } : where;
}

function heardOn(disk: Disk): Map<string, Set<() => void>> {
	const found = listeners.get(disk);
	if (found) return found;
	const made = new Map<string, Set<() => void>>();
	listeners.set(disk, made);
	return made;
}

const cut = (text: string) => text.replace(/\s*\n\s*/g, " ").slice(0, FIELD_LIMIT);

/**
 * Tell a session something happened. `where` is the session, or its directory
 * on this machine, so a process that has only its name can say it; `app`
 * signs it.
 */
export function notify(where: Place, app: string, event: AppEvent): void {
	const { root, disk } = placeOf(where);
	const record: Arrival = {
		app: cut(app),
		at: Date.now(),
		subject: cut(event.subject),
		line: cut(event.line),
		urgency: event.urgency,
		...(event.refresh?.length ? { refresh: event.refresh.slice(0, REFRESH_LIMIT).map(cut) } : {}),
		...(event.from ? { from: cut(event.from) } : {}),
		...(event.id ? { id: cut(event.id) } : {}),
	};
	disk.append(join(root, FILE), `${JSON.stringify(record)}\n`);
	for (const heard of listeners.get(disk)?.get(root) ?? []) heard();
}

/**
 * Be told when something lands in a session's inbox, from this process or
 * another. Returns the way to stop listening. The listener is a doorbell: it
 * says that something came, and the inbox says what.
 */
export function listen(where: Place, heard: () => void): () => void {
	const { root, disk } = placeOf(where);
	const here = heardOn(disk);
	const mine = here.get(root) ?? new Set();
	mine.add(heard);
	here.set(root, mine);
	const stop = () => {
		mine.delete(heard);
		if (!mine.size) here.delete(root);
	};
	// A disk nobody else writes to is heard whole by the listeners above.
	if (!disk.watch) return stop;
	const unwatch = disk.watch(root, (name) => {
		if (!name || name === FILE) heard();
	});
	// The disk's word is fast and not guaranteed — a watcher misses what lands
	// while it is starting, and some file systems say nothing — so the file's
	// size is also looked at now and then.
	const path = join(root, FILE);
	let size = disk.stat(path)?.size ?? 0;
	const poll = setInterval(() => {
		const now = disk.stat(path)?.size ?? 0;
		if (now !== size) {
			size = now;
			heard();
		}
	}, POLL_MS);
	// A doorbell is no reason for a process to stay up.
	poll.unref?.();
	return () => {
		stop();
		unwatch();
		clearInterval(poll);
	};
}

/** Whole records from byte `from` on, each with where it starts, and where the last one ends. */
function readFrom(ws: Workspace, from: number): { records: { at: number; arrival: Arrival }[]; end: number } {
	const bytes = ws.disk.readFrom(join(ws.root, FILE), from);
	if (!bytes.byteLength) return { records: [], end: from };
	const buffer = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
	const records: { at: number; arrival: Arrival }[] = [];
	let offset = from;
	let start = 0;
	for (let newline = buffer.indexOf(10); newline >= 0; newline = buffer.indexOf(10, start)) {
		const line = buffer.subarray(start, newline).toString("utf8");
		try {
			const arrival = JSON.parse(line) as Arrival;
			if (typeof arrival.app === "string" && typeof arrival.line === "string") records.push({ at: offset, arrival });
		} catch {
			// Not a record: skipped, and the rest still read.
		}
		offset += newline - start + 1;
		start = newline + 1;
	}
	// A line still being written has no newline yet, and is read next time.
	return { records, end: offset };
}

function stateOf(ws: Workspace): InboxState {
	ws.data.inbox ??= { settled: 0, seen: 0 };
	return ws.data.inbox;
}

/** Events from byte `from` on, less any whose id was already said — read from what was seen, so those ids are known. */
function arrivals(ws: Workspace, from: number): { events: Arrival[]; end: number } {
	const state = stateOf(ws);
	const { records, end } = readFrom(ws, state.seen);
	const known = new Set(state.ids ?? []);
	const events: Arrival[] = [];
	for (const { at, arrival } of records) {
		if (arrival.id) {
			if (known.has(arrival.id)) continue;
			known.add(arrival.id);
		}
		if (at >= from) events.push(arrival);
	}
	return { events, end: Math.max(end, from) };
}

/**
 * Bring the screen up to date with what arrived: every window an event named
 * is drawn again by its app, once, with the events that named it. Called at
 * the start of a step, before the screen is drawn. Returns where the inbox
 * ended, which the step marks as seen once it is taken.
 */
export function settle(ws: Workspace): number {
	const state = stateOf(ws);
	const { events, end } = arrivals(ws, state.settled);
	const named = new Map<string, AppEvent[]>();
	for (const event of events) {
		for (const id of event.refresh ?? []) named.set(id, [...(named.get(id) ?? []), event]);
	}
	for (const [id, said] of named) {
		const win = ws.windows.find((entry) => entry.id === id);
		if (!win) continue;
		try {
			const app = getApp(win.app);
			app.redraw?.(win, said, ctxOf(ws, "agent", app));
		} catch {
			// A window that cannot be drawn again keeps what it had; the pointer still stands.
		}
	}
	state.settled = end;
	return end;
}

/** A step was taken from a screen that showed everything before `mark`. */
export function seen(ws: Workspace, mark: number): void {
	const state = stateOf(ws);
	if (mark <= state.seen) return;
	const ids = state.ids ?? [];
	const known = new Set(ids);
	for (const { at, arrival } of readFrom(ws, state.seen).records) {
		// What came after the mark was not on that screen, and is still news.
		if (at >= mark) break;
		if (arrival.id && !known.has(arrival.id)) {
			known.add(arrival.id);
			ids.push(arrival.id);
		}
	}
	if (ids.length) state.ids = ids.slice(-IDS_KEPT);
	state.seen = mark;
	state.settled = Math.max(state.settled, mark);
}

/** Everything that arrived since the agent's last step, oldest first. */
export function unseen(ws: Workspace): Arrival[] {
	return arrivals(ws, stateOf(ws).seen).events;
}

/**
 * The events that should wake an idle session: `wake`, not yet seen, and not
 * the person's own — what they do wakes the agent through their own door.
 */
export function waking(ws: Workspace): Arrival[] {
	return unseen(ws).filter((event) => event.urgency === "wake" && event.from !== "user");
}

/** Whether an app lists what is waiting itself, so that its events are doorbells and the rows are its word. */
export function listsItems(app: string): boolean {
	try {
		return typeof getApp(app).items === "function";
	} catch {
		return false;
	}
}

/**
 * What is waiting to be read, asked of every app of the session now. An app
 * that cannot answer is named rather than passed over: a list that is silently
 * short reads as nothing waiting.
 */
export function waitingItems(ws: Workspace): { items: InboxItem[]; failed: string[] } {
	const items: InboxItem[] = [];
	const failed: string[] = [];
	for (const name of ws.data.config.apps) {
		if (!listsItems(name)) continue;
		const app = getApp(name);
		try {
			items.push(...(app.items?.(ctxOf(ws, "agent", app)) ?? []).filter((item) => item.unread > 0));
		} catch (error) {
			failed.push(
				`! ${name} could not list what is waiting: ${cut(error instanceof Error ? error.message : String(error))}`,
			);
		}
	}
	return { items, failed };
}

/**
 * Give an app of the session the words a host handed over with its event,
 * before the event is told (`AppDef.noticed`): the rows that stand in the
 * event's place then name what it rang for. An app that does not list, or is
 * not on the session, is passed over, and the event is told whatever the app
 * made of them.
 */
export function noticed(ws: Workspace, name: string, line: string): void {
	if (!ws.data.config.apps.includes(name) || !listsItems(name)) return;
	const app = getApp(name);
	try {
		app.noticed?.(line, ctxOf(ws, "agent", app));
	} catch {
		// What the app could not keep, its next list says; the event is told regardless.
	}
}

/**
 * The list as it is written everywhere it is shown: a count, then two lines
 * an item — what it is and how to read it. Never a body: a preview is one cut
 * line. Nothing when nothing waits.
 */
export function formatInbox(items: InboxItem[]): string[] {
	if (!items.length) return [];
	const out = [`inbox: ${items.length} item${items.length === 1 ? "" : "s"} waiting, read one at a time`];
	for (const item of items.slice(0, INBOX_ROWS)) {
		const preview = item.preview?.replace(/\s+/g, " ").trim();
		const row = [
			item.target,
			`${item.unread} unread`,
			...(item.from ? [item.from] : []),
			...(item.about ? [`about ${item.about}`] : []),
			...(preview ? [`"${preview.length > PREVIEW_WIDTH ? `${preview.slice(0, PREVIEW_WIDTH - 1)}…` : preview}"`] : []),
		];
		out.push(row.join("  "), `  read: ${item.read}`);
	}
	const more = items.length - INBOX_ROWS;
	if (more > 0) out.push(`… and ${more} more item${more === 1 ? "" : "s"} waiting`);
	return out;
}
