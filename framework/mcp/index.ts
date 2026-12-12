/** mcp — an MCP server as an app: its tools as verbs, its answers as windows.
 *
 * A Model Context Protocol server was written for a transcript: a tool is
 * called, its result is appended, and the result goes stale from then on.
 * Here the same tool becomes a verb, and its result lands in a window that
 * stays and is drawn again — which asks one question the protocol never
 * had to answer: *which* window. The server says half of it: a tool marked
 * read-only is a look, and what it returns is a view; anything else is an
 * act, after which the views are drawn again. The declaration says the
 * other half, where it matters: `windows` names the title a tool's result
 * belongs under, from its arguments, so `get_issue {id}` is one window per
 * issue rather than one per call.
 *
 * Resources are windows outright — a URI is an object — and a server that
 * can, tells this app when one changed, which is the one thing a program
 * on the command line cannot do: a window that redraws itself when someone
 * else moved the world.
 *
 * Remote servers authorize with OAuth. The tokens live in the runtime's
 * store beside every other secret; the person consents once in a browser —
 * Sign in under Settings › Apps in the desktop, or `bottega app auth <name>` —
 * and nothing here reads a key from a file.
 */

import { createServer } from "node:http";
import { basename } from "node:path";
import { pathToFileURL } from "node:url";
import {
	type ActCtx,
	type AppDef,
	type AppEvent,
	type Ctx,
	childEnv,
	empty,
	replaceBuffer,
	type Schema,
	type Store,
	stateString,
	Type,
	type Urgency,
	type Verb,
	verb,
	type WindowState,
} from "@bottega/core/app.ts";
import { type OAuthClientProvider, UnauthorizedError } from "@modelcontextprotocol/sdk/client/auth.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { SSEClientTransport } from "@modelcontextprotocol/sdk/client/sse.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type {
	OAuthClientInformationMixed,
	OAuthClientMetadata,
	OAuthTokens,
} from "@modelcontextprotocol/sdk/shared/auth.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import {
	type CallToolResult,
	ListRootsRequestSchema,
	ResourceListChangedNotificationSchema,
	ResourceUpdatedNotificationSchema,
	type Tool,
	ToolListChangedNotificationSchema,
} from "@modelcontextprotocol/sdk/types.js";

/** What a manifest says of one tool. The same words, meaning the same, as on a CLI verb. */
export interface McpTool {
	/**
	 * The window the result belongs in, as a title over the arguments:
	 * `"issue {id}"`. A tool with one is a look whatever the server says; one
	 * without is a look only when the server marks it read-only, and then its
	 * window is named after the call.
	 */
	window?: string;
	/** After a tool that acts, which windows to draw again, by title; absent, every open window of the app. */
	refresh?: string | string[];
	/** Draw this tool's window again after every step. Costs a call per step. */
	live?: boolean;
}

export interface McpSpec {
	name: string;
	label?: string;
	about?: string;
	/** One line for the model's app catalog. */
	summary: string;
	guidance?: string;
	/**
	 * An entry of an `mcpServers` config, as it stands there. `type` is accepted
	 * and not needed: a `url` is remote, a `command` is stdio, and which HTTP
	 * transport a remote server speaks is found out by asking it.
	 */
	mcp:
		| { type?: "stdio"; command: string; args?: string[]; env?: Record<string, string> }
		| {
				type?: "http" | "streamable-http" | "sse";
				url: string;
				/**
				 * Headers every request carries, each a template over `config`:
				 * `{ "Authorization": "Bearer {token}" }`. For a server that takes a key
				 * rather than signing in; with an `Authorization` header there is no
				 * OAuth. A header whose setting is absent is not sent.
				 */
				headers?: Record<string, string>;
				/** The port the browser comes back to after the person consents. Fixed, since it is registered with the server. */
				port?: number;
		  };
	/**
	 * What the person supplies, as `AppDef.config` takes it. A remote server
	 * that does not register clients dynamically needs `clientId` (and maybe
	 * `clientSecret`, marked secret); a stdio server, whatever its `env` names.
	 */
	config?: Schema;
	/**
	 * What the manifest adds to the server's tools, by the server's name for
	 * each or by the verb it becomes: the one thing the protocol does not say —
	 * which window an answer belongs in. The fields are a CLI verb's.
	 */
	tools?: Record<string, McpTool>;
	/**
	 * Which tools a session is offered: `"all"` the server lists, the default,
	 * or only those `"listed"` in `tools` (`"search": {}` lists one as it is).
	 * A server offers sixty; a session wants fifteen.
	 */
	offer?: "all" | "listed";
	/**
	 * What a resource the server says has changed is to the agent: `ambient`,
	 * the default — its window is drawn again before the next step; `notice` —
	 * and a line in the turn window points at it; `wake` — and an idle session
	 * starts a turn to look.
	 */
	updates?: Urgency;
	budget?: number;
	/** Part of the standard set rather than installed. Default: installable. */
	standard?: boolean;
}

export interface State {
	key: string;
	/** What drew the window: a tool and its arguments, or a resource. */
	tool?: string;
	args?: Record<string, unknown>;
	uri?: string;
	/** A picture the answer held, for a model that can look at one: the first, when it is not too large. */
	image?: { mimeType: string; data: string };
	/** For a resource: the version of the server's word it was drawn from, which an update must be newer than. */
	version?: number;
	[key: string]: unknown;
}

