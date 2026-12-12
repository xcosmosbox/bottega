/** handoff — notes left for whoever works in this project next.
 *
 * The example of a third-party app: a package outside the repository's
 * workspace, written against the same contract as the apps that ship, with
 * state that is local and shared. Two agents in two sessions and a person in
 * a third work one list; none is told when another writes — each window asks,
 * after every step, whether what it drew is still what is there.
 */

import { join } from "node:path";
import {
	type AppDef,
	type Ctx,
	empty,
	noSuch,
	replaceBuffer,
	shared,
	Type,
	verb,
	type WindowState,
} from "@bottega/core/app.ts";

interface Note {
	id: string;
	text: string;
	by: string;
	takenBy?: string;
}

/** The list, kept with the project: every session here reads and writes the same one. */
const notes = (ctx: Pick<Ctx, "dataDir" | "disk">) =>
	shared(join(ctx.dataDir("project"), "handoff.json"), () => ({ next: 1, notes: [] as Note[] }), ctx.disk);

/** The one acting, as the others will read it: the person, or the agent of this session. */
const who = (ctx: Ctx) => (ctx.actor === "user" ? "the person" : `agent@${ctx.ws.name}`);

function draw(win: WindowState, ctx: Pick<Ctx, "dataDir" | "disk">): void {
	const waiting = notes(ctx)
		.read()
		.notes.filter((note) => !note.takenBy);
	const lines = waiting.map((note) => `${note.id}  ${note.text}   — ${note.by}`);
	replaceBuffer(
		win,
		lines.join("\n") || empty("nothing left for you", "leave <text> when you stop with something unfinished"),
	);
	win.state.stamp = notes(ctx).stamp();
}

const handoff: AppDef = {
	name: "handoff",
	summary:
		"notes left for whoever works in this project next — another agent, a later session, the person: `leave` one " +
		"when you stop with something unfinished, `take` one when you pick it up; everyone here sees the same list",
	openAtStart: "",
	verbs: [
		verb({
			name: "leave",
			description: "Leave a note for whoever is next: what is unfinished, and where to look.",
			params: Type.Object({ text: Type.String({ description: "The note, whole: they will not have your screen." }) }),
			async run({ text }, ctx) {
				const id = notes(ctx).update((list) => {
					list.notes.push({ id: `h${list.next}`, text: text.trim(), by: who(ctx) });
					return `h${list.next++}`;
				});
				draw(await ctx.door(), ctx);
				return `${id} left`;
			},
		}),
		verb({
			name: "take",
			description: "Pick a note up: it leaves everyone's list, and is yours to finish.",
			params: Type.Object({ id: Type.String({ description: "The note's id, as the window shows it: 'h2'." }) }),
			async run({ id }, ctx) {
				const taken = notes(ctx).update((list) => {
					const waiting = list.notes.filter((note) => !note.takenBy);
					const note = waiting.find((entry) => entry.id === id);
					if (!note)
						throw noSuch(
							"note",
							id,
							waiting.map((entry) => entry.id),
						);
					note.takenBy = who(ctx);
					return note;
				});
				draw(await ctx.door(), ctx);
				return `${taken.id} is yours: ${taken.text}`;
			},
		}),
	],
	open(_arg, win, ctx) {
		win.title = "handoff";
		draw(win, ctx);
	},
	// Someone else — another session, the person — may have written since this was drawn.
	onStep(win, _event, ctx) {
		if (notes(ctx).stamp() !== win.state.stamp) draw(win, ctx);
	},
};

export default handoff;
