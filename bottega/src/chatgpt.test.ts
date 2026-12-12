/** A ChatGPT plan, from Codex's file to a request on the wire.
 *
 * No token here is real. Each is three base64url parts with made-up claims,
 * which is all a client reads — the signature is the server's to check, and the
 * server is a stand-in on a loopback port. OpenAI's token endpoint is answered
 * by a stub in `fetch`, so a refresh never leaves the process.
 *
 *     node --test src/chatgpt.test.ts
 */

import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, beforeEach, describe, test } from "node:test";
import { zstdDecompressSync } from "node:zlib";
import { installStandardApps } from "@bottega/apps/index.ts";
import { bootstrapWorkspace } from "@bottega/core/actions.ts";
import { Workspace, type WorkspaceConfig } from "@bottega/core/workspace.ts";
import { bottegaStore } from "@bottega/host/store.ts";
import type { Runtime } from "@bottega/loop/runtime.ts";
import { CHATGPT_MODEL, CHATGPT_PROVIDER, chatgptLogin, codexAuthFile, hasChatGPTLogin } from "./chatgpt.ts";
import { step } from "./loop.ts";
import { allModels } from "./models.ts";

installStandardApps();

const roots: string[] = [];
const temp = (prefix: string): string => {
	const root = mkdtempSync(join(tmpdir(), prefix));
	roots.push(root);
	return root;
};
process.env.BOTTEGA_HOME = temp("bottega-chatgpt-home-");
process.env.CODEX_HOME = temp("bottega-chatgpt-codex-");

after(() => {
	for (const root of roots) {
		chmodSync(root, 0o700);
		rmSync(root, { recursive: true, force: true });
	}
});

const ACCOUNT = "00000000-0000-4000-8000-000000000000";

const part = (value: object): string => Buffer.from(JSON.stringify(value)).toString("base64url");

/** A token-shaped string with the claims Codex's tokens carry, and a signature nobody checks. */
function token(seconds: number, tag: string): string {
	const exp = Math.floor(Date.now() / 1000) + seconds;
	return [
		part({ alg: "none" }),
		part({ exp, tag, "https://api.openai.com/auth": { chatgpt_account_id: ACCOUNT, chatgpt_plan_type: "pro" } }),
		"not-a-signature",
	].join(".");
}

/** `auth.json` as Codex writes it after "Sign in with ChatGPT". */
function signIn(seconds = 10 * 24 * 3600): string {
	const access = token(seconds, "first");
	writeFileSync(
		codexAuthFile(),
		`${JSON.stringify(
			{
				auth_mode: "chatgpt",
				OPENAI_API_KEY: null,
				tokens: { id_token: "the-id-token", access_token: access, refresh_token: "rt-first", account_id: ACCOUNT },
				last_refresh: "2026-10-01T00:00:00Z",
			},
			null,
			2,
		)}\n`,
		{ mode: 0o600 },
	);
	return access;
}

/** OpenAI's token endpoint, answered here: every refresh it saw, and what it gave back. */
function stubTokenEndpoint(): { seen: URLSearchParams[]; restore: () => void } {
	const real = globalThis.fetch;
	const seen: URLSearchParams[] = [];
	globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
		const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
		if (url !== "https://auth.openai.com/oauth/token") return real(input, init);
		seen.push(new URLSearchParams(String(init?.body)));
		// Slow enough that a second caller arrives while the first is still waiting.
		await new Promise((done) => setTimeout(done, 100));
		return Response.json({
			access_token: token(10 * 24 * 3600, `refreshed-${seen.length}`),
			refresh_token: `rt-refreshed-${seen.length}`,
			id_token: "a-new-id-token",
			expires_in: 10 * 24 * 3600,
		});
	}) as typeof fetch;
	return { seen, restore: () => (globalThis.fetch = real) };
}

beforeEach(() => {
	rmSync(codexAuthFile(), { force: true });
});