export class McpError extends Error {}

const DEFAULT_PORT = 8721;
const MAX_LINES = 2000;
const TIMEOUT_MS = 60_000;

// -- the connection -------------------------------------------------------------

interface Connection {
	client: Client;
	tools: Tool[];
	instructions: string;
	resources: boolean;
	subscribes: boolean;
	/** The resources this connection has asked to hear about. */
	subscribed: Set<string>;
}

const connections = new Map<string, Promise<Connection>>();

/** A connection's name: one to a server for each directory it works in. */
const keyOf = (name: string, workdir?: string) => `${name}\n${workdir}`;

/**
 * A resource some session shows, on one connection: the latest text the
 * server's word brought, with its version, and each session showing it, by
 * its directory — the window, and how to tell that session. Kept apart from
 * the connection, so a step can read it without waiting, and never consumed:
 * every session in the project shares the connection, and each draws the
 * update once.
 */
interface Watched {
	update?: { version: number; text: string };
	shown: Map<string, { window: string; emit: (event: AppEvent) => void }>;
}
const watched = new Map<string, Map<string, Watched>>();

function watchedAt(key: string, uri: string): Watched {
	const mine = watched.get(key) ?? new Map<string, Watched>();
	watched.set(key, mine);
	const entry = mine.get(uri) ?? { shown: new Map() };
	mine.set(uri, entry);
	return entry;
}
/**
 * Versions for everything read of a resource, in the order the reads began.
 * One counter for the process, so a window drawn from a connection that has
 * since been made again is still older than whatever the new one hears.
 */
let version = 0;

/** Where the browser comes back to after consent: the manifest's port, or the default. */
function portOf(spec: McpSpec): number {
	return (isRemote(spec.mcp) ? spec.mcp.port : undefined) ?? DEFAULT_PORT;
}

function isRemote(server: McpSpec["mcp"]): server is { url: string; headers?: Record<string, string> } {
	return "url" in server;
}

/** The transport a spec names, with the store's tokens behind a remote one. */
/** A remote server's headers from the person's settings; one whose setting is absent is left out, not sent half-filled. */
export function headersOf(
	templates: Record<string, string> = {},
	config: Record<string, unknown>,
): Record<string, string> {
	const headers: Record<string, string> = {};
	for (const [name, template] of Object.entries(templates)) {
		const slots = [...template.matchAll(SLOT)].map((match) => match[1] as string);
		if (slots.some((slot) => config[slot] === undefined || config[slot] === "")) continue;
		headers[name] = template.replace(SLOT, (_, slot: string) => String(config[slot]));
	}
	return headers;
}

function transportFor(
	spec: McpSpec,
	store: Store,
	config: Record<string, unknown>,
	workdir?: string,
	/** The transport before streamable HTTP: one GET that stays open, and POSTs beside it. */
	older = false,
): Transport {
	if (isRemote(spec.mcp)) {
		const headers = headersOf(spec.mcp.headers, config);
		// A server given a key is not also signed in to: a 401 is then the key's
		// fault, to be said, and not the start of a consent page nobody asked for.
		const keyed = Object.keys(headers).some((name) => name.toLowerCase() === "authorization");
		const options = {
			...(keyed ? {} : { authProvider: new StoreAuth(spec, store, config) }),
			requestInit: { headers },
		};
		const url = new URL(spec.mcp.url);
		return older ? new SSEClientTransport(url, options) : new StreamableHTTPClientTransport(url, options);
	}
	const env: Record<string, string> = {};
	for (const [name, value] of Object.entries(childEnv())) if (value !== undefined) env[name] = value;
	for (const [name, value] of Object.entries(spec.mcp.env ?? {})) env[name] = fill(value, config);
	return new StdioClientTransport({
		command: spec.mcp.command,
		args: spec.mcp.args ?? [],
		env,
		// A server started here works where the session does, as a program does.
		...(workdir ? { cwd: workdir } : {}),
		stderr: "ignore",
	});
}

