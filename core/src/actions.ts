/** The agent's action set: every verb of every enabled app, and a few window controls.
 *
 * An app's verbs are as direct as any conventional agent's tools. An earlier
 * version made the *action surface* the difference between this harness and a
 * message list — no tool named its object, everything had to be navigated to —
 * and it measured badly: twice the steps for the same work. Cost control
 * belongs in the render, not the interaction.
 *
 * Window controls exist because the agent may sometimes want to manage its own
 * context — close something, give a window more room, scroll back — not
 * because it has to in order to work.
 */

import { basename } from "node:path";
import { type JsonObject, type JsonValue, type Tool, type ToolCall, validateToolCall } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import {
	type ActCtx,
	type Action,
	type Actor,
	ctxOf,
	enabledApps,
	getApp,
	missingConfig,
	type OpenOptions,
	runsOn,
	toolName,
	toolOf,
	type Verb,
} from "./app.ts";
import { notify } from "./inbox.ts";
import { REFUSED, STALL_REFUSE, slice, stall } from "./render.ts";
import { memoryApp } from "./roles.ts";
import "./turn.ts";
import type { Store } from "./store.ts";
import {
	DEFAULT_WINDOW_BUDGET,
	MIN_WINDOW_BUDGET,
	push,
	type WindowState,
	Workspace,
	type WorkspaceConfig,
	WorkspaceError,
} from "./workspace.ts";

export interface ActionResult {
	/** One line for the journal and the step report. */
	note: string;
}

/* ── the tool set ────────────────────────────────────────────────────────── */

const windowArg = Type.Optional(Type.String({ description: "Window id, e.g. 'w3'. Defaults to the focused window." }));

/** Controls over the agent's own context. None of them are needed to do work. */
export function wmTools(apps: string[] = []): Tool[] {
	// `close` only offers to keep a note when there is somewhere to keep it. The
	// prompt never advertises a capability the workspace does not have.
	const canKeep = memoryApp(apps) !== undefined;
	return [
		{
			name: "close",
			description:
				"Stop showing something, and stop paying for it. Names one or more things — a window id, a file " +
				"open in the editor, a command, a search — or an app, which stands for every window it has: " +
				"`close terminal` puts down forty commands at once. Nothing is destroyed: the file is still on " +
				"disk and reads back. Locked windows cannot be closed, and are simply kept.",
			parameters: Type.Object({
				target: Type.Union([Type.String(), Type.Array(Type.String())], {
					description:
						"What to close: a window id ('w4'), what a window is showing ('src/solver.py'), or an " +
						"app name standing for all of its windows ('terminal'). Pass a list to close several " +
						"at once — ['w7', 'src/solver.py'].",
				}),
				...(canKeep
					? {
							note: Type.Optional(
								Type.String({
									description:
										"What this taught you, kept as a note after it is gone — 'the config lives " +
										"in settings/base.py', 'parse_row returns None on a blank line'. This is the " +
										"last moment you can keep it: afterwards it is off the screen and you have " +
										"no other memory of it. Leave it out when there is nothing worth keeping — a " +
										"note that only says what you closed is worse than none.",
								}),
							),
						}
					: {}),
			}),
		},
		{
			name: "open",
			description:
				"Open an app's window. Reading, writing or running something already opens the window its result " +
				"belongs in, so this is for the rest: getting back one you closed, or a second terminal to leave a " +
				"server running in. `arg` is the app's starting point — a directory for a terminal or a file list.",
			parameters: Type.Object({
				app: Type.String({ description: "App name." }),
				arg: Type.Optional(Type.String({ description: "Where it should start, if the app takes one." })),
			}),
		},
		{
			name: "focus",
			description: "Bring a window that stood down to one line back to its full size.",
			parameters: Type.Object({ window: Type.String({ description: "Window id." }) }),
		},
		{
			name: "scroll_window",
			description: "Scroll a window's content. Positive goes toward later lines, negative toward earlier ones.",
			parameters: Type.Object({
				window: windowArg,
				by: Type.Optional(Type.Number({ description: "Lines to scroll by." })),
				to: Type.Optional(Type.String({ description: "'top', 'bottom', or a line number." })),
			}),
		},
		{
			name: "resize",
			description:
				"Pin a window to a fixed token budget instead of its share of the screen. Windows normally size " +
				"themselves — a lone editor already expands to fill the screen — so reach for this only to hold one " +
				"window large while others are open. Pass tokens as a number to pin, or 'auto' to share again.",
			parameters: Type.Object({
				window: windowArg,
				tokens: Type.Union([
					Type.Number({ description: `at least ${MIN_WINDOW_BUDGET}, up to the whole screen budget` }),
					Type.Literal("auto"),
				]),
			}),
		},
	];
}

