/** cli — a program on this machine, as an app.
 *
 * Most of what an agent reaches for already exists as a command line: `git`,
 * `gh`, a browser it can drive, a database shell. What each of them lacks is
 * a place for its output to *stay* — a transcript keeps every answer forever
 * and a shell keeps none — and that place is a window. This library turns a
 * program into an app from a declaration: each verb is one command line with
 * the parameters slotted in, and each says which window its output belongs
 * in. The same title is the same window, redrawn; a window remembers the
 * command that drew it, so a verb that changes the world can ask for the
 * windows it changed to be drawn again, and a window can be kept live —
 * drawn again after every step, whoever moved the world.
 *
 * The declaration is data. Written in TypeScript it is an object literal;
 * written in a file it is JSON, and a runtime can load one from a directory
 * without any code of its own — which is what makes an app installable the
 * way a manifest is.
 *
 * Nothing here knows what the program is. A verb runs, its output lands, the
 * program's own words are what the model reads.
 */

import {
	type ActCtx,
	type AppDef,
	type Ctx,
	empty,
	run as exec,
	replaceBuffer,
	type Schema,
	stateString,
	Type,
	type Verb,
	type WindowState,
} from "@bottega/core/app.ts";

/** One parameter, as a manifest spells it: the description alone, or with a default. */
export type CliParam = string | { description: string; default?: string };

export interface CliVerb {
	name: string;
	/** What it does and where the result lands, in a sentence or two. */
	description: string;
	/**
	 * The parameters, in the order a line gives them: `name` for a required
	 * one, `name?` for an optional one. Every parameter is a string; the last
	 * required one takes the rest of the line when the verb is written as text.
	 */
	params?: Record<string, CliParam>;
	/**
	 * The command line after the program. `{url}` is a parameter's value;
	 * `--state={state?}` is one element dropped when the parameter is absent;
	 * `{paths...}` splits the value on whitespace into several elements.
	 */
	argv: string[];
	/**
	 * The window the output belongs in, as a title: `page`, `issue {number}`.
	 * The same title is the same window, redrawn. Absent, the output is the
	 * verb's one-line answer and no window changes.
	 */
	window?: string;
	/** Windows to draw again after this runs, by title; each reruns the command that last drew it. */
	refresh?: string | string[];
	/** Draw the window this verb draws again after every step, so it stays a view of the world. Keep it quick. */
	live?: boolean;
	/** Seconds the command may take. */
	timeout?: number;
	/**
	 * What the program reads on its standard input, as a template over the
	 * parameters: `"{body}"`. For what a command line should not carry — a
	 * page of text, a patch, a query — since an argument has a length limit and
	 * every process on the machine can read it.
	 */
	stdin?: string;
	/** The exit codes that are an answer and not a failure. Absent, zero alone: `grep` says "nothing matched" with 1. */
	ok?: number[];
}

export interface CliSpec {
	name: string;
	label?: string;
	about?: string;
	/** One line for the model's app catalog. */
	summary: string;
	guidance?: string;
	/**
	 * How the program is reached, in the shape an `mcp` entry has for a server
	 * run here: the program, what it is handed, and how to get it.
	 */
	cli: {
		/** The program every verb runs. */
		command: string;
		/**
		 * How a setting reaches the program: its environment, each value a template
		 * over `config` — `{ "GH_TOKEN": "{token}" }`. A variable whose setting is
		 * absent is not set. Never the command line, where every process can read it.
		 */
		env?: Record<string, string>;
		/** How to get the program, said when it is not there: `npm install -g agent-browser`. */
		install?: string;
	};
	/** Part of the standard set rather than installed into a session. Default: installable. */
	standard?: boolean;
	/** A window's share of the screen. */
	budget?: number;
	/** What the program needs from the person, as `AppDef.config` takes it. */
	config?: Schema;
	/** A verb to run when the app opens at the start of a session, so its window is there from step one. */
	startup?: string;
	verbs: CliVerb[];
}

/** What a window keeps: its title, and the command that drew it. */
export interface State extends Command {
	key: string;
	live: boolean;
	[key: string]: unknown;
}

/** One run of the program: its command line, what it is fed, and which exits are answers. A window keeps the one that drew it. */
interface Command {
	argv: string[];
	input?: string;
	ok?: number[];
}

const DEFAULT_TIMEOUT = 60;
/** A live window is redrawn inside the step, so its command must be quick. */
const LIVE_TIMEOUT = 10;
/** How much of one answer a window keeps. */
const MAX_LINES = 2000;

export class CliError extends Error {}

// -- the declaration, read -----------------------------------------------------

function paramsOf(verb: CliVerb): { schema: Schema; defaults: Record<string, string> } {
	const required: Record<string, Schema> = {};
	const optional: Record<string, Schema> = {};
	const defaults: Record<string, string> = {};
	for (const [spelled, param] of Object.entries(verb.params ?? {})) {
		const name = spelled.replace(/\?$/, "");
		const description = typeof param === "string" ? param : param.description;
		if (typeof param !== "string" && param.default !== undefined) defaults[name] = param.default;
		if (spelled.endsWith("?")) optional[name] = Type.Optional(Type.String({ description }));
		else required[name] = Type.String({ description });
	}
	// Required first, so the text door's positional order is the declared one.
	return { schema: Type.Object({ ...required, ...optional }), defaults };
}