async function open(
	spec: McpSpec,
	store: Store,
	config: Record<string, unknown>,
	transport?: Transport,
	workdir?: string,
): Promise<Connection> {
	// The working directory is the one root: a server that asks where it may work is told.
	const reach = async (through: Transport): Promise<Client> => {
		const made = new Client({ name: "bottega", version: "0.3.11" }, { capabilities: workdir ? { roots: {} } : {} });
		if (workdir) {
			made.setRequestHandler(ListRootsRequestSchema, () => ({
				roots: [{ uri: pathToFileURL(workdir).href, name: basename(workdir) }],
			}));
		}
		await made.connect(through, { timeout: TIMEOUT_MS });
		return made;
	};
	let client: Client;
	try {
		client = await reach(transport ?? transportFor(spec, store, config, workdir));
	} catch (error) {
		// A server that answers streamable HTTP with "no such thing" is one from before
		// it, and is asked the older way. Anything else — a refusal, a dead host — is said.
		const unknown = [400, 404, 405].includes((error as { code?: unknown }).code as number);
		if (transport || !isRemote(spec.mcp) || error instanceof UnauthorizedError || !unknown) throw error;
		client = await reach(transportFor(spec, store, config, workdir, true));
	}
	const capabilities = client.getServerCapabilities() ?? {};
	const connection: Connection = {
		client,
		tools: [],
		instructions: client.getInstructions() ?? "",
		resources: Boolean(capabilities.resources),
		subscribes: Boolean(capabilities.resources?.subscribe),
		subscribed: new Set(),
	};
	const listTools = async () => {
		const listed: Tool[] = [];
		let cursor: string | undefined;
		do {
			const page = await client.listTools(cursor ? { cursor } : undefined);
			listed.push(...page.tools);
			cursor = page.nextCursor;
		} while (cursor);
		// Listed by the server's name or by the verb: the verb is the name less what every tool shares.
		const shared = commonPrefix(listed.map((tool) => tool.name));
		const named = (tool: Tool) =>
			tool.name in (spec.tools ?? {}) ||
			(tool.name.startsWith(shared) && tool.name.slice(shared.length) in (spec.tools ?? {}));
		connection.tools = spec.offer === "listed" ? listed.filter(named) : listed;
	};
	await listTools();
	client.setNotificationHandler(ToolListChangedNotificationSchema, async () => {
		await listTools();
	});
	if (connection.subscribes) {
		client.setNotificationHandler(ResourceUpdatedNotificationSchema, async ({ params }) => {
			// Numbered before the read, so a later word read sooner does not lose to an earlier one.
			const said = ++version;
			try {
				const text = await readResource(client, params.uri);
				const entry = watchedAt(keyOf(spec.name, workdir), params.uri);
				if (said > (entry.update?.version ?? 0)) entry.update = { version: said, text };
				// Read first, then said: by the time a session looks, the window can be drawn at once.
				for (const [root, { window, emit }] of entry.shown) {
					try {
						emit({
							subject: params.uri,
							line: `${params.uri} changed — ${window}`,
							refresh: [window],
							urgency: spec.updates ?? "ambient",
						});
					} catch {
						// A session that is gone is not told again, and does not keep the rest from being told.
						entry.shown.delete(root);
					}
				}
			} catch {
				// A resource that cannot be read now is read at the next look.
			}
		});
	}
	client.setNotificationHandler(ResourceListChangedNotificationSchema, async () => {
		// Listed again at the next `resources`.
	});
	return connection;
}

/** One connection to a server for each directory it is asked to work in: two sessions in two projects are two. */
function connectionOf(spec: McpSpec, ctx: Ctx): Promise<Connection> {
	const key = keyOf(spec.name, ctx.workdir);
	let pending = connections.get(key);
	if (!pending) {
		pending = open(spec, ctx.ws.store, ctx.config, undefined, ctx.workdir).catch((error) => {
			connections.delete(key);
			throw explain(spec, error);
		});
		connections.set(key, pending);
		// A server that went away — crashed, restarted, dropped the line — is reached again
		// by the next verb, rather than being gone for the rest of the session.
		const mine = pending;
		mine.then(
			(connection) => {
				connection.client.onclose = () => {
					if (connections.get(key) === mine) connections.delete(key);
				};
			},
			() => {},
		);
	}
	return pending;
}

/** The connection already made for this directory, or nothing: looking for news is no reason to start a server. */
async function madeConnection(spec: McpSpec, ctx: Ctx): Promise<Connection | undefined> {
	return connections.get(keyOf(spec.name, ctx.workdir))?.catch(() => undefined);
}

/** A resource read now, with the version an update has to beat to draw over it. */
async function readNow(client: Client, uri: string): Promise<{ text: string; version: number }> {
	const at = version;
	return { text: await readResource(client, uri), version: at };
}

/** Forget a connection, so the next use makes a new one. */
export async function disconnect(name: string): Promise<void> {
	for (const [key, pending] of [...connections]) {
		if (key.split("\n")[0] !== name) continue;
		connections.delete(key);
		try {
			await (await pending).client.close();
		} catch {
			// Already gone.
		}
	}
}

function explain(spec: McpSpec, error: unknown): Error {
	if (error instanceof UnauthorizedError || (error instanceof Error && /401|unauthorized/i.test(error.message))) {
		return new McpError(
			`${spec.name} needs you to sign in — Settings › Apps in the desktop, or \`bottega app auth ${spec.name}\``,
		);
	}
	if (error instanceof Error && /ENOENT/.test(error.message) && !isRemote(spec.mcp)) {
		return new McpError(`${spec.mcp.command} is not installed, so ${spec.name} cannot start`);
	}
	return error instanceof Error ? error : new McpError(String(error));
}

// -- what a server answers, as text --------------------------------------------------

/**
 * A server's text, as lines: JSON on one line is pretty-printed, since a
 * window is read line by line and clipped by the line, and a 5,000-character
 * line is neither readable nor clippable.
 */
function readable(text: string): string {
	const trimmed = text.trim();
	if ((trimmed.startsWith("{") || trimmed.startsWith("[")) && !trimmed.includes("\n")) {
		try {
			return JSON.stringify(JSON.parse(trimmed), null, 2);
		} catch {
			// Not JSON after all.
		}
	}
	return text;
}

/** Base64 of four megabytes: what a picture may weigh and still ride along with the screen. */
const MAX_IMAGE_CHARS = Math.ceil((4 * 1024 * 1024 * 4) / 3);