describe("the ChatGPT login Codex holds", () => {
	test("no file, or Codex signed in with an API key, is no ChatGPT provider", async () => {
		assert.equal(hasChatGPTLogin(), false);
		assert.equal(await allModels().checkAuth(CHATGPT_PROVIDER), undefined);
		// A pasted key is `openai`'s, with no tokens for this provider to send.
		writeFileSync(codexAuthFile(), JSON.stringify({ auth_mode: "apikey", OPENAI_API_KEY: "sk-test", tokens: null }));
		assert.equal(hasChatGPTLogin(), false);
		assert.equal(await allModels().checkAuth(CHATGPT_PROVIDER), undefined);
	});

	test("a sign-in is a provider called ChatGPT, with its models and no key", async () => {
		const access = signIn();
		const login = chatgptLogin();
		assert.equal(login?.access, access);
		assert.equal(login?.accountId, ACCOUNT);
		assert.ok((login?.expires ?? 0) > Date.now() + 9 * 24 * 3600 * 1000, "the expiry is the token's own");

		const models = allModels();
		assert.deepEqual(await models.checkAuth(CHATGPT_PROVIDER), { source: "OAuth", type: "oauth" });
		assert.equal(models.getProvider(CHATGPT_PROVIDER)?.name, "ChatGPT");
		assert.ok(models.getModel(CHATGPT_PROVIDER, CHATGPT_MODEL), `${CHATGPT_MODEL} is on the plan`);
		// Nothing else reads it: the store answers every other provider as pi does.
		assert.equal((await models.checkAuth("openai"))?.type === "oauth", false);
	});

	test("bottega never signs Codex out", async () => {
		signIn();
		await assert.rejects(() => allModels().logout(CHATGPT_PROVIDER), /codex logout/);
		assert.equal(hasChatGPTLogin(), true);
	});
});

describe("a step on the plan", () => {
	test("goes to the Codex backend as a stream, with the login's token and account", async () => {
		const access = signIn();
		const requests: { url: string; headers: IncomingMessage["headers"]; body: Record<string, unknown> }[] = [];
		let upgrades = 0;
		const server = createServer((request, response) => {
			const chunks: Buffer[] = [];
			request.on("data", (chunk: Buffer) => chunks.push(chunk));
			request.on("end", () => {
				const raw = Buffer.concat(chunks);
				const text = request.headers["content-encoding"] === "zstd" ? zstdDecompressSync(raw) : raw;
				requests.push({ url: request.url ?? "", headers: request.headers, body: JSON.parse(text.toString("utf8")) });
				response.writeHead(200, { "content-type": "text/event-stream" });
				const item = { type: "message", id: "msg_1", role: "assistant", content: [] as unknown[] };
				const events = [
					{ type: "response.created", response: { id: "resp_1" } },
					{ type: "response.output_item.added", output_index: 0, item },
					{ type: "response.output_text.delta", output_index: 0, delta: "On it." },
					{
						type: "response.output_item.done",
						output_index: 0,
						item: { ...item, content: [{ type: "output_text", text: "On it." }] },
					},
					{
						type: "response.completed",
						response: {
							id: "resp_1",
							status: "completed",
							usage: {
								input_tokens: 1200,
								output_tokens: 3,
								total_tokens: 1203,
								input_tokens_details: { cached_tokens: 0 },
							},
						},
					},
				];
				for (const event of events) response.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
				response.end();
			});
		});
		server.on("upgrade", (_request, socket) => {
			upgrades += 1;
			socket.destroy();
		});
		await new Promise<void>((ready) => server.listen(0, "127.0.0.1", ready));
		const port = (server.address() as { port: number }).port;

		const workdir = temp("bottega-chatgpt-work-");
		const config: WorkspaceConfig = {
			provider: CHATGPT_PROVIDER,
			model: CHATGPT_MODEL,
			workdir,
			apps: ["chat", "files"],
			order: "stable",
			runtime: { baseUrl: `http://127.0.0.1:${port}`, thinking: null, retries: 0 } satisfies Runtime,
		};
		const ws = await bootstrapWorkspace(Workspace.newSessionId(), config, {
			store: bottegaStore(),
			budget: 8000,
			cwd: workdir,
		});
		try {
			const report = await step(ws);
			assert.equal(report.text, "On it.");
		} finally {
			server.close();
		}

		assert.equal(upgrades, 0, "no socket is tried: the stream is what answers through this machine's proxy");
		assert.equal(requests.length, 1);
		const [sent] = requests;
		assert.equal(sent?.url, "/codex/responses");
		assert.equal(sent?.headers.authorization, `Bearer ${access}`);
		assert.equal(sent?.headers["chatgpt-account-id"], ACCOUNT);
		assert.equal(sent?.headers.accept, "text/event-stream");
		assert.equal(sent?.body.model, CHATGPT_MODEL);
		// The plan's backend keeps nothing, and refuses a request that asks it to.
		assert.equal(sent?.body.store, false);
		assert.equal(sent?.body.stream, true);
		assert.match(String(sent?.body.instructions), /\S/, "the system prompt goes as instructions");
		// pi declares them as Codex does, as the input's first item rather than a field of the request.
		const declared = ((sent?.body.input ?? []) as { type?: string; tools?: { name?: string }[] }[])[0];
		assert.equal(declared?.type, "additional_tools");
		assert.ok(
			declared?.tools?.some((tool) => tool.name === "close"),
			"the screen's verbs go as tools",
		);
	});
});

