/** files — one window per question asked of the filesystem.
 *
 * No cursor and nothing to select: `ls`, `glob` and `grep` each name their
 * own path, and `read`, `write` and `edit` name their own file, so nothing
 * downstream needs a selection. (A cursor was tried; every run aimed it
 * correctly, at a step per aim, and steps were what this harness was losing on.)
 *
 * One window per query, not one for the app. A single window overwrote every
 * search with the next, so an agent comparing two had to re-run the first; and
 * a window rewritten in place costs its whole self every time, where one only
 * ever added to costs nothing it has already been paid for.
 */

import { existsSync, lstatSync, readdirSync, readFileSync, type Stats, statSync } from "node:fs";
import { basename, dirname, join, relative } from "node:path";
import {
	type ActCtx,
	type AppDef,
	appState,
	empty,
	human,
	isClosed,
	relativeTo,
	replaceBuffer,
	resolvePath,
	SNAPSHOT_LINES,
	stateString,
	Type,
	type Verb,
	verb,
	type WindowState,
} from "@bottega/core/app.ts";
import type { FilesEntry } from "./shape.ts";

/** What a files window keeps: the question, where it was asked, and the answer, one entry per buffer line. */
type State = {
	/** `list` from `ls`; `match` from `grep` and `glob`. */
	mode: "list" | "match";
	/** The question, spelled the one way a verb looks it up by. */
	query: string;
	cwd: string;
	root: string;
	/** The answer as structure, in step with `win.lines`, so a snapshot never re-parses what it rendered. */
	entries: FilesEntry[];
};

function label(root: string, path: string): string {
	const rel = relativeTo(root, path);
	return rel === path ? basename(path) : rel || ".";
}

/** The entries, made when missing: a workspace saved before they were kept still opens. */
function entriesOf(win: WindowState): FilesEntry[] {
	return appState<FilesEntry[]>(win, "entries", () => [], Array.isArray);
}

/** Show a directory. Directories first, then alphabetical. */
export function showDir(win: WindowState<State>, path: string, root: string): string {
	if (!existsSync(path) || !statSync(path).isDirectory()) throw new Error(`not a directory: ${path}`);
	const found = readdirSync(path)
		.filter((name) => !name.startsWith("."))
		.map((name) => {
			const stat = statSync(join(path, name));
			return { name, dir: stat.isDirectory(), size: stat.size };
		})
		.sort((a, b) => (a.dir === b.dir ? a.name.localeCompare(b.name) : a.dir ? -1 : 1));
	const entries: FilesEntry[] = found.map((e) => ({
		name: e.dir ? `${e.name}/` : e.name,
		meta: e.dir ? "" : human(e.size),
	}));

	win.state.cwd = path;
	win.state.root = root;
	win.state.mode = "list";
	win.state.query = `ls ${path}`;
	win.state.entries = entries;
	win.title = `${label(root, path)}/`;
	replaceBuffer(
		win,
		entries.length
			? entries.map((e) => `${e.name.padEnd(30)} ${e.meta}`.trimEnd()).join("\n")
			: empty("empty directory"),
	);
	return `${entries.length} entries in ${label(root, path)}/`;
}

/** Results past this are counted, not shown: one broad pattern cannot flood the screen. */
const GREP_CAP = 300;
const SKIP = new Set([".git", "node_modules", ".cache", "__pycache__"]);

// Glob to regexp, for the shapes an agent actually types: `*.py`, `src/**`,
// and `**` followed by a slash and a name. Written as a line comment because
// the patterns themselves would close a block one.
function globToRe(glob: string): RegExp {
	let out = "";
	for (let i = 0; i < glob.length; i += 1) {
		const ch = glob[i] as string;
		if (ch === "*") {
			if (glob[i + 1] === "*") {
				// `**/` spans directories; a trailing `**` spans the rest.
				out += glob[i + 2] === "/" ? "(?:.*/)?" : ".*";
				i += glob[i + 2] === "/" ? 2 : 1;
			} else out += "[^/]*";
		} else if (ch === "?") out += "[^/]";
		else out += ch.replace(/[.+^${}()|[\]\\]/g, "\\$&");
	}
	// A bare `*.py` should match at any depth, the way every shell and agent tool
	// treats it — otherwise the filter silently matches nothing below the root.
	const anchored = glob.includes("/") ? out : `(?:.*/)?${out}`;
	return new RegExp(`^${anchored}$`);
}

