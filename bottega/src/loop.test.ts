/** How a headless run ends, as the loop reports it.
 *
 * The three endings the world can name — `done`, `idle`, `looping` — come off
 * the step report now rather than out of the loop's own bookkeeping, so this
 * runs real sessions on the offline provider and checks the word that comes
 * back, and that what it turns on (whether the agent ever spoke) is kept on the
 * workspace rather than in the process.
 *
 *     node --test src/loop.test.ts
 */

import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import { installStandardApps } from "@bottega/apps/index.ts";
import { bootstrapWorkspace } from "@bottega/core/actions.ts";
import { REFUSED, renderFrame, STALL_STOP } from "@bottega/core/render.ts";
import { personSays, transcript } from "@bottega/core/roles.ts";
import { beginStep } from "@bottega/core/step.ts";
import type { Frame } from "@bottega/core/trajectory.ts";
import { Workspace, type WorkspaceConfig } from "@bottega/core/workspace.ts";
import { bottegaStore } from "@bottega/host/store.ts";
import type { AssistantMessage, Usage } from "@earendil-works/pi-ai";
import { clampMaxTokensToContext } from "@earendil-works/pi-ai/api/simple-options";
import { normalizeContext } from "@earendil-works/pi-ai/utils/transcript";
import { runSession, setRetryDelays, step } from "./loop.ts";
import { outputCap, resolveTarget } from "./models.ts";

installStandardApps();

const roots: string[] = [];
process.env.BOTTEGA_HOME = mkdtempSync(join(tmpdir(), "bottega-home-"));
roots.push(process.env.BOTTEGA_HOME);

after(() => {
	for (const root of roots) rmSync(root, { recursive: true, force: true });
});

async function session(turns: string[]): Promise<Workspace> {
	const root = mkdtempSync(join(tmpdir(), "bottega-loop-"));
	roots.push(root);
	const workdir = join(root, "project");
	mkdirSync(workdir, { recursive: true });
	const config: WorkspaceConfig = {
		provider: "faux",
		model: "faux",
		workdir,
		apps: ["chat", "files", "editor", "terminal", "journal"],
		order: "stable",
	};
	const ws = await bootstrapWorkspace(Workspace.newSessionId(), config, {
		store: bottegaStore(),
		budget: 8000,
		cwd: workdir,
	});
	personSays(ws, "look around", 0);
	ws.save();
	for (const turn of turns) ws.pushScript(turn);
	return ws;
}

