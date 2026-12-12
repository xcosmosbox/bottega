/** bottega as a process a host drives: one session, JSON lines on stdin and stdout.
 *
 *     bottega serve
 *
 * The loop is the desktop's own (`session.ts`); the host stands where the
 * window stood. It is what a program that runs agents for other programs
 * needs of one: open a session or take one up again, hand it input, stop it,
 * and read what it did as it does it. OAR's bottega runtime is the first
 * such host.
 *
 * A line in is a command, `{id, method, …}`; it is answered once, by
 * `{type: "response", id, result}` or `{…, error: {code, message}}`:
 *
 * - `open {cwd, provider?, model?, thinking?, baseUrl?, apps?, context?,
 *   instructions?, features?, maxSteps?}` makes a session for that directory;
 *   `resume {sessionId, cwd, thinking?, instructions?, context?, maxSteps?}`
 *   takes one up. A `thinking` the model cannot run is refused,
 *   `unsupported_thinking`. With no `context`, a session works within the one
 *   its home's settings name (`defaults.context`), else its model's whole
 *   window, 256,000 tokens where the window is unknown. A `resume` takes the
 *   size the same way, as the host and its home say now: a session keeps no
 *   size of its own between two lives.
 *   `maxSteps` bounds a turn's steps; there is no bound unless the host gives
 *   one. Both answer `{sessionId, root, provider, model, thinking, apps}`.
 * - `prompt {text, inputId?, origin?}` starts a turn; `busy` while one runs.
 *   `steer {…}` puts the same into a running turn, which sees it at its next
 *   step; `no_active_turn` when none runs.
 * - `cancel` stops the turn; `dispose` ends the session and the process.
 *
 * Whose words an input is decides how it arrives, by `origin.kind`. A
 * person's (`user`, or no origin) is a line in the conversation. Anything
 * else is the host reporting an event, and an event here is a knock
 * (`core/src/inbox.ts`): it wakes the session and leaves one line saying
 * where to look, and what there is to read stays in the app that holds it.
 * A knock signed by an app bottega has (`origin.source`, Raft's `raft`)
 * turns that app on in a session that lacks it, before the event is told:
 * the event is read and answered there. A knock starts a turn unless the
 * person stopped the session; one that does not is given back as
 * `input_dropped`. How often the world may wake
 * it is the host's rule, not the session's: there is no bound on turns the
 * world starts in a row here.
 *
 * Every other line out is something that happened: `ready` once at the
 * start, then `turn_started`, `said` (a line of the conversation, the
 * person's or the agent's), `action` (one thing the agent did), `note` (the
 * harness's own aside), `step` (what a model call cost), `screen` (what
 * the agent saw when it took the step: each window and the block under its
 * title bar as the model read it; a session taken up again sends its last
 * one after the answer), `input_dropped` and
 * `turn_ended {outcome: completed | aborted | failed | capped}`.
 */

import { closeSync, existsSync, openSync, readSync, statSync } from "node:fs";
import { createInterface } from "node:readline";
import type { Readable, Writable } from "node:stream";
import type { Turn } from "@bottega/core/app.ts";
import type { Frame } from "@bottega/core/trajectory.ts";
import { Workspace, type WorkspaceConfig, WorkspaceError } from "@bottega/core/workspace.ts";
import { bottegaStore } from "@bottega/host/store.ts";
import { runtimeOf, THINKING_LEVELS, type Thinking } from "@bottega/loop/runtime.ts";
import { clampThinkingLevel, getSupportedThinkingLevels } from "@earendil-works/pi-ai";
// Imported, not read beside the module: a bundle of bottega carries its version.
import manifest from "../package.json" with { type: "json" };
import { ConfigError, createWorkspace, defaultContext, fitScreen, newWorkspaceConfig } from "./config.ts";
import { ModelError, resolveTarget } from "./models.ts";
import { type Entry, type Presenter, Session } from "./session.ts";
import { readSettings } from "./settings.ts";

export const SERVE_PROTOCOL = 1;

/** How long a knock is given to start its turn before it is given back, past the session's own gathering. */
const KNOCK_GRACE_MS = 1000;
/** A host has gathered its burst already: a knock is not held for a second one. */
const GATHER_MS = 0;
type Json = Record<string, unknown>;

class Refusal extends Error {
	readonly code: string;
	constructor(code: string, message: string) {
		super(message);
		this.code = code;
	}
}

