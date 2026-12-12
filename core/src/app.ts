/** The app contract, and the registry the runtime fills.
 *
 * An app owns a window. It decides what the window looks like inside, what can
 * be done to it, and what happens then; the window manager decides nothing
 * about any of those. Everything an app may reach of core comes through this
 * module. An app that imports anything else of core is coupled to how core
 * happens to be built this week, and Biome refuses the import.
 *
 * Actions are *verbs*. An app declares them once — typed parameters, and the
 * handler those types flow into — and core makes each one a named tool for
 * the model — `editor_read`, `board_add`
 * — so a small model is never asked to compose a command line, and the person
 * reaches the same verb through the same door. Every hook takes its subject
 * first and a context last; the contexts nest, so an app that needs only the
 * workspace ignores the rest.
 */

import { isAbsolute, join, relative, resolve } from "node:path";
import type { Tool } from "@earendil-works/pi-ai";
import { type Static, type TSchema, type TUnsafe, Type } from "typebox";
import { type Disk, files } from "./disk.ts";
import { notify } from "./inbox.ts";
import { setMaxContentSource, setMinContentSource, setPinnedSource } from "./layout.ts";
import { isClosed } from "./operator.ts";
import { lineCost } from "./render.ts";
import { configVar, hasMachine, type Store } from "./store.ts";
import { type Anchor, MIN_WINDOW_BUDGET, type WindowState, Workspace } from "./workspace.ts";

class AppError extends Error {}

// The schema vocabulary a verb's parameters are written in, and the JSON a
// call's arguments are. Re-exported so an app depends on this contract and not
// on the model SDK core happens to use.
export type { JsonObject } from "@earendil-works/pi-ai";
export { type Static, type TSchema as Schema, Type };

/**
 * One of a fixed set of words, as `{type: "string", enum}`: the form every
 * provider takes, where a union of constants is refused by some (Google's).
 * pi-ai's own builds its own schema kind since 1.7, so this is TypeBox's, as
 * pi-ai's was before.
 */
export function StringEnum<const T extends readonly string[]>(
	values: T,
	options?: { description?: string; default?: T[number] },
): TUnsafe<T[number]> {
	return Type.Unsafe<T[number]>({
		type: "string",
		enum: values,
		...(options?.description && { description: options.description }),
		...(options?.default && { default: options.default }),
	});
}

/** Who is acting on the world: the agent, or the person it works for. */
export type Actor = "agent" | "user";

/* ── contexts ────────────────────────────────────────────────────────────── */

/**
 * How far what an app keeps is shared. `session`: this chat alone. `project`:
 * every session of this working directory, so a second agent or the person's
 * next chat opens onto the same thing. `machine`: every project here. State a
 * service holds has no scope at all — the service is where it lives, and a
 * window is a view of it.
 */
export type Scope = "session" | "project" | "machine";

/** What every hook gets: the world, who is acting on it, and the app's own settings. */
export interface Ctx<C = Record<string, unknown>> {
	ws: Workspace;
	workdir: string;
	actor: Actor;
	/** The step under way; 0 before the run began. */
	step: number;
	/** The app's settings, resolved: what `config` declared, filled in by the runtime. */
	config: C;
	/**
	 * The directory that is this app's alone at a scope, never beside the app's
	 * code: an update replaces the code and leaves this. A session's is in the
	 * session; a project's and the machine's are under `store.shared`, so every
	 * runtime here sees them. Not created until something is written. It is on
	 * `disk`, and is a directory a program can open only where that is this
	 * machine's files: an app that hands it to one needs the machine.
	 */
	dataDir(scope: Scope): string;
	/**
	 * What the session is written on, for what the app keeps under `dataDir`:
	 * an app that reads and writes there through this, rather than through
	 * `node:fs`, runs wherever the session does (`disk.ts`).
	 */
	disk: Disk;
	/**
	 * Tell this session something happened, signed as this app. Safe to keep
	 * and call later, from outside any step — a server's notification, a
	 * watcher — which is what it is for: it writes to the session's inbox and
	 * touches nothing else.
	 */
	emit(event: AppEvent): void;
}

/* ── events ──────────────────────────────────────────────────────────────── */

/**
 * How much an event asks of the agent. `ambient`: the windows it names are
 * drawn again before the next step, and nothing is said. `notice`: and one
 * line in the turn window points at it. `wake`: and an idle session starts a
 * turn to look.
 */
export type Urgency = "ambient" | "notice" | "wake";

