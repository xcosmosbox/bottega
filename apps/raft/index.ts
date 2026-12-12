/** raft — a Raft workspace, as an app.
 *
 * Raft keeps an inbox for every agent: the conversations and app notices that
 * wait for it, each an item with an address, and a read state that lives on
 * Raft alone. This app is that inbox on bottega's screen, and
 * holds nothing of its own but what a wake said until Raft can say it:
 *
 * - **What waits** is Raft's list, `raft inbox check`. The host's doorbell
 *   asks for it when Raft's wake arrives and keeps what it printed beside the
 *   session (`bottega doorbell --raft`); `items` reads that, so the turn
 *   window lists what waits at the first screen after a wake, and at every
 *   screen until Raft says it is read. A host that hands the wake's own words
 *   in (`bottega serve`, under OAR) gives them to the app first (`noticed`):
 *   asked at the instant of the wake, Raft's list has not counted the message
 *   yet. The conversations a wake names are listed until they are read here,
 *   or until Raft's list, asked long enough after, leaves them out. Both are
 *   kept beside the session, so a compaction or a restart cannot lose them.
 * - **Reading** one item is `read <target>`: Raft gives out the item's unread
 *   page and moves its own read position, and the page is this item's window.
 * - **Answering** is `send <target> <text>`. Nothing else on the screen
 *   reaches anyone on Raft.
 * - **Everything else** an agent can do on Raft is `cli <command>`: the
 *   CLI's own commands, passed through as they are. Channels, threads,
 *   tasks, mentions, reminders, artifacts, search, the manual: whatever
 *   `raft` can do this app can, because it is the same program, and what a
 *   newer `raft` adds is here without a change. `read` and `send` are only
 *   the two an agent uses every turn, said shorter.
 *
 * Who the agent is there, and that only `send` is heard, is the app's
 * guidance: it stays in front of the model because the app is on, not because
 * somebody said it in a chat.
 */

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { type ActCtx, type AppDef, type Ctx, ExecError, replaceBuffer, Type, verb } from "@bottega/core/app.ts";
import {
	ask,
	forgetNoticed,
	keepList,
	keepNoticed,
	parseInbox,
	parseNotice,
	type RaftItem,
	raftOf,
	readNoticed,
	SETTLE_MS,
	SNAPSHOT,
	words,
} from "./api.ts";

const config = Type.Object({
	command: Type.Optional(
		Type.String({ title: "Raft CLI", description: "The `raft` command, when it is not on the PATH under that name." }),
	),
});

type State = {
	/** The item this window shows, by Raft's address. */
	target?: string;
};

const snapshotOf = (ctx: Ctx) => join(ctx.dataDir("session"), SNAPSHOT);

/** Ask Raft what waits now, and keep what it printed. Answers how many items that is. */
async function list(ctx: Ctx<{ command?: string }>): Promise<number> {
	return parseInbox(await keepList(ctx.dataDir("session"), raftOf(ctx))).length;
}

/** Sessions whose list is being asked for in the background: one asking at a time, however many wakes come. */
const asking = new Set<string>();

/** What Raft last listed, as the session kept it. */
const readListed = (ctx: Ctx) => parseInbox(readFileSync(snapshotOf(ctx), "utf8"));

/** The window `cli` shows a command's output in, when the command names no conversation. */
const OUTPUT = "cli";

type Act = ActCtx<{ command?: string }, State>;

/** Show what Raft printed in the window of `target`, opening one if none is open, and bring it to the front. */
async function show(ctx: Act, target: string, title: string, text: string): Promise<void> {
	const win = await ctx.windowFor((entry) => entry.state.target === target, target);
	win.state.target = target;
	win.title = title;
	replaceBuffer(win, text);
	ctx.focus(win);
}

/**
 * Ask Raft. A refusal that printed something beside it shows that in the window of `target` before it is said:
 * a held send prints what came in meanwhile, and how to send the draft or drop it.
 */
async function askShowing(ctx: Act, argv: string[], input: string | undefined, target: string, title: string) {
	try {
		return await ask(ctx, argv, input);
	} catch (error) {
		const printed = error instanceof ExecError ? error.printed.trim() : "";
		if (!printed) throw error;
		await show(ctx, target, title, printed);
		// A refusal said on stdout alone is that text: its first line says it, the window holds the rest.
		const said = printed.includes((error as Error).message) ? printed.split("\n")[0] : (error as Error).message;
		throw new Error(`${said}\n(What Raft printed with it is in the ${title} window.)`);
	}
}

const targetParam = Type.String({
	description: "The item's address, as the list gives it: `dm:@ana`, `#eng`, `app:stamp/pr-12`.",
});