interface Origin {
	kind?: string;
	source?: string;
}

const text = (value: unknown): string | undefined => (typeof value === "string" && value ? value : undefined);
const list = (value: unknown): string[] | undefined =>
	Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : undefined;

/**
 * The screen a step was taken from, as the model read it: each window in the
 * order the windows opened, with the block under its title bar (empty for a
 * window off the screen). The frame is the record `bottega trace` replays; a
 * host shows the latest one, so a person sees what the agent last looked at.
 */
function screenOf(frame: Frame): Json {
	return {
		type: "screen",
		step: frame.step,
		budget: frame.viewport.budget,
		promptTokens: frame.promptTokens,
		windows: frame.windows.map((win) => ({
			id: win.id,
			app: win.app,
			title: win.title,
			holding: win.holding,
			onScreen: win.onScreen,
			focused: win.focused,
			...(win.collapsed ? { collapsed: true } : {}),
			changedAt: win.changedAt,
			tokens: win.tokens,
			lines: win.lines,
		})),
	};
}

/** The last whole frame in the first `end` bytes of a frames file; none when it has none or it does not read. */
function lastFrame(path: string, end: number): Frame | undefined {
	if (end <= 0 || !existsSync(path)) return undefined;
	const fd = openSync(path, "r");
	try {
		let tail = Buffer.alloc(0);
		for (let start = end; start > 0; ) {
			const size = Math.min(1 << 20, start);
			start -= size;
			const chunk = Buffer.alloc(size);
			readSync(fd, chunk, 0, size, start);
			tail = Buffer.concat([chunk, tail]);
			// Whole lines only: a frame half written when its process ended is not one.
			const whole = tail.subarray(0, tail.lastIndexOf(10) + 1);
			const from = whole.subarray(0, -1).lastIndexOf(10);
			if (whole.length > 0 && (from >= 0 || start === 0)) {
				return JSON.parse(whole.subarray(from + 1).toString("utf8")) as Frame;
			}
		}
		return undefined;
	} catch {
		return undefined;
	} finally {
		closeSync(fd);
	}
}

export function bottegaVersion(): string {
	return manifest.version;
}

/** One session and what the host has been told of it so far. */
class Hosted {
	readonly session: Session;
	/** The session's loop, started by the host's first input. */
	private loop: Promise<void> | undefined;
	private readonly send: (message: Json) => void;
	private working = false;
	private cancelled = false;
	private failure: string | undefined;
	private capped: string | undefined;
	/** The last reason the session gave for not letting the world start a turn. */
	private kept: string | undefined;
	/** Lines given as the person's, not yet in the conversation, oldest first. */
	private readonly lines: (string | undefined)[] = [];
	/** Knocks not yet on a screen a step was taken from. */
	private readonly knocks: { inputId: string | undefined; timer: NodeJS.Timeout | undefined }[] = [];
	/** Inputs the turn under way, or the next one, has taken in. */
	private covered: string[] = [];
	private framesAt = 0;

	constructor(ws: Workspace, maxSteps: number, send: (message: Json) => void) {
		this.send = send;
		this.framesAt = existsSync(ws.framesPath) ? statSync(ws.framesPath).size : 0;
		// Who wakes a served session is the host's to decide. The bound on turns the world starts in a row is for a
		// session nobody else watches over (the desktop, the CLI); a host has its own rule for when to deliver, the
		// same for every runtime it carries, and Raft's daemon says "notification" of a person's message too.
		this.session = new Session(ws, this.view(), { maxSteps, gatherMs: GATHER_MS, autoTurns: Number.POSITIVE_INFINITY });
	}

	/** The session's loop, ended once it is left; nothing to wait for when no input ever started it. */
	get done(): Promise<void> {
		return this.loop ?? Promise.resolve();
	}

	/**
	 * The loop starts with the host's first input, not when the session opens.
	 * A session taken up again may hold an event no step saw (its process ended
	 * mid-step): a loop running from the start would wake for it on its own,
	 * and the input the host gives next would find a turn under way and be
	 * refused as busy. The host gives that input because something is waiting,
	 * so the turn it starts shows the old event on its first screen anyway.
	 */
	private start(): void {
		this.loop ??= this.session.run();
	}

	/** A session taken up again shows the screen its last step was taken from, before it takes another. */
	showLast(): void {
		const frame = lastFrame(this.session.ws.framesPath, this.framesAt);
		if (frame) this.send(screenOf(frame));
	}