/**
 * Something that happened while the agent was not looking, said by an app or
 * by anything that can write to a session's inbox (`core/src/inbox.ts`).
 *
 * It changes *when* the agent looks, never *what* it sees: content stays in
 * the windows, and an event only names which to draw again and leaves a
 * pointer to them.
 */
export interface AppEvent {
	/** What it is about, and what events coalesce on: `#eng`, `run 4812`, `counter://count`. */
	subject: string;
	/** The pointer the turn window shows, a short line naming where to look: `build failed — w7`. */
	line: string;
	/** Windows to draw again before the next step, by id; the app's `redraw` does it. */
	refresh?: string[];
	urgency: Urgency;
	/** Who did it, when that is somebody: `user`, `agent:researcher`, `slack:U024…`. */
	from?: string;
	/** The source's own id for it, so the same event said twice is taken once. */
	id?: string;
}

/**
 * One thing waiting to be read: the unit the agent lists and reads. A
 * conversation is one item, and an app's notices about one object are one
 * item (Raft's agent inbox has the same unit).
 *
 * What is waiting is asked of the apps whenever the screen is drawn
 * (`AppDef.items`), never kept from the events that announced it: an event
 * is a doorbell, and may be lost. An item stays listed until the app says it
 * has been read out, however often the list was seen.
 */
export interface InboxItem {
	/** Its address: a conversation's own (`#eng`, `dm:@ana`), or `app:<app>/<object>` for an app's notices. */
	target: string;
	/** How much of it has not been given out yet. */
	unread: number;
	/** Who it is from: the latest sender, or the app. */
	from?: string;
	/** The conversation it is about, when it is an app's notice about one. */
	about?: string;
	/** One line of it, never the thing itself. */
	preview?: string;
	/** How to read it: the call that gives out its next page. */
	read: string;
}

/** The slice of a window's buffer the model was shown this turn, for a snapshot to mark. */
export interface View {
	from: number;
	to: number;
	total: number;
	cost: number;
}

export interface ViewCtx<C = Record<string, unknown>> extends Ctx<C> {
	view: View;
}

/** Options for a window opened by an action. */
export interface OpenOptions {
	/** Pin the window to this many tokens. */
	tokens?: number;
	/** The window holds the answer to one question — a search, a listing — rather than being the app itself. */
	result?: boolean;
}

/**
 * What a verb gets: the world, and the ways to reach a window of its app.
 *
 * A verb decides where its result lands — `read` in the editor for *that*
 * file, `sh` in a terminal of its own, `add` in the app's front door — and the
 * agent never names a window to work in.
 */
export interface ActCtx<C = Record<string, unknown>, S extends Record<string, unknown> = Record<string, unknown>>
	extends Ctx<C> {
	/** The app's front door: its primary window, or the only one, or a new one. */
	door(): Promise<WindowState<S>>;
	/** The window of this app matching `match`, or a new one opened with `arg`. */
	windowFor(match: (win: WindowState) => boolean, arg?: string): Promise<WindowState<S>>;
	/** A new window of this app, always. */
	open(arg?: string): Promise<WindowState<S>>;
	/** A window of another app — how `files` hands a path to the `editor`. */
	openWindow(app: string, arg?: string, options?: OpenOptions): Promise<WindowState>;
	focus(win: WindowState): void;
}

/* ── actions ─────────────────────────────────────────────────────────────── */

/**
 * One thing an app can do, declared once: what it is called, what it takes,
 * and what it does.
 *
 * Core makes it a tool named `<app>_<verb>` — `tool` names it otherwise, for
 * the handful whose bare name the prompt teaches — with `params` as the
 * schema and a description built from `description` and the app's summary, so
 * every tool says what it does and which window it belongs to.
 *
 * `run` is given the arguments *as the schema types them*: they have been
 * checked against `params` at the one door every caller comes through — the
 * agent's tool call, a line of text, the person's hand on a panel — so there
 * is nothing to cast and nothing to check again.
 */
export interface Verb<P extends TSchema = TSchema, S extends Record<string, unknown> = any, C = any> {
	name: string;
	/** What it does and where the result lands, in a sentence or two. */
	description: string;
	/** `Type.Object({...})`, every property with a description. Absent for a verb that takes nothing. */
	params?: P;
	/** The tool's name, when not `<app>_<verb>`. */
	tool?: string;
	/** Only looks; changes nothing. Stall detection and the idle clock skip it. */
	navigation?: boolean;
	/** Ends the agent's turn once it has run: the world stops stepping until something changes. */
	yields?: boolean;
	/** Do it. Returns one line saying what happened; throws to refuse. */
	run(args: Static<P>, ctx: ActCtx<C, S>): Promise<string> | string;
}

