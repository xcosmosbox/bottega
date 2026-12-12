/** terminal — one command, one window.
 *
 * `sh` runs a command and the output lands here rather than coming back as a
 * tool result: a transcript has to keep every command's output forever, while
 * a window can be bounded, scrolled back through, and stood down when the
 * screen needs the room.
 *
 * One window per command, and no shell behind them. A command runs in the
 * working directory, every time — `cd` inside one affects that command and
 * nothing after it, so `cd build && make` is one command and not two. A shell
 * session carries a current directory that is nowhere on the screen, and this
 * harness exists to put the agent's whole context on the screen; that hidden
 * directory caused both failures this design has produced.
 *
 * A window per command costs a title bar each and buys two things: only the
 * new command's window is dirty, so the paint order can keep the rest
 * byte-identical; and standing down under pressure is the same collapse every
 * other window gets. Measured over 1209 recorded turns, splitting alone would
 * have moved the median reusable prefix 13.4% → 16.6% and reordering alone
 * 13.4% → 15.8%; together they move it to 54.8%. Neither half is worth
 * anything without the other.
 *
 * Nothing retires a command window but the agent: a window manager knows how
 * long ago something changed, and nothing about whether the agent is done with
 * it. `close terminal` puts the whole lot down in one call.
 */

import { spawn } from "node:child_process";
import {
	chownSync,
	closeSync,
	existsSync,
	fstatSync,
	mkdtempSync,
	openSync,
	readSync,
	rmSync,
	statSync,
} from "node:fs";
import { constants, tmpdir } from "node:os";
import { join } from "node:path";
import {
	type Account,
	type AppDef,
	asAccount,
	empty,
	NO_ROOM,
	push,
	runAs,
	spawnAs,
	stateNumber,
	stateString,
	Type,
	tailOf,
	type Verb,
	verb,
	type WindowState,
} from "@bottega/core/app.ts";

const PWD_MARKER = "__bottega_pwd__";
/** How much of one command's output is read back; the window shows the tail anyway. */
const MAX_OUTPUT_BYTES = 4 * 1024 * 1024;
/** How much a command may print before it is stopped. */
const MAX_LOG_BYTES = 256 * 1024 * 1024;

/**
 * Output with its binary lines replaced by one note each. A line is binary
 * when a fair share of it is control characters or replacement characters —
 * bytes that were never text. Runs of such lines fold into one note.
 */
export function withoutBinary(output: string): string {
	const lines = output.split("\n");
	const out: string[] = [];
	let run = 0;
	let bytes = 0;
	const flush = () => {
		if (run) out.push(`[${run} line(s) of binary output, ~${bytes} bytes, not shown]`);
		run = 0;
		bytes = 0;
	};
	for (const line of lines) {
		if (line.length >= 8 && isBinary(line)) {
			run += 1;
			bytes += line.length;
			continue;
		}
		flush();
		out.push(line);
	}
	flush();
	return out.join("\n");
}

function isBinary(line: string): boolean {
	let bad = 0;
	for (const ch of line) {
		const code = ch.codePointAt(0) ?? 0;
		if (code === 0xfffd || (code < 32 && code !== 9 && code !== 13) || (code >= 0x80 && code < 0xa0)) bad += 1;
	}
	return bad / line.length > 0.1;
}
const DEFAULT_TIMEOUT = 120;

/** How much of a command fits in a title bar. */
const TITLE_WIDTH = 60;

/**
 * The harness's own secrets, by the names its store writes them under: a
 * provider's key is `<PROVIDER>_API_KEY`, and an app's is `BOTTEGA_KEY_<APP>_<FIELD>`.
 * A command the agent runs must not read them — `env` in a terminal window is
 * one screen away from a key in a transcript — and nothing a command does
 * needs the key the model is answering on. What else the shell exported is
 * the operator's, and stays.
 */
const SECRET = /^BOTTEGA_KEY_|_API_KEY$/;