const WM = new Set(["close", "open", "focus", "scroll_window", "resize"]);

/**
 * The one text door: how an installable app is reached. Its shape never
 * changes when an app is added, so an app can be installed into a running
 * session without rewriting the tool schemas a cached prefix sits behind.
 */
const APP_TOOL: Tool = {
	name: "app",
	description:
		"Drive an installed app by name with one line of text: `app(app='slack', input='open #eng')`. " +
		"The apps and the verbs each takes are listed in the `apps` block on your screen; the result appears " +
		"in that app's window. An argument that is not a word — a list, an object, a long text — goes in " +
		"`args` by name instead: `app(app='linear', input='save_issue', args={title: '…', team: 'ENG'})`.",
	parameters: Type.Object({
		app: Type.String({ description: "App name, as the apps block spells it." }),
		input: Type.String({ description: "A verb and its arguments, e.g. 'post #eng the deploy is green'." }),
		args: Type.Optional(
			Type.Object(
				{},
				{
					additionalProperties: true,
					description: "Arguments by name, for what does not fit on the line: an object, a list, a text with newlines.",
				},
			),
		),
	}),
};

/** Which app and verb a tool name stands for, over the enabled apps. */
function verbIndex(apps: string[]): Map<string, { app: ReturnType<typeof getApp>; verb: Verb }> {
	const index = new Map<string, { app: ReturnType<typeof getApp>; verb: Verb }>();
	for (const app of enabledApps(apps)) for (const verb of app.verbs) index.set(toolName(app, verb), { app, verb });
	return index;
}

/**
 * The complete tool set: window controls, every verb of every standard app as
 * a tool of its own, and the text door when an installable app is enabled.
 */
export function toolsFor(apps: string[]): Tool[] {
	const tools: Tool[] = [...wmTools(apps)];
	const enabled = enabledApps(apps);
	if (enabled.some((app) => app.installable)) tools.push(APP_TOOL);
	// Without a conversation there is nobody to wait for, so the turn's `wait`
	// is not offered: the run ends when an app says it does (`solved`), or when
	// a step makes no call at all.
	const talk = enabled.some((app) => app.conversation);
	for (const app of enabled) {
		if (app.installable) continue;
		for (const verb of app.verbs) {
			if (!talk && app.builtin && verb.name === "wait") continue;
			tools.push(toolOf(app, verb));
		}
	}
	return tools;
}

/**
 * A verb as one line of text — `post #eng the deploy is green`, `add "write
 * the changelog" acceptance=…` — as the call the verb's schema describes.
 * Required parameters are positional in declared order; the last of them,
 * when it is free text, takes the rest of the line verbatim, quotes and
 * newlines included, so a message survives the trip. Optional parameters are
 * `key=value`, before that text or after it: the catalog prints them after
 * (`modify_thread <thread_id> [add_labels=…]`), and that is how a model writes
 * them. A list is written with commas, or as JSON. `named` are the arguments
 * given by name beside the line, over whatever it said. The door for an
 * installable app, and for a person's typed line.
 */
