/** Slack, as a request builder and a JSON reader.
 *
 * The transport is Slack's Web API, asked through core's `request` — `curl` on
 * a machine, `fetch` in a runtime without one — and that is a deliberate
 * choice rather than a stopgap. "The Slack CLI" is not one program — the
 * official `slack` is for building and deploying Slack *apps* and cannot read a
 * channel, and the community wrappers disagree with each other about argv, about
 * flags and about what they print. What none of them disagree about is the API
 * underneath: `conversations.list`, `conversations.history`, `chat.postMessage`
 * and `conversations.replies` have returned the same JSON for years, and every
 * wrapper is a thin coat of paint over exactly those four calls.
 *
 * So the *parsers* below are written against the thing that is stable, and the
 * four argv builders are the thing that is not. Pointing this adapter at a
 * wrapper you already have installed means editing those four functions and
 * nothing else — which is the same amount of work a from-scratch adapter for
 * that wrapper would have been, minus the parsers.
 *
 * Auth is the bot token the app declares in `config`: the runtime keeps it as a
 * secret and hands it to every call as `ctx.config.token`, alongside the API
 * base, so nothing here reads the environment or a file. It is never put in
 * `win.state` either, which would write it to `workspace.json` and then show it
 * on screen in the next `read` of it.
 *
 * Messages go out as whatever app the token belongs to, and there is no way to
 * say otherwise. `chat.postMessage` will take a `username` and an `icon_url` and
 * this adapter used to pass them, which bought a name on the message and nothing
 * behind it: click the name and Slack shows the *app*, because there is one app
 * and it has one profile. A second identity that is only a label is a worse
 * version of a second app, and a second app is a thing Slack will give you. So
 * the identity is the app's, one app per agent, and `chat:write.customize` is a
 * scope this no longer asks for.
 */

import { type Backend, BackendError, type Channel, type Message } from "@bottega/channels/backend.ts";
import { type HttpRequest, request, type Static, Type } from "@bottega/core/app.ts";

const DEFAULT_API = "https://slack.com/api";

/**
 * What Slack needs from the person, as the runtime asks for it.
 *
 * The base is a setting rather than a constant so the whole stack — the argv,
 * the spawn, `curl` itself, the query string surviving a shell-less exec — can
 * be run against a stand-in that speaks Slack's JSON. Stubbing `run()` tests the
 * adapter's *intent*; only this tests whether `curl` accepts what the adapter
 * actually builds, and that is where the bugs in a thing like this live. It
 * doubles as the knob for a proxy.
 */
const config = Type.Object({
	token: Type.String({
		title: "Bot token",
		secret: true,
		description:
			"xoxb-…, from the app's OAuth page; needs channels:read, channels:history, chat:write, users:read; pins:read to see pinned messages.",
	}),
	baseUrl: Type.Optional(
		Type.String({
			advanced: true,
			title: "API base",
			default: DEFAULT_API,
			description: "Where the Web API is; a proxy or a stand-in in tests.",
		}),
	),
});

export type SlackConfig = Static<typeof config>;

/** Where the calls go. `verify` sees a candidate the runtime has not filled in, so the default is applied here too. */
function api(settings: SlackConfig): string {
	return settings.baseUrl || DEFAULT_API;
}

/** Where a person puts the token, said the same way everywhere it is missing or refused. */
const WHERE = "the bot token in Settings › Apps › Slack";

/**
 * One call. The token rides as a secret header, which on a machine goes down
 * curl's stdin and never onto the command line: anything in argv is readable
 * by every process of the same user for as long as curl runs, and a bearer
 * token is the whole permission model.
 */
type Call = HttpRequest;

const call = request;

function authorization(settings: SlackConfig): Record<string, string> {
	// Nothing is sent for a token that is not there: the request would carry
	// `Bearer ` and Slack would answer `not_authed`, which says less than this.
	if (!settings.token) throw new BackendError(`slack: no token — set ${WHERE}`);
	return { Authorization: `Bearer ${settings.token}` };
}

function get(settings: SlackConfig, method: string, params: Record<string, string>): Call {
	const query = new URLSearchParams(params).toString();
	const url = query ? `${api(settings)}/${method}?${query}` : `${api(settings)}/${method}`;
	return { url, secrets: authorization(settings) };
}