const SLOT = /\{([a-zA-Z_][a-zA-Z0-9_]*)(\?|\.\.\.)?\}/g;

/** A template with its slots filled, or null when a slot for an absent optional parameter empties it. */
function fill(template: string, values: Record<string, string>): string | string[] | null {
	const lone = /^\{([a-zA-Z_][a-zA-Z0-9_]*)\.\.\.\}$/.exec(template);
	if (lone?.[1]) {
		const value = values[lone[1]];
		return value === undefined ? null : value.split(/\s+/).filter(Boolean);
	}
	let empty = false;
	const out = template.replace(SLOT, (_, name: string, mark: string | undefined) => {
		const value = values[name];
		if (value === undefined) {
			if (mark === "?") empty = true;
			else throw new CliError(`missing '${name}'`);
			return "";
		}
		return value;
	});
	return empty ? null : out;
}

function argvOf(command: string, verb: CliVerb, values: Record<string, string>): string[] {
	const out: string[] = [command];
	for (const element of verb.argv) {
		const filled = fill(element, values);
		if (filled === null) continue;
		if (Array.isArray(filled)) out.push(...filled);
		else out.push(filled);
	}
	return out;
}

/** A window's title from its template: `issue {number}` → `issue 12`; an absent optional slot leaves its word out. */
function titleOf(template: string, values: Record<string, string>): string {
	return template
		.split(/\s+/)
		.map((word) => fill(word, values))
		.filter((word): word is string => typeof word === "string")
		.join(" ");
}

function valuesOf(verb: CliVerb, args: Record<string, unknown>): Record<string, string> {
	const values = { ...paramsOf(verb).defaults };
	for (const [key, value] of Object.entries(args)) {
		if (value !== undefined && value !== null && value !== "") values[key] = String(value);
	}
	return values;
}

// -- the app --------------------------------------------------------------------

