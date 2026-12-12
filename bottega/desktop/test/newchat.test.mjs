/** Starting a chat, which is the one path a person cannot get past.
 *
 * This existed and was not tested, and it broke: a helper lost an import, the
 * app still launched, every open chat still worked, and only `＋` was dead. The
 * wire-format test could not see it because a new workspace is made before any
 * of that runs.
 *
 *     node --test test/newchat.test.mjs
 */

import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { before, describe, test } from "node:test";
import { registerApps, Type } from "@bottega/core/app.ts";
import { COMPACT_SCREEN } from "@bottega/core/context.ts";
import { overheadTokens } from "@bottega/core/prompt.ts";
import { counted } from "@bottega/core/tokens.ts";
import { Workspace } from "@bottega/core/workspace.ts";
import { runtimeOf } from "@bottega/loop/runtime.ts";
import { createWorkspace as newWorkspace, newWorkspaceConfig } from "../../src/config.ts";
import { readSettings, settingsFile, updateSettings } from "../../src/settings.ts";
import { Agent } from "../main/agent.js";
import { catalog, createWorkspace, DEFAULT_CONTEXT, screenFor } from "../main/workspaces.js";

const dir = mkdtempSync(join(tmpdir(), "bottega-newchat-"));
// The store goes with it, so a test run leaves nothing in anybody's `~/.bottega`.
process.env.BOTTEGA_HOME = dir;
// Making a workspace picks a provider by looking for a key, and never uses it —
// nothing here talks to anything. Without this the test would only run on a
// machine that happens to be configured, which is the opposite of a test.
process.env.OPENROUTER_API_KEY ??= "not-a-real-key";

const overheadFor = (config) => overheadTokens(config.apps, config.instructions ?? undefined);