function send(settings: SlackConfig, method: string, body: Record<string, unknown>): Call {
	return {
		url: `${api(settings)}/${method}`,
		method: "POST",
		headers: { "Content-Type": "application/json; charset=utf-8" },
		secrets: authorization(settings),
		body: JSON.stringify(body),
	};
}

/**
 * Slack answers `200 OK` with `{"ok": false}` and says why in a field, so the
 * exit code is not the news — `curl` succeeded, the call did not.
 */
function body(stdout: string, what: string, base: string): Record<string, any> {
	// Nothing at all is a transport failure, and saying "not JSON" about it sends
	// whoever reads it to look at a parser when the problem is a socket. `curl`
	// does not make this obvious: it exits 0 on an HTTP 500 and — behind some
	// proxies — on a refused connection too, so a non-zero exit cannot be relied
	// on to have caught this first.
	if (!stdout.trim()) throw new BackendError(`slack ${what}: no answer from ${base} — is it reachable?`);
	let json: Record<string, any>;
	try {
		json = JSON.parse(stdout);
	} catch {
		// An HTML error page: a proxy, a login wall, or an HTTP error curl passed
		// through. The first line of it is usually the whole diagnosis.
		throw new BackendError(`slack ${what}: not JSON — ${stdout.trim().slice(0, 120)}`);
	}
	if (json.ok === false) throw new BackendError(`slack ${what}: ${explain(String(json.error ?? "refused"), json)}`);
	return json;
}

/**
 * Slack's error code, turned into something that says what to do about it.
 *
 * The code alone is a fact about Slack's implementation; the agent needs a fact
 * about *its* situation. `not_in_channel` in particular is not a failure at all
 * — it is the permission model working, and the answer is one line in Slack —
 * but an agent shown two words of snake_case has no way to know that and will
 * either give up or retry the identical call.
 */
function explain(code: string, json: Record<string, any>): string {
	switch (code) {
		case "not_in_channel":
			// The permission model working, not a failure — and for a public channel
			// the holder of this token can lift it itself.
			return 'not_in_channel — join it first (`app(slack, "join #name")`); a private channel has to invite you instead';
		case "channel_not_found":
			return "channel_not_found — no such channel, or this token is not allowed to see it";
		case "missing_scope":
			return (
				`missing_scope — this token needs ${json.needed ?? "a scope it does not have"}` +
				`${json.provided ? ` (it has: ${json.provided})` : ""}; add it under OAuth & Permissions and reinstall`
			);
		case "invalid_auth":
		case "token_revoked":
		case "account_inactive":
			return `${code} — the token is not usable; check ${WHERE}`;
		case "ratelimited":
			return "ratelimited — Slack is asking for fewer calls; wait before refreshing again";
		default:
			return code;
	}
}

/**
 * Slack's own markup, undone as far as it can be undone here.
 *
 * `<url|label>` becomes the label, `<url>` the url, and the three escapes come
 * back. Mentions are left as `<@U123>` on purpose: the app holds the user map,
 * so it is the app that can turn one into a name.
 */
function unmark(text: string): string {
	return text
		.replace(/<(https?:\/\/[^>|]+)\|([^>]+)>/g, "$2")
		.replace(/<(https?:\/\/[^>|]+)>/g, "$1")
		.replace(/&lt;/g, "<")
		.replace(/&gt;/g, ">")
		.replace(/&amp;/g, "&");
}

/** Slack lists channels this token may not read, and says which in the same answer. */
function readChannels(stdout: string, base: string): Channel[] {
	const json = body(stdout, "conversations.list", base);
	const channels: Channel[] = [];
	for (const raw of json.channels ?? []) {
		channels.push({
			id: String(raw.id),
			name: String(raw.name ?? raw.id),
			...(raw.topic?.value ? { topic: unmark(String(raw.topic.value)) } : {}),
			member: raw.is_member === true,
		});
	}
	return channels.sort((a, b) => a.name.localeCompare(b.name));
}

function readMessages(stdout: string, what: string, base: string): Message[] {
	return toMessages(body(stdout, what, base).messages ?? []);
}