/**
 * A verb, written where TypeScript can see its schema and its handler
 * together: in a list of verbs each has its own parameters, and only a call
 * can tie `run`'s arguments to `params` one verb at a time.
 */
export function verb<
	P extends TSchema,
	S extends Record<string, unknown> = Record<string, unknown>,
	C = Record<string, unknown>,
>(def: Verb<P, S, C>): Verb<P, S, C> {
	return def;
}

/** One action of a step, as the world records it and apps are told about it. */
export interface Action {
	/** The tool's name as it was called. */
	name: string;
	arguments?: Record<string, unknown>;
	/** One line saying what happened. */
	note: string;
	/** Absent, the agent's. A person's action is recorded as theirs. */
	actor?: Actor;
}

/** What one step did, told to every window after it. */
export interface StepEvent {
	step: number;
	/** The model's own text, outside any call: dropped by the world, and so worth a record. */
	text: string;
	/** The model's reasoning, when the provider returns it. */
	thinking: string;
	actions: Action[];
}

/* ── the conversation role ───────────────────────────────────────────────── */

/** One thing said in the conversation with the person, by either side. */
export interface Turn {
	/** `m12`: the twelfth turn. Stable, so a reply can name it. */
	id: string;
	/** The step it was said at; 0 before the run began. */
	step: number;
	who: Actor;
	text: string;
	/** Unix seconds, when known. */
	at?: number;
}

/**
 * The conversation with the person, as the app holding it exposes it.
 *
 * Core does not know which app the person talks through, only that one
 * enabled app holds the conversation and can do three things: put the person's
 * words where the agent will read them, say whether an action was the agent
 * speaking, and hand over the transcript.
 */
export interface Conversation {
	/** How speaking is spelled, for the prompt: `` `chat_post` ``. */
	speak: string;
	/** The person said something: keep it, and show it where the agent reads. */
	hear(text: string, ctx: Ctx): void;
	/** Whether an action is the agent speaking to the person. */
	said(action: Pick<Action, "name" | "arguments">): boolean;
	/** Everything said so far. */
	turns(ws: Workspace): Turn[];
}

/** Every hook's context, for one actor and — when the hook is an app's — that app's settings. */
export function ctxOf(ws: Workspace, actor: Actor = "agent", app?: Pick<AppDef, "name" | "config">): Ctx {
	const owner = app?.name ?? "_";
	return {
		ws,
		workdir: ws.data.config.workdir,
		actor,
		step: ws.data.step,
		config: app ? resolveConfig(ws.store, app) : {},
		disk: ws.disk,
		emit: (event) => notify(ws, owner, event),
		dataDir: (scope) => {
			if (scope === "session") return join(ws.root, "apps", owner);
			const base = { ...ws.store, root: ws.store.shared ?? ws.store.root };
			if (scope === "project") return join(Workspace.projectDir(base, ws.data.config.workdir), "apps", owner);
			return join(base.root, "data", owner);
		},
	};
}

/* ── an app's settings ───────────────────────────────────────────────────── */

/** One property of a `config` schema, as far as resolution cares. */
interface Field {
	type?: string;
	secret?: boolean;
	default?: unknown;
}

function fieldsOf(schema: TSchema | undefined): { fields: Record<string, Field>; required: Set<string> } {
	const shape = (schema ?? {}) as { properties?: Record<string, Field>; required?: string[] };
	return { fields: shape.properties ?? {}, required: new Set(shape.required ?? []) };
}

/** Where an app's secret lives in a store: `slack-token`. */
export function secretId(app: string, field: string): string {
	return `${app}-${field.replace(/([a-z0-9])([A-Z])/g, "$1-$2").toLowerCase()}`;
}

/**
 * An app's settings, as its hooks see them: each field from the environment
 * first (`BOTTEGA_SLACK_BASE_URL`; a secret as `BOTTEGA_KEY_SLACK_TOKEN`), then
 * the runtime's store, then the schema's default. A number or a boolean named
 * in the environment is read as one.
 */