export function callFromText(apps: string[], app: string, text: string, named: JsonObject = {}): ToolCall {
	if (!apps.includes(app)) throw new Error(`no app '${app}' (have: ${apps.join(", ")})`);
	const def = getApp(app);
	const tokens = [...text.matchAll(/(?:[^\s"']+|"[^"]*"|'[^']*')+/g)].map((m) => ({ raw: m[0], at: m.index }));
	const name = tokens.shift()?.raw ?? "";
	const verb = def.verbs.find((v) => v.name === name);
	if (!verb) throw new Error(`${app} has no verb '${name}' — it has: ${def.verbs.map((v) => v.name).join(", ")}`);
	const schema = (verb.params ?? {}) as {
		properties?: Record<string, { type?: string; enum?: unknown[]; items?: { type?: string } }>;
		required?: string[];
	};
	const props = schema.properties ?? {};
	const coerce = (key: string, raw: string): JsonValue => {
		const type = props[key]?.type;
		if (type === "number" || type === "integer") return Number(raw);
		if (type === "boolean") return raw !== "false";
		if (type === "array") {
			if (raw.trim().startsWith("[")) {
				try {
					const parsed: JsonValue = JSON.parse(raw);
					if (Array.isArray(parsed)) return parsed;
				} catch {
					// Not JSON: a list written with commas, then.
				}
			}
			const items = props[key]?.items?.type;
			return raw
				.split(",")
				.map((item) => item.trim())
				.filter(Boolean)
				.map((item) => (items === "number" || items === "integer" ? Number(item) : item));
		}
		return raw;
	};
	const call = (args: JsonObject): ToolCall => {
		// Named arguments come as they are, typed — except a list given as one
		// string, which is read the way the line reads one: `to: "a@x"` is `["a@x"]`.
		for (const [key, value] of Object.entries(named))
			args[key] = typeof value === "string" && props[key]?.type === "array" ? coerce(key, value) : value;
		return { type: "toolCall", id: `u${Date.now()}`, name: toolName(def, verb), arguments: args };
	};
	// The rest of the line as one JSON object is the arguments by name — the
	// way a model reaches for structure when a line will not hold it.
	const rest = text.slice(tokens[0]?.at ?? text.length).trim();
	if (rest.startsWith("{") && rest.endsWith("}")) {
		try {
			return call(JSON.parse(rest));
		} catch {
			// Not JSON: read as words, then.
		}
	}
	const unquote = (s: string) =>
		(s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'"))
			? s.length > 1
				? s.slice(1, -1)
				: s
			: s;
	const option = (raw: string) => {
		const m = /^([a-z_][a-z0-9_]*)=(.+)$/s.exec(raw);
		return m?.[1] && m[1] in props ? { key: m[1], value: m[2] ?? "" } : undefined;
	};
	const args: JsonObject = {};
	// Options after the free text are taken off the end first, or the text
	// would swallow them: `thread_id` became `t05 remove_labels=INBOX`.
	let end = tokens.length;
	for (let found = option(tokens[end - 1]?.raw ?? ""); found && !(found.key in args); ) {
		args[found.key] = coerce(found.key, unquote(found.value));
		end -= 1;
		found = option(tokens[end - 1]?.raw ?? "");
	}
	const textEnd = tokens[end]?.at ?? text.length;
	const slots = schema.required ?? [];
	let slot = 0;
	for (let i = 0; i < end; i += 1) {
		const token = tokens[i] as { raw: string; at: number };
		const found = option(token.raw);
		if (found && !(found.key in args)) {
			args[found.key] = coerce(found.key, unquote(found.value));
			continue;
		}
		while (slot < slots.length && (slots[slot] as string) in args) slot += 1;
		const key = slots[slot];
		// A word with no parameter left to take it is skipped, not the end of the
		// line: a `key=value` may still follow it.
		if (key === undefined) continue;
		// Free text — a message, a wording — is the rest of the line as written.
		// A word from a fixed set is one token, so a `key=value` may still follow.
		if (slot === slots.length - 1 && props[key]?.type === "string" && !props[key]?.enum) {
			args[key] = unquote(text.slice(token.at, textEnd).trim());
			break;
		}
		args[key] = coerce(key, unquote(token.raw));
		slot += 1;
	}
	return call(args);
}

/**
 * A call that names an installed app as if it were a tool — `gmail{input:
 * "list_labels"}` — as the door's call it meant; anything else, `undefined`.
 * What it asks for is not in doubt, and a frontier model opened 3 of 9 mail
 * and Slack runs that way, each time losing the step to a refusal.
 */
export function doorCall(apps: string[], call: ToolCall): ToolCall | undefined {
	const app = enabledApps(apps).find((def) => def.installable && def.name === call.name);
	if (!app) return undefined;
	const { input, args, ...rest } = call.arguments ?? {};
	delete rest.app;
	const named = { ...rest, ...(isJsonObject(args) ? args : {}) };
	const text = typeof input === "string" ? input : "";
	return {
		...call,
		name: APP_TOOL.name,
		arguments: { app: app.name, input: text, ...(Object.keys(named).length ? { args: named } : {}) },
	};
}

/* ── the workspace and its windows ───────────────────────────────────────── */

function numberArg(args: Record<string, unknown>, name: string): number | undefined {
	const value = args[name];
	return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function stringArg(args: Record<string, unknown>, name: string): string | undefined {
	const value = args[name];
	return typeof value === "string" ? value : undefined;
}

/** An object and not an array — a guard, because `Array.isArray` leaves a readonly array in the type. */
function isJsonObject(value: JsonValue | undefined): value is JsonObject {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function clamp(value: number, lo: number, hi: number): number {
	return Math.min(hi, Math.max(lo, Math.round(value)));
}

/**
 * Create a workspace and open the windows every run starts with.
 *
 * Next to `openWindow` because two callers must agree on it exactly: the run
 * that starts, and `replay`, which rebuilds the workspace a recording started
 * from. If they drift by one window, every replayed step diverges.
 */
export async function bootstrapWorkspace(
	name: string,
	config: WorkspaceConfig,
	options: { store: Store; budget?: number; cwd?: string; bare?: boolean },
): Promise<Workspace> {
	for (const app of enabledApps(config.apps)) {
		if (!runsOn(options.store, app)) throw new WorkspaceError(`${app.name} needs a machine, and this runtime has none`);
	}
	const ws = Workspace.create(options.store, name, config, options.cwd);
	if (options.budget !== undefined) ws.data.viewport.budget = options.budget;
	// Each app says whether it starts open. Naming them here instead meant a new
	// one was added in two files, and this was the file that got forgotten.
	if (!options.bare) {
		for (const app of enabledApps(config.apps)) {
			if (app.openAtStart !== undefined) await openWindow(ws, app.name, app.openAtStart);
		}
	}
	ws.save();
	return ws;
}

/**
 * Change which apps a workspace has, while it is running.
 *
 * An app that leaves takes its windows with it: a window nothing can act on
 * is a window standing for a lie. An app that arrives opens what it opens at
 * the start of a run. The tools follow on the next step, because the loop asks
 * for them from the config every time.
 */
export async function setApps(ws: Workspace, apps: string[]): Promise<void> {
	const next = [...new Set(apps)];
	for (const name of next) {
		// Fail before anything is closed: an unknown app, or one that cannot
		// run until the person gives it what it needs.
		const app = getApp(name);
		if (!runsOn(ws.store, app)) throw new Error(`${name} needs a machine, and this session has none`);
		const missing = missingConfig(ws.store, app);
		if (missing.length) throw new Error(`${name} needs ${missing.join(", ")} — set it up first`);
	}
	const gone = new Set(ws.data.config.apps.filter((name) => !next.includes(name)));
	for (const win of [...ws.windows]) if (gone.has(win.app)) ws.remove(win.id);
	const added = next.filter((name) => !ws.data.config.apps.includes(name));
	ws.data.config.apps = next;
	for (const name of added) {
		const arg = getApp(name).openAtStart;
		if (arg !== undefined) await openWindow(ws, name, arg);
	}
}

/**
 * Another session for the same project, configured the same way. A session is
 * a directory, so starting another costs nothing and throws nothing away.
 */
export async function newSession(from: Workspace): Promise<Workspace> {
	const config = { ...from.data.config };
	return bootstrapWorkspace(Workspace.newSessionId(), config, {
		store: from.store,
		budget: from.data.viewport.budget,
		cwd: config.workdir,
	});
}

/** Create and place a window. */
export async function openWindow(
	ws: Workspace,
	app: string,
	arg: string | undefined,
	options?: OpenOptions,
	actor: Actor = "agent",
): Promise<WindowState> {
	const def = getApp(app);
	// A locked window is a singleton: a second journal is not a feature. A window
	// holding a *search* of one is not a second journal, so it is allowed through,
	// and it is not locked.
	if (def.defaults?.locked && !options?.result) {
		const existing = ws.windows.find((win) => win.app === app);
		if (existing) return existing;
	}
	const win: WindowState = {
		id: ws.newId(),
		app,
		title: "",
		budget: def.defaults?.budget ?? DEFAULT_WINDOW_BUDGET,
		weight: def.defaults?.budget ?? DEFAULT_WINDOW_BUDGET,
		fixed: options?.tokens ? clamp(options.tokens, MIN_WINDOW_BUDGET, ws.data.viewport.budget) : null,
		anchor: def.defaults?.anchor ?? "top",
		scroll: 0,
		locked: (def.defaults?.locked ?? false) && !options?.result,
		lines: [],
		state: {},
		...(options?.result ? { result: "" } : {}),
		blockHash: "",
		// A new window is the newest damage on the screen: it paints last.
		changedAt: ws.data.step + 1,
	};
	// An app that fills nothing in gets a window named for what it was asked, or for itself.
	if (def.open) await def.open(arg ?? "", win, ctxOf(ws, actor, def));
	else win.title = arg || (def.label ?? def.name);
	ws.insert(win);
	return win;
}

/**
 * The window a verb lands in when it does not choose one: the app's front
 * door. Its primary window, if it marked one; else the focused window when it
 * is the app's; else the only one; else a new one. Several and no door is a
 * question the agent has to answer.
 */
async function door(ws: Workspace, app: string, actor: Actor): Promise<WindowState> {
	const own = ws.windows.filter((win) => win.app === app && win.result === undefined);
	const primary = own.find((win) => win.primary === true);
	if (primary) return primary;
	const focused = ws.focused();
	if (focused && own.includes(focused)) return focused;
	if (own.length === 1) return own[0] as WindowState;
	if (!own.length) return await openWindow(ws, app, "", undefined, actor);
	throw new Error(`several ${app} windows are open (${own.map((win) => win.id).join(", ")}) — \`focus\` one`);
}

function actCtx(ws: Workspace, app: string, actor: Actor): ActCtx {
	return {
		...ctxOf(ws, actor, getApp(app)),
		door: () => door(ws, app, actor),
		windowFor: async (match, arg) =>
			ws.windows.find((win) => win.app === app && match(win)) ?? (await openWindow(ws, app, arg, undefined, actor)),
		open: (arg) => openWindow(ws, app, arg, undefined, actor),
		openWindow: (other, arg, options) => openWindow(ws, other, arg, options, actor),
		focus: (win) => ws.focus(win.id),
	};
}

/* ── window controls ─────────────────────────────────────────────────────── */

/**
 * The windows one name stands for, most specific reading first: a window id,
 * then what a window is showing, then that name's last segment, then an app.
 * `kind` is reported because a bare `utils.py` matching two windows is not a
 * request to close both; it is a question the agent has to answer.
 */
function resolve(
	ws: Workspace,
	target: string,
): { kind: "id" | "title" | "leaf" | "app" | "none"; wins: WindowState[] } {
	const byId = ws.windows.find((w) => w.id === target);
	if (byId) return { kind: "id", wins: [byId] };
	const byTitle = ws.windows.find((w) => w.title === target);
	if (byTitle) return { kind: "title", wins: [byTitle] };
	const leaf = basename(target);
	const byLeaf = ws.windows.filter((w) => w.title && basename(w.title) === leaf);
	if (byLeaf.length) return { kind: "leaf", wins: byLeaf };
	const byApp = ws.windows.filter((w) => w.app === target);
	return byApp.length ? { kind: "app", wins: byApp } : { kind: "none", wins: [] };
}

/**
 * Write down what something taught you, on the way out. `close` carries the
 * note because the moment of closing is the only moment the reminder can
 * work: afterwards the content is off the screen.
 */
async function keepNote(ws: Workspace, actor: Actor, text: string, source: string): Promise<string> {
	const app = memoryApp(ws.data.config.apps);
	if (!app?.keep) return "";
	const note = await app.keep({ text, source }, actCtx(ws, app.name, actor));
	return note ? `; ${note}` : "";
}

/** Scroll a window's content, normalising direction across anchors. */
function scrollWindow(ws: Workspace, win: WindowState, by: number | undefined, to: string | undefined): string {
	if (to !== undefined) {
		const asNumber = Number(to);
		const shown = slice(win, ctxOf(ws, "agent", getApp(win.app))).lines.length || 1;
		if (to === "top") win.scroll = win.anchor === "top" ? 0 : Math.max(0, win.lines.length - shown);
		else if (to === "bottom") win.scroll = win.anchor === "top" ? Math.max(0, win.lines.length - shown) : 0;
		else if (Number.isFinite(asNumber)) {
			const line = clamp(asNumber, 1, Math.max(1, win.lines.length));
			win.scroll = win.anchor === "top" ? line - 1 : Math.max(0, win.lines.length - line - shown + 1);
		} else throw new Error(`scroll_window: 'to' must be 'top', 'bottom' or a line number (got '${to}')`);
	}
	if (by !== undefined) {
		const delta = win.anchor === "top" ? by : -by;
		win.scroll = clamp(win.scroll + delta, 0, Math.max(0, win.lines.length - 1));
	}
	return `${win.id} scrolled (offset ${win.scroll})`;
}

/**
 * The names a `target` holds: one, or a list. A list sometimes arrives written
 * out as a string, `'["w8", "w10"]'` — DeepSeek V4.1 Flash did that in 20 of
 * its 26 closes in one marathon day at 16k, and every one was refused as a
 * single name nothing was called, then sent again. A string that is a JSON
 * list of names is that list.
 */
function namesOf(given: unknown): string[] {
	let list: unknown[] = Array.isArray(given) ? given : [given];
	if (typeof given === "string" && given.trim().startsWith("[")) {
		try {
			const parsed: unknown = JSON.parse(given);
			if (Array.isArray(parsed)) list = parsed;
		} catch {
			// Not a list after all: a name that starts with a bracket.
		}
	}
	return list.map((name) => String(name ?? "").trim()).filter(Boolean);
}

/** What `close` says of a locked window it was asked for. */
export const KEPT_LOCKED = "cannot be closed and was kept";

async function closeWindows(ws: Workspace, args: Record<string, unknown>, actor: Actor): Promise<string> {
	// A list, or one name; never a name that gets split, because a filename may
	// contain a space. Splitting is a parser, and a parser here closes the wrong file.
	const named = namesOf(args.target ?? args.window);
	if (!named.length) throw new Error("close needs a target: a window id, what a window is showing, or an app name");
	const raw = named.join(", ");

	// The note is taken before anything closes, and only if it lands: an agent
	// that meant to keep something should not discover afterwards that the
	// target was wrong and the finding went with it.
	const keep = stringArg(args, "note")?.trim();
	const kept = keep ? await keepNote(ws, actor, keep, raw) : "";

	const wanted: WindowState[] = [];
	const unknown: string[] = [];
	for (const target of named) {
		const { kind, wins } = resolve(ws, target);
		if (kind === "none") {
			unknown.push(target);
			continue;
		}
		if (kind === "leaf" && wins.length > 1) {
			const which = wins.map((w) => `${w.id} ${w.title}`).join(", ");
			throw new Error(`'${target}' could be any of ${which} — name which one${kept}`);
		}
		for (const win of wins) if (!wanted.includes(win)) wanted.push(win);
	}
	if (!wanted.length) {
		const open = ws.windows.map((w) => `${w.id} ${w.app}`).join(", ");
		throw new Error(`nothing called '${unknown.join("', '")}' is open (windows: ${open})${kept}`);
	}

	// A locked window refuses, and refusing does not stop the rest.
	const locked = wanted.filter((w) => w.locked);
	const closing = wanted.filter((w) => !w.locked);
	for (const win of closing) ws.remove(win.id);

	const also = [
		locked.length ? `${locked.map((w) => w.id).join(", ")} ${KEPT_LOCKED}` : "",
		unknown.length ? `nothing called '${unknown.join("', '")}'` : "",
	].filter(Boolean);
	const tail = `${also.length ? `; ${also.join("; ")}` : ""}${kept}`;
	if (!closing.length) return `closed nothing${tail}`;
	if (closing.length === 1) {
		const win = closing[0] as WindowState;
		const what =
			win.title && !named.includes(win.title) ? `${win.id} ${win.app} (${win.title})` : `${win.id} ${win.app}`;
		return `closed ${what}${tail}`;
	}
	const apps = [...new Set(closing.map((w) => w.app))].join(", ");
	return `closed ${closing.length} window(s) — ${closing.map((w) => w.id).join(" ")} (${apps})${tail}`;
}

async function control(ws: Workspace, call: ToolCall, args: Record<string, unknown>, actor: Actor): Promise<string> {
	const apps = ws.data.config.apps;
	switch (call.name) {
		case "close":
			return closeWindows(ws, args, actor);
		case "open": {
			const app = (stringArg(args, "app") ?? "").trim();
			if (!apps.includes(app)) throw new Error(`no app '${app}' (have: ${apps.join(", ")})`);
			// An installed app opens its own windows as its verbs run; a window
			// opened by hand would be empty and stay so.
			if (getApp(app).installable) {
				throw new Error(
					`${app} opens its windows itself — drive it with app(${app}, "…"); its verbs are in the apps block`,
				);
			}
			const existing = ws.windows.filter((win) => win.app === app).length;
			const win = await openWindow(ws, app, stringArg(args, "arg"), undefined, actor);
			// A locked app is a singleton, so this is how the agent gets one back —
			// and saying which happened matters: an empty second notes window would
			// look like the notes had been lost.
			const already = existing > 0 && win.locked;
			return already ? `${win.id} ${app} is already open` : `opened ${win.id} ${app}`;
		}
		case "focus": {
			const id = stringArg(args, "window") ?? "";
			ws.focus(id);
			return `focused ${id}`;
		}
		case "scroll_window": {
			const win = ws.target(stringArg(args, "window"));
			return scrollWindow(ws, win, numberArg(args, "by"), stringArg(args, "to"));
		}
		case "resize": {
			const win = ws.target(stringArg(args, "window"));
			const raw = stringArg(args, "tokens") ?? numberArg(args, "tokens");
			if (raw === "auto" || raw === 0) {
				win.fixed = null;
				ws.allocateBudgets();
				return `${win.id} shares the budget again (~${win.budget} tokens now)`;
			}
			const tokens = numberArg(args, "tokens");
			if (tokens === undefined) throw new Error("resize needs a token budget, or 'auto' to share again");
			win.fixed = clamp(tokens, MIN_WINDOW_BUDGET, ws.data.viewport.budget);
			ws.allocateBudgets();
			return `${win.id} pinned to ~${win.budget} tokens; the rest share what's left`;
		}
		default:
			throw new Error(`unknown action '${call.name}'`);
	}
}

/* ── applying an action ──────────────────────────────────────────────────── */

/**
 * Apply one action to the workspace, by the agent or the person. Errors come
 * back as notes, never throw: a refused action is still a step that was taken.
 */
export async function applyAction(ws: Workspace, call: ToolCall, actor: Actor = "agent"): Promise<ActionResult> {
	const args: JsonObject = call.arguments ?? {};
	const apps = ws.data.config.apps;
	// The text door: the line becomes the call the verb's schema describes,
	// and from there an installed app is any other app.
	if (call.name === "app") {
		try {
			const named = isJsonObject(args.args) ? args.args : {};
			const inner = callFromText(apps, stringArg(args, "app") ?? "", stringArg(args, "input") ?? "", named);
			return await applyAction(ws, inner, actor);
		} catch (error) {
			return { note: `app failed: ${error instanceof Error ? error.message : String(error)}` };
		}
	}
	const found = verbIndex(apps).get(call.name);
	if (found) {
		const { app, verb } = found;
		// The same call with the same result, again and again, is refused before
		// it ends the run: a refusal changes the screen, which is what a model
		// stuck on re-reading a file it can already see needs. Measured: a
		// production-planning run ended at 3.5 minutes on six identical reads.
		const loop = stall(ws);
		if (
			actor === "agent" &&
			loop.repeats >= STALL_REFUSE &&
			loop.tool === call.name &&
			loop.args === JSON.stringify(args)
		) {
			return {
				note: `${REFUSED} ${call.name} has run ${loop.repeats} times with the same result — it is on the screen already; do something else`,
			};
		}
		try {
			// Checked here, where the agent's call, a line of text and the person's hand
			// all arrive, so that what a handler is typed to receive is what it receives.
			const checked = validateToolCall([toolOf(app, verb)], { ...call, name: toolName(app, verb), arguments: args });
			const note = await verb.run(checked, actCtx(ws, app.name, actor));
			if (actor === "agent") {
				ws.stepSoFar.push({ step: ws.data.step + 1, tool: call.name, args: JSON.stringify(args), note });
			}
			return { note };
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			// An app prints its errors in its own window, the way a shell does, so
			// a refused call is visible next turn and not only in the journal. Only
			// into a window that is already open: an error opens nothing.
			const own = ws.windows.filter((win) => win.app === app.name && win.result === undefined);
			const shown = own.find((win) => win.primary) ?? (own.length === 1 ? own[0] : undefined);
			if (shown) push(shown, `[error] ${call.name}: ${message}`);
			return { note: `${call.name} failed: ${message}` };
		}
	}
	try {
		if (!WM.has(call.name)) throw new Error(`unknown action '${call.name}'`);
		return { note: await control(ws, call, args, actor) };
	} catch (error) {
		return { note: `${call.name} failed: ${error instanceof Error ? error.message : String(error)}` };
	}
}

/**
 * The person acts on the world: the same actions the agent has, done by them.
 *
 * A person marking a task done is not a message to the agent — it is the world
 * changing, and the agent finds out by looking. So the action goes through the
 * same door as the agent's, attributed to the person, and is written into the
 * journal as theirs. Whether to wake the agent is the runtime's call.
 */
export async function personActs(ws: Workspace, call: ToolCall): Promise<ActionResult> {
	const result = await applyAction(ws, call, "user");
	ws.data.lastAct = ws.data.step;
	// Into the inbox, as anything else that happened while the agent was not
	// looking: the turn window reads one record of all of it.
	const owner =
		call.name === "app"
			? String(call.arguments?.app ?? "app")
			: (verbIndex(ws.data.config.apps).get(call.name)?.app.name ?? "screen");
	notify(ws, owner, {
		subject: call.name,
		line: `${call.name} → ${result.note}`,
		urgency: "wake",
		from: "user",
	});
	await recordStep(ws, ws.data.step, "", [
		{ name: call.name, arguments: call.arguments as Record<string, unknown>, note: result.note, actor: "user" },
	]);
	return result;
}

/* ── recording ───────────────────────────────────────────────────────────── */

/** How many recent actions the world keeps; stall detection looks at the last twenty. */
const RECENT_KEPT = 40;

/**
 * Whether the world declined a call: its schema rejected it, its verb failed
 * it, or the repeat guard refused to run it again. Such a call did nothing.
 */
export function refusedAction(action: Action): boolean {
	return (
		action.note.startsWith(`${action.name} rejected:`) ||
		action.note.startsWith(`${action.name} failed:`) ||
		action.note.startsWith(REFUSED)
	);
}

/** Whether a call was to a verb that ends the turn, whether or not it was let. */
export function triesToEnd(apps: string[], action: Action): boolean {
	return verbIndex(apps).get(action.name)?.verb.yields === true;
}

/**
 * Whether an action ended the agent's turn: a verb that yields, and was not
 * refused. A `wait` the repeat guard refused is refused like any other: on the
 * hybrid's household day (2026-10-27) one ended a turn that owed the person a
 * reply, and the person heard nothing.
 */
export function yieldsTurn(apps: string[], action: Action): boolean {
	return triesToEnd(apps, action) && !refusedAction(action);
}

/** Whether an action changed the world, or only what the agent was looking at. */
function isConsequential(apps: string[], action: Action): boolean {
	if (WM.has(action.name)) return false;
	// A call the world refused changed nothing, and a yield is not work.
	if (refusedAction(action)) return false;
	if (verbIndex(apps).get(action.name)?.verb.yields) return false;
	if (action.name === "app") {
		const def = getApp(String(action.arguments?.app ?? ""));
		const verb = String(action.arguments?.input ?? "").split(/\s/)[0];
		return !def.verbs.find((v) => v.name === verb)?.navigation;
	}
	return !verbIndex(apps).get(action.name)?.verb.navigation;
}

/**
 * Record a step: the world's own short memory of what happened, enough to see
 * a stall; then every app that wants to know, once per window that is the app
 * itself and not a result.
 */
export async function recordStep(
	ws: Workspace,
	step: number,
	text: string,
	actions: Action[],
	thinking = "",
): Promise<void> {
	if (!text.trim() && !thinking.trim() && !actions.length) return;
	for (const action of actions) {
		// The stall check asks whether the *agent* keeps doing the same thing.
		if (action.actor === "user") continue;
		ws.data.recent.push({ step, tool: action.name, args: JSON.stringify(action.arguments ?? {}), note: action.note });
	}
	if (ws.data.recent.length > RECENT_KEPT) ws.data.recent.splice(0, ws.data.recent.length - RECENT_KEPT);
	ws.stepSoFar = [];
	const apps = ws.data.config.apps;
	if (actions.some((action) => isConsequential(apps, action))) ws.data.lastChangeStep = step;
	// Together, not in turn: a window that asks a program or a server again is waiting, not working.
	await Promise.all(
		ws.windows
			.filter((win) => win.result === undefined)
			.map((win) => {
				const app = getApp(win.app);
				return app.onStep?.(win, { step, text, thinking, actions }, ctxOf(ws, "agent", app));
			}),
	);
}