describe("＋", () => {
	/** @type {Awaited<ReturnType<typeof createWorkspace>>} */
	let plain;
	/** @type {Awaited<ReturnType<typeof createWorkspace>>} */
	let chosen;

	before(async () => {
		plain = await createWorkspace(dir);
		chosen = await createWorkspace(dir, { provider: "faux", model: "faux", apps: ["chat", "files"] });
	});

	test("with nothing chosen, the default context buys a screen", () => {
		assert.equal(
			plain.data.config.contextBudget,
			DEFAULT_CONTEXT,
			`default context is ${plain.data.config.contextBudget}`,
		);
		assert.ok(plain.data.viewport.budget > 0, "a fresh workspace has no screen budget");
		// A catalogued model needs nothing held back: what the reply costs is charged
		// against the model's own window, not against the screen. What is left is
		// the context in the model's own tokens, as its family was measured to count:
		// the room the record and the windows share, of which the windows get half,
		// and no more than a screen that is a compaction.
		const tokens = plain.data.tokens;
		assert.ok(tokens, "the new chat is not counting");
		assert.equal(tokens.model, `${plain.data.config.provider}/${plain.data.config.model}`);
		const room = plain.data.viewport.room ?? 0;
		assert.ok(plain.data.viewport.budget <= Math.min(room / 2, COMPACT_SCREEN), "the windows took the record's room");
		const request = counted(tokens.prior, overheadFor(plain.data.config), room - (tokens.chrome ?? 0));
		assert.ok(
			request <= DEFAULT_CONTEXT && request > DEFAULT_CONTEXT - 3,
			`a ${DEFAULT_CONTEXT / 1000}k default should buy a ${DEFAULT_CONTEXT}-token request, not ${request}`,
		);
		assert.ok(
			plain.windows.some((win) => win.app === "chat"),
			"a chat you cannot speak in",
		);
	});

	test("with the dialog filled in, the choices stick and the screen fits under them", () => {
		const config = chosen.data.config;
		assert.ok(
			config.provider === "faux" && config.model === "faux",
			`model came out as ${config.provider}/${config.model}`,
		);
		assert.deepEqual(config.apps, ["chat", "files"], `apps came out as ${config.apps}`);
		// The rest is not the dialog's to ask: the front end's working desk, reasoning on.
		assert.equal(config.contextBudget, DEFAULT_CONTEXT, `context came out as ${config.contextBudget}`);
		assert.equal(runtimeOf(config).thinking, "medium", `thinking came out as ${runtimeOf(config).thinking}`);
		assert.equal(
			chosen.data.viewport.budget,
			screenFor(config),
			"the screen budget is not what the configuration affords",
		);
		assert.ok(
			chosen.data.viewport.budget < DEFAULT_CONTEXT,
			"the screen swallowed the whole context, overhead and all",
		);
	});

	test("two new chats are two sessions in the same project, not one reused", () => {
		assert.notEqual(plain.name, chosen.name, "two new chats got the same session");
	});

	// An app that declared it needs something and has not been given it cannot
	// be in a new chat: the agent would find out it does not have the capability
	// by using it. Refused in core's words, so the sheet says the same thing
	// the settings page does.
	test("an app still missing what it needs is refused, and says what", async () => {
		registerApps({
			name: "needy",
			summary: "wants a token",
			defaults: { budget: 100, anchor: "bottom" },
			installable: true,
			config: Type.Object({ token: Type.String({ title: "Token", description: "The one.", secret: true }) }),
			verbs: [],
		});
		await assert.rejects(
			createWorkspace(dir, { provider: "faux", model: "faux", apps: ["chat", "needy"] }),
			/needy needs token — set it up first/,
		);
		process.env.BOTTEGA_KEY_NEEDY_TOKEN = "xoxb-given";
		const ws = await createWorkspace(dir, { provider: "faux", model: "faux", apps: ["chat", "needy"] });
		assert.ok(ws.data.config.apps.includes("needy"), "a configured app was not added");
		delete process.env.BOTTEGA_KEY_NEEDY_TOKEN;
	});

	test("an unlisted app is not offered, and is still there for a host that names it", async () => {
		registerApps({
			name: "nobody",
			summary: "for a run with nobody in it",
			defaults: { budget: 100, anchor: "bottom" },
			unlisted: true,
			verbs: [],
		});
		const offered = (await catalog()).apps.map((app) => app.id);
		assert.ok(offered.includes("files"), "a standard app is offered");
		assert.ok(!offered.includes("nobody"), "an unlisted app is not");
		const ws = await createWorkspace(dir, { provider: "faux", model: "faux", apps: ["chat", "nobody"] });
		assert.ok(ws.data.config.apps.includes("nobody"), "named, it is on");
	});

	// The page once asked how the harness should work inside — which context
	// procedure, how big a screen, how hard to think — and saved the answers.
	// The switches and the effort are bottega's to set now. The model is still a
	// person's, and so is the context, which a host such as Raft names in its
	// agent's settings; the page offers neither switch nor size.
	test("a settings file from before keeps its model and its context, and its switches and effort are not read, not offered and gone at the next save", async () => {
		writeFileSync(
			settingsFile(),
			JSON.stringify({
				defaults: {
					provider: "faux",
					model: "faux",
					context: 32_000,
					thinking: "high",
					features: ["incremental-context", "turn-procedure"],
				},
			}),
		);
		const shelf = await catalog();
		assert.deepEqual(
			shelf.suggested,
			{ provider: "faux", model: "faux" },
			"the model chosen in Settings is not offered",
		);
		assert.equal(shelf.features, undefined, "the page is offered switches");
		assert.equal(shelf.context, undefined, "the page is offered a context to pick");
		assert.equal(shelf.thinking, undefined, "the page is offered a reasoning effort to pick");
		const ws = await createWorkspace(dir);
		const config = ws.data.config;
		assert.ok(
			config.provider === "faux" && config.model === "faux",
			`model came out as ${config.provider}/${config.model}`,
		);
		assert.equal(config.features, undefined, "a new chat took a stored switch");
		assert.equal(config.contextBudget, 32_000, "a new chat did not take the stored context");
		assert.equal(runtimeOf(config).thinking, "medium", "a new chat took a stored reasoning effort");
		// What the page's own save does: the settings as read, with the change.
		updateSettings((settings) => {
			settings.defaults = { ...settings.defaults, apps: ["chat", "files"] };
		});
		assert.deepEqual(JSON.parse(readFileSync(settingsFile(), "utf8")).defaults, {
			provider: "faux",
			model: "faux",
			context: 32_000,
			apps: ["chat", "files"],
		});
		rmSync(settingsFile());
	});

	// A chat made when the sheet still asked, or by `bottega --context`, says
	// in its workspace.json what it was given. It keeps it: the screen is a
	// projection, so there is nothing to convert, and the sheet no longer sends
	// either, so changing the model or the apps leaves them as they were.
	test("a chat made with its own context and reasoning keeps them when opened and when its model or apps change", async () => {
		const own = /** @type {const} */ ({ contextBudget: DEFAULT_CONTEXT, thinking: "medium" });
		const choice = /** @type {const} */ ({
			provider: "faux",
			model: "faux",
			workdir: dir,
			contextBudget: 128_000,
			thinking: "high",
		});
		const made = await newWorkspace(Workspace.newSessionId(), newWorkspaceConfig(choice, readSettings(), own));
		const ws = await Agent.open({ workdir: dir, session: made.name, choice: undefined });
		assert.equal(ws.data.config.contextBudget, 128_000, "the chat lost its context on opening");
		assert.equal(runtimeOf(ws.data.config).thinking, "high", "the chat lost its reasoning on opening");
		const agent = new Agent(ws, () => {});
		assert.deepEqual(await agent.configure({ provider: "faux", model: "faux", apps: ["chat", "files"] }), { ok: true });
		assert.equal(ws.data.config.contextBudget, 128_000, "changing the model or the apps reset the context");
		assert.equal(runtimeOf(ws.data.config).thinking, "high", "changing the model or the apps reset the reasoning");
		assert.equal(ws.data.viewport.budget, screenFor(ws.data.config));
		await agent.leave();
	});
});