export function resolveConfig(store: Store, app: Pick<AppDef, "name" | "config">): Record<string, unknown> {
	const { fields } = fieldsOf(app.config);
	const stored = store.config(app.name);
	const env = process.env;
	const values: Record<string, unknown> = {};
	for (const [name, field] of Object.entries(fields)) {
		let value: unknown;
		if (field.secret) value = store.secret(secretId(app.name, name));
		else {
			const named = env[configVar(app.name, name)];
			value = named !== undefined && named !== "" ? named : stored[name];
			if (typeof value === "string" && (field.type === "number" || field.type === "integer")) value = Number(value);
			if (typeof value === "string" && field.type === "boolean") value = value !== "false";
		}
		if (value === undefined || value === "") value = field.default;
		if (value !== undefined) values[name] = value;
	}
	return values;
}

/** Whether an app can run in a store's runtime at all, whatever it is given: one that needs a machine needs one there. */
export function runsOn(store: Pick<Store, "machine">, app: Pick<AppDef, "machine">): boolean {
	return !app.machine || hasMachine(store);
}

/** The required settings an app is missing, by name; empty when it can run. */
export function missingConfig(store: Store, app: Pick<AppDef, "name" | "config">): string[] {
	const { required } = fieldsOf(app.config);
	const values = resolveConfig(store, app);
	return [...required].filter((name) => values[name] === undefined || values[name] === "");
}

/* ── the app ─────────────────────────────────────────────────────────────── */

/** How a window of this app behaves in the layout. */
export interface AppDefaults {
	/** A window's share of the screen, in tokens. Absent, 300. */
	budget?: number;
	/** Which end of its buffer a window holds on to. Absent, the top. */
	anchor?: Anchor;
	/**
	 * The window cannot be closed and there is only ever one of it — the agent's
	 * own memory. It says nothing about where the window is painted; that is
	 * `volatile`, a separate question with a separate answer.
	 */
	locked?: boolean;
	/**
	 * The window's next change is not predicted by its last one — a log that
	 * grows on every action, a notepad written whenever the agent learns
	 * something — so it paints last, where its changing throws nothing away.
	 * Paint order is otherwise least-recently-changed first. `"interactive"` is
	 * the same claim, conditional on a person being attached: the conversation
	 * is still for a run left alone and busy for one that is talked to.
	 *
	 * Measured over 1,134 recorded turns (`bench/terminal_bench/order_sim.py`):
	 * the journal, notes and tasks belong last (+5 points of prefix reuse), the
	 * conversation does not (−8), and the terminal is a disaster there (−26).
	 */
	volatile?: boolean | "interactive";
	/**
	 * The window is the transcript: the agent's own steps, as the world kept
	 * them. A context that keeps a record (`context.ts`) paints it only when
	 * the screen goes whole; in a change it would say, at full price, what the
	 * record beside it already says. Measured in bench/layout: the journal was
	 * 64% of what the deltas carried.
	 */
	transcript?: boolean;
	/**
	 * The smallest budget at which the full form still says something. Below it
	 * the window stands down to one line rather than starving — six files at a
	 * sixth of a budget each is six slivers, none legible, at full price.
	 */
	minContent?: number;
	/**
	 * The largest budget worth giving this window, however much is going spare.
	 * For the kind that grows without the agent choosing to grow it: a log on a
	 * 219K screen would otherwise crowd out the work it is a log of.
	 */
	maxContent?: number;
}

/**
 * An app. `S` is the shape of what it keeps in `win.state`; core stores it and
 * never reads inside it.
 *
 * A window's own fields an app may set in `open`: `title`, `anchor`, `weight`
 * (its share of the screen, seeded from `defaults.budget`), and `primary` on
 * the one window a verb lands in when the app has several. Its buffer is
 * written through `replaceBuffer` and `push`.
 */
/**
 * What an app's hooks read as `ctx.config`: the static type of the `config`
 * schema it declared, so the settings a person is asked for and the settings
 * the code reads cannot drift apart. An app that declares none sees a bag.
 */
export type Settings<K> = K extends TSchema ? Static<K> : Record<string, unknown>;

export interface AppDef<
	S extends Record<string, unknown> = Record<string, unknown>,
	K extends TSchema | undefined = undefined,