	get busy(): boolean {
		return this.working || this.session.busy || this.lines.length > 0 || this.knocks.length > 0;
	}

	/** A person's line: into the conversation, and a turn if none is running. */
	say(line: string, inputId: string | undefined): void {
		this.lines.push(inputId);
		// A host's text is text: one that opens with a slash is not the front end's verb.
		this.session.submit(line.startsWith("/") ? ` ${line}` : line);
		this.start();
	}

	/** The host reporting an event: a knock, signed by where it came from, which brings the app of that name. */
	async knock(line: string, inputId: string | undefined, origin: Origin): Promise<void> {
		const source = origin.source ?? "host";
		if (await this.session.bring(source))
			this.send({ type: "note", text: `(${source} is on: its events are read there)` });
		const entry: (typeof this.knocks)[number] = { inputId, timer: undefined };
		this.knocks.push(entry);
		// A turn under way sees it at its next step. An idle session starts one,
		// unless its own rules keep the world waiting: then nothing would ever
		// say so, and the host is told instead.
		if (!this.working) {
			entry.timer = setTimeout(() => {
				const at = this.knocks.indexOf(entry);
				if (at < 0 || this.working) return;
				this.knocks.splice(at, 1);
				this.send({
					type: "input_dropped",
					...(inputId ? { inputId } : {}),
					reason: this.kept ?? "the session started no turn for this event",
				});
			}, GATHER_MS + KNOCK_GRACE_MS);
		}
		// The knock's words are the host's whole account of what arrived: an app of the session that lists what
		// waits keeps what they name before the event is told, since the turn window shows its rows in the
		// knock's place, and its source may not count the thing yet at the instant it wakes the agent for it.
		this.session.noticed(source, line);
		this.session.notify(source, { subject: source, line, urgency: "wake" });
		this.start();
	}

	cancel(): boolean {
		if (!this.session.interrupt()) return false;
		this.cancelled = true;
		return true;
	}

	/** What the model calls made since the last look cost, one line a step. */
	private steps(): void {
		const path = this.session.ws.framesPath;
		if (!existsSync(path)) return;
		const size = statSync(path).size;
		if (size <= this.framesAt) return;
		const fd = openSync(path, "r");
		const buffer = Buffer.alloc(size - this.framesAt);
		readSync(fd, buffer, 0, buffer.length, this.framesAt);
		closeSync(fd);
		const end = buffer.lastIndexOf(10);
		if (end < 0) return;
		this.framesAt += end + 1;
		let last: Frame | undefined;
		for (const line of buffer.subarray(0, end).toString("utf8").split("\n")) {
			if (!line.trim()) continue;
			const frame = JSON.parse(line) as Frame;
			last = frame;
			const config = this.session.ws.data.config;
			this.send({
				type: "step",
				step: frame.step,
				provider: config.provider,
				model: config.model,
				usage: frame.usage ?? null,
				promptTokens: frame.promptTokens ?? null,
				contextBudget: config.contextBudget ?? null,
				...(frame.responseId ? { responseId: frame.responseId } : {}),
			});
		}
		// Only the newest screen: a host shows the one the agent last looked at.
		if (last) this.send(screenOf(last));
		// A step was taken from a screen that showed every knock so far.
		this.taken();
	}

	private taken(): void {
		for (const knock of this.knocks.splice(0)) {
			clearTimeout(knock.timer);
			if (knock.inputId) this.covered.push(knock.inputId);
		}
	}

