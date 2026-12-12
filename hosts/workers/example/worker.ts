/** The smallest Worker that holds a bottega session.
 *
 * One Durable Object per person, named by `?who=`, with the conversation and
 * the agent's notes. `POST /say` puts the body into the conversation and runs
 * the agent until it yields; `GET /` shows where the session stands. With
 * `PROVIDER=faux` (the default in `wrangler.jsonc`) the model is a stand-in
 * that answers every message by repeating it, so the example runs with no key.
 */

import { chat } from "@bottega/app-chat/index.ts";
import { notes_app } from "@bottega/app-notes/index.ts";
import { type AppDef, registerApps } from "@bottega/core/app.ts";
import { fauxAssistantMessage, fauxProvider, fauxText, fauxToolCall, type Models } from "@earendil-works/pi-ai";
import { builtinModels } from "@earendil-works/pi-ai/providers/all";
import type { Storage } from "../disk.ts";
import { Host } from "../host.ts";

const apps: AppDef[] = [chat, notes_app];
registerApps(...apps);

interface Env {
	AGENT: {
		idFromName(name: string): unknown;
		get(id: unknown): { fetch(request: Request): Promise<Response> };
	};
	PROVIDER: string;
	MODEL: string;
	OPENROUTER_API_KEY?: string;
}

/** What the example asks of the object's state, which is a `DurableObjectState`. */
interface State {
	storage: Storage;
	blockConcurrencyWhile<T>(callback: () => Promise<T>): Promise<T>;
}

export class Agent {
	private host: Host | undefined;
	private readonly env: Env;

	constructor(state: State, env: Env) {
		this.env = env;
		// Nothing reaches the object before its session is open.
		void state.blockConcurrencyWhile(async () => {
			this.host = await Host.open({
				storage: state.storage,
				config: { provider: env.PROVIDER, model: env.MODEL, apps: ["chat", "notes"] },
				budget: 16_000,
			});
		});
	}

	async fetch(request: Request): Promise<Response> {
		const host = this.host;
		if (!host) return new Response("the session did not open", { status: 500 });
		if (request.method === "POST" && new URL(request.url).pathname === "/say") {
			host.say(await request.text());
			const models = this.env.PROVIDER === "faux" ? repeater(host) : undefined;
			const run = await host.run({
				...(models ? { models } : {}),
				...(this.env.OPENROUTER_API_KEY ? { apiKey: this.env.OPENROUTER_API_KEY } : {}),
			});
			return Response.json({ run, conversation: host.conversation() });
		}
		return Response.json({ step: host.ws.data.step, conversation: host.conversation() });
	}
}

/** A stand-in model: repeats the person's last message once, notes it, and yields. */
function repeater(host: Host): Models {
	const answer = () => {
		const last = host.conversation().at(-1);
		if (last?.who !== "user") return fauxAssistantMessage([fauxText("(nothing to answer)")], { stopReason: "stop" });
		return fauxAssistantMessage(
			[
				fauxToolCall("notes_add", { text: `heard: ${last.text}` }),
				fauxToolCall("chat_post", { text: `heard: ${last.text}` }),
			],
			{ stopReason: "toolUse" },
		);
	};
	const models = builtinModels();
	const faux = fauxProvider({ provider: "faux", models: [{ id: "faux" }] });
	faux.setResponses(Array.from({ length: 8 }, () => answer));
	models.setProvider(faux.provider);
	return models;
}

export default {
	fetch(request: Request, env: Env): Promise<Response> {
		const who = new URL(request.url).searchParams.get("who") ?? "me";
		return env.AGENT.get(env.AGENT.idFromName(who)).fetch(request);
	},
};