> {
	name: string;
	/** One line for the system prompt's app catalog: what the app is, said to the model. */
	summary: string;
	/** The app's name for a person: `Editor`, `Slack`. Absent, the id with its first letter up. */
	label?: string;
	/** What the app is, said to a person choosing whether a chat has it. */
	about?: string;
	/** A paragraph the system prompt carries while this app is enabled: how to use it well. */
	guidance?: string;
	/** How a window of this app behaves in the layout. Absent, an ordinary window. */
	defaults?: AppDefaults;
	/** The window every run opens at the start, as the argument to `open`. Absent, nothing opens until an action does. */
	openAtStart?: string;
	/**
	 * Added to sessions rather than always there — a chat service, a tracker.
	 * Its verbs are reached through the one text tool, `app(name, "verb …")`,
	 * and listed on the screen instead of in the system prompt, so it can be
	 * installed into a running session without moving a cached prefix: neither
	 * the tool schemas nor the prompt change, only a window does.
	 */
	installable?: boolean;
	/**
	 * Part of every session, never chosen and never dropped: the one app whose
	 * state is the harness itself (`turn.ts`). Not offered where apps are picked.
	 */
	builtin?: boolean;
	/**
	 * The app works on this machine: it runs programs, or reads and writes the
	 * working directory's files. A runtime without a machine (`Store.machine`)
	 * will not enable it. Absent, the app keeps to its windows, to what it
	 * keeps on the session's disk (`ctx.disk`) and to the network, and runs
	 * wherever a session does.
	 */
	machine?: boolean;
	/**
	 * Registered so that a host can name it — `--apps`, `BOTTEGA_APPS` — and
	 * offered nowhere a person picks apps: an app for a run with nobody in it,
	 * which the benchmark turns on and a desktop should not show (`problem`).
	 */
	unlisted?: boolean;
	/**
	 * What the app needs from the person to run — a token, an endpoint — as a
	 * `Type.Object` schema, every property with a `title` and a `description`.
	 * A property marked `secret: true` is kept by the runtime as a secret and
	 * never shown again; one marked `advanced: true` is asked for only when a
	 * person asks to see it. The runtime stores and asks for these; the app reads
	 * them as `ctx.config` and never touches the environment itself. A required
	 * property still missing means the app cannot be enabled, and the runtime
	 * says which.
	 */
	config?: K extends TSchema ? K : TSchema;
	/**
	 * Try a candidate settings object against the world before it is kept —
	 * ask the service who the token belongs to — and return one line saying
	 * what was found, or throw with what is wrong. Optional; a runtime with a
	 * settings page calls it when the person presses save.
	 */
	verify?(config: Settings<K>): Promise<string> | string;

	/** What can be done to it. Each becomes a tool, and does its own work in `run`. */
	verbs: Verb<any, S, Settings<K>>[];

	/** Fill in a freshly created window: title, buffer, state. Absent, a window titled with the argument, or the app's name. */
	open?(arg: string, win: WindowState<S>, ctx: Ctx<Settings<K>>): Promise<void> | void;
	/** Short status for the title bar: a path, a tab count, what is open. Absent, none. */
	status?(win: WindowState<S>, ctx: Ctx<Settings<K>>): string;
	/** Fixed lines under the title bar, outside the scroll region: a tab bar, a breadcrumb. */
	chrome?(win: WindowState<S>, ctx: Ctx<Settings<K>>): string[];
	/**
	 * What the person pinned in this window — a channel's pinned messages, the
	 * conversation's opening message. Drawn under the title bar on every step,
	 * whatever the window's share and whether or not it stood down, and paid for
	 * before the screen is divided, so nothing else can push it off. `room` is
	 * what the pins may take (`pinRoom`): past it the app lets go of what it can.
	 * Absent, nothing is pinned.
	 */
	pinned?(win: WindowState<S>, ctx: Ctx<Settings<K>>, room: number): string[];
	/**
	 * Own the whole body, given the now-known `win.budget`: how the editor shows
	 * several files at once, each with its own share. Bypasses chrome and buffer.
	 */
	body?(win: WindowState<S>, ctx: Ctx<Settings<K>>): string[];
	/**
	 * One line standing in for the whole window when the budget cannot afford
	 * it. Absent, core says what the window holds and how to bring it back.
	 */
	collapsed?(win: WindowState<S>, ctx: Ctx<Settings<K>>): string;
	/**
	 * The window for a person, as structure a front end can draw: a file with
	 * its regions, a plan with its items. Bounded, as a screen is. It is also
	 * what a recording keeps of the window. Absent, the window's lines.
	 */
	snapshot?(win: WindowState<S>, ctx: ViewCtx<Settings<K>>): unknown;
	/**
	 * Told after every step, once per window of this app that is not a result.
	 * May take its time — a window that looks at the world again does — and the
	 * step waits for every window's at once, so ten cost what the slowest does.
	 */
	onStep?(win: WindowState<S>, event: StepEvent, ctx: Ctx<Settings<K>>): void | Promise<void>;
	/**
	 * Draw a window again because of events that named it, oldest first. Called
	 * at the step boundary, before the screen is drawn, and the step does not
	 * wait on it: whatever is slow — reading the resource that changed — the
	 * producer did before it said so, and left where this can reach it at once.
	 */
	redraw?(win: WindowState<S>, events: AppEvent[], ctx: Ctx<Settings<K>>): void;
	/**
	 * What of this app's is waiting to be read now. Asked whenever the screen
	 * is drawn, so it answers from what the app holds: whatever is slow, such
	 * as asking a server, was done when the doorbell rang. An app that lists
	 * items has no pointer lines of its own in the turn window; the rows say it.
	 */
	items?(ctx: Ctx<Settings<K>>): InboxItem[];
	/**
	 * The words a host handed over with this app's event, when it takes the
	 * event in itself (`bottega serve`) instead of through a doorbell that
	 * asked already. An app that lists what waits keeps what they name, for
	 * `items` to list until it is read: the rows stand in the event's place,
	 * and the source may not count a thing yet at the instant it wakes the
	 * agent for it. Called before the event is told, so it does at once only
	 * what is quick; anything slow it starts and leaves.
	 */
	noticed?(line: string, ctx: Ctx<Settings<K>>): void;
	/**
	 * A picture the window holds, for a model that can look at one: the image
	 * file open in an editor. Sent beside the screen, after the text, with the
	 * window's lines standing in for it where the text is; absent for a window
	 * that is only text, which is nearly all of them.
	 */
	media?(win: WindowState<S>): { mimeType: string; data: string; caption?: string } | undefined;

	/** Set on the app the person and the agent talk through. */
	conversation?: Conversation;
	/**
	 * Set on the app that keeps findings: `close(note=…)` lands here, and core
	 * offers that parameter only when some enabled app can take it.
	 */
	keep?(note: { text: string; source: string }, ctx: ActCtx<Settings<K>, S>): Promise<string> | string;
}