/**
 * The environment a command gets: this process's, without the keys. Where the operator named an account for the
 * agent's commands, the command runs as it and gets its environment (`asAccount`).
 */
export function childEnv(account?: Account, from: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
	const env: NodeJS.ProcessEnv = {};
	for (const [name, value] of Object.entries(from)) if (!SECRET.test(name)) env[name] = value;
	return asAccount(env, account);
}

/** What a command's window keeps. `command` and `code` are absent until one has run. */
type State = {
	cwd: string;
	command?: string;
	code?: number;
};

function tilde(path: string): string {
	const home = runAs()?.home ?? process.env.HOME;
	return home && path.startsWith(home) ? `~${path.slice(home.length)}` : path;
}

function runBash(
	command: string,
	cwd: string,
	seconds: number,
): Promise<{ output: string; cwd: string; code: number }> {
	// The marker survives a failing command, so `cd` still takes effect.
	const script = `${command}\n__bottega_status=$?\nprintf '\\n%s%s\\n' '${PWD_MARKER}' "$PWD"\nexit $__bottega_status`;
	return new Promise((done) => {
		// The output goes to a file, not a pipe. A server started with `&` inherits
		// what the command writes to, and while it held a pipe the call waited out
		// its whole timeout and then killed the server it had been asked to start.
		// With a file the call ends when bash does, and whatever was started keeps
		// writing somewhere the agent can read.
		const account = runAs();
		const dir = mkdtempSync(join(tmpdir(), "bottega-sh-"));
		const log = join(dir, "output");
		const fd = openSync(log, "w");
		// What a lingering command goes on printing is the agent's to read: the file is its account's.
		if (account) for (const path of [dir, log]) chownSync(path, account.uid, account.gid);
		// Its own process group, so a command that has to be killed is killed along
		// with what it started. stdin is /dev/null: nobody answers a prompt here, and
		// a command that asks one should hear end-of-file rather than wait to be killed.
		let child: ReturnType<typeof spawn>;
		try {
			child = spawn("bash", ["-c", script], {
				cwd,
				detached: true,
				env: childEnv(account),
				stdio: ["ignore", fd, fd],
				...spawnAs(account),
			});
		} finally {
			closeSync(fd);
		}
		let timedOut = false;
		let flooded = false;
		let settled = false;

		const finish = (code: number) => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			clearInterval(watch);
			// The command may have deleted its own output (`rm -rf /tmp/*`); that is
			// an empty output, not a call that never returns.
			let tail = { text: "", dropped: 0 };
			try {
				tail = tailOfFile(log, MAX_OUTPUT_BYTES);
			} catch {
				// Gone: nothing to show.
			}
			const { text, dropped } = tail;
			const raw = (dropped ? `[${dropped} earlier bytes dropped]\n` : "") + text;
			let output = raw;
			let nextCwd = cwd;
			// The marker only counts at the start of a line. `set -x` traces the
			// `printf` this appends, and that trace *contains* the marker mid-line —
			// so searching the whole text found the trace instead of the output it
			// was describing, and the working directory became `/app\n+ exit 0`.
			// Every command after that one failed, for the rest of the run.
			const lines = raw.split("\n");
			const at = lines.findLastIndex((line) => line.startsWith(PWD_MARKER));
			if (at >= 0) {
				nextCwd = (lines[at] as string).slice(PWD_MARKER.length).trim() || cwd;
				output = lines.slice(0, at).join("\n");
			}
			const lingering = !flooded && !timedOut && child.pid !== undefined && groupAlive(child.pid);
			if (flooded) output += `\n[killed: printed more than ${MAX_LOG_BYTES / 1024 / 1024} MB]`;
			else if (timedOut) output += `\n[killed after ${seconds}s]`;
			// Said, because "exit 0" alone reads as "it ran and finished", and a
			// server that is still up is the thing the agent will look for next.
			else if (lingering) output += `\n[still running in the background; what it prints from here on goes to ${log}]`;
			if (!lingering) rmSync(dir, { recursive: true, force: true });
			// Binary on the screen is a page of noise that costs tokens and shows
			// nothing: a `cat` of a PNG, a `head` of an archive. Say what it was
			// instead. Measured 2026-09-16: a run that catted twenty images put
			// six hundred lines of it in front of the model.
			output = withoutBinary(output);
			done({ output: output.replace(/\n+$/, ""), cwd: nextCwd, code });
		};

		const timer = setTimeout(() => {
			timedOut = true;
			killGroup(child.pid);
			// Resolve now rather than waiting for bash to be reaped: a step that
			// never returns costs the entire run — one blocking command burned 28
			// minutes of a 30-minute budget before this was fixed.
			finish(124);
		}, seconds * 1000);
		// A file has no back-pressure, so a command that never stops printing is
		// stopped here rather than left to fill the disk.
		const watch = setInterval(() => {
			let size = 0;
			try {
				size = statSync(log).size;
			} catch {
				return;
			}
			if (size <= MAX_LOG_BYTES) return;
			flooded = true;
			killGroup(child.pid);
			finish(124);
		}, 500);

		child.on("error", (error) => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			clearInterval(watch);
			rmSync(dir, { recursive: true, force: true });
			done({ output: `bottega: failed to start bash: ${error.message}`, cwd, code: 127 });
		});
		// `exit`, not `close`: bash is done, whatever it left running in the background.
		// A shell killed by a signal has no code, and is not a success.
		child.on("exit", (code, signal) => finish(code ?? 128 + (signal ? (constants.signals[signal] ?? 0) : 0)));
	});
}

