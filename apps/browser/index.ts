/** browser — a web browser the agent drives, one window per tab.
 *
 * Over Vercel's `agent-browser`, which is already shaped like this harness:
 * the browser lives in a daemon rather than in the conversation, a page is
 * read as a snapshot of its interactive elements with refs (`@e3`) that go
 * stale when the page changes, and tabs have ids that are never reused.
 * The one thing it leaves to the agent — taking a fresh snapshot after
 * every change — is what a window does by itself. So a tab is a window, its
 * body is the snapshot, the active tab's snapshot is taken again after
 * every step, and a verb that acts on the page is followed by a look.
 *
 * Each workspace gets a browser session of its own, named after it, so two
 * chats do not share a page.
 */

import {
	type ActCtx,
	type AppDef,
	type Ctx,
	empty,
	replaceBuffer,
	run,
	Type,
	type Verb,
	verb,
	type WindowState,
} from "@bottega/core/app.ts";

const PROGRAM = "agent-browser";
const INSTALL = "npm install -g agent-browser && agent-browser install";
const SECONDS = 60;
const LIVE_SECONDS = 10;

interface Tab {
	tabId: string;
	label: string | null;
	title: string;
	url: string;
	active: boolean;
}

/** What a tab's window keeps. */
export interface State {
	tab: string;
	label: string;
	url: string;
	pageTitle: string;
	active: boolean;
	[key: string]: unknown;
}

export class BrowserError extends Error {}

const ref = Type.String({ description: "An element's ref from its tab window: @e3." });
const url = Type.String({ description: "The address." });

/** Every workspace drives a browser of its own. */
function session(ctx: Ctx): string {
	return `bottega-${ctx.ws.name}`;
}

function argvOf(ctx: Ctx, ...args: string[]): string[] {
	return [PROGRAM, "--session", session(ctx), ...args];
}

/** The program's answer, or its refusal: it prints `✗ …` and exits 0 for a ref it does not know. */
function answer(output: string): string {
	const first = output.trim().split("\n")[0] ?? "";
	if (first.startsWith("✗")) throw new BrowserError(first.slice(1).trim());
	return output;
}

async function browse(ctx: Ctx, ...args: string[]): Promise<string> {
	return browseWithin(SECONDS, ctx, ...args);
}

async function browseWithin(seconds: number, ctx: Ctx, ...args: string[]): Promise<string> {
	try {
		return answer(await run(argvOf(ctx, ...args), { cwd: ctx.workdir, seconds }));
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		if (message.includes("is not installed")) throw new BrowserError(`${message} — install it: ${INSTALL}`);
		throw error;
	}
}

async function tabs(ctx: Ctx): Promise<Tab[]> {
	const raw = await browse(ctx, "tab", "list", "--json");
	const parsed = JSON.parse(raw) as { data?: { tabs?: Tab[] } };
	return parsed.data?.tabs ?? [];
}