/** Slack's message objects as `Message`s, oldest first: what `history`, `replies` and `pins.list` all carry. */
function toMessages(raws: any[]): Message[] {
	const messages: Message[] = [];
	for (const raw of raws) {
		// Joins, leaves, pins and channel renames are `message` too, with a
		// `subtype`. They are noise in a window that costs tokens.
		if (raw.subtype && raw.subtype !== "bot_message" && raw.subtype !== "thread_broadcast") continue;
		const ts = String(raw.ts);
		messages.push({
			ts,
			// `username` first, and not as a fallback. A message sent under a
			// costume carries the costume and *no* `user` field, so either order
			// happens to work today — but the window's promise is to show what a
			// person in that channel sees, and what they see is the name on the
			// message. Reading the identity behind it would make the projection
			// quietly disagree with Slack the day Slack sends both.
			who: String(raw.username ?? raw.user ?? raw.bot_id ?? "?"),
			text: unmark(String(raw.text ?? "")),
			at: Number(ts.split(".")[0]) || undefined,
			...(raw.reply_count ? { replies: Number(raw.reply_count) } : {}),
			...(raw.thread_ts && raw.thread_ts !== ts ? { thread: String(raw.thread_ts) } : {}),
		});
	}
	// `history` comes back newest first and `replies` oldest first. Sorting on
	// the id rather than trusting either means one renderer for both, and one
	// less thing to be wrong about when a third call is added.
	return messages.sort((a, b) => Number(a.ts) - Number(b.ts));
}

export const slackBackend: Backend<typeof config> = {
	name: "slack",
	label: "Slack",
	installable: true,
	about: "The channels and threads of a Slack workspace, as an account of its own.",
	description: "the team's chat: public and private channels, and the threads under them",
	config,

	/**
	 * Whom the token belongs to, in Slack's words: `auth.test` answers with the
	 * workspace and the app's user, or refuses with the same error words every
	 * other call would — so a token that fails here is caught at the settings
	 * page and not in the middle of a run.
	 */
	async verify(settings) {
		const json = body(await call(get(settings, "auth.test", {})), "auth.test", api(settings));
		return `team ${json.team ?? "?"} as ${json.user ?? "?"}`;
	},

	async channels({ config: settings }) {
		return readChannels(
			await call(
				get(settings, "conversations.list", {
					limit: "200",
					exclude_archived: "true",
					types: "public_channel,private_channel",
				}),
			),
			api(settings),
		);
	},

	async history({ config: settings }, channel, limit) {
		return readMessages(
			await call(get(settings, "conversations.history", { channel, limit: String(limit) })),
			"conversations.history",
			api(settings),
		);
	},

	async replies({ config: settings }, channel, root, limit) {
		return readMessages(
			await call(get(settings, "conversations.replies", { channel, ts: root, limit: String(limit) })),
			"conversations.replies",
			api(settings),
		);
	},

	async post({ config: settings }, channel, text, thread) {
		// Read, not discarded: Slack answers a refusal with `{"ok": false}` and a
		// 200 beside it, so `body` throwing is the only thing between a message
		// that never left and an agent that believes it has spoken.
		body(
			await call(send(settings, "chat.postMessage", { channel, text, ...(thread ? { thread_ts: thread } : {}) })),
			"chat.postMessage",
			api(settings),
		);
	},

	async join({ config: settings }, channel) {
		body(await call(send(settings, "conversations.join", { channel })), "conversations.join", api(settings));
	},

	/** The channel's pinned messages (`pins:read`); pinned files and the rest are not messages. */
	async pins({ config: settings }, channel) {
		const json = body(await call(get(settings, "pins.list", { channel })), "pins.list", api(settings));
		return toMessages(
			(json.items ?? [])
				.filter((item: any) => item.type === "message" && item.message)
				.map((item: any) => item.message),
		);
	},

	async users({ config: settings }) {
		const json = body(await call(get(settings, "users.list", { limit: "500" })), "users.list", api(settings));
		const names: Record<string, string> = {};
		for (const raw of json.members ?? []) {
			const name = raw.profile?.display_name || raw.profile?.real_name || raw.real_name || raw.name;
			if (raw.id && name) names[String(raw.id)] = String(name);
		}
		return names;
	},
};