/** Files under `path`, depth-first, skipping the directories nobody means to search. */
/** Directories no search wants: pseudo-filesystems and the machine's own plumbing. */
const NEVER_WALK = new Set(["/proc", "/sys", "/dev", "/run", "/snap", "/var/lib/docker", "/var/cache"]);
/** A walk's budget: entries visited, and wall time, before it stops with what it has. */
const WALK_ENTRIES = 200_000;
const WALK_MS = 20_000;

/**
 * Every regular file under `path`, depth first, until `onFile` says stop or the
 * budget runs out. Symlinks are not followed: `/proc/1/root` is `/` again, and a
 * walk from `/` that followed it never returned — one synchronous call held a
 * run for an hour with nothing able to interrupt it (build-pov-ray, 2026-09-18).
 * Returns why it stopped, or "" when it finished.
 */
function walkFiles(path: string, onFile: (p: string) => boolean): string {
	const started = Date.now();
	let seen = 0;
	let stopped = "";
	const visit = (p: string): boolean => {
		if (++seen > WALK_ENTRIES) {
			stopped = `stopped after ${WALK_ENTRIES} entries`;
			return false;
		}
		if ((seen & 1023) === 0 && Date.now() - started > WALK_MS) {
			stopped = `stopped after ${Math.round(WALK_MS / 1000)}s`;
			return false;
		}
		let stat: Stats;
		try {
			stat = lstatSync(p);
		} catch {
			return true;
		}
		if (stat.isSymbolicLink()) return true;
		if (stat.isDirectory()) {
			// A place the operator closed is not searched, whatever the search started above.
			if (SKIP.has(basename(p)) || NEVER_WALK.has(p) || isClosed(p)) return true;
			let names: string[];
			try {
				names = readdirSync(p).sort();
			} catch {
				return true;
			}
			for (const name of names) {
				if (name.startsWith(".") && name !== ".env") continue;
				if (!visit(join(p, name))) return false;
			}
			return true;
		}
		if (!stat.isFile() || stat.size > 2_000_000) return true;
		return onFile(p);
	};
	visit(path);
	return stopped;
}

/** The most context `grep` shows around a match; more is a `read`. */
const MAX_CONTEXT = 20;

interface GrepOptions {
	/** Lines of context on each side of a match, as `grep -C`. */
	context?: number;
	/** Only search files whose path matches this glob, as `grep --include`. */
	include?: string;
	/** `lines` (default), `files` — just the names, `count` — just the totals. */
	mode?: "lines" | "files" | "count";
}

/** The flags as `grep` spells them, with the context as it will actually be shown. */
function grepFlags(options: GrepOptions): string[] {
	const around = Math.max(0, Math.min(options.context ?? 0, MAX_CONTEXT));
	return [options.include ? `--include ${options.include}` : "", around ? `-C${around}` : ""].filter(Boolean);
}

/**
 * The one spelling of a search: the key its window is found by, and what the
 * window records. Computed here and nowhere else, so `context: 25` asked twice
 * is one window and not one per spelling of the same clamped `-C20`.
 */
function grepQuery(pattern: string, path: string, options: GrepOptions): string {
	return `grep ${pattern} ${path} ${grepFlags(options).join(" ")} ${options.mode ?? "lines"}`;
}

/**
 * Search files, in the shape the model already knows.
 *
 * An agent wants `grep -rn foo --include=*.py -A3`, because that is what it was
 * trained on; a search that could not say it dropped to `sh`, and every such
 * drop is a round trip the window manager never sees and cannot lay out.
 */