/** The first picture in an answer, when there is one a screen can carry. */
function imageOf(result: CallToolResult): State["image"] {
	for (const block of result.content) {
		if (block.type === "image" && block.data.length <= MAX_IMAGE_CHARS)
			return { mimeType: block.mimeType, data: block.data };
	}
	return undefined;
}

function textOf(result: CallToolResult): string {
	const parts: string[] = [];
	for (const block of result.content) {
		if (block.type === "text") parts.push(readable(block.text));
		else if (block.type === "image")
			parts.push(`[image ${block.mimeType} — beside the screen, for a model that can look]`);
		else if (block.type === "audio") parts.push(`[audio ${block.mimeType}]`);
		else if (block.type === "resource_link") parts.push(`${block.uri}${block.name ? ` — ${block.name}` : ""}`);
		else if (block.type === "resource") {
			const inner = block.resource as { text?: string; uri: string };
			parts.push(inner.text ?? `[${inner.uri}]`);
		}
	}
	if (!parts.length && result.structuredContent) parts.push(JSON.stringify(result.structuredContent, null, 2));
	return parts.join("\n");
}

async function readResource(client: Client, uri: string): Promise<string> {
	const result = await client.readResource({ uri });
	return result.contents
		.map((content) =>
			"text" in content && typeof content.text === "string"
				? readable(content.text)
				: `[${content.mimeType ?? "binary"} ${content.uri}]`,
		)
		.join("\n");
}

// -- titles ------------------------------------------------------------------------

const SLOT = /\{([a-zA-Z_][a-zA-Z0-9_]*)\??\}/g;

function fill(template: string, values: Record<string, unknown>): string {
	return template
		.split(/\s+/)
		.map((word) => {
			let missing = false;
			const out = word.replace(SLOT, (_, name: string) => {
				const value = values[name];
				if (value === undefined || value === null || value === "") missing = true;
				return typeof value === "string" ? value : JSON.stringify(value);
			});
			return missing ? "" : out;
		})
		.filter(Boolean)
		.join(" ");
}

/** One line for an act's answer: its first line, or a JSON answer on one line. */
function noteOf(text: string): string {
	const trimmed = text.trim();
	if (!trimmed) return "done";
	if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
		try {
			const parsed = JSON.parse(trimmed) as unknown;
			return (nameOf(parsed) ?? JSON.stringify(parsed)).slice(0, 200);
		} catch {
			// Not JSON after all.
		}
	}
	return (trimmed.split("\n").find((line) => line.trim()) ?? "").trim().slice(0, 200);
}

/** The fields a person would quote — an identifier, a title, a URL — off a JSON answer, or nothing. */
const NAMING = ["identifier", "key", "id", "title", "name", "body", "url", "message", "error"];
/** An id a person would not quote: a UUID, a hash. */
const OPAQUE = /^[0-9a-f-]{20,}$/i;

function nameOf(value: unknown): string | undefined {
	const record = (Array.isArray(value) && value.length === 1 ? value[0] : value) as Record<string, unknown>;
	if (typeof record !== "object" || record === null || Array.isArray(record)) return undefined;
	// A wrapper with one list inside — `{ pages: [{…}] }` — is named by what it wraps.
	const keys = Object.keys(record);
	if (keys.length === 1 && Array.isArray(record[keys[0] as string])) return nameOf(record[keys[0] as string]);
	const bits = NAMING.filter((key) => typeof record[key] === "string" && record[key])
		.map((key) => String(record[key]))
		.filter((value) => !OPAQUE.test(value))
		.map((value) => (value.length > 80 ? `${value.slice(0, 77)}…` : value));
	return bits.length ? bits.join(" · ") : undefined;
}

/** The longest prefix ending in `-` or `_` that every name shares, when there are at least two. */
function commonPrefix(names: string[]): string {
	if (names.length < 2) return "";
	let shared = names[0] as string;
	for (const name of names) while (!name.startsWith(shared)) shared = shared.slice(0, -1);
	const cut = Math.max(shared.lastIndexOf("-"), shared.lastIndexOf("_"));
	return cut > 0 ? shared.slice(0, cut + 1) : "";
}

/** A tool in full, as a window: what it does and what it takes. */
function describeTool(tool: Tool, verb: string): string {
	const lines = [verb, ""];
	if (tool.description) lines.push(tool.description.trim(), "");
	const schema = tool.inputSchema as { properties?: Record<string, unknown>; required?: string[] };
	const required = new Set(schema.required ?? []);
	const props = Object.entries(schema.properties ?? {});
	lines.push(props.length ? "parameters:" : "(takes nothing)");
	for (const [key, shape] of props) {
		const field = shape as { type?: string | string[]; description?: string; enum?: unknown[] };
		const type = Array.isArray(field.type) ? field.type.join("|") : (field.type ?? "any");
		const head = `  ${key}${required.has(key) ? "" : "?"}: ${type}${field.enum ? ` one of ${JSON.stringify(field.enum)}` : ""}`;
		lines.push(field.description ? `${head} — ${field.description}` : head);
		if (type === "object" || type === "array") {
			for (const line of JSON.stringify(shape, null, 2).split("\n")) lines.push(`      ${line}`);
		}
	}
	return lines.join("\n");
}