export const raft: AppDef<State, typeof config> = {
	name: "raft",
	label: "Raft",
	about: "Your place on a Raft workspace: what waits for you there, read and answered through Raft itself.",
	installable: true,
	// Raft is reached through its own command-line program, run here.
	machine: true,
	config,
	summary:
		"your Raft workspace: the conversations and notices waiting for you there, read one item at a time and answered through it",
	guidance:
		"You are an agent on a Raft workspace, where people and other agents write to you. Nothing on this screen reaches " +
		"them except `send`. What waits for you is listed in the turn window, an item a row. Read one with `read`, which " +
		"is also what marks it read on Raft; answer where it came from with `send`. Everything else you can do there " +
		"is the Raft CLI's own commands through `cli`: channels, threads, tasks, mentions, reminders, artifacts, search " +
		"and the manual (`cli --help` lists them, `cli manual get raft-cli-overview` explains them).",
	defaults: { budget: 900, anchor: "bottom", volatile: "interactive", minContent: 200 },
	verbs: [
		verb({
			name: "check",
			description: "Ask Raft what waits for you now. The turn window lists it.",
			navigation: true,
			async run(_args, ctx) {
				const waiting = await list(ctx);
				return waiting ? `${waiting} item${waiting === 1 ? "" : "s"} waiting` : "nothing waiting";
			},
		}),
		verb({
			name: "read",
			description: "Read one waiting item: its unread page, in a window of its own. Reading is what marks it read.",
			params: Type.Object({ target: targetParam }),
			async run({ target }, ctx) {
				// Raft's own command for the item, off its row: a conversation, a task and an app's notices each have one.
				// An item no longer listed is a conversation read again.
				const listed =
					(existsSync(snapshotOf(ctx)) ? readListed(ctx).find((item) => item.target === target) : undefined) ??
					readNoticed(ctx.dataDir("session")).find((item) => item.target === target);
				// An item nothing reads is its row: what to do about it, and how to put it away.
				const page = listed?.row ?? (await ask(ctx, listed?.command ?? ["message", "read", "--target", target]));
				forgetNoticed(ctx.dataDir("session"), target);
				await show(ctx, target, target, page.trim() || "(nothing unread)");
				await list(ctx);
				return `${target}: ${page.trim().split("\n")[0] ?? "nothing unread"}`;
			},
		}),
		verb({
			name: "send",
			description: "Say something on Raft, in the conversation an item came from. It is the only thing heard there.",
			params: Type.Object({ target: targetParam, text: Type.String({ description: "What to say." }) }),
			async run({ target, text }, ctx) {
				if (!text.trim()) throw new Error("nothing to send");
				const said = await askShowing(ctx, ["message", "send", "--target", target], text, target, target);
				// Raft's first sentence says where it went; the rest is its id and thread hint.
				return (said.trim().split("\n")[0] ?? "sent").replace(/(\.) Message ID:.*$/, "$1");
			},
		}),
		verb({
			name: "cli",
			description:
				"Run any `raft` command, as the Raft CLI names it: everything an agent can do on Raft. Its output is shown " +
				"in a window. `cli --help` lists the commands.",
			params: Type.Object({
				command: Type.String({
					description: "The command after `raft`, as you would type it: `task list`, `channel join --target #eng`.",
				}),
				input: Type.Optional(
					Type.String({
						description: "What the command reads on stdin, when it reads any: a message's or a file's text.",
					}),
				),
			}),
			async run({ command, input }, ctx) {
				const argv = words(command);
				if (argv[0] === "raft") argv.shift();
				if (!argv.length) throw new Error("say which command: `cli --help` lists them");
				// The one command that never returns: it holds the connection wakes arrive on, and the host runs it.
				if (argv[0] === "agent" && argv[1] === "bridge") {
					throw new Error("`agent bridge` is the host's to run, beside the session: a turn cannot hold it");
				}
				// A command about one conversation shows in that conversation's window; any other, in one window of its own.
				const named = argv.indexOf("--target");
				const target = named >= 0 ? (argv[named + 1] ?? OUTPUT) : OUTPUT;
				const title = target === OUTPUT ? `raft ${argv.slice(0, 2).join(" ")}` : target;
				const printed = (await askShowing(ctx, argv, input, target, title)).trim();
				await show(ctx, target, title, printed || "(no output)");
				// Whatever it read or changed, what waits is asked again.
				await list(ctx);
				return `raft ${argv.slice(0, 2).join(" ")}: ${printed.split("\n")[0] ?? "done"}`;
			},
		}),
	],

	open(arg, win) {
		win.state.target = arg || undefined;
		win.title = arg || "Raft";
		replaceBuffer(win, arg ? "(not read yet)" : "(what waits for you is listed in the turn window)");
	},

	items(ctx) {
		const noticed = readNoticed(ctx.dataDir("session"));
		let listed: RaftItem[] = [];
		try {
			listed = existsSync(snapshotOf(ctx)) ? readListed(ctx) : [];
		} catch (error) {
			// A list that could not be asked for is said, unless a wake has named what waits meanwhile.
			if (!noticed.length) throw error;
		}
		const shown = new Set(listed.map((item) => item.target));
		return [...noticed.filter((item) => !shown.has(item.target)), ...listed].map(
			({ target, unread, from, about, preview, read }) => ({
				target,
				unread,
				read,
				...(from ? { from } : {}),
				...(about ? { about } : {}),
				...(preview ? { preview } : {}),
			}),
		);
	},

	noticed(line, ctx) {
		const dir = ctx.dataDir("session");
		keepNoticed(dir, parseNotice(line));
		// Whether what an earlier wake named was read since is Raft's to say once its list has counted it.
		if (asking.has(dir) || !readNoticed(dir).some((item) => Date.now() - item.at >= SETTLE_MS)) return;
		asking.add(dir);
		void list(ctx)
			.catch(() => undefined)
			.finally(() => asking.delete(dir));
	},

	status(win) {
		return win.state.target ? "as last read" : "";
	},
};