export function grepFiles(
	win: WindowState<State>,
	pattern: string,
	path: string,
	root: string,
	options: GrepOptions = {},
): string {
	if (!existsSync(path)) throw new Error(`no such path: ${path}`);
	// A leading `(?i)` is how `grep -P` and ripgrep ask for case-insensitivity, and
	// JavaScript has no inline flags: it was searched as literal text, found
	// nothing, and the agent concluded the code did not exist.
	const inline = /^\(\?([a-z]+)\)/.exec(pattern);
	const source = inline ? pattern.slice(inline[0].length) : pattern;
	const caseless = inline?.[1]?.includes("i") ? "i" : "";
	let re: RegExp;
	let literal = false;
	try {
		re = new RegExp(source, caseless);
	} catch {
		re = new RegExp(source.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), caseless);
		literal = true;
	}
	const include = options.include ? globToRe(options.include) : null;
	const around = Math.max(0, Math.min(options.context ?? 0, MAX_CONTEXT));
	const mode = options.mode ?? "lines";

	const out: string[] = [];
	const entries: FilesEntry[] = [];
	const perFile: { rel: string; n: number }[] = [];
	let scanned = 0;
	let matches = 0;

	const cut = walkFiles(path, (p) => {
		const rel = relative(root, p) || basename(p);
		if (include && !include.test(rel)) return true;
		let body: string;
		try {
			body = readFileSync(p, "utf8");
		} catch {
			return true;
		}
		if (body.indexOf(String.fromCharCode(0)) >= 0) return true; // binary
		scanned += 1;
		const lines = body.split("\n");
		const hit: number[] = [];
		lines.forEach((line, i) => {
			if (re.test(line)) hit.push(i);
		});
		if (!hit.length) return true;
		matches += hit.length;
		perFile.push({ rel, n: hit.length });
		if (mode !== "lines") return out.length < GREP_CAP;

		// Context turns "there is a match at line 40" into "here is what line 40
		// is inside", which is the read the agent would otherwise spend a step on.
		const wanted = new Set<number>();
		for (const i of hit)
			for (let j = i - around; j <= i + around; j += 1) if (j >= 0 && j < lines.length) wanted.add(j);
		let previous = -2;
		for (const i of [...wanted].sort((a, b) => a - b)) {
			if (out.length >= GREP_CAP) break;
			if (around && previous >= 0 && i > previous + 1) {
				out.push("--");
				entries.push({ name: "--", text: "" });
			}
			const marker = hit.includes(i) ? ":" : "-";
			const text = lines[i]?.trim().slice(0, 200) ?? "";
			out.push(`${rel}:${i + 1}${marker} ${text}`);
			entries.push({ name: rel, line: i + 1, text });
			previous = i;
		}
		return out.length < GREP_CAP;
	});

	win.state.mode = "match";
	win.state.cwd = statSync(path).isDirectory() ? path : dirname(path);
	win.state.root = root;
	win.state.query = grepQuery(pattern, path, options);
	const flags = grepFlags(options);
	win.title = `grep "${pattern}"${flags.length ? ` ${flags.join(" ")}` : ""}`;

	let body: string;
	if (!matches) {
		body = empty(`no match for "${pattern}" in ${scanned} file(s)`);
		win.state.entries = [];
	} else if (mode === "files") {
		body = perFile.map((f) => f.rel).join("\n");
		win.state.entries = perFile.map((f) => ({ name: f.rel, text: "" }));
	} else if (mode === "count") {
		body = perFile.map((f) => `${f.rel}: ${f.n}`).join("\n");
		win.state.entries = perFile.map((f) => ({ name: f.rel, text: `${f.n} match(es)` }));
	} else {
		body = out.join("\n");
		win.state.entries = entries;
	}
	const capped = out.length >= GREP_CAP;
	replaceBuffer(win, body);
	return (
		`${matches}${capped ? "+" : ""} match(es) in ${perFile.length} of ${scanned} file(s)${cut ? ` (${cut} — search a narrower path)` : ""}` +
		(literal ? "; not a valid regular expression here, so it was searched as plain text" : "") +
		`; \`ls\` returns to the listing`
	);
}

/** Files whose path matches a glob — the "where does this live" question. */
export function globFiles(win: WindowState<State>, glob: string, path: string, root: string): string {
	if (!existsSync(path)) throw new Error(`no such path: ${path}`);
	const re = globToRe(glob);
	const found: string[] = [];
	const cut = walkFiles(path, (p) => {
		const rel = relative(root, p) || basename(p);
		if (re.test(rel)) found.push(rel);
		return found.length < GREP_CAP;
	});
	win.state.mode = "match";
	win.state.cwd = statSync(path).isDirectory() ? path : dirname(path);
	win.state.root = root;
	win.state.query = `glob ${glob} ${path}`;
	win.state.entries = found.map((rel) => ({ name: rel, text: "" }));
	win.title = `glob "${glob}"`;
	replaceBuffer(win, found.length ? found.join("\n") : empty(`no file matching "${glob}"`));
	return `${found.length} file(s) matching "${glob}"${cut ? ` (${cut} — search a narrower path)` : ""}; \`ls\` returns to the listing`;
}

type Act = ActCtx<Record<string, unknown>, State>;

/** Where a verb looks: the path it was given, or the working directory. */
const whereOf = (ctx: { workdir: string }, path: string | undefined) => (path ? resolvePath(ctx, path) : ctx.workdir);

// One window per question. The query itself is the identity — not the path,
// and not the app — because two greps over the same directory are two
// different questions with two different answers, and the second must not
// destroy the first. Asking the same one again refreshes the window that
// already holds the answer, so a listing repeated to check on it does not
// stack up copies.
const ask = (ctx: Act, query: string) => ctx.windowFor((win) => stateString(win, "query") === query, ctx.workdir);

