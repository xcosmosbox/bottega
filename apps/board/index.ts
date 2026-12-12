/** The board: the tracker over a list kept with the project, that the person and the agent both work.
 *
 * Kept with the project rather than the session, because the plan is the one
 * thing here that is meant to outlive a chat: the person and the agent work
 * through it across as many sessions as it takes, and a new chat in the same
 * directory opens onto the same plan. That is also what a Linear backend
 * would mean, so switching backends does not change what the app is.
 */

import { join } from "node:path";
import { type Actor, noSuch, projectDirOf, type Workspace } from "@bottega/core/app.ts";
import { type Backend, type Item, trackerApp } from "@bottega/tracker/index.ts";

interface File {
	next: number;
	items: Item[];
}

function fileOf(ws: Workspace): string {
	return join(projectDirOf(ws), "board.json");
}

function read(ws: Workspace): File {
	const text = ws.disk.read(fileOf(ws));
	if (text === undefined) return { next: 1, items: [] };
	try {
		const parsed = JSON.parse(text) as Partial<File>;
		return {
			next: typeof parsed.next === "number" ? parsed.next : 1,
			items: Array.isArray(parsed.items) ? parsed.items : [],
		};
	} catch {
		return { next: 1, items: [] };
	}
}

function write(ws: Workspace, file: File): void {
	ws.disk.write(fileOf(ws), `${JSON.stringify(file, null, "\t")}\n`);
}

const now = () => Math.floor(Date.now() / 1000);

function find(file: File, id: string): Item {
	const item = file.items.find((entry) => entry.id === id);
	if (!item)
		throw noSuch(
			"item",
			id,
			file.items.map((entry) => entry.id),
		);
	return item;
}

export const localBackend: Backend = {
	name: "board",
	label: "Board",
	about: "A list of work you and the agent both act on, kept with the project.",
	summary:
		"the board you share with the person: work either of you can add, start, finish or drop, each with how it will " +
		"be checked; a `[user]` mark is theirs; cannot be closed",
	async list({ ws }) {
		return read(ws).items;
	},
	async add({ ws }, { text, acceptance }, by: Actor) {
		const file = read(ws);
		const item: Item = { id: `b${file.next}`, text, acceptance, status: "todo", note: "", by, at: now() };
		file.next += 1;
		file.items.push(item);
		write(ws, file);
		return item;
	},
	async update({ ws }, id, patch, by) {
		const file = read(ws);
		const item = find(file, id);
		Object.assign(item, patch, { by, at: now() });
		write(ws, file);
		return item;
	},
	async remove({ ws }, id) {
		const file = read(ws);
		find(file, id);
		file.items = file.items.filter((item) => item.id !== id);
		write(ws, file);
	},
};

export const board = trackerApp(localBackend);