describe("how a run ends", () => {
	test("an agent that reported before it stopped is done, and the workspace remembers it spoke", async () => {
		const ws = await session(['action: chat_post {"text": "nothing to do here"}', "text: (stops)"]);
		const { steps, outcome } = await runSession(ws, { limit: 10 });
		assert.equal(outcome, "done");
		assert.equal(steps, 2);
		// On disk, not in the loop: a run that spans two processes is one run.
		assert.equal(Workspace.open(bottegaStore(), ws.name, ws.data.config.workdir).data.spoke, true);
	});

	test("an agent that stopped without ever saying anything is idle", async () => {
		const ws = await session(['action: ls {"path": "."}', "text: (stops)"]);
		const { outcome } = await runSession(ws, { limit: 10 });
		assert.equal(outcome, "idle");
		assert.equal(ws.data.spoke, false);
	});

	test("an agent that answers in its own text is held open, and the person hears it the next step", async () => {
		const ws = await session([
			'action: ls {"path": "."}',
			"text: Nothing here but an empty project.",
			'action: chat_post {"text": "Nothing here but an empty project."}',
			"text: (stops)",
		]);
		const { steps, outcome } = await runSession(ws, { limit: 10 });
		assert.equal(outcome, "done");
		assert.equal(steps, 4);
		assert.equal(ws.data.held?.step, 2);
	});

	test("each frame says whether its step ended the turn, so a run its host cut short can be told apart", async () => {
		const ws = await session([
			'action: ls {"path": "."}',
			"text: Nothing here but an empty project.",
			'action: chat_post {"text": "Nothing here."}\naction: wait {}',
		]);
		await runSession(ws, { limit: 10 });
		assert.deepEqual(
			ws.frames<{ ended?: boolean }>().map((frame) => frame.ended),
			[false, false, true],
		);
	});

	test("an agent repeating one call with one result is stopped before the step budget is", async () => {
		const ws = await session(Array.from({ length: 12 }, () => 'action: ls {"path": "."}'));
		const { steps, outcome } = await runSession(ws, { limit: 12 });
		assert.match(outcome, /^looping: ls\(/);
		assert.equal(steps, STALL_STOP);
	});

	test("a call that is rejected is not the agent speaking", async () => {
		const ws = await session(['action: chat_post {"nonsense": true}', "text: (stops)"]);
		const { outcome } = await runSession(ws, { limit: 10 });
		assert.equal(outcome, "idle");
	});
});

describe("an answer cut at the output limit", () => {
	test("is asked again within the step, not taken as the end of the turn", async () => {
		const ws = await session([
			"stop: length\nthink: the margin is price minus cost, so for each row",
			'action: chat_post {"text": "K-207 has the highest margin."}',
			"text: (stops)",
		]);
		const { steps, outcome } = await runSession(ws, { limit: 10 });
		assert.equal(outcome, "done");
		assert.equal(steps, 2);
		const first = ws.frames<{ step: number; actions: { name: string }[] }>().find((frame) => frame.step === 1);
		assert.deepEqual(
			first?.actions.map((action) => action.name),
			["chat_post"],
		);
	});

	test("never applies a call the limit cut mid-way", async () => {
		const ws = await session([
			'stop: length\naction: write {"path": "cut.txt", "content": "the first ha"}',
			'action: write {"path": "whole.txt", "content": "the whole file"}',
			"text: (stops)",
		]);
		await runSession(ws, { limit: 10 });
		const workdir = ws.data.config.workdir;
		assert.equal(existsSync(join(workdir, "cut.txt")), false);
		assert.equal(readFileSync(join(workdir, "whole.txt"), "utf8"), "the whole file");
	});

	test("fails the step, untouched, when every answer is cut", async () => {
		const ws = await session([`stop: length\nthink: ${"long ".repeat(800)}`, "stop: length\nthink: short"]);
		ws.data.config.runtime = { ...ws.data.config.runtime, retries: 1 };
		// The limit one answer reached, not what the two answers wrote together.
		const one = (await step(ws).catch((error: Error) => error.message)) as string;
		const written = Number(/cut at the output limit \((\d+) tokens\) 2 times before any action/.exec(one)?.[1]);
		assert.ok(written > 0 && written < 500, one);
		assert.equal(ws.data.step, 0);
		// Both cut answers are on the bill, though no step came of them.
		assert.ok((ws.totalUsage()?.output ?? 0) > written, "the cut answers' usage was not recorded");
	});

	test("is tried again once by the run, then the run stops: the answers one stuck step writes are bounded", async () => {
		const ws = await session(Array.from({ length: 20 }, (_, n) => `stop: length\nthink: attempt ${n}`));
		ws.data.config.runtime = { ...ws.data.config.runtime, retries: 3 };
		const shift = ws.shiftScript.bind(ws);
		let asked = 0;
		ws.shiftScript = () => {
			asked += 1;
			return shift();
		};
		const { outcome } = await runSession(ws, { limit: 10 });
		assert.match(outcome, /^inference_error: the answer was cut at the output limit/);
		// Two tries of the step, four answers each: not the provider allowance's twenty.
		assert.equal(asked, 8);
	});

	test("is asked again one thinking level lower, for that step alone", async () => {
		const ws = await session(["stop: length\nthink: on and on", 'action: chat_post {"text": "done"}', "text: (stops)"]);
		ws.data.config.runtime = { ...ws.data.config.runtime, thinking: "medium" };
		const said: string[] = [];
		const error = console.error;
		console.error = (...args: unknown[]) => said.push(args.join(" "));
		try {
			await runSession(ws, { limit: 10 });
		} finally {
			console.error = error;
		}
		assert.ok(
			said.some((line) => /cut at the output limit .* asking again \(1 of 3\) at thinking low$/.test(line)),
			said.join("\n"),
		);
		assert.equal((ws.data.config.runtime as { thinking?: string }).thinking, "medium");
	});

	test("costs at most eight answers at the limit for one step, however provider failures fall between them", async () => {
		// Each try is cut three times and then fails as a provider does, in words
		// pi does not retry itself: the failure must not restart the count, nor
		// give the step the provider-failure allowance.
		const round = [
			"stop: length\nthink: a",
			"stop: length\nthink: b",
			"stop: length\nthink: c",
			"stop: error the provider refused the request",
		];
		const ws = await session(Array.from({ length: 6 }, () => round).flat());
		ws.data.config.runtime = { ...ws.data.config.runtime, retries: 3 };
		const shift = ws.shiftScript.bind(ws);
		let cut = 0;
		ws.shiftScript = () => {
			const turn = shift();
			if (turn?.includes("stop: length")) cut += 1;
			return turn;
		};
		const { outcome } = await runSession(ws, { limit: 10 });
		assert.match(outcome, /^inference_error: /);
		assert.ok(cut <= 8, `${cut} answers at the limit`);
		assert.equal(ws.data.cutAnswers?.count, cut);
	});

	test("is an answer that reached the limit, whatever the provider called its stop", async () => {
		// The faux model's limit is 16,384 tokens; this answer writes past it and
		// stops "as a call" with the call cut mid-way.
		const long = "x".repeat(16_384 * 4 + 8);
		const ws = await session([
			`think: ${long}\naction: write {"path": "cut.txt", "content": "the first ha"}`,
			'action: write {"path": "whole.txt", "content": "the whole file"}',
			"text: (stops)",
		]);
		await runSession(ws, { limit: 10 });
		const workdir = ws.data.config.workdir;
		assert.equal(existsSync(join(workdir, "cut.txt")), false);
		assert.equal(readFileSync(join(workdir, "whole.txt"), "utf8"), "the whole file");
	});

	test("leaves the next request its output allowance: the cut answers are on the bill, not on the answer kept", async () => {
		// pi-ai fits each request's output limit to the window by the usage of the
		// last answer in it, taken as the size of the prompt so far. On
		// Terminal-Bench 4.1 (2026-11-30) three deepseek-v4.1-flash runs at a 1M
		// window kept an answer carrying its step's two ~550k-token requests, and
		// every request after it was let write one token. Here one request is half
		// the faux model's 128k window, as theirs were of a million.
		const ws = await session(["stop: length\nthink: on and on", 'action: ls {"path": "."}']);
		personSays(ws, "word ".repeat(52_000), 0);
		ws.data.viewport.room = 120_000;
		ws.save();
		await step(ws);

		const { model } = resolveTarget(ws.data.config, "");
		const next = beginStep(ws);
		const cap = outputCap(model.maxTokens);
		const request = normalizeContext({ systemPrompt: next.systemPrompt, messages: next.messages });
		assert.equal(clampMaxTokensToContext(model, request, cap), cap);
		// Both requests are still paid for.
		const kept = ws.data.record?.entries.findLast((entry) => entry.kind === "answer")?.message as AssistantMessage;
		const prompt = (usage: Usage) => usage.input + usage.cacheRead + usage.cacheWrite;
		const bill = ws.totalUsage();
		assert.ok(bill && prompt(bill) >= 2 * prompt(kept.usage), "the cut answer's request is not on the bill");
	});
});

describe("a step the provider fails", () => {
	const timedOut = "stop: error Request timed out.";
	const look = 'action: ls {"path": "."}';

	/** A run whose every scripted failure is one failed step: pi's own retries are off. */
	async function failing(turns: string[]): Promise<Workspace> {
		const ws = await session(turns);
		ws.data.config.runtime = { ...ws.data.config.runtime, retries: 0 };
		return ws;
	}

	before(() => setRetryDelays([0, 0, 0, 0]));
	after(() => setRetryDelays(null));

	test("is asked again with the failure on its screen, out loud, and a step that stands clears it", async () => {
		const ws = await failing([timedOut, timedOut, 'action: chat_post {"text": "back"}', "text: (stops)"]);
		const said: string[] = [];
		const error = console.error;
		console.error = (...args: unknown[]) => said.push(args.join(" "));
		let run: Awaited<ReturnType<typeof runSession>>;
		try {
			run = await runSession(ws, { limit: 10 });
		} finally {
			console.error = error;
		}
		assert.deepEqual(run, { steps: 2, outcome: "done" });
		// The line a bench's log is read for.
		assert.deepEqual(said, [
			"! inference failed (inference error: Request timed out.) — retry 1 of 4 in 0s",
			"! inference failed (inference error: Request timed out.) — retry 2 of 4 in 0s",
		]);
		const [first, second] = ws.frames<Frame>().map(renderFrame);
		assert.match(
			first ?? "",
			/\n! the provider failed the last 2 request\(s\): inference error: Request timed out\. — this step is a retry/,
		);
		assert.doesNotMatch(second ?? "", /the provider failed/);
		assert.equal(ws.data.inferenceFailures, undefined);
	});

	test("four times over ends the run as an inference error, on the fifth failure", async () => {
		const ws = await failing([...Array.from({ length: 5 }, () => timedOut), look]);
		const { steps, outcome } = await runSession(ws, { limit: 10 });
		assert.equal(outcome, "inference_error: inference error: Request timed out.");
		assert.equal(steps, 0);
		assert.equal(ws.data.inferenceFailures?.count, 4);
		assert.equal(ws.shiftScript(), look);
	});

	test("spends one of the run's steps on each try, and a run with none left is not asked again", async () => {
		const two = await failing([timedOut, look, look, look]);
		assert.deepEqual(await runSession(two, { limit: 2 }), { steps: 1, outcome: "steps_exhausted" });
		const one = await failing([timedOut, look]);
		assert.deepEqual(await runSession(one, { limit: 1 }), { steps: 0, outcome: "steps_exhausted" });
		assert.equal(one.shiftScript(), look);
		// The failure stays on the workspace for whoever runs it next.
		assert.equal(one.data.inferenceFailures?.count, 1);
	});
});

describe("an answer that says nothing, short of the output limit", () => {
	/** A headless solve: no conversation, so a step without a call ends the run. */
	async function solve(turns: string[]): Promise<Workspace> {
		const root = mkdtempSync(join(tmpdir(), "bottega-loop-"));
		roots.push(root);
		const workdir = join(root, "project");
		mkdirSync(workdir, { recursive: true });
		const config: WorkspaceConfig = {
			provider: "faux",
			model: "faux",
			workdir,
			apps: ["files", "editor", "terminal", "journal"],
			order: "stable",
		};
		const ws = await bootstrapWorkspace(Workspace.newSessionId(), config, {
			store: bottegaStore(),
			budget: 8000,
			cwd: workdir,
		});
		for (const turn of turns) ws.pushScript(turn);
		return ws;
	}

	// The answer a deepseek-v4.1-flash trial stopped on (Terminal-Bench, 2026-10-26).
	const midSentence = "think: as x increases, the active tangent index should";

	test("is asked again within the step, not taken as the end of the run", async () => {
		const ws = await solve([
			midSentence,
			'action: write {"path": "ars.R", "content": "ars <- function(f, domain, n) NULL"}',
			"text: (stops)",
		]);
		const { steps } = await runSession(ws, { limit: 10 });
		assert.equal(steps, 2);
		assert.equal(readFileSync(join(ws.data.config.workdir, "ars.R"), "utf8"), "ars <- function(f, domain, n) NULL");
	});

	test("is asked again once: a second like it stands as the end", async () => {
		const ws = await solve([
			midSentence,
			"think: nothing more to do",
			'action: write {"path": "late.txt", "content": "never asked for"}',
		]);
		const { steps, outcome } = await runSession(ws, { limit: 10 });
		assert.equal(outcome, "idle");
		assert.equal(steps, 1);
		assert.equal(existsSync(join(ws.data.config.workdir, "late.txt")), false);
	});
});

describe("a request that comes after a run of short ones", () => {
	test("is answered though the repeat guard refuses the agent's first wait", async () => {
		// Six short exchanges, each closed by the same `wait`: the repeat guard's
		// window then holds six identical waits. On the hybrid's household day
		// (2026-10-27) the agent's first call on the next request was a bare
		// `wait`, the guard refused it, and the turn ended with nothing said.
		const ws = await session([]);
		for (let n = 0; n < 6; n += 1) {
			if (n) personSays(ws, `question ${n}`, ws.data.step);
			ws.pushScript(`action: chat_post {"text": "answer ${n}"}\naction: wait {}`);
			assert.equal((await runSession(ws, { limit: 3 })).outcome, "done");
		}
		personSays(ws, "One more: invite them for Friday.", ws.data.step);
		ws.pushScript("action: wait {}");
		ws.pushScript('action: chat_post {"text": "Invited them for Friday."}\naction: wait {}');
		const { outcome } = await runSession(ws, { limit: 6 });
		assert.equal(outcome, "done");
		assert.equal(transcript(ws).at(-1)?.text, "Invited them for Friday.");
		// And the wait that closes it ends the turn: a closing wait is not a repeat.
		assert.equal(ws.data.recent.at(-1)?.note, "waiting for the user");
	});

	test("is not left when the agent keeps waiting before it acts", async () => {
		// Seven bare waits on a fresh request, each refused as not acted on, and
		// none by the repeat guard: whether a turn may end is the turn's to say.
		const ws = await session([
			...Array.from({ length: 7 }, () => "action: wait {}"),
			'action: chat_post {"text": "Looked around: an empty project."}\naction: wait {}',
		]);
		const { outcome } = await runSession(ws, { limit: 12 });
		assert.equal(outcome, "done");
		assert.equal(transcript(ws).at(-1)?.text, "Looked around: an empty project.");
		assert.ok(ws.data.recent.every((entry) => !entry.note.startsWith(REFUSED)));
	});
});