// Bare tool names, not `files_ls`: the system prompt teaches these three by
// the names every agent already knows them by. All three only look.
const verbs: Verb<any, State>[] = [
	verb({
		name: "ls",
		tool: "ls",
		navigation: true,
		description: "List a directory in the files window.",
		params: Type.Object({
			path: Type.Optional(Type.String({ description: "Directory; defaults to the working directory." })),
		}),
		async run({ path }, ctx) {
			const where = whereOf(ctx, path);
			const win = await ask(ctx, `ls ${where}`);
			const note = showDir(win, where, ctx.workdir);
			ctx.focus(win);
			return note;
		},
	}),
	verb({
		name: "grep",
		tool: "grep",
		navigation: true,
		description:
			"Search files for a regular expression, recursively from a path. Results appear in the files window as " +
			"`file:line: text` and stay there, so you can scan them and `read` what matters. Use `context` to see " +
			"the surrounding lines instead of spending a read on them. `ls` returns the window to a listing.",
		params: Type.Object({
			pattern: Type.String({ description: "Regular expression to match against each line." }),
			path: Type.Optional(
				Type.String({ description: "File or directory to search; defaults to the working directory." }),
			),
			include: Type.Optional(Type.String({ description: "Only search paths matching this glob, e.g. '*.py'." })),
			context: Type.Optional(Type.Number({ description: "Lines of context on each side of a match, like grep -C." })),
			mode: Type.Optional(
				Type.Union([Type.Literal("lines"), Type.Literal("files"), Type.Literal("count")], {
					description: "'lines' (default), 'files' for names only, 'count' for per-file totals.",
				}),
			),
		}),
		async run({ pattern, path, include, context, mode }, ctx) {
			const where = whereOf(ctx, path);
			const options: GrepOptions = {
				...(context !== undefined ? { context } : {}),
				...(include ? { include } : {}),
				...(mode === "files" || mode === "count" ? { mode } : {}),
			};
			const win = await ask(ctx, grepQuery(pattern, where, options));
			const note = grepFiles(win, pattern, where, ctx.workdir, options);
			ctx.focus(win);
			return note;
		},
	}),
	verb({
		name: "glob",
		tool: "glob",
		navigation: true,
		description:
			"Find files by path pattern — `**/*.test.ts`, `src/**`, `*.py`. The names appear in the files window. " +
			"Use this to locate a file; use `grep` to search inside them.",
		params: Type.Object({
			pattern: Type.String({ description: "Glob pattern matched against paths relative to the working directory." }),
			path: Type.Optional(
				Type.String({ description: "Directory to search under; defaults to the working directory." }),
			),
		}),
		async run({ pattern, path }, ctx) {
			const where = whereOf(ctx, path);
			const win = await ask(ctx, `glob ${pattern} ${where}`);
			const note = globFiles(win, pattern, where, ctx.workdir);
			ctx.focus(win);
			return note;
		},
	}),
];

export const files: AppDef<State> = {
	name: "files",
	label: "Files",
	about: "Listings and search results from the working directory.",
	machine: true,
	summary: "listings and search results; `ls`, `glob` and `grep` each open a window of their own",
	guidance: `\`ls\`, \`glob\` and \`grep\` each answer in a window of their own that keeps the
answer at the size you need; \`grep(context=N)\` answers in one call what a match
plus a read takes two. \`close\` a result when you are done with it.`,
	defaults: { budget: 300 },
	openAtStart: "",
	verbs,

	open(arg, win, ctx) {
		showDir(win, whereOf(ctx, arg?.trim() || undefined), ctx.workdir);
	},

	// No chrome: it printed the directory a second time under a title bar that
	// already said it, and redrawn every render it was the one line that could
	// cost an unchanged window its cache entry.
	status(win) {
		return `${win.lines.length} ${win.state.mode === "match" ? "match(es)" : "entries"}`;
	},

	collapsed(win) {
		return `${win.lines.length} line(s) — no room to show them; \`focus ${win.id}\` to bring them back`;
	},

	snapshot(win) {
		const all = entriesOf(win);
		const dropped = Math.max(0, all.length - SNAPSHOT_LINES);
		return {
			mode: win.state.mode === "match" ? "match" : "list",
			query: stateString(win, "query"),
			cwd: stateString(win, "cwd"),
			root: stateString(win, "root"),
			entries: all.slice(dropped),
			dropped,
		};
	},
};
