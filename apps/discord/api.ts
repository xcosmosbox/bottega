/** Discord, as a request builder and a JSON reader.
 *
 * The channels app over Discord's REST API through core's `request`, the way
 * the Slack adapter is over Slack's: the same four questions — which channels, what was
 * said, say this, who is who — answered in Discord's shapes. A Discord bot
 * sees the channels of the servers it was invited to, so the one thing to
 * name is the server; the token says who the bot is.
 *
 * What differs from Slack, and is written here rather than in the app: a
 * channel is a text channel inside a guild; a "thread" is a reply, made by
 * referencing the message replied to; and nobody can join a channel by
 * themselves, so `join` is not offered.
 */

import { type Backend, BackendError, type Channel, type Message } from "@bottega/channels/backend.ts";
import { type HttpRequest, request, type Static, Type } from "@bottega/core/app.ts";

const DEFAULT_API = "https://discord.com/api/v10";

const config = Type.Object({
	token: Type.String({
		title: "Bot token",
		secret: true,
		description: "From the application's Bot page; the bot needs the Message Content intent and read/send permissions.",
	}),
	guild: Type.String({
		title: "Server id",
		description: "The server (guild) whose channels the agent sees; Developer Mode → Copy Server ID.",
	}),
	baseUrl: Type.Optional(
		Type.String({
			advanced: true,
			title: "API base",
			default: DEFAULT_API,
			description: "Where the API is; a proxy or a stand-in in tests.",
		}),
	),
});

export type DiscordConfig = Static<typeof config>;

const WHERE = "the bot token in Settings › Apps › Discord";

type Call = HttpRequest;

function api(settings: DiscordConfig): string {
	return settings.baseUrl || DEFAULT_API;
}

/** The token is a secret header: on a machine it goes down curl's stdin, never onto the command line. */
function authorization(settings: DiscordConfig): Record<string, string> {
	if (!settings.token) throw new BackendError(`discord: no token — set ${WHERE}`);
	return { Authorization: `Bot ${settings.token}` };
}

function get(settings: DiscordConfig, path: string, params: Record<string, string> = {}): Call {
	const query = new URLSearchParams(params).toString();
	return { url: `${api(settings)}${path}${query ? `?${query}` : ""}`, secrets: authorization(settings) };
}

function send(settings: DiscordConfig, path: string, body: Record<string, unknown>): Call {
	return {
		url: `${api(settings)}${path}`,
		method: "POST",
		headers: { "Content-Type": "application/json" },
		secrets: authorization(settings),
		body: JSON.stringify(body),
	};
}

/** Discord answers a refusal with a JSON body carrying `message` and `code`; read it rather than trust the exit. */
async function json<T>(call: Call): Promise<T> {
	const raw = await request(call);
	let parsed: unknown;
	try {
		parsed = JSON.parse(raw);
	} catch {
		throw new BackendError(`discord answered something that is not JSON: ${raw.slice(0, 200)}`);
	}
	const error = parsed as { message?: string; code?: number };
	if (!Array.isArray(parsed) && typeof error.code === "number" && error.message) {
		throw new BackendError(`discord: ${error.message}${error.code === 0 ? ` — check ${WHERE}` : ""}`);
	}
	return parsed as T;
}

interface RawChannel {
	id: string;
	name: string;
	type: number;
	topic?: string | null;
	position?: number;
}

interface RawMessage {
	id: string;
	content: string;
	timestamp: string;
	author: { id: string; username: string; global_name?: string | null; bot?: boolean };
	message_reference?: { message_id?: string };
}

const TEXT_CHANNEL = 0;

function message(raw: RawMessage): Message {
	return {
		ts: raw.id,
		who: raw.author.global_name || raw.author.username,
		text: raw.content,
		at: Math.floor(Date.parse(raw.timestamp) / 1000),
		...(raw.message_reference?.message_id ? { thread: raw.message_reference.message_id } : {}),
	};
}

export const discordBackend: Backend<typeof config> = {
	name: "discord",
	label: "Discord",
	about: "A Discord server's channels, read and written as the bot.",
	description:
		"the server's text channels, grouped as the server groups them. One window lists them, one per channel you open, each a live view rather than a copy of what you last fetched",
	installable: true,
	config,

	async verify(settings) {
		const me = await json<{ username: string }>(get(settings, "/users/@me"));
		const guild = await json<{ name: string }>(get(settings, `/guilds/${settings.guild}`));
		return `bot ${me.username} in ${guild.name}`;
	},

	async channels(ctx) {
		const raw = await json<RawChannel[]>(get(ctx.config, `/guilds/${ctx.config.guild}/channels`));
		return raw
			.filter((channel) => channel.type === TEXT_CHANNEL)
			.sort((a, b) => (a.position ?? 0) - (b.position ?? 0))
			.map(
				(channel): Channel => ({
					id: channel.id,
					name: channel.name,
					...(channel.topic ? { topic: channel.topic } : {}),
					member: true,
				}),
			);
	},

	async history(ctx, channel, limit) {
		const raw = await json<RawMessage[]>(
			get(ctx.config, `/channels/${channel}/messages`, { limit: String(Math.min(limit, 100)) }),
		);
		// Discord hands the newest first; a window reads oldest first.
		return raw.map(message).reverse();
	},

	async post(ctx, channel, text, thread) {
		const body: Record<string, unknown> = { content: text };
		if (thread) body.message_reference = { message_id: thread };
		await json<RawMessage>(send(ctx.config, `/channels/${channel}/messages`, body));
	},
};