/* ── tools from verbs ────────────────────────────────────────────────────── */

/** The tool a verb is offered as. */
export function toolName(app: AppDef, verb: Verb): string {
	return verb.tool ?? `${app.name}_${verb.name}`;
}

/**
 * The tool a verb becomes. The description carries the app's summary so the
 * tool says on its own which window it belongs to — a model that has not
 * read the catalog still knows where `board_add` lands.
 */
export function toolOf(app: AppDef, verb: Verb): Tool {
	return {
		name: toolName(app, verb),
		description: `${verb.description}\n\nApp: ${app.name} — ${app.summary}`,
		parameters: verb.params ?? Type.Object({}),
	};
}

/** The parameters of a verb, for the catalog: `path, offset?, limit?`. */
export function signatureOf(verb: Verb): string {
	const schema = (verb.params ?? {}) as { properties?: Record<string, unknown>; required?: string[] };
	const required = new Set(schema.required ?? []);
	return Object.keys(schema.properties ?? {})
		.map((name) => (required.has(name) ? name : `${name}?`))
		.join(", ");
}

/**
 * A verb as text, for an installable app: `post <channel> <text> [key=…]`.
 * Required parameters are positional, in order, the last string taking the
 * rest of the line; optional ones are named.
 */
export function usageOf(verb: Verb): string {
	const schema = (verb.params ?? {}) as { properties?: Record<string, unknown>; required?: string[] };
	const required = schema.required ?? [];
	const optional = Object.keys(schema.properties ?? {}).filter((name) => !required.includes(name));
	// A tool with a dozen knobs is listed with its first few; the rest are still taken.
	const shown = optional.slice(0, USAGE_OPTIONALS).map((name) => `[${name}=…]`);
	if (optional.length > USAGE_OPTIONALS) shown.push(`[+${optional.length - USAGE_OPTIONALS} more]`);
	return [verb.name, ...required.map((name) => `<${name}>`), ...shown].join(" ");
}

/** How many optional parameters a catalog line names before saying how many more there are. */
const USAGE_OPTIONALS = 12;

/* ── the registry ────────────────────────────────────────────────────────── */

type AnyApp = AppDef<Record<string, unknown>, undefined>;

/**
 * The apps this process knows. Registered by whoever assembles a runtime —
 * core defines what an app is and owns one, the turn, which is in every
 * session and is not offered where apps are chosen.
 */
const REGISTRY = new Map<string, AnyApp>();