/** A window's name for a call with no rule: the tool, then its arguments, short. */
function callTitle(tool: string, args: Record<string, unknown>): string {
	const bits = Object.entries(args)
		.filter(([, value]) => value !== undefined && value !== "")
		.map(([key, value]) => `${key}=${typeof value === "string" ? value : JSON.stringify(value)}`);
	return `${tool}${bits.length ? ` ${bits.join(" ")}` : ""}`.slice(0, 80);
}

/** A tool's arguments as the call needs them: what the text door left as strings, in the schema's types. */
function coerce(tool: Tool, args: Record<string, unknown>): Record<string, unknown> {
	const props = (tool.inputSchema as { properties?: Record<string, { type?: string | string[] }> }).properties ?? {};
	const out: Record<string, unknown> = {};
	for (const [key, value] of Object.entries(args)) {
		const type = props[key]?.type;
		const kind = Array.isArray(type) ? type[0] : type;
		if (typeof value === "string" && (kind === "object" || kind === "array")) {
			try {
				out[key] = JSON.parse(value);
				continue;
			} catch {
				// Not JSON: handed over as written.
			}
		}
		if (
			typeof value === "string" &&
			(kind === "number" || kind === "integer") &&
			value.trim() !== "" &&
			!Number.isNaN(Number(value))
		) {
			out[key] = Number(value);
			continue;
		}
		if (typeof value === "string" && kind === "boolean") {
			out[key] = value !== "false";
			continue;
		}
		out[key] = value;
	}
	return out;
}

// -- the app -------------------------------------------------------------------------