function killGroup(pid: number | undefined): void {
	try {
		// Negative pid: the whole group, not just bash.
		if (pid) process.kill(-pid, "SIGKILL");
	} catch {
		// Already gone, or no permission to signal the group.
	}
}

/** Whether anything the command started is still running in its process group. */
function groupAlive(pid: number): boolean {
	try {
		process.kill(-pid, 0);
		return true;
	} catch {
		return false;
	}
}

/** The last `most` bytes of a file, and how many came before them. */
function tailOfFile(path: string, most: number): { text: string; dropped: number } {
	const fd = openSync(path, "r");
	try {
		const size = fstatSync(fd).size;
		const start = Math.max(0, size - most);
		const buffer = Buffer.alloc(size - start);
		readSync(fd, buffer, 0, buffer.length, start);
		return { text: buffer.toString(), dropped: start };
	} finally {
		closeSync(fd);
	}
}

/** Run a command in its own window. */
export async function runCommand(win: WindowState<State>, command: string, seconds = DEFAULT_TIMEOUT): Promise<string> {
	const cwd = stateString(win, "cwd", process.cwd());
	win.state.command = command;
	win.title = `$ ${command.split("\n")[0]?.slice(0, TITLE_WIDTH) ?? ""}`;
	const result = await runBash(command, cwd, seconds);
	// The title bar carries the command, so the output does not repeat it — except
	// when the bar had to cut it short, and then the whole of it leads the output
	// rather than leaving the screen showing half a pipeline.
	if (command.length > TITLE_WIDTH || command.includes("\n")) push(win, `$ ${command}`);
	if (result.output) push(win, result.output);

	win.state.cwd = result.cwd;
	win.state.code = result.code;
	win.scroll = 0;
	const lines = result.output ? result.output.split("\n").length : 0;
	return `exit ${result.code}, ${lines} line(s) of output`;
}

