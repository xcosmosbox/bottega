/** The session loop, with a presenter that only writes things down.
 *
 * The desktop is this loop plus a way of drawing it, so this is where the
 * behaviour is checked without a window: what a typed line does, what the
 * slash commands do, and what the person is told when the agent says nothing.
 */

import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, test } from "node:test";
import { installStandardApps } from "@bottega/apps/index.ts";
import { bootstrapWorkspace } from "@bottega/core/actions.ts";
import type { Turn } from "@bottega/core/app.ts";
import type { Feature } from "@bottega/core/features.ts";
import { renderFrame } from "@bottega/core/render.ts";
import { transcript } from "@bottega/core/roles.ts";
import type { Frame } from "@bottega/core/trajectory.ts";
import { Workspace, type WorkspaceConfig } from "@bottega/core/workspace.ts";
import { bottegaStore } from "@bottega/host/store.ts";
import type { Runtime } from "@bottega/loop/runtime.ts";
import { setRetryDelays, step } from "./loop.ts";
import { COMMANDS, type Doc, type Doing, type Entry, type Presenter, Session } from "./session.ts";

installStandardApps();

const roots: string[] = [];
process.env.BOTTEGA_HOME = mkdtempSync(join(tmpdir(), "bottega-home-"));
roots.push(process.env.BOTTEGA_HOME);

// A step the provider fails is asked again after waits of up to ninety seconds: here, after none.
setRetryDelays([0, 0, 0, 0]);

after(() => {
	setRetryDelays(null);
	for (const root of roots) rmSync(root, { recursive: true, force: true });
});

/** A presenter that keeps what it was told, so a test can read it back. */
class Recorder implements Presenter {
	turns: Turn[] = [];
	actions: Entry[] = [];
	notes: string[] = [];
	docs: Doc[] = [];
	busyStates: (string | null)[] = [];
	/** Called when a turn ends — where a real front end goes back to waiting. */
	onIdle: (() => void) | undefined;

	turn(turn: Turn): void {
		this.turns.push(turn);
	}
	action(entry: Entry): void {
		this.actions.push(entry);
	}
	note(text: string): void {
		this.notes.push(text);
	}
	show(doc: Doc): void {
		this.docs.push(doc);
	}
	busy(what: Doing | null): void {
		this.busyStates.push(what?.text ?? null);
		if (what === null) this.onIdle?.();
	}
}

async function fixture(turns: string[] = []): Promise<{ ws: Workspace; view: Recorder }> {
	const root = mkdtempSync(join(tmpdir(), "bottega-session-"));
	roots.push(root);
	const workdir = join(root, "project");
	mkdirSync(workdir, { recursive: true });
	writeFileSync(join(workdir, "data.py"), "def line_total(q, p):\n    return q + p\n");
	const config: WorkspaceConfig = {
		provider: "faux",
		model: "faux",
		workdir,
		apps: ["chat", "files", "editor", "terminal", "notes", "tasks", "journal"],
		order: "stable",
	};
	const ws = await bootstrapWorkspace(Workspace.newSessionId(), config, {
		store: bottegaStore(),
		budget: 8000,
		cwd: workdir,
	});
	for (const turn of turns) ws.pushScript(turn);
	return { ws, view: new Recorder() };
}