/** An MCP server as an app. `spec` may be a parsed JSON manifest. */
export function mcpApp(spec: McpSpec): AppDef<State> {
	const name = spec.name;

	/** The server, reached — and its tools learned again, since it may have changed them since the last call. */
	const reached = async (ctx: Ctx): Promise<Connection> => {
		const connection = await connectionOf(spec, ctx);
		learn(connection);
		return connection;
	};

	// The schemas of a server's tools arrive at run time, so a handler's
	// arguments are a record read by name; the four verbs this app adds are its
	// own, and say what they take.
	const builtin: Verb[] = [
		verb({
			name: "describe",
			description: "What a verb takes, in full: its description and every parameter, in a window of its own.",
			params: Type.Object({ verb: Type.String({ description: "A verb of this app." }) }),
			navigation: true,
			async run({ verb: asked }, ctx) {
				const connection = await reached(ctx);
				const tool = toolNamed(connection, asked.trim());
				if (!tool) throw new McpError(`${name} has no verb '${asked.trim()}'`);
				const title = `describe ${verbName(tool.name)}`;
				const win = await windowTitled(ctx, title);
				draw(win, title, describeTool(tool, verbName(tool.name)), {});
				ctx.focus(win);
				return `${title} — ${win.id}`;
			},
		}),
		{
			name: "resources",
			description: "What the server holds, by URI: each can be opened with `resource`.",
			navigation: true,
			async run(_args, ctx: ActCtx) {
				const connection = await reached(ctx);
				if (!connection.resources) throw new McpError(`${name} has no resources`);
				const listed = await connection.client.listResources();
				const lines = listed.resources.map(
					(r) => `${r.uri}${r.name ? ` — ${r.name}` : ""}${r.description ? `: ${r.description}` : ""}`,
				);
				const win = await windowTitled(ctx, "resources");
				draw(win, "resources", lines.join("\n"), {});
				return `${lines.length} resource(s) — ${win.id}`;
			},
		},
		verb({
			name: "resource",
			description: "Open a resource in a window of its own; it is drawn again when the server says it changed.",
			params: Type.Object({ uri: Type.String({ description: "The resource's URI, as `resources` lists it." }) }),
			navigation: true,
			async run({ uri }, ctx) {
				const connection = await reached(ctx);
				if (!uri) throw new McpError("resource takes a URI");
				const win = await windowTitled(ctx, uri);
				const read = await readNow(connection.client, uri);
				draw(win, uri, read.text, { uri, version: read.version });
				await watch(win, connection, ctx);
				ctx.focus(win);
				return `${uri}: ${win.lines.length} line(s) — ${win.id}`;
			},
		}),
		{
			name: "refresh",
			description: `Draw every open ${name} window again.`,
			navigation: true,
			async run(_args, ctx: ActCtx) {
				const connection = await reached(ctx);
				const open_ = mine(ctx);
				for (const win of open_) await redraw(win, connection);
				return `${open_.length} window(s) redrawn`;
			},
		},
	];
	/** The verbs on offer: the server's tools, learned when it is reached, then the built-in three. */
	const verbs: Verb[] = [...builtin];
	/**
	 * A server whose every tool starts the same way — `notion-search`,
	 * `notion-fetch` — is spelled without the prefix inside its own app, where
	 * the name is said already. The tool is still called by its own name.
	 */
	let prefix = "";
	const verbName = (tool: string) => (prefix && tool.startsWith(prefix) ? tool.slice(prefix.length) : tool);
	/** What the manifest says of a tool, found by the server's name for it or by the verb. */
	const saidOf = (tool: string): McpTool | undefined => spec.tools?.[tool] ?? spec.tools?.[verbName(tool)];
	const toolNamed = (connection: Connection, asked: string): Tool | undefined =>
		connection.tools.find((tool) => tool.name === asked || verbName(tool.name) === asked);

	const learn = (connection: Connection): void => {
		verbs.length = 0;
		prefix = commonPrefix(connection.tools.map((tool) => tool.name));
		for (const tool of connection.tools) {
			const look = Boolean(saidOf(tool.name)?.window) || tool.annotations?.readOnlyHint === true;
			verbs.push({
				name: verbName(tool.name),
				description: tool.description ?? tool.title ?? tool.name,
				params: (tool.inputSchema ?? Type.Object({})) as Schema,
				navigation: look,
				run: (args: Record<string, unknown>, ctx: ActCtx) => useTool(tool.name, args, ctx),
			});
		}
		verbs.push(...builtin);
	};

	const draw = (win: WindowState<State>, title: string, text: string, drewBy: Partial<State>): void => {
		win.title = title;
		win.state.key = title;
		win.state.tool = drewBy.tool;
		win.state.args = drewBy.args;
		win.state.uri = drewBy.uri;
		win.state.image = drewBy.image;
		win.state.version = drewBy.version;
		const lines = text.replace(/\n+$/, "").split("\n");
		const kept =
			lines.length > MAX_LINES
				? [`[${lines.length - MAX_LINES} earlier line(s) dropped]`, ...lines.slice(-MAX_LINES)]
				: lines;
		replaceBuffer(win, text.trim() ? kept.join("\n") : empty("nothing returned"));
	};

	const windowTitled = (ctx: ActCtx, title: string): Promise<WindowState<State>> =>
		ctx.windowFor((win) => win.app === name && stateString(win, "key") === title, title) as Promise<WindowState<State>>;

	const call = async (
		connection: Connection,
		tool: Tool,
		args: Record<string, unknown>,
	): Promise<{ text: string; image?: State["image"] }> => {
		const result = (await connection.client.callTool({
			name: tool.name,
			arguments: coerce(tool, args),
		})) as CallToolResult;
		const text = textOf(result);
		if (result.isError) {
			const said = noteOf(text) || `${tool.name} failed`;
			const shape = /invalid|unrecognized|required|expected|validation/i.test(said)
				? ` — \`describe ${verbName(tool.name)}\` shows what it takes`
				: "";
			throw new McpError(`${said.slice(0, 400)}${shape}`);
		}
		return { text, image: imageOf(result) };
	};

	/** Draw a window again from what drew it. */
	const redraw = async (win: WindowState<State>, connection: Connection): Promise<void> => {
		if (win.state.uri) {
			const read = await readNow(connection.client, win.state.uri);
			draw(win, win.state.key, read.text, { uri: win.state.uri, version: read.version });
		} else if (win.state.tool) {
			const tool = connection.tools.find((entry) => entry.name === win.state.tool);
			if (tool) {
				const { text, image } = await call(connection, tool, win.state.args ?? {});
				draw(win, win.state.key, text, { tool: tool.name, args: win.state.args, image });
			}
		}
	};

	const mine = (ctx: Ctx) =>
		ctx.ws.windows.filter((win) => win.app === name && stateString(win, "key")) as WindowState<State>[];

	/**
	 * Hear about a resource window's changes, in this session: the session is
	 * told, by the window, and the server asked — once per connection, so a
	 * session reopened, or a server reached again, is asked again.
	 */
	const watch = async (win: WindowState<State>, connection: Connection, ctx: Ctx): Promise<void> => {
		const uri = win.state.uri;
		if (!uri || !connection.subscribes) return;
		watchedAt(keyOf(name, ctx.workdir), uri).shown.set(ctx.ws.root, { window: win.id, emit: ctx.emit });
		if (connection.subscribed.has(uri)) return;
		connection.subscribed.add(uri);
		try {
			await connection.client.subscribeResource({ uri });
		} catch {
			// Then it is drawn again on `refresh`.
			connection.subscribed.delete(uri);
		}
	};

	/** Draw a resource window from the server's latest word, when that is newer than what it shows. */
	const catchUp = (win: WindowState<State>, ctx: Ctx): void => {
		const uri = win.state.uri;
		const update = uri ? watched.get(keyOf(name, ctx.workdir))?.get(uri)?.update : undefined;
		if (uri && update && update.version > (win.state.version ?? 0)) {
			draw(win, win.state.key, update.text, { uri, version: update.version });
		}
	};

	/** The tools, kept in the store under the app's own settings, so the catalog is right before the server answers. */
	const remember = (connection: Connection, ctx: Ctx): void => {
		try {
			ctx.ws.store.setConfig?.(name, { ...ctx.ws.store.config(name), _tools: connection.tools });
		} catch {
			// A store that cannot write keeps nothing; the server is asked next time.
		}
	};
	const recall = (ctx: Ctx): Connection | undefined => {
		const kept = ctx.ws.store.config(name)._tools;
		if (!Array.isArray(kept) || !kept.length) return undefined;
		return {
			client: undefined as never,
			tools: kept as Tool[],
			instructions: "",
			resources: false,
			subscribes: false,
			subscribed: new Set(),
		};
	};

	/** Call one of the server's tools: a look lands in its window, an act answers in a line and redraws what it changed. */
	const useTool = async (toolName: string, args: Record<string, unknown>, ctx: ActCtx): Promise<string> => {
		const connection = await reached(ctx);
		// The list this verb came from may be the one remembered from last time: the server may have dropped the tool since.
		const tool = connection.tools.find((entry) => entry.name === toolName);
		if (!tool)
			throw new McpError(
				`${name} has no verb '${verbName(toolName)}' — it has: ${connection.tools.map((t) => verbName(t.name)).join(", ")}`,
			);
		const { text, image } = await call(connection, tool, args);
		const rule = saidOf(tool.name)?.window;
		if (rule || tool.annotations?.readOnlyHint === true) {
			const title = rule ? fill(rule, args) || tool.name : callTitle(tool.name, args);
			const win = await windowTitled(ctx, title);
			draw(win, title, text, { tool: tool.name, args, image });
			ctx.focus(win);
			return `${title}: ${win.lines.length} line(s) — ${win.id}`;
		}
		// An act: say what came back, then draw again what it may have changed.
		const after = saidOf(tool.name)?.refresh;
		const targets = (typeof after === "string" ? [after] : after)?.map((template) => fill(template, args));
		for (const win of mine(ctx)) {
			if (!targets || targets.includes(win.state.key)) {
				try {
					await redraw(win, connection);
				} catch {
					// A window that cannot be drawn now keeps what it had.
				}
			}
		}
		return noteOf(text);
	};

	return {
		name,
		label: spec.label,
		about: spec.about,
		// A stdio server is a program run here, and a remote one asks the
		// person's consent through a browser that comes back to a port here.
		machine: true,
		summary: spec.summary,
		...(spec.guidance ? { guidance: spec.guidance } : {}),
		...(spec.standard ? {} : { installable: true }),
		...(spec.config ? { config: spec.config } : {}),
		defaults: { budget: spec.budget ?? 400 },
		openAtStart: "server",
		verbs,

		async open(arg, win, ctx) {
			win.title = arg;
			win.state.key = arg;
			replaceBuffer(win, empty("nothing yet"));
			if (arg !== "server") return;
			// The front door: reached now, so the catalog lists the server's tools
			// from step one — tried three times, since a remote server at the start
			// of a session is the call most likely to be lost to the network. If it
			// still cannot be reached, the tools remembered from the last time can
			// still be listed, and the first verb reaches the server again.
			let last: unknown;
			for (let attempt = 0; attempt < 3; attempt += 1) {
				try {
					const connection = await connectionOf(spec, ctx);
					learn(connection);
					remember(connection, ctx);
					const lines = [`${connection.tools.length} tool(s)${connection.resources ? ", resources" : ""}`];
					if (connection.instructions) lines.push("", connection.instructions.trim());
					replaceBuffer(win, lines.join("\n"));
					return;
				} catch (error) {
					last = error;
					await new Promise((done) => setTimeout(done, 500 * (attempt + 1)));
				}
			}
			const remembered = recall(ctx);
			if (remembered) learn(remembered);
			replaceBuffer(
				win,
				`[could not reach ${name}: ${last instanceof Error ? last.message : String(last)} — it is tried again by the next verb${remembered ? "; the verbs listed are from the last time" : ""}]`,
			);
		},

		media: (win) => win.state.image,
		status(win) {
			if (win.state.uri) return "resource";
			return win.state.tool ? `${win.state.tool}` : "";
		},

		redraw(win, _events, ctx) {
			catchUp(win, ctx);
		},

		async onStep(win, _event, ctx) {
			// What the server said changed since this window was drawn lands now, if
			// the session's inbox did not already bring it.
			catchUp(win, ctx);
			const connection = await madeConnection(spec, ctx);
			if (connection && win.state.uri) await watch(win, connection, ctx);
			// A session that no longer shows a resource stops being told about it.
			for (const [uri, entry] of watched.get(keyOf(name, ctx.workdir)) ?? []) {
				const open = ctx.ws.windows.some((other) => other.app === name && other.state.uri === uri);
				if (!open) entry.shown.delete(ctx.ws.root);
			}
			if (win.state.tool && saidOf(win.state.tool)?.live) {
				// Asked now, landing when it comes: a step cannot wait on a server.
				connectionOf(spec, ctx)
					.then((connection) => redraw(win, connection))
					.catch(() => {});
			}
		},
	};
}