/** Make apps available to every workspace in this process. Registering a name twice replaces it. */
export function registerApps<S extends Record<string, unknown>, K extends TSchema | undefined>(
	...defs: AppDef<S, K>[]
): void {
	for (const def of defs) REGISTRY.set(def.name, def as unknown as AnyApp);
}

/** Whether an app of this name is registered, built-in or not. */
export function hasApp(name: string): boolean {
	return REGISTRY.has(name);
}

/** The names of every app a session may be given, in registration order. */
export function knownApps(): string[] {
	return [...REGISTRY.values()].filter((app) => !app.builtin).map((app) => app.name);
}

// The allocator decides who collapses, but the minimum belongs to the app, and
// `layout` cannot import `app` without a cycle. The registry closes the loop.
setMinContentSource((win) => getApp(win.app).defaults?.minContent ?? 0);
setMaxContentSource((win) => getApp(win.app).defaults?.maxContent ?? 0);
setPinnedSource((win, ws) => {
	const app = getApp(win.app);
	return (app.pinned?.(win, ctxOf(ws, "agent", app), pinRoom(ws)) ?? []).reduce((sum, line) => sum + lineCost(line), 0);
});

/** The share of the screen pins may take at most. */
const PIN_SHARE = 0.5;

/**
 * What one window's pins may take: half the screen, and never so much that
 * the windows which may not stand down — locked, or in focus — lose the floor
 * every open window is owed. Shared equally by the windows of apps that pin. Pins that only grow would
 * otherwise end by taking the screen of a session that is never compacted: with
 * half the screen alone, a 1,500-token screen drew 1,613 tokens of windows. On
 * the marathon week at 16k the person's lines peaked at 40.0% of the screen,
 * under this.
 */
export function pinRoom(ws: Workspace): number {
	const screen = ws.data.viewport.budget;
	const windows = ws.onScreen();
	const floors = windows.filter((win) => win.locked || win.id === ws.data.focus).length * MIN_WINDOW_BUDGET;
	// A window holding the answer to a search pins nothing: only the windows that are an app itself share the room.
	const pinning =
		windows.filter((win) => win.result === undefined && hasApp(win.app) && getApp(win.app).pinned).length || 1;
	return Math.max(0, Math.floor(Math.min(screen * PIN_SHARE, screen - floors) / pinning));
}

export function getApp(name: string): AnyApp {
	const app = REGISTRY.get(name);
	if (!app) {
		const known = knownApps();
		throw new AppError(
			`unknown app '${name}' (${known.length ? `available: ${known.join(", ")}` : "no apps are registered"})`,
		);
	}
	return app;
}

/** The app definitions a workspace is allowed to use, in catalog order, then the built-in ones. */
export function enabledApps(names: string[]): AnyApp[] {
	return [...names.map(getApp), ...[...REGISTRY.values()].filter((app) => app.builtin)];
}

/* ── helpers an app draws on ─────────────────────────────────────────────── */

/** A path as the agent wrote it, resolved against the working directory. A closed place answers as the system would. */
export function resolvePath(ctx: Pick<Ctx, "workdir">, path: string): string {
	const full = isAbsolute(path) ? path : resolve(ctx.workdir, path);
	if (isClosed(full)) throw new Error(`permission denied: ${full}`);
	return full;
}

/** Shorten an absolute path against the working directory, for a title or a listing. */
export function relativeTo(workdir: string, path: string): string {
	const rel = relative(workdir, path);
	return rel && !rel.startsWith("..") ? rel : path;
}

/** A size a person reads rather than counts. One spelling, so no two apps disagree about a kilobyte. */
export function human(size: number): string {
	if (size < 1024) return `${size} B`;
	if (size < 1024 * 1024) return `${(size / 1024).toFixed(1)} KB`;
	return `${(size / 1024 / 1024).toFixed(1)} MB`;
}

/** How many lines a snapshot hands a front end at most; the rest is counted, not sent. */
export const SNAPSHOT_LINES = 2000;

/** The last `limit` lines, and how many came before them. */
export function tailOf(lines: string[], limit = SNAPSHOT_LINES): { lines: string[]; dropped: number } {
	if (lines.length <= limit) return { lines, dropped: 0 };
	return { lines: lines.slice(-limit), dropped: lines.length - limit };
}

/** What an empty window says, and what to do about it: `(nothing noted yet — notes_add to keep one)`. */
export function empty(what: string, hint?: string): string {
	return `(${what}${hint ? ` — ${hint}` : ""})`;
}