function titleOf(tab: Pick<Tab, "tabId" | "label" | "title" | "url">): string {
	const what = tab.label || tab.title || tab.url.replace(/^https?:\/\//, "").slice(0, 50) || "blank";
	return `${tab.tabId} · ${what}`;
}

/** Draw a tab's window from what the page shows now. */
function drawTab(win: WindowState<State>, tab: Tab, snapshot: string | null): void {
	win.title = titleOf(tab);
	win.state.tab = tab.tabId;
	win.state.label = tab.label ?? "";
	win.state.url = tab.url;
	win.state.pageTitle = tab.title;
	win.state.active = tab.active;
	if (snapshot !== null) replaceBuffer(win, snapshot.trim() || empty("no interactive elements"));
	win.scroll = 0;
}

type Act = ActCtx<Record<string, unknown>, State>;

/** Forget the windows of tabs that are gone. */
function dropTabWindows(ctx: Act, keep: (tab: string) => boolean = () => false): void {
	for (const win of ctx.ws.windows.filter((entry) => entry.app === "browser" && entry.state.tab)) {
		if (!keep(String(win.state.tab))) ctx.ws.remove(win.id);
	}
}

/** The window of a tab, and the one of the active tab drawn from a fresh snapshot. */
async function sync(ctx: Act): Promise<WindowState<State> | undefined> {
	const listed = await tabs(ctx);
	const ids = new Set(listed.map((tab) => tab.tabId));
	dropTabWindows(ctx, (tab) => ids.has(tab));
	let active: WindowState<State> | undefined;
	for (const tab of listed) {
		const win = await ctx.windowFor((entry) => entry.app === "browser" && entry.state.tab === tab.tabId, tab.tabId);
		drawTab(win, tab, tab.active ? await browse(ctx, "snapshot", "-i") : null);
		if (tab.active) active = win;
	}
	if (active) ctx.focus(active);
	return active;
}

/** A verb that acts on the page is followed by a look: what was done, and the tab it left in front. */
async function acted(ctx: Act, did: string): Promise<string> {
	const active = await sync(ctx);
	return active ? `${did} — ${active.id} ${active.title}` : did;
}

const VERBS: Verb<any, State>[] = [
	verb({
		name: "open",
		description: "Go to a page in the active tab. Its window shows the page as elements with refs.",
		params: Type.Object({ url }),
		async run({ url }, ctx) {
			const out = await browse(ctx, "open", url.trim());
			return acted(ctx, out.trim().split("\n")[0] || `opened ${url.trim()}`);
		},
	}),
	verb({
		name: "tabs",
		description: "The open tabs, the active one marked.",
		navigation: true,
		async run(_args, ctx) {
			const listed = await tabs(ctx);
			return listed.map((tab) => `${tab.active ? "→ " : "  "}${titleOf(tab)} ${tab.url}`).join("; ") || "no tabs";
		},
	}),
	verb({
		name: "newtab",
		description: "Open a new tab, with a page and a label if you like. It becomes the active tab.",
		params: Type.Object({
			url: Type.Optional(url),
			label: Type.Optional(Type.String({ description: "A name for the tab: docs, app." })),
		}),
		async run({ url, label }, ctx) {
			const args = ["tab", "new"];
			if (label?.trim()) args.push("--label", label.trim());
			if (url?.trim()) args.push(url.trim());
			await browse(ctx, ...args);
			// `tab new` returns before the page has loaded; the snapshot waits for it.
			if (url?.trim()) await browse(ctx, "wait", "--load", "domcontentloaded").catch(() => undefined);
			return acted(ctx, "new tab");
		},
	}),
	verb({
		name: "tab",
		description: "Switch to a tab by its id or label.",
		params: Type.Object({ which: Type.String({ description: "A tab id (t2) or label." }) }),
		navigation: true,
		async run({ which }, ctx) {
			await browse(ctx, "tab", which.trim());
			return acted(ctx, `switched to ${which.trim()}`);
		},
	}),
	verb({
		name: "click",
		description: "Click an element.",
		params: Type.Object({ ref }),
		async run({ ref }, ctx) {
			await browse(ctx, "click", ref.trim());
			return acted(ctx, `clicked ${ref.trim()}`);
		},
	}),
	verb({
		name: "fill",
		description: "Clear a field and type into it.",
		params: Type.Object({ ref, text: Type.String({ description: "What to type." }) }),
		async run({ ref, text }, ctx) {
			await browse(ctx, "fill", ref.trim(), text.trim());
			return acted(ctx, `filled ${ref.trim()}`);
		},
	}),
	verb({
		name: "type",
		description: "Type into an element without clearing it.",
		params: Type.Object({ ref, text: Type.String({ description: "What to type." }) }),
		async run({ ref, text }, ctx) {
			await browse(ctx, "type", ref.trim(), text.trim());
			return acted(ctx, `typed into ${ref.trim()}`);
		},
	}),
	verb({
		name: "press",
		description: "Press a key: Enter, Tab, Escape, ArrowDown, Control+a.",
		params: Type.Object({ key: Type.String({ description: "The key." }) }),
		async run({ key }, ctx) {
			await browse(ctx, "press", key.trim());
			return acted(ctx, `pressed ${key.trim()}`);
		},
	}),
	verb({
		name: "select",
		description: "Choose an option in a dropdown.",
		params: Type.Object({ ref, value: Type.String({ description: "The option's value or visible label." }) }),
		async run({ ref, value }, ctx) {
			await browse(ctx, "select", ref.trim(), value.trim());
			return acted(ctx, `selected ${value.trim()}`);
		},
	}),
	verb({
		name: "scroll",
		description: "Scroll the page.",
		params: Type.Object({
			direction: Type.String({ description: "up, down, left or right." }),
			pixels: Type.Optional(Type.String({ description: "How far; 600 by default." })),
		}),
		async run({ direction, pixels }, ctx) {
			const way = direction.trim() || "down";
			await browse(ctx, "scroll", way, pixels?.trim() || "600");
			return acted(ctx, `scrolled ${way}`);
		},
	}),
	verb({
		name: "wait",
		description: "Wait for text to appear on the page, or for a number of milliseconds.",
		params: Type.Object({ for: Type.String({ description: "Text to wait for, or milliseconds." }) }),
		navigation: true,
		async run(args, ctx) {
			const what = args.for.trim();
			await (/^\d+$/.test(what) ? browse(ctx, "wait", what) : browse(ctx, "wait", "--text", what));
			return acted(ctx, `waited for ${what}`);
		},
	}),
	verb({
		name: "back",
		description: "Go back one page.",
		async run(_args, ctx) {
			await browse(ctx, "back");
			return acted(ctx, "went back");
		},
	}),
	verb({
		name: "forward",
		description: "Go forward one page.",
		async run(_args, ctx) {
			await browse(ctx, "forward");
			return acted(ctx, "went forward");
		},
	}),
	verb({
		name: "read",
		description: "The page's text, for reading rather than acting: the active tab's, or a URL's without opening it.",
		params: Type.Object({ url: Type.Optional(url) }),
		navigation: true,
		async run({ url }, ctx) {
			const where = url?.trim() ?? "";
			const text = await browse(ctx, ...(where ? ["read", where] : ["read"]));
			const title = where ? `read ${where.replace(/^https?:\/\//, "").slice(0, 60)}` : "read";
			const win = await ctx.windowFor((entry) => entry.app === "browser" && entry.title === title, title);
			win.title = title;
			replaceBuffer(win, text.trim() || empty("nothing to read"));
			ctx.focus(win);
			return `${title}: ${win.lines.length} line(s) — ${win.id}`;
		},
	}),
	verb({
		name: "text",
		description: "One element's text.",
		params: Type.Object({ ref }),
		navigation: true,
		run: async ({ ref }, ctx) => (await browse(ctx, "get", "text", ref.trim())).trim().slice(0, 400) || "(empty)",
	}),
	verb({
		name: "screenshot",
		description: "Save a picture of the page to a file.",
		params: Type.Object({ path: Type.String({ description: "Where to save it, .png." }) }),
		navigation: true,
		run: async ({ path }, ctx) =>
			(await browse(ctx, "screenshot", path.trim())).trim().split("\n")[0] || `saved ${path.trim()}`,
	}),
	verb({
		name: "close",
		description: "Close a tab by id or label, 'active' for the one in front, or 'all' to close the browser.",
		params: Type.Object({ which: Type.String({ description: "A tab id, a label, 'active', or 'all'." }) }),
		async run(args, ctx) {
			const which = args.which.trim();
			if (which === "all") {
				await browse(ctx, "close");
				dropTabWindows(ctx);
				return "browser closed";
			}
			try {
				await browse(ctx, ...(which === "active" ? ["tab", "close"] : ["tab", "close", which]));
			} catch (error) {
				// The last tab cannot be closed on its own: closing it is closing the browser.
				if (!/last tab/i.test(error instanceof Error ? error.message : "")) throw error;
				await browse(ctx, "close");
				dropTabWindows(ctx);
				return "closed the last tab, and with it the browser";
			}
			return acted(ctx, `closed ${which}`);
		},
	}),
];

export const browser: AppDef<State> = {
	name: "browser",
	label: "Browser",
	about: "A web browser the agent drives, one window per tab.",
	machine: true,
	summary:
		"a browser you drive: `open` a page and its tab's window shows it as elements with refs; `click`, `fill`, `type` and `press` act by ref and the window is drawn again after every step; `newtab` and `tab` for more than one page",
	guidance:
		"Read a page from its tab window rather than fetching it with the terminal. Refs like @e3 change when the page does; act on what the window shows now. `read` gives a page's prose when you need to read rather than act.",
	installable: true,
	defaults: { budget: 1200, minContent: 200 },
	verbs: VERBS,

	open(arg, win) {
		win.title = arg;
		replaceBuffer(win, empty("nothing yet"));
	},

	status(win) {
		if (!win.state.tab) return "";
		return `${win.state.active ? "active · " : ""}${String(win.state.url).slice(0, 60)}`;
	},

	chrome(win) {
		if (!win.state.tab) return [];
		const lines = win.state.pageTitle ? [String(win.state.pageTitle)] : [];
		// Only the active tab is looked at again each step; the others show what
		// they showed when last in front, and say so.
		if (!win.state.active) lines.push(`(as last seen — \`tab ${win.state.tab}\` brings it in front and looks again)`);
		return lines;
	},

	async onStep(win, _event, ctx) {
		// The active tab is looked at again after every step: the page may have moved on its own.
		if (!win.state.active) return;
		try {
			const [title, url, snapshot] = await Promise.all([
				browseWithin(LIVE_SECONDS, ctx, "get", "title"),
				browseWithin(LIVE_SECONDS, ctx, "get", "url"),
				browseWithin(LIVE_SECONDS, ctx, "snapshot", "-i"),
			]);
			drawTab(
				win,
				{
					tabId: String(win.state.tab),
					label: (win.state.label as string) || null,
					title: title.trim(),
					url: url.trim(),
					active: true,
				},
				snapshot,
			);
		} catch (error) {
			replaceBuffer(win, `[${error instanceof Error ? error.message : String(error)}]`);
		}
	},
};