/** A manifest, as a file holds it. */
export function isMcpSpec(value: unknown): value is McpSpec {
	const spec = value as Partial<McpSpec>;
	return (
		typeof spec === "object" &&
		spec !== null &&
		typeof spec.name === "string" &&
		typeof spec.summary === "string" &&
		typeof spec.mcp === "object" &&
		spec.mcp !== null &&
		("url" in spec.mcp || "command" in spec.mcp)
	);
}

// -- authorization -------------------------------------------------------------------

/** What the store keeps for a remote server: the client it registered as, and the tokens it was given. */
interface Kept {
	client?: OAuthClientInformationMixed;
	tokens?: OAuthTokens;
}

function secretId(spec: McpSpec): string {
	return `mcp-${spec.name}-oauth`;
}

function readKept(spec: McpSpec, store: Store): Kept {
	const raw = store.secret(secretId(spec));
	if (!raw) return {};
	try {
		return JSON.parse(Buffer.from(raw, "base64").toString()) as Kept;
	} catch {
		return {};
	}
}

function writeKept(spec: McpSpec, store: Store, kept: Kept): void {
	if (!store.setSecret) throw new McpError(`this store cannot keep ${spec.name}'s tokens`);
	store.setSecret(secretId(spec), Buffer.from(JSON.stringify(kept)).toString("base64"));
}