// The bare name `sh`, not `terminal_sh`: the system prompt teaches it by the
// name every agent already knows it by. Not navigation: a command changes things.
const verbs: Verb<any, State>[] = [
	verb({
		name: "sh",
		tool: "sh",
		description:
			"Run a bash command. Its output goes to a terminal window of its own. Every command starts in the " +
			"working directory, in a fresh shell: nothing carries from one command to the next, so `cd build && make` " +
			"is one command. Long output is not lost — it scrolls. Several commands in one step are issued at " +
			"once and cannot inform each other, so a command that might change what another is reading belongs in " +
			"a step of its own. A command that leaves something running (`server &`) returns when the shell exits; " +
			"what it starts keeps running, and the window names the file its later output goes to.",
		params: Type.Object({
			command: Type.String({ description: "The command." }),
			timeout_seconds: Type.Optional(Type.Number({ description: "Kill it after this long (default 120)." })),
		}),
		// A window each, and never an existing one: a command's output is written
		// once and then finished with, so the only way it can dirty a screen is by
		// sharing a window with the next command. And the working directory each
		// time: there is no session behind these windows carrying a current
		// directory from one to the next.
		async run({ command, timeout_seconds }, ctx) {
			const win = await ctx.open(ctx.workdir);
			let seconds = timeout_seconds;
			// A command may not be given more than a third of the time the run has
			// left: one ten-minute install on a fifteen-minute budget left a run with
			// nothing to hand in (adaptive-rejection-sampler, 2026-09-18).
			let capped = "";
			const deadline = ctx.ws.data.deadline;
			if (deadline && seconds !== undefined) {
				const left = Math.max(0, Math.floor((deadline.at - Date.now()) / 1000));
				const most = Math.max(60, Math.floor(left / 3));
				if (seconds > most) {
					capped = ` (timeout capped to ${most}s: ${Math.round(left / 60)} min left in the run)`;
					seconds = most;
				}
			}
			const note = (await runCommand(win, command, seconds)) + capped;
			ctx.focus(win);
			return note;
		},
	}),
];

export const terminal: AppDef<State> = {
	name: "terminal",
	label: "Terminal",
	about: "The commands the agent runs, one window each.",
	machine: true,
	summary: "command output; `sh` runs here and each command gets a window of its own",
	guidance: `\`sh\` is for *running* things — builds, tests, servers, git. **Every command
starts in the working directory**, in a shell of its own: nothing carries from
one command to the next, so \`cd build && make\` is one command, and \`cd build\`
on its own does nothing at all. There is no current directory to keep track of.
Each command gets a window; \`close terminal\` puts them all down at once.`,
	// Not `volatile`. That flag exists for a window that changes by its nature
	// rather than by circumstance, and a command's window is written once and then
	// never again — which is the point of there being one per command.
	defaults: { budget: 600, anchor: "bottom", minContent: 300 },
	verbs,

	open(arg, win, ctx) {
		// A directory the agent names by hand is checked, because a typo should be
		// said out loud rather than silently becoming the working directory.
		const cwd = arg?.trim() || ctx.workdir;
		if (arg?.trim() && (!existsSync(cwd) || !statSync(cwd).isDirectory())) throw new Error(`not a directory: ${cwd}`);
		win.state.cwd = cwd;
		win.title = tilde(cwd);
	},

	/**
	 * Fixed the moment the command finishes, and never touched again — which is
	 * what makes it free. Where the command *ended up* is not shown, because it
	 * does not carry: the next command starts in the working directory like this
	 * one did, and printing it would suggest otherwise.
	 */
	status(win) {
		if (win.state.command === undefined) return tilde(stateString(win, "cwd"));
		return `exit ${stateNumber(win, "code")}`;
	},

	collapsed(win) {
		const command = stateString(win, "command");
		if (!command) return empty("no command yet");
		const lines = win.lines.length;
		return (
			`$ ${command.split("\n")[0]?.slice(0, TITLE_WIDTH) ?? ""} → exit ${stateNumber(win, "code")}, ` +
			`${lines} line(s) — ${NO_ROOM}; \`focus ${win.id}\` to bring it back`
		);
	},

	snapshot(win) {
		const { lines, dropped } = tailOf(win.lines);
		return {
			command: stateString(win, "command"),
			cwd: stateString(win, "cwd"),
			code: typeof win.state.code === "number" ? win.state.code : null,
			lines,
			dropped,
			total: win.lines.length,
		};
	},
};