	private view(): Presenter {
		return {
			turn: (turn: Turn) => {
				const inputId = turn.who === "user" ? this.lines.shift() : undefined;
				if (inputId) this.covered.push(inputId);
				this.send({
					type: "said",
					id: turn.id,
					step: turn.step,
					who: turn.who,
					text: turn.text,
					...(inputId ? { inputId } : {}),
				});
			},
			action: (entry: Entry) => {
				this.send({ type: "action", ...entry });
			},
			note: (note: string) => {
				this.send({ type: "note", text: note });
				if (/^\(the agent hit an error: /.test(note)) this.failure = note.slice(1, -1);
				else if (/^\(stopped at \d+ steps/.test(note)) this.capped = note.slice(1, -1);
				else if (/^\(stopped: /.test(note)) this.failure = note.slice(1, -1);
				else if (/ — not waking the agent: /.test(note)) this.kept = note.slice(1, -1);
			},
			show: () => {},
			reset: (ws: Workspace) => {
				this.framesAt = existsSync(ws.framesPath) ? statSync(ws.framesPath).size : 0;
			},
			busy: (what) => {
				this.steps();
				if (what && !this.working) {
					this.working = true;
					this.cancelled = false;
					this.failure = undefined;
					this.capped = undefined;
					this.kept = undefined;
					// The turn's first screen shows every knock that rang before it.
					this.taken();
					this.send({
						type: "turn_started",
						step: this.session.ws.data.step,
						...(this.covered[0] ? { inputId: this.covered[0] } : {}),
					});
				} else if (!what && this.working) {
					this.working = false;
					const outcome = this.cancelled ? "aborted" : this.failure ? "failed" : this.capped ? "capped" : "completed";
					const reason = this.cancelled ? undefined : (this.failure ?? this.capped);
					const inputIds = this.covered;
					this.covered = [];
					this.send({
						type: "turn_ended",
						step: this.session.ws.data.step,
						outcome,
						...(reason ? { reason } : {}),
						inputIds,
					});
				}
			},
		};
	}
}

/** The thinking level a host asked for, in bottega's spelling, or none. */
function askedThinking(fields: Json): Thinking | undefined {
	const thinking = text(fields.thinking);
	if (thinking !== undefined && !(THINKING_LEVELS as readonly string[]).includes(thinking)) {
		throw new Refusal(
			"unsupported_thinking",
			`no thinking level '${thinking}' — the levels are ${THINKING_LEVELS.join(", ")}`,
		);
	}
	return thinking as Thinking | undefined;
}

/**
 * The level a session runs at, set on its config: the host's, which the model
 * must take (pi would otherwise run another level in its place, unsaid), or,
 * when the host named none, the config's own brought within the model's menu.
 */
function fitThinking(config: WorkspaceConfig, asked: Thinking | undefined): void {
	const { model } = resolveTarget(config);
	const menu = getSupportedThinkingLevels(model);
	const runtime = runtimeOf(config);
	if (asked !== undefined && !menu.includes(asked)) {
		throw new Refusal(
			"unsupported_thinking",
			`${config.provider}/${config.model ?? ""} takes no thinking level '${asked}' — it takes ${menu.join(", ")}`,
		);
	}
	const level = asked ?? clampThinkingLevel(model, runtime.thinking ?? "off");
	config.runtime = { ...runtime, thinking: level === "off" ? null : level };
}

async function make(fields: Json): Promise<Workspace> {
	const cwd = text(fields.cwd);
	if (!cwd) throw new Refusal("invalid_request", "open needs the directory the session is for, as cwd");
	const thinking = askedThinking(fields);
	const context = fields.context === undefined ? undefined : Number(fields.context);
	if (context !== undefined && !(context > 0)) throw new Refusal("invalid_request", "context is a number of tokens");
	const config = newWorkspaceConfig(
		{
			provider: text(fields.provider),
			model: text(fields.model),
			baseUrl: text(fields.baseUrl),
			thinking: thinking as Thinking | undefined,
			workdir: cwd,
			apps: list(fields.apps),
			contextBudget: context,
			instructions: text(fields.instructions),
			features: list(fields.features),
		},
		readSettings(),
		// A host's new session: reasoning on, and the model's whole window, as pi gives one.
		{ thinking: "medium" },
	);
	fitThinking(config, thinking);
	return createWorkspace(Workspace.newSessionId(), config);
}

function take(fields: Json): Workspace {
	const sessionId = text(fields.sessionId);
	const cwd = text(fields.cwd);
	if (!sessionId || !cwd) throw new Refusal("invalid_request", "resume needs sessionId and cwd");
	let ws: Workspace;
	try {
		ws = Workspace.open(bottegaStore(), sessionId, cwd);
	} catch (error) {
		if (error instanceof WorkspaceError) throw new Refusal("session_not_found", error.message);
		throw error;
	}
	// The host's standing text, how hard the model thinks and how much context it works within are the host's to
	// change between two lives of a session; its model is not: the session's record was written for that one. The
	// context is the host's as it is now, whatever the session had before: its own `context`, else what it keeps in
	// the session's home (`defaults.context`), else the default.
	const instructions = text(fields.instructions);
	const thinking = askedThinking(fields);
	const asked = fields.context === undefined ? undefined : Number(fields.context);
	if (asked !== undefined && !(asked > 0)) throw new Refusal("invalid_request", "context is a number of tokens");
	const config = ws.data.config;
	const context = asked ?? readSettings().defaults.context ?? defaultContext(config);
	if (context !== config.contextBudget) {
		config.contextBudget = context;
		fitScreen(ws, { asked: true });
		ws.save();
	}
	if (thinking !== undefined && thinking !== (runtimeOf(config).thinking ?? "off")) {
		fitThinking(config, thinking);
		ws.save();
	}
	if (instructions !== undefined && instructions !== config.instructions) {
		config.instructions = instructions;
		ws.save();
	}
	return ws;
}

/** Serve one session over a pair of streams until it is disposed or the input ends. */
export async function serve(input: Readable, output: Writable): Promise<void> {
	const send = (message: Json): void => {
		output.write(`${JSON.stringify(message)}\n`);
	};
	let hosted: Hosted | undefined;
	let disposed = false;

	const opened = (ws: Workspace, fields: Json): Json => {
		// How long a turn runs is the host's to bound, as how often the world wakes it is: none unless it says.
		// Raft's built-in pi has no step cap either; a turn repeating one call with one result still stops.
		const maxSteps = fields.maxSteps === undefined ? Number.POSITIVE_INFINITY : Number(fields.maxSteps);
		if (!(maxSteps > 0)) throw new Refusal("invalid_request", "maxSteps is a number of steps");
		hosted = new Hosted(ws, maxSteps, send);
		const config = ws.data.config;
		return {
			sessionId: ws.name,
			root: ws.root,
			provider: config.provider,
			model: config.model,
			thinking: runtimeOf(config).thinking ?? "off",
			apps: config.apps,
		};
	};
	const session = (): Hosted => {
		if (!hosted) throw new Refusal("not_open", "no session is open — open or resume one first");
		return hosted;
	};
	const given = async (fields: Json, running: boolean): Promise<Json> => {
		const at = session();
		const line = typeof fields.text === "string" ? fields.text : "";
		if (!line) throw new Refusal("invalid_request", "an input needs its text");
		if (running && !at.busy) throw new Refusal("no_active_turn", "no active turn");
		if (!running && at.busy) throw new Refusal("busy", "busy");
		const origin = (fields.origin ?? {}) as Origin;
		const inputId = text(fields.inputId);
		const knock = origin.kind !== undefined && origin.kind !== "user";
		if (knock) await at.knock(line, inputId, origin);
		else at.say(line, inputId);
		return { as: knock ? "event" : "line" };
	};

	const handle = async (fields: Json): Promise<Json> => {
		switch (fields.method) {
			case "open":
				if (hosted) throw new Refusal("already_open", "this process already has its session");
				return opened(await make(fields), fields);
			case "resume":
				if (hosted) throw new Refusal("already_open", "this process already has its session");
				return opened(take(fields), fields);
			case "prompt":
				return given(fields, false);
			case "steer":
				return given(fields, true);
			case "cancel":
				if (!session().cancel()) throw new Refusal("no_active_turn", "no active turn");
				return {};
			case "dispose":
				disposed = true;
				hosted?.session.leave();
				await hosted?.done;
				return {};
			default:
				throw new Refusal("unknown_method", `no method '${String(fields.method)}'`);
		}
	};

	send({ type: "ready", protocol: SERVE_PROTOCOL, version: bottegaVersion() });
	for await (const line of createInterface({ input, crlfDelay: Number.POSITIVE_INFINITY })) {
		if (!line.trim()) continue;
		let fields: Json;
		try {
			fields = JSON.parse(line) as Json;
		} catch {
			send({ type: "error", message: "a line that is not JSON was dropped" });
			continue;
		}
		const id = fields.id;
		try {
			send({ type: "response", id, result: await handle(fields) });
			if (fields.method === "resume") hosted?.showLast();
		} catch (error) {
			const code =
				error instanceof Refusal
					? error.code
					: error instanceof ConfigError || error instanceof ModelError
						? "invalid_request"
						: "error";
			send({
				type: "response",
				id,
				error: { code, message: error instanceof Error ? error.message : String(error) },
			});
		}
		if (disposed) break;
	}
	// The host went away without saying so: the session ends with it.
	if (!disposed) {
		hosted?.session.leave();
		await hosted?.done;
	}
}