/**
 * The SDK's view of authorization, over the store. Registers dynamically
 * unless the person supplied a client id; keeps what it is given; and when
 * the server wants consent, remembers the URL for `authorize` to open.
 */
class StoreAuth implements OAuthClientProvider {
	private verifier = "";
	/** Where the server sent us for consent, when it did. */
	consentUrl: URL | undefined;
	private spec: McpSpec;
	private store: Store;
	private config: Record<string, unknown>;

	constructor(spec: McpSpec, store: Store, config: Record<string, unknown>) {
		this.spec = spec;
		this.store = store;
		this.config = config;
	}

	get redirectUrl(): string {
		return `http://127.0.0.1:${portOf(this.spec)}/callback`;
	}

	get clientMetadata(): OAuthClientMetadata {
		return {
			client_name: "bottega",
			redirect_uris: [this.redirectUrl],
			grant_types: ["authorization_code", "refresh_token"],
			response_types: ["code"],
			token_endpoint_auth_method: "none",
		};
	}

	clientInformation(): OAuthClientInformationMixed | undefined {
		const given = this.config.clientId;
		if (typeof given === "string" && given) {
			const secret = this.config.clientSecret;
			return { client_id: given, ...(typeof secret === "string" && secret ? { client_secret: secret } : {}) };
		}
		return readKept(this.spec, this.store).client;
	}

	saveClientInformation(client: OAuthClientInformationMixed): void {
		writeKept(this.spec, this.store, { ...readKept(this.spec, this.store), client });
	}

	tokens(): OAuthTokens | undefined {
		return readKept(this.spec, this.store).tokens;
	}

	saveTokens(tokens: OAuthTokens): void {
		writeKept(this.spec, this.store, { ...readKept(this.spec, this.store), tokens });
	}

	redirectToAuthorization(url: URL): void {
		this.consentUrl = url;
	}

	saveCodeVerifier(verifier: string): void {
		this.verifier = verifier;
	}

	codeVerifier(): string {
		return this.verifier;
	}
}

/** Forget a remote server's tokens; the client it registered as is kept, so signing in again is one consent. */
export async function signOut(spec: McpSpec, store: Store): Promise<void> {
	await disconnect(spec.name);
	const kept = readKept(spec, store);
	if (kept.tokens) writeKept(spec, store, { client: kept.client });
}

/**
 * Sign in to a remote server: open the consent page in the person's browser,
 * take the code the server sends back to this machine, and keep the tokens.
 * Always a fresh consent — signing in while signed in is how a person
 * switches accounts or widens what the agent may see. Returns one line
 * saying what was reached; `openUrl` opens the browser.
 */
export async function authorize(
	spec: McpSpec,
	store: Store,
	config: Record<string, unknown>,
	openUrl: (url: string) => void,
	timeoutMs = 300_000,
): Promise<string> {
	if (!isRemote(spec.mcp)) return `${spec.name} runs here and needs no sign-in`;
	await signOut(spec, store);
	const auth = new StoreAuth(spec, store, config);
	const url = new URL(spec.mcp.url);
	let transport = new StreamableHTTPClientTransport(url, { authProvider: auth });
	try {
		await open(spec, store, config, transport);
		throw new McpError(`${spec.name} let the connection in without a sign-in; nothing to do`);
	} catch (error) {
		if (!(error instanceof UnauthorizedError) || !auth.consentUrl) throw explain(spec, error);
	}
	const consent = auth.consentUrl;
	const port = portOf(spec);
	const code = await new Promise<string>((done, fail) => {
		const server = createServer((req, res) => {
			const got = new URL(req.url ?? "/", `http://127.0.0.1:${port}`);
			const value = got.searchParams.get("code");
			const denied = got.searchParams.get("error");
			res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
			res.end(
				value
					? `<p>${spec.name} is signed in — you can close this tab.</p>`
					: `<p>Not authorized: ${denied ?? "no code came back"}.</p>`,
			);
			server.close();
			clearTimeout(timer);
			if (value) done(value);
			else fail(new McpError(`${spec.name}: the server did not authorize (${denied ?? "no code"})`));
		});
		const timer = setTimeout(() => {
			server.close();
			fail(new McpError(`${spec.name}: nobody consented within ${Math.round(timeoutMs / 1000)}s`));
		}, timeoutMs);
		server.on("error", (error) => {
			clearTimeout(timer);
			fail(new McpError(`cannot listen on port ${port} for the browser to come back: ${error.message}`));
		});
		server.listen(port, "127.0.0.1", () => openUrl(consent.toString()));
	});
	await transport.finishAuth(code);
	transport = new StreamableHTTPClientTransport(url, { authProvider: auth });
	const connection = await open(spec, store, config, transport);
	const reached = `${spec.name}: signed in — ${connection.tools.length} tool(s)`;
	await connection.client.close();
	return reached;
}
