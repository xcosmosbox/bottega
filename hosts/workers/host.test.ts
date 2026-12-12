/** The host against a scripted model and an in-memory database.
 *
 * A Durable Object is evicted between any two requests, and the next one
 * starts with nothing but its storage. So every test that matters ends by
 * opening the session again over the same storage, and asserting on what the
 * agent would see there: the conversation, its notes, the step it was on.
 */

import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { chat } from "@bottega/app-chat/index.ts";
import { notes_app } from "@bottega/app-notes/index.ts";
import { type AppDef, registerApps } from "@bottega/core/app.ts";
import { setRetryDelays } from "@bottega/loop/loop.ts";
import {
	type AssistantMessage,
	fauxAssistantMessage,
	fauxProvider,
	fauxText,
	fauxToolCall,
	type Models,
} from "@earendil-works/pi-ai";
import { builtinModels } from "@earendil-works/pi-ai/providers/all";
import { Host, type HostOptions } from "./host.ts";
import { memoryStorage } from "./testing.ts";

// Typed as the set is in `@bottega/apps`, which the registry takes.
const apps: AppDef[] = [chat, notes_app];
registerApps(...apps);

// A step the provider failed is asked again after a wait; not here.
before(() => setRetryDelays([0, 0, 0, 0]));
after(() => setRetryDelays(null));

type Turn = AssistantMessage | (() => AssistantMessage);

/** A model that answers with these turns, in order; a function is asked when its turn comes. */
function scripted(...turns: Turn[]): Models {
	const models = builtinModels();
	const faux = fauxProvider({ provider: "faux", models: [{ id: "faux" }] });
	faux.setResponses(turns);
	models.setProvider(faux.provider);
	return models;
}

/** One object's options: its storage, which is all that outlives it. */
function options(storage: ReturnType<typeof memoryStorage>, runtime?: Record<string, unknown>): HostOptions {
	return { storage, config: { provider: "faux", model: "faux", apps: ["chat", "notes"], ...(runtime && { runtime }) } };
}

const posts = (text: string, note?: string) =>
	fauxAssistantMessage(
		[...(note ? [fauxToolCall("notes_add", { text: note })] : []), fauxToolCall("chat_post", { text })],
		{ stopReason: "toolUse" },
	);
const yields = () => fauxAssistantMessage([fauxText("(nothing more to do)")], { stopReason: "stop" });

test("a run answers the person, and the session outlives the object", async () => {
	const storage = memoryStorage();
	const host = await Host.open(options(storage));
	host.say("记一下：我读完了《小径分岔的花园》");
	const result = await host.run({ models: scripted(posts("记下了。", "读完了小径分岔的花园"), yields()) });
	assert.deepEqual(result, { steps: 2, outcome: "done" });

	const woken = await Host.open(options(storage));
	assert.deepEqual(
		woken.conversation().map((turn) => [turn.who, turn.text]),
		[
			["user", "记一下：我读完了《小径分岔的花园》"],
			["agent", "记下了。"],
		],
	);
	assert.equal(woken.ws.data.step, 2);
	const notes = woken.ws.windows.find((win) => win.app === "notes");
	assert.match(JSON.stringify(notes?.state), /读完了小径分岔的花园/);
	assert.equal(woken.frames().length, 2, "both steps' frames");
});

test("what the person says is kept before any step is taken", async () => {
	const storage = memoryStorage();
	(await Host.open(options(storage))).say("还在吗？");
	const woken = await Host.open(options(storage));
	assert.deepEqual(
		woken.conversation().map((turn) => turn.text),
		["还在吗？"],
	);
});

test("a run that fails ends with the failure named, and the session still opens", async () => {
	const storage = memoryStorage();
	// No retries inside a call, so each of the loop's tries is one answer.
	const host = await Host.open(options(storage, { retries: 0 }));
	host.say("hi");
	const failing = () => fauxAssistantMessage([], { stopReason: "error", errorMessage: "faux: the provider is down" });
	const result = await host.run({ models: scripted(failing, failing, failing, failing, failing) });
	assert.equal(result.outcome, "inference_error: inference error: faux: the provider is down");
	assert.equal(result.steps, 0);
	const woken = await Host.open(options(storage));
	assert.equal(woken.ws.data.step, 0);
	assert.deepEqual(
		woken.conversation().map((turn) => turn.text),
		["hi"],
	);
});

test("a second run while one is going does not step the same workspace twice", async () => {
	const storage = memoryStorage();
	const host = await Host.open(options(storage));
	host.say("hi");
	const first = host.run({ models: scripted(posts("hello"), yields()) });
	const second = await host.run({ models: scripted(yields()) });
	assert.equal(second.outcome, "running");
	assert.equal((await first).outcome, "done");
});

test("words that arrive during a step are answered before the run ends", async () => {
	const storage = memoryStorage();
	const host = await Host.open(options(storage));
	host.say("hi");
	const result = await host.run({
		models: scripted(
			posts("hello"),
			// The person types while the model is still answering a screen that
			// did not show it, and that answer ends the turn.
			() => {
				host.say("one more thing");
				return yields();
			},
			posts("got it"),
			yields(),
		),
	});
	assert.equal(result.outcome, "done");
	assert.equal(result.steps, 4);
	assert.deepEqual(
		host.conversation().map((turn) => turn.text),
		["hi", "hello", "one more thing", "got it"],
	);
});