describe("a model call that never answers", () => {
	test("gives up when the provider goes quiet, not when the answer is long", async () => {
		// The provider that hangs: a connection that stays open and sends nothing.
		// This is what a real session did for five minutes, looking from the outside
		// like an agent repeating its last action.
		const server = createServer(() => {});
		await new Promise<void>((ready) => server.listen(0, "127.0.0.1", ready));
		const port = (server.address() as { port: number }).port;

		const { ws } = await fixture();
		ws.data.config.provider = "anthropic";
		ws.data.config.model = "claude-opus-5";
		ws.data.config.runtime = { baseUrl: `http://127.0.0.1:${port}`, thinking: null, retries: 0 } satisfies Runtime;
		process.env.ANTHROPIC_API_KEY ??= "not-a-real-key";

		// No caller signal: this is the deadline inside `step` and nothing else.
		const started = Date.now();
		process.env.BOTTEGA_IDLE_TIMEOUT_MS = "2000";
		await assert.rejects(
			() => step(ws),
			(error: Error) => /anthropic went quiet for 2s/.test(error.message),
			"a hung provider must end the step by itself, and say why",
		);
		delete process.env.BOTTEGA_IDLE_TIMEOUT_MS;
		assert.ok(Date.now() - started < 20_000, "it must not wait on the socket");
		server.close();
	});

	test("leaving ends the call, rather than waiting for it", async () => {
		// Quitting used to cost whatever was left of the request in flight: `leave`
		// set a flag that is next read *after* `step` returns, so a front end that
		// asked to close waited on the model — measured at six and a half seconds
		// against a provider that had gone quiet, and unbounded against one that
		// was simply slow. `interrupt`, the weaker verb, ended the same call at
		// once. This is that asymmetry, and it is a person watching an app that
		// will not close.
		const server = createServer(() => {});
		await new Promise<void>((ready) => server.listen(0, "127.0.0.1", ready));
		const port = (server.address() as { port: number }).port;

		const { ws, view } = await fixture();
		ws.data.config.provider = "anthropic";
		ws.data.config.model = "claude-opus-5";
		ws.data.config.runtime = { baseUrl: `http://127.0.0.1:${port}`, thinking: null, retries: 0 } satisfies Runtime;
		process.env.ANTHROPIC_API_KEY ??= "not-a-real-key";
		// Long enough that nothing but `leave` can plausibly end this call — a pass
		// is 35ms and this is eight seconds — and short enough that whoever breaks
		// it again waits eight seconds for the red, not two minutes.
		process.env.BOTTEGA_IDLE_TIMEOUT_MS = "8000";

		const session = new Session(ws, view, { maxSteps: 1 });
		session.submit("hello");
		const running = session.run();
		// Not "a moment later" — until the request is provably open, or this would
		// be measuring a session that had not started one.
		for (
			let waited = 0;
			waited < 5000 && !view.busyStates.some((state) => state?.startsWith("thinking"));
			waited += 25
		) {
			await new Promise<void>((resolve) => setTimeout(resolve, 25));
		}
		assert.ok(
			view.busyStates.some((state) => state?.startsWith("thinking")),
			"no call was ever in flight",
		);

		const started = Date.now();
		session.leave();
		await running;
		const waited = Date.now() - started;
		delete process.env.BOTTEGA_IDLE_TIMEOUT_MS;
		server.close();

		assert.ok(waited < 2000, `leaving waited ${waited}ms on a call that never answers`);
		// And nothing was left half-done: a step writes the workspace once, after
		// its actions, so a call abandoned here cost only the reply.
		assert.equal(ws.data.step, 0);
	});
});