describe("a login near its end", () => {
	test("is refreshed once, however many ask, and Codex's file gets the new pair", async () => {
		signIn(60); // inside pi's five-minute margin
		const endpoint = stubTokenEndpoint();
		try {
			const [first, second] = await Promise.all([
				allModels().getAuth(CHATGPT_PROVIDER),
				allModels().getAuth(CHATGPT_PROVIDER),
			]);
			assert.equal(endpoint.seen.length, 1, "a second refresh would spend a refresh token already spent");
			assert.equal(endpoint.seen[0]?.get("grant_type"), "refresh_token");
			assert.equal(endpoint.seen[0]?.get("refresh_token"), "rt-first");
			// Codex's own client: the same sign-in, so the same client refreshes it.
			assert.equal(endpoint.seen[0]?.get("client_id"), "app_EMoamEEZ73f0CkXaXp7hrann");
			assert.equal(first?.auth.apiKey, second?.auth.apiKey);
		} finally {
			endpoint.restore();
		}

		const written = JSON.parse(readFileSync(codexAuthFile(), "utf8"));
		assert.equal(written.tokens.refresh_token, "rt-refreshed-1");
		assert.equal(chatgptLogin()?.access, written.tokens.access_token);
		assert.match(written.tokens.access_token, /\./);
		// Everything Codex keeps that a refresh does not change is as it was.
		assert.equal(written.auth_mode, "chatgpt");
		assert.equal(written.OPENAI_API_KEY, null);
		assert.equal(written.tokens.id_token, "the-id-token");
		assert.equal(written.tokens.account_id, ACCOUNT);
		assert.ok(Date.parse(written.last_refresh) > Date.now() - 60_000);
		assert.equal(statSync(codexAuthFile()).mode & 0o777, 0o600);
	});

	test("is not refreshed where Codex's file cannot be written, and the file is left alone", async (t) => {
		if (process.getuid?.() === 0) return t.skip("root writes through any mode");
		signIn(60);
		const before = readFileSync(codexAuthFile(), "utf8");
		const home = process.env.CODEX_HOME as string;
		chmodSync(codexAuthFile(), 0o400);
		chmodSync(home, 0o500);
		const endpoint = stubTokenEndpoint();
		try {
			await assert.rejects(() => allModels().getAuth(CHATGPT_PROVIDER));
			assert.equal(endpoint.seen.length, 0, "a refresh started here would sign Codex out");
		} finally {
			endpoint.restore();
			chmodSync(home, 0o700);
			chmodSync(codexAuthFile(), 0o600);
		}
		assert.equal(readFileSync(codexAuthFile(), "utf8"), before);
	});
});