/** A program as an app. `spec` may be a parsed JSON manifest. */
export function cliApp(spec: CliSpec): AppDef<State> {
	const name = spec.name;
	const verbs = new Map(spec.verbs.map((verb) => [verb.name, verb]));
	const install = spec.cli.install ? ` — install it: ${spec.cli.install}` : "";

	/** The program's environment from the person's settings; a variable with nothing to fill it is left out. */
	const envOf = (ctx: Ctx): Record<string, string> => {
		const env: Record<string, string> = {};
		const values: Record<string, string> = {};
		for (const [key, value] of Object.entries(ctx.config))
			if (value !== undefined && value !== "") values[key] = String(value);
		for (const [name, template] of Object.entries(spec.cli.env ?? {})) {
			const filled = fill(
				template.replace(SLOT, (_, key: string) => `{${key}?}`),
				values,
			);
			if (typeof filled === "string") env[name] = filled;
		}
		return env;
	};

	/** A verb as one run of the program: its command line, and what it is fed when the manifest says. */
	const commandOf = (verb: CliVerb, values: Record<string, string>): Command => {
		const input = verb.stdin === undefined ? null : fill(verb.stdin, values);
		return {
			argv: argvOf(spec.cli.command, verb, values),
			...(typeof input === "string" ? { input } : {}),
			...(verb.ok ? { ok: verb.ok } : {}),
		};
	};

	const run = async ({ argv, input, ok }: Command, ctx: Ctx, seconds: number): Promise<string> => {
		try {
			return await exec(argv, {
				cwd: ctx.workdir,
				seconds,
				env: envOf(ctx),
				...(input !== undefined ? { input } : {}),
				...(ok ? { ok } : {}),
			});
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			if (message.includes("is not installed")) throw new CliError(`${message}${install}`);
			throw error;
		}
	};

	/** Put a program's answer in a window, and remember what drew it. */
	const draw = (win: WindowState<State>, title: string, command: Command, output: string, live: boolean): void => {
		win.title = title;
		// Taken apart first: on a redraw the command *is* the window's state.
		const { argv, input, ok } = command;
		Object.assign(win.state, { key: title, live, argv, input, ok });
		const lines = output.replace(/\n+$/, "").split("\n");
		const kept =
			lines.length > MAX_LINES
				? [`[${lines.length - MAX_LINES} earlier line(s) dropped]`, ...lines.slice(-MAX_LINES)]
				: lines;
		replaceBuffer(win, output.trim() ? kept.join("\n") : empty("no output"));
	};

	const windowTitled = (ctx: ActCtx, title: string): Promise<WindowState<State>> =>
		ctx.windowFor((win) => win.app === name && stateString(win, "key") === title, title) as Promise<WindowState<State>>;

	/** Run a verb whose output has a window, and draw it. */
	const show = async (verb: CliVerb, given: Record<string, string>, ctx: ActCtx): Promise<string> => {
		// Its own defaults first: a refresh arrives with another verb's values.
		const values = { ...paramsOf(verb).defaults, ...given };
		const title = titleOf(verb.window as string, values);
		const command = commandOf(verb, values);
		const output = await run(command, ctx, verb.timeout ?? DEFAULT_TIMEOUT);
		const win = await windowTitled(ctx, title);
		draw(win, title, command, output, verb.live ?? false);
		ctx.focus(win);
		return `${title}: ${win.lines.length} line(s) — ${win.id}`;
	};

	/** Draw a window again, by title: the command that drew it, or the verb that would. */
	const redraw = async (title: string, values: Record<string, string>, ctx: ActCtx): Promise<void> => {
		const open = ctx.ws.windows.find((win) => win.app === name && stateString(win, "key") === title) as
			| WindowState<State>
			| undefined;
		if (open) {
			draw(open, title, open.state, await run(open.state, ctx, DEFAULT_TIMEOUT), open.state.live);
			return;
		}
		for (const verb of spec.verbs) {
			if (!verb.window) continue;
			let rendered: string;
			try {
				rendered = titleOf(verb.window, values);
			} catch {
				continue;
			}
			if (rendered === title) {
				await show(verb, values, ctx);
				return;
			}
		}
	};

	/** Run one verb of the manifest: its window drawn or its first line answered, then what it says it changed. */
	const perform = async (verb: CliVerb, args: Record<string, unknown>, ctx: ActCtx): Promise<string> => {
		const values = valuesOf(verb, args);
		let note: string;
		if (verb.window) note = await show(verb, values, ctx);
		else {
			const output = await run(commandOf(verb, values), ctx, verb.timeout ?? DEFAULT_TIMEOUT);
			const first = output.split("\n").find((line) => line.trim()) ?? "";
			note = first ? first.trim().slice(0, 200) : "done";
		}
		const targets = typeof verb.refresh === "string" ? [verb.refresh] : (verb.refresh ?? []);
		for (const template of targets) await redraw(titleOf(template, values), values, ctx);
		return note;
	};

	// The schemas come from a manifest, so a handler's arguments are what the
	// manifest says and nothing TypeScript can know: a record, read by name.
	const declared: Verb[] = spec.verbs.map((verb) => ({
		name: verb.name,
		description: verb.description,
		params: paramsOf(verb).schema,
		navigation: Boolean(verb.window) && !verb.refresh,
		run: (args: Record<string, unknown>, ctx: ActCtx) => perform(verb, args, ctx),
	}));
	declared.push({
		name: "refresh",
		description: `Draw every open ${name} window again, from the command that drew it.`,
		navigation: true,
		async run(_args, ctx: ActCtx) {
			const mine = ctx.ws.windows.filter((win) => win.app === name && stateString(win, "key"));
			for (const win of mine) await redraw(stateString(win, "key"), {}, ctx);
			return `${mine.length} window(s) redrawn`;
		},
	});

	return {
		name,
		label: spec.label,
		about: spec.about,
		// Every verb runs the program the manifest names, on this machine.
		machine: true,
		summary: spec.summary,
		...(spec.guidance ? { guidance: spec.guidance } : {}),
		...(spec.standard ? {} : { installable: true }),
		...(spec.config ? { config: spec.config } : {}),
		defaults: { budget: spec.budget ?? 400 },
		...(spec.startup ? { openAtStart: spec.startup } : {}),
		verbs: declared,
		async open(arg, win, ctx) {
			// Opened by a verb: the verb draws it next. Opened at the start of a
			// session: the startup verb draws it now.
			win.title = arg;
			win.state.key = arg;
			win.state.argv = [];
			win.state.live = false;
			replaceBuffer(win, empty("nothing yet"));
			const startup = verbs.get(arg);
			if (startup?.window && arg === spec.startup && ctx.step === 0) {
				const values = valuesOf(startup, {});
				const command = commandOf(startup, values);
				try {
					draw(
						win,
						titleOf(startup.window, values),
						command,
						await run(command, ctx, startup.timeout ?? DEFAULT_TIMEOUT),
						startup.live ?? false,
					);
				} catch (error) {
					replaceBuffer(win, `[${error instanceof Error ? error.message : String(error)}]`);
				}
			}
		},
		status(win) {
			const argv = win.state.argv;
			return Array.isArray(argv) && argv.length ? `$ ${argv.join(" ").slice(0, 60)}` : "";
		},
		async onStep(win, _event, ctx) {
			if (!win.state.live || !Array.isArray(win.state.argv) || !win.state.argv.length) return;
			try {
				draw(win, win.state.key, win.state, await run(win.state, ctx, LIVE_TIMEOUT), true);
			} catch (error) {
				replaceBuffer(win, `[${error instanceof Error ? error.message : String(error)}]`);
			}
		},
	};
}

/** A manifest, as a file holds it. */
export function isCliSpec(value: unknown): value is CliSpec {
	const spec = value as Partial<CliSpec>;
	return (
		typeof spec === "object" &&
		spec !== null &&
		typeof spec.name === "string" &&
		typeof spec.cli === "object" &&
		spec.cli !== null &&
		typeof spec.cli.command === "string" &&
		typeof spec.summary === "string" &&
		Array.isArray(spec.verbs)
	);
}