describe("session", () => {
	test("a typed line reaches the agent, and what it says comes back", async () => {
		const { ws, view } = await fixture([
			'think: read it first\naction: read {"path": "data.py"}',
			'action: chat_post {"text": "it adds where it should multiply"}',
		]);
		const session = new Session(ws, view, { maxSteps: 4 });
		session.submit("what is wrong with data.py?");
		// A front end leaves when its window closes; a test leaves when the turn does.
		view.onIdle = () => session.leave();
		await session.run();

		// The person's line and the agent's reply, in that order, and nothing else:
		// thinking and plain text have no window, so from out here they did not
		// happen.
		assert.deepEqual(
			view.turns.map((turn) => `${turn.who}: ${turn.text}`),
			["user: what is wrong with data.py?", "agent: it adds where it should multiply"],
		);
		// The line is in the window the agent reads, not in a copy beside it.
		const chat = ws.windows.find((win) => win.app === "chat");
		assert.ok(chat);
		assert.equal(transcript(ws).length, 2);
		// Actions are shown as they happen, minus the reply, which is already above.
		assert.ok(view.actions.some((entry) => entry.tool === "read"));
		assert.ok(!view.actions.some((entry) => entry.tool === "chat_post"));
		// Busy goes back to idle at the end of the turn, or the status line lies.
		assert.equal(view.busyStates.at(-1), null);
	});

	test("a session with a person in it says so, because it changes the screen", async () => {
		const { ws, view } = await fixture();
		assert.notEqual(ws.data.interactive, true, "a fresh workspace is not interactive");
		const session = new Session(ws, view, { maxSteps: 1 });
		assert.equal(session.ws.data.interactive, true);
		// It has to survive the save, or `bottega render` on this session would show a
		// screen the agent never saw.
		session.leave();
		await session.run();
		assert.equal(Workspace.open(ws.store, ws.name, ws.data.config.workdir).data.interactive, true);
	});

	test("every slash command works, and an unknown one says what does", async () => {
		const { ws, view } = await fixture();
		const session = new Session(ws, view, { maxSteps: 1 });
		const running = session.run();

		session.submit("/screen");
		session.submit("/journal");
		session.submit("/nope");
		session.leave();
		await running;

		assert.deepEqual(
			view.docs.map((doc) => doc.kind),
			["screen", "journal"],
		);
		// `/screen` is the actual prompt body, not a description of it.
		assert.match(view.docs[0]?.body ?? "", /WORKSPACE · workdir/);
		// An unknown command lists the real ones, from the same table that dispatches.
		const unknown = view.notes.find((note) => note.includes("unknown command '/nope'"));
		assert.ok(unknown, "an unknown command should be refused by name");
		for (const command of COMMANDS) assert.match(unknown, new RegExp(`/${command.name}\\b`));
	});

	test("a line beginning with // is a message, not a command", async () => {
		const { ws, view } = await fixture();
		const session = new Session(ws, view, { maxSteps: 1 });
		session.submit("//screen is a filename, not the command");
		view.onIdle = () => session.leave();
		await session.run();

		assert.equal(view.docs.length, 0, "`//` must not run anything");
		assert.equal(view.turns[0]?.text, "//screen is a filename, not the command");
	});

	test("/new starts another session and the last one stays on disk", async () => {
		const { ws, view } = await fixture();
		const session = new Session(ws, view, { maxSteps: 1 });
		session.submit("remember this");
		view.onIdle = () => {
			session.submit("/new");
			session.leave();
		};
		await session.run();

		assert.notEqual(session.ws.name, ws.name, "the session should have been replaced");
		assert.equal(transcript(session.ws).length, 0);
		const here = Workspace.sessions(ws.store, ws.data.config.workdir).map((found) => found.id);
		assert.ok(here.includes(ws.name), "the old session must still be listed");
		assert.ok(here.includes(session.ws.name));
	});

	test("silence is reported, because a prompt coming back in silence is not an answer", async () => {
		// One scripted turn that does something and says nothing at all.
		const { ws, view } = await fixture(['action: read {"path": "data.py"}']);
		const session = new Session(ws, view, { maxSteps: 1 });
		session.submit("look at data.py");
		view.onIdle = () => session.leave();
		await session.run();

		assert.ok(
			view.notes.some((note) => note.includes("hasn't said anything") || note.includes("without saying anything")),
			`expected a note about silence, got: ${view.notes.join(" | ")}`,
		);
	});

	// On the dogfood host an agent posted "I'll fix it and commit", worked on,
	// and stopped at the cap: the person had a promise and then nothing, because
	// the cap was noted only for a run that had said nothing.
	test("a run stopped at the cap says so, with the count and how to go on, though the agent spoke", async () => {
		const { ws, view } = await fixture([
			'action: chat_post {"text": "on it — I will fix it and commit"}',
			'action: read {"path": "data.py"}',
			'action: sh {"command": "true"}',
		]);
		const session = new Session(ws, view, { maxSteps: 2 });
		session.submit("fix data.py and commit");
		view.onIdle = () => session.leave();
		await session.run();

		const cap = view.notes.find((note) => note.includes("stopped at 2 steps"));
		assert.ok(cap, `no note of the cap, though the run reached it: ${view.notes.join(" | ")}`);
		assert.match(cap, /say "continue"/, "the note does not say how to go on");
		assert.doesNotMatch(cap, /hasn't said anything/, "the agent did speak");
		assert.equal(ws.data.step, 2, "the cap did not stop the run");
	});

	test("a silent run stopped at the cap says both", async () => {
		const { ws, view } = await fixture(['action: read {"path": "data.py"}', 'action: sh {"command": "true"}']);
		const session = new Session(ws, view, { maxSteps: 2 });
		session.submit("look at data.py");
		view.onIdle = () => session.leave();
		await session.run();

		assert.deepEqual(
			view.notes.filter((note) => note.includes("steps")),
			[
				'(stopped at 2 steps, the most one message gives it, before it finished its turn, and hasn\'t said anything — say "continue" and it goes on from where it is)',
			],
		);
	});

	test("with no cap, a turn takes the steps it needs and ends itself", async () => {
		const { ws, view } = await fixture([
			...Array.from({ length: 35 }, (_, i) => `action: sh {"command": "echo ${i}"}`),
			'action: chat_post {"text": "done"}\naction: wait {}',
		]);
		const session = new Session(ws, view, { maxSteps: Number.POSITIVE_INFINITY });
		session.submit("count to 35");
		view.onIdle = () => session.leave();
		await session.run();

		assert.equal(ws.data.step, 36);
		assert.ok(!view.notes.some((note) => note.includes("stopped")), view.notes.join(" | "));
	});

	test("a turn that repeats one call with one result is stopped, cap or none, and says why", async () => {
		const { ws, view } = await fixture(Array.from({ length: 40 }, () => 'action: read {"path": "data.py"}'));
		const session = new Session(ws, view, { maxSteps: Number.POSITIVE_INFINITY });
		session.submit("look at data.py");
		view.onIdle = () => session.leave();
		await session.run();

		const stopped = view.notes.find((note) => note.startsWith("(stopped: "));
		assert.match(
			stopped ?? "",
			/^\(stopped: `read\(.*\)` ran 12 times with the same result\)$/,
			view.notes.join(" | "),
		);
		assert.ok(ws.data.step < 40, `ran ${ws.data.step} steps`);
		assert.ok(!view.notes.some((note) => note.includes("stopped at")), "it was no cap that stopped it");
	});

	test("a run that ends its own turn on its last step is not stopped at the cap", async () => {
		const { ws, view } = await fixture([
			'action: read {"path": "data.py"}',
			'action: chat_post {"text": "it adds where it should multiply"}\naction: wait {}',
		]);
		const session = new Session(ws, view, { maxSteps: 2 });
		session.submit("what is wrong with data.py?");
		view.onIdle = () => session.leave();
		await session.run();

		assert.deepEqual(view.notes, [], "a turn the agent ended was reported as cut short");
	});

	/** A command whose output is a dozen lines no step printed before. */
	const finding = (n: number) => `action: sh {"command": "printf 'finding %s of the audit, step ${n}\\n' $(seq 1 12)"}`;
	const steady = (steps: number) => Array.from({ length: steps }, (_, i) => finding(i + 1));

	async function capRun(script: string[], maxSteps: number, features: Feature[]) {
		const { ws, view } = await fixture(script);
		ws.data.config.features = features;
		const session = new Session(ws, view, { maxSteps });
		session.submit("audit the project");
		view.onIdle = () => session.leave();
		await session.run();
		return { ws, notes: view.notes.filter((note) => note.includes("steps")) };
	}

	test("with progress-cap, a turn still turning things up goes past the cap and ends on its own", async () => {
		const script = [...steady(12), 'action: chat_post {"text": "audited: twelve findings"}\naction: wait {}'];
		const capped = await capRun(script, 8, []);
		assert.equal(capped.ws.data.step, 8, "without the feature the cap is where it was");
		const free = await capRun(script, 8, ["progress-cap"]);
		assert.deepEqual(free.notes, [], "a turn that ended itself past the cap was reported as cut short");
		assert.equal(free.ws.data.step, 13);
	});

	test("with progress-cap, a turn going round in circles still stops at the cap", async () => {
		// The same command again and again: the first step's lines are news, the rest bring nothing back.
		const { ws, notes } = await capRun(
			Array.from({ length: 14 }, () => finding(1)),
			8,
			["progress-cap"],
		);
		assert.equal(ws.data.step, 8, "a turn that turned nothing up ran on past the cap");
		assert.match(notes[0] ?? "", /stopped at 8 steps, the most one message gives it/);
		// Past the cap it goes on while it turns things up, and stops five quiet steps after the last.
		const tail = await capRun([...steady(10), ...Array.from({ length: 8 }, () => finding(10))], 8, ["progress-cap"]);
		assert.equal(tail.ws.data.step, 15);
		assert.match(
			tail.notes[0] ?? "",
			/stopped at 15 steps, past the 8 one message gives it, once its steps stopped turning anything up/,
		);
	});

	// On the dogfood host (2026-10-28) the network cut two turns that had run on
	// past the cap, and each was told the cap had found it going quiet.
	test("with progress-cap, a turn an error ends past the cap is not said to have stopped at it", async () => {
		const { ws, view } = await fixture(steady(12));
		ws.data.config.features = ["progress-cap"];
		const server = createServer(() => {});
		await new Promise<void>((ready) => server.listen(0, "127.0.0.1", ready));
		const port = (server.address() as { port: number }).port;
		await new Promise<void>((closed) => server.close(() => closed()));
		process.env.ANTHROPIC_API_KEY ??= "not-a-real-key";
		const busy = view.busy.bind(view);
		view.busy = (what) => {
			// Two steps past the cap, the provider is gone.
			if (ws.data.step === 6) {
				ws.data.config.provider = "anthropic";
				ws.data.config.model = "claude-opus-5";
				ws.data.config.runtime = { baseUrl: `http://127.0.0.1:${port}`, thinking: null, retries: 0 } satisfies Runtime;
			}
			busy(what);
		};
		const session = new Session(ws, view, { maxSteps: 4 });
		session.submit("audit the project");
		view.onIdle = () => session.leave();
		await session.run();

		assert.equal(ws.data.step, 6, "the turn did not get past the cap before the provider went");
		assert.ok(
			view.notes.some((note) => note.includes("hit an error")),
			`no note of the error: ${view.notes.join(" | ")}`,
		);
		assert.deepEqual(
			view.notes.filter((note) => note.includes("stopped at")),
			[],
			"a turn the error ended was said to have stopped at the cap",
		);
	});

	test("with progress-cap, no turn runs past twice the cap, and the note says why it stopped", async () => {
		const { ws, notes } = await capRun(steady(12), 4, ["progress-cap"]);
		assert.equal(ws.data.step, 8);
		assert.match(
			notes[0] ?? "",
			/stopped at 8 steps, the most one message gives it while its steps keep turning something up/,
		);
	});
});

/** The screen the agent took a step from, as its frame recorded it. */
function screenAt(ws: Workspace, step: number): string {
	const frame = ws.frames<Frame>().find((entry) => entry.step === step);
	assert.ok(frame, `no frame for step ${step}`);
	return renderFrame(frame);
}

/** Until `done` holds, or five seconds. */
async function until(done: () => boolean): Promise<void> {
	for (let waited = 0; waited < 5000 && !done(); waited += 20) {
		await new Promise<void>((resolve) => setTimeout(resolve, 20));
	}
}

describe("the world starting a turn", () => {
	test("a burst that wakes is one turn, after it has landed, and the agent sees it as one line", async () => {
		const { ws, view } = await fixture(['action: chat_post {"text": "run 7 failed; looking"}']);
		const session = new Session(ws, view, { maxSteps: 3, gatherMs: 50 });
		const running = session.run();
		session.notify("ci", { subject: "run 7", line: "run 7 started", urgency: "notice" });
		session.notify("ci", { subject: "run 7", line: "run 7 failed — `sh gh run view 7`", urgency: "wake" });
		view.onIdle = () => session.leave();
		await running;

		assert.deepEqual(
			view.notes.filter((note) => note.startsWith("(woken")),
			["(woken by ci: run 7 failed — `sh gh run view 7`)"],
		);
		assert.match(screenAt(ws, 1), /\nuser: nothing yet[^\n]*\nci: run 7 failed — `sh gh run view 7` \(×2\)\n/);
		// Seen once, and not again: the second step is the turn's end, not news.
		assert.doesNotMatch(screenAt(ws, 2), /ci:/);
		assert.equal(view.turns.at(-1)?.text, "run 7 failed; looking");
	});

	test("a wake that lands after a turn's last screen starts another turn", async () => {
		const { ws, view } = await fixture([
			"action: wait {}",
			'action: chat_post {"text": "run 8 failed too"}',
			"action: wait {}",
		]);
		const session = new Session(ws, view, { maxSteps: 3, gatherMs: 20 });
		// Said after the first step was taken and before its turn ends: after its screen was drawn.
		const busy = view.busy.bind(view);
		let first = true;
		view.busy = (what) => {
			if (first && what && !what.text.startsWith("thinking")) {
				first = false;
				session.notify("ci", { subject: "run 8", line: "run 8 failed", urgency: "wake" });
			}
			busy(what);
		};
		let idle = 0;
		view.onIdle = () => {
			idle += 1;
			if (idle === 2) session.leave();
		};
		const running = session.run();
		session.notify("ci", { subject: "run 7", line: "run 7 failed", urgency: "wake" });
		await running;

		assert.deepEqual(
			view.notes.filter((note) => note.startsWith("(woken")),
			["(woken by ci: run 7 failed)", "(woken by ci: run 8 failed)"],
		);
		assert.doesNotMatch(screenAt(ws, 1), /run 8/);
		assert.match(screenAt(ws, 2), /\nci: run 8 failed\n/);
		assert.doesNotMatch(screenAt(ws, 2), /run 7/);
	});

	test("after the person stops the agent, the world waits for them to speak", async () => {
		// A provider that never answers, so there is a call in flight to stop.
		const server = createServer(() => {});
		await new Promise<void>((ready) => server.listen(0, "127.0.0.1", ready));
		const port = (server.address() as { port: number }).port;
		const { ws, view } = await fixture();
		ws.data.config.provider = "anthropic";
		ws.data.config.model = "claude-opus-5";
		ws.data.config.runtime = { baseUrl: `http://127.0.0.1:${port}`, thinking: null, retries: 0 } satisfies Runtime;
		process.env.ANTHROPIC_API_KEY ??= "not-a-real-key";
		const session = new Session(ws, view, { maxSteps: 1, gatherMs: 20 });
		const running = session.run();

		session.notify("ci", { subject: "run 7", line: "run 7 failed", urgency: "wake" });
		await until(() => view.busyStates.some((state) => state?.startsWith("thinking")));
		assert.ok(session.interrupt(), "a turn the world started can be stopped like any other");
		await until(() => view.busyStates.at(-1) === null);
		const thinking = view.busyStates.filter((state) => state?.startsWith("thinking")).length;
		session.notify("ci", { subject: "run 8", line: "run 8 failed", urgency: "wake" });
		await new Promise<void>((resolve) => setTimeout(resolve, 200));
		assert.equal(view.busyStates.filter((state) => state?.startsWith("thinking")).length, thinking);
		// Said once, as soon as something is kept waiting — here the stopped turn's own event.
		assert.deepEqual(
			view.notes.filter((note) => note.includes("not waking")),
			["(ci: run 7 failed — not waking the agent: you stopped the agent; it sees this when you next say something)"],
		);
		server.close();

		// The person speaks, and their turn sees everything that waited.
		ws.data.config.provider = "faux";
		ws.data.config.model = "faux";
		ws.pushScript('action: chat_post {"text": "both runs failed"}');
		view.onIdle = () => session.leave();
		session.submit("what happened?");
		await running;
		assert.match(screenAt(ws, 1), /\nci: run 7 failed\nci: run 8 failed\n/);
	});

	test("turns the world starts in a row are capped until the person says something", async () => {
		const { ws, view } = await fixture(["action: wait {}"]);
		const session = new Session(ws, view, { maxSteps: 2, gatherMs: 20, autoTurns: 1 });
		const running = session.run();
		view.onIdle = () => session.notify("ci", { subject: "run 8", line: "run 8 failed", urgency: "wake" });
		session.notify("ci", { subject: "run 7", line: "run 7 failed", urgency: "wake" });
		await until(() => view.notes.some((note) => note.includes("not waking")));
		session.leave();
		await running;

		assert.equal(view.notes.filter((note) => note.startsWith("(woken")).length, 1);
		assert.ok(
			view.notes.some((note) =>
				note.includes("not waking the agent: 1 turn(s) in a row were started by events and none by you"),
			),
			view.notes.join(" | "),
		);
		assert.equal(ws.data.step, 1);
	});
});

describe("a step the provider fails, with a person in the session", () => {
	// What ended two long-running sessions on 2026-11-12, each on the first one.
	const timedOut = "stop: error Request timed out.";

	/** A session whose every scripted failure is one failed step: pi's own retries are off. */
	async function failing(turns: string[]): Promise<{ ws: Workspace; view: Recorder }> {
		const { ws, view } = await fixture(turns);
		ws.data.config.runtime = { baseUrl: null, thinking: null, retries: 0 } satisfies Runtime;
		return { ws, view };
	}

	const retries = (view: Recorder) => view.notes.filter((note) => note.includes("trying again"));
	const errors = (view: Recorder) => view.notes.filter((note) => note.includes("hit an error"));

	test("is asked again and the turn goes on: each retry is said, and no error is", async () => {
		const { ws, view } = await failing([timedOut, timedOut, 'action: chat_post {"text": "here, on the third try"}']);
		const session = new Session(ws, view, { maxSteps: 4 });
		session.submit("are you there?");
		view.onIdle = () => session.leave();
		await session.run();

		assert.deepEqual(retries(view), [
			"(inference error: Request timed out. — trying again now, retry 1 of 4)",
			"(inference error: Request timed out. — trying again now, retry 2 of 4)",
		]);
		assert.deepEqual(errors(view), []);
		assert.equal(view.turns.at(-1)?.text, "here, on the third try");
		// The try that stood was not the request that failed: its screen says what happened to the last two.
		assert.match(
			screenAt(ws, 1),
			/\n! the provider failed the last 2 request\(s\): inference error: Request timed out\. — this step is a retry/,
		);
		// And a step that stands puts the failures behind it.
		assert.doesNotMatch(screenAt(ws, 2), /the provider failed/);
		assert.equal(ws.data.inferenceFailures, undefined);
	});

	test("more times than it is asked again ends the turn on the error, as one failure used to", async () => {
		const { ws, view } = await failing([
			...Array.from({ length: 5 }, () => timedOut),
			'action: chat_post {"text": "never asked for"}',
		]);
		const session = new Session(ws, view, { maxSteps: 4 });
		session.submit("are you there?");
		view.onIdle = () => session.leave();
		await session.run();

		assert.equal(retries(view).length, 4);
		assert.match(retries(view).at(-1) ?? "", /retry 4 of 4\)$/);
		// From there, what a failed step has always left: the error, the silence, and no step taken.
		assert.deepEqual(view.notes.slice(4), [
			"(the agent hit an error: inference error: Request timed out.)",
			"(the agent stopped without saying anything)",
		]);
		assert.equal(ws.data.step, 0);
		assert.equal(ws.shiftScript(), 'action: chat_post {"text": "never asked for"}');
	});

	test("is not asked again once the person stops the agent, and the wait ends with the stop", async () => {
		const { ws, view } = await failing([timedOut, 'action: chat_post {"text": "never asked for"}']);
		// Long enough that nothing but the stop can end this wait, and that whoever
		// breaks it waits twenty seconds for the red, not ninety.
		setRetryDelays([20_000]);
		try {
			const session = new Session(ws, view, { maxSteps: 4 });
			session.submit("are you there?");
			const running = session.run();
			await until(() => retries(view).length > 0);
			assert.deepEqual(retries(view), ["(inference error: Request timed out. — trying again in 20s, retry 1 of 4)"]);

			const started = Date.now();
			assert.ok(session.interrupt(), "a turn waiting to try again can be stopped like any other");
			await until(() => view.busyStates.at(-1) === null);
			const waited = Date.now() - started;
			session.leave();
			await running;

			assert.ok(waited < 2000, `the stop waited ${waited}ms on a retry nobody wanted`);
			assert.equal(retries(view).length, 1);
			// A stop the person asked for is not an error to report back to them.
			assert.deepEqual(errors(view), []);
			assert.equal(ws.data.step, 0);
			assert.equal(ws.shiftScript(), 'action: chat_post {"text": "never asked for"}');
		} finally {
			setRetryDelays([0, 0, 0, 0]);
		}
	});

	test("is not a step the person stopped mid-call: that one is neither asked again nor kept as a failure", async () => {
		// A provider that never answers, so there is a call in flight to stop.
		const server = createServer(() => {});
		await new Promise<void>((ready) => server.listen(0, "127.0.0.1", ready));
		const port = (server.address() as { port: number }).port;
		const { ws, view } = await fixture();
		ws.data.config.provider = "anthropic";
		ws.data.config.model = "claude-opus-5";
		ws.data.config.runtime = { baseUrl: `http://127.0.0.1:${port}`, thinking: null, retries: 0 } satisfies Runtime;
		process.env.ANTHROPIC_API_KEY ??= "not-a-real-key";
		const session = new Session(ws, view, { maxSteps: 1 });
		session.submit("hello");
		const running = session.run();

		await until(() => view.busyStates.some((state) => state?.startsWith("thinking")));
		assert.ok(session.interrupt());
		await until(() => view.busyStates.at(-1) === null);
		session.leave();
		await running;
		server.close();

		assert.deepEqual(retries(view), []);
		assert.deepEqual(errors(view), []);
		assert.equal(ws.data.inferenceFailures, undefined);
	});
});