/** The error for a name that names nothing: `no task 't9' (have: t1, t2)`. */
export function noSuch(kind: string, id: string, have: string[]): Error {
	const known = have.length ? `have: ${have.join(", ")}` : `none yet`;
	return new AppError(`no ${kind} '${id}' (${known})`);
}

/**
 * The next id in a window's own sequence: `n1`, `n2`, … Kept on the window so
 * an id is never reused, even after what it named is gone.
 */
export function nextId(win: WindowState, prefix: string): string {
	const key = `next_${prefix}`;
	const n = stateNumber(win, key, 1);
	win.state[key] = n + 1;
	return `${prefix}${n}`;
}

/**
 * The window a search's results belong in: one per query, reused when repeated.
 *
 * Marked as a result so the app's own verbs keep addressing the real window —
 * the journal keeps recording into the journal — and so nothing appends to
 * what is meant to be a snapshot.
 */
export async function result(ctx: ActCtx, app: string, title: string, key: string): Promise<WindowState> {
	const found = ctx.ws.windows.find((win) => win.app === app && win.result === key);
	const win = found ?? (await ctx.openWindow(app, "", { result: true }));
	win.result = key;
	win.title = title;
	return win;
}

/** Read a window's app-private state field. */
export function stateString(win: WindowState, key: string, fallback = ""): string {
	const value = win.state[key];
	return typeof value === "string" ? value : fallback;
}

export function stateNumber(win: WindowState, key: string, fallback = 0): number {
	const value = win.state[key];
	return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}

/**
 * A window's own store for one key, created on first use.
 *
 * `make` says what shape the app expects, so a value saved by a previous
 * version that no longer matches is replaced rather than cast over and crashed
 * on later.
 */
export function appState<T>(win: WindowState, key: string, make: () => T, valid?: (value: unknown) => boolean): T {
	const current = win.state[key];
	const ok = valid ? valid(current) : current !== undefined && current !== null;
	if (!ok) win.state[key] = make() as unknown;
	return win.state[key] as T;
}

/**
 * Where an app keeps what belongs to the project rather than to one session:
 * the directory every session of this working directory shares in the store.
 */
export function projectDirOf(ws: Workspace): string {
	return Workspace.projectDir(ws.store, ws.data.config.workdir);
}

/* ── state several sessions share ────────────────────────────────────────── */

/**
 * A JSON document more than one process works on: two agents in two sessions,
 * and the person's hands in a third. `update` is read-change-write under the
 * disk's lock, and the disk writes whole, so no writer sees half of
 * another's; `stamp` is cheap and changes whenever the document does, so a
 * window can ask in `onStep` whether what it drew is still what is there.
 */
export interface Shared<T> {
	read(): T;
	/** Change it in place, under the lock; what `change` returns comes back. A throw keeps nothing. */
	update<R>(change: (value: T) => R): R;
	/** Changes when the document does; empty before it exists. */
	stamp(): string;
}

/**
 * The document at `path` on `disk`, which `make` starts when nothing is there
 * or what is there does not parse. An app passes its `ctx.disk`; absent, the
 * path is on this machine.
 */
export function shared<T>(path: string, make: () => T, disk: Disk = files): Shared<T> {
	const read = (): T => {
		const text = disk.read(path);
		if (text === undefined) return make();
		try {
			return JSON.parse(text) as T;
		} catch {
			return make();
		}
	};
	return {
		read,
		update(change) {
			return disk.locked(path, () => {
				const value = read();
				const result = change(value);
				disk.write(path, `${JSON.stringify(value, null, "\t")}\n`);
				return result;
			});
		},
		stamp() {
			const stat = disk.stat(path);
			return stat ? `${stat.modified}:${stat.size}` : "";
		},
	};
}

export { type Disk, files, memoryDisk, type Stat } from "./disk.ts";
export { childEnv, type Exec, ExecError, type ExecOptions, run, setExec } from "./exec.ts";
export { hasFeature } from "./features.ts";
export { curl, fetched, type HttpRequest, request, type Send, setSend } from "./http.ts";
export { type Account, accountOf, asAccount, isClosed, runAs, spawnAs } from "./operator.ts";
export { lineCost, NO_ROOM, sliceUnder, takeWithin } from "./render.ts";
export { configVar, hasMachine, keyVar, type Store } from "./store.ts";
export { type Anchor, push, replaceBuffer, type WindowState, type Workspace } from "./workspace.ts";
