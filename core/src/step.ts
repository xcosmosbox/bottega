/** One step, in two halves and without a model in between.
 *
 * `beginStep` renders the screen and stamps what changed; `finishStep` records
 * what the model did with it. `loop.ts` puts a model call between them. A
 * harness that owns its own model call — a pi extension, a dsh plugin — uses
 * the two halves directly and leaves the same record behind: the prompt file,
 * the damage stamps, the cache mark, the journal, the frame, the trace. How
 * the screen is carried to the model — whole every step, or once and then
 * the changes — is the context strategy's (`context.ts`), asked in each half.
 *
 * Nothing in here knows how a model is reached. That is deliberate, and it is
 * also what lets another harness load this file: the provider machinery pulls
 * in pi-ai subpaths that a foreign loader cannot resolve, and a step does not
 * need any of it.
 */

import {
	type AssistantMessage,
	type JsonObject,
	type Tool,
	type ToolCall,
	type Usage,
	validateToolCall,
} from "@earendil-works/pi-ai";
import { applyAction, doorCall, recordStep, refusedAction, triesToEnd, yieldsTurn } from "./actions.ts";
import type { Action } from "./app.ts";
import { contextOf, type Shown } from "./context.ts";
import { seen, settle } from "./inbox.ts";
import { overheadTokens, systemPrompt } from "./prompt.ts";
import { traceStep } from "./record.ts";
import { estimateTokens, REFUSED, STALL_STOP, stall } from "./render.ts";
import { isSpeaking } from "./roles.ts";
import { observe } from "./tokens.ts";
import { captureFrame, type Frame } from "./trajectory.ts";
import { holdSilentEnd } from "./turn.ts";
import type { Workspace } from "./workspace.ts";

export interface StepReport {
	step: number;
	/** The text new to the model this step — see `BegunStep.prompt`. */
	prompt: string;
	/** What the request carried in messages, kept transcript included. */
	promptTokens: number;
	thinking: string;
	text: string;
	actions: Action[];
	/**
	 * The step made no tool calls, which is the only way a turn ends.
	 *
	 * There were two ways once: this, and speaking. Speaking no longer hands
	 * the floor back — an agent should be able to say what it is doing and carry
	 * on doing it — so the second path is gone, and with it the question of which
	 * kind of ending a run had.
	 */
	idle: boolean;
	/**
	 * The agent has posted to the person, this step or any earlier one. What a
	 * run's ending is called turns on it — see `runEnded`.
	 */
	spoke: boolean;
	/**
	 * The most-repeated recent action and how many times it recurred identically,
	 * as `stall` counts it after this step's actions are on the record.
	 */
	stall: { repeats: number; label: string };
	/** Windows whose rendered block moved since the previous prompt. */
	damaged: string[];
	/** Estimated tokens this prompt shares, byte for byte, with the previous one. */
	reusablePrefixTokens: number;
	/** ... as a fraction of the whole prompt body. */
	reusablePrefixShare: number;
	usage?: Usage;
}

/**
 * The word for a run that ended because the agent stopped calling tools.
 *
 * Two kinds of that ending, and the difference is worth keeping for a
 * benchmark: an agent that reported before it stopped finished, and an agent
 * that stopped without ever saying anything produced an empty turn. It used to
 * be told apart by which of two paths ended the run; it is told apart now by
 * whether the run ever spoke — and said here, once, so that every runtime says
 * the same word for the same ending.
 */
export function settledOutcome(spoke: boolean): "done" | "idle" {
	return spoke ? "done" : "idle";
}

/**
 * Why a run is over after this step, or null while it goes on.
 *
 * Two ways for the world to end a run. The agent yields — a turn with no tool
 * calls is the end of the turn, and the only end there is. Or the agent
 * circles: the render has warned it for several steps, and if it is still
 * repeating one call with one result, stopping is cheaper than the rest of the
 * step budget — better a clean early stop than a 60-step melt that fails
 * anyway. A runtime that owns its loop breaks on this; one that borrows a loop
 * aborts it.
 */
export function runEnded(report: Pick<StepReport, "idle" | "spoke" | "stall">): string | null {
	if (report.idle) return settledOutcome(report.spoke);
	if (report.stall.repeats >= STALL_STOP) return `looping: ${report.stall.label} ×${report.stall.repeats}`;
	return null;
}

/**
 * What the model answered, in the three parts a step records.
 *
 * pi-ai's assistant content is a list of blocks of three kinds; every runtime
 * that hands one to `finishStep` has to sort them, and two of them did, each
 * in its own words. Text blocks join with a newline, as pi's own `contentText`
 * joins them.
 */
export function splitAssistant(content: AssistantMessage["content"]): {
	text: string;
	thinking: string;
	calls: ToolCall[];
} {
	const parts = Array.isArray(content) ? content : [];
	const text: string[] = [];
	const thinking: string[] = [];
	const calls: ToolCall[] = [];
	for (const block of parts) {
		if (block.type === "text") text.push(block.text);
		else if (block.type === "thinking") thinking.push(block.thinking);
		else if (block.type === "toolCall") calls.push(block);
	}
	return { text: text.join("\n"), thinking: thinking.join("\n"), calls };
}

/** What `beginStep` produced, and `finishStep` completes: what the model is shown, and the step's bookkeeping. */
export interface BegunStep extends Shown {
	step: number;
	/** Where the inbox ended when the screen was drawn: what the step, once taken, has seen. */
	inbox: number;
	systemPrompt: string;
	frame: ReturnType<typeof captureFrame>;
	startedAt: number;
}

/**
 * The first half of a step: everything that happens before the model is asked.
 *
 * Split out from `step` so that a harness which does its own asking — a pi
 * extension, say, where pi owns the model call — takes a step the same way this
 * loop does. The two halves share one record of what a step is: the screen the
 * model saw, what changed since the last one, where the cache marks went, and
 * the frame the trajectory keeps. Mutates the workspace (what arrived in the
 * inbox, damage stamps, the cache mark) but does not save it; `finishStep`
 * does, so an inference that fails leaves the workspace exactly where it was.
 */
export function beginStep(ws: Workspace): BegunStep {
	const config = ws.data.config;
	const stepNumber = ws.data.step + 1;
	ws.stepSoFar = [];
	// What arrived since the last step is drawn into its windows first, so the
	// screen the model decides on is the world as it now stands.
	const inbox = settle(ws);
	const shown = contextOf(ws).begin(ws, stepNumber);
	// Captured before anything is applied: this is the screen the model decided on.
	const frame = captureFrame(ws, stepNumber);
	const system = systemPrompt(config.apps, config.instructions ?? undefined, config.features);
	frame.promptTokens = shown.total;
	frame.systemTokens = estimateTokens(system);
	return { ...shown, step: stepNumber, inbox, systemPrompt: system, frame, startedAt: Date.now() };
}

/** What the model did with the screen: its answer as the provider returned it, and the calls as applied or rejected. */
export interface StepOutcome {
	message: AssistantMessage;
	actions: Action[];
	/**
	 * What the step cost over every request it made, where it made more than
	 * one: answers the output limit cut or that said nothing, and the one that
	 * stood. Left out, the message's own usage. The message keeps its own,
	 * because it is kept for the next request, and pi-ai reads the last answer's
	 * usage as the size of the prompt so far when it fits the output limit to
	 * the window: an answer carrying two 550k-token requests let every request
	 * after it write one token, against a 1M window (2026-11-30).
	 */
	spent?: Usage;
}

/**
 * The second half: record the step, save the workspace, keep the frame and the
 * trace. Everything the loop remembers about a step is written here, so a step
 * taken by another harness leaves the same record as one taken by `step`.
 */
export async function finishStep(ws: Workspace, begun: BegunStep, outcome: StepOutcome): Promise<StepReport> {
	const { step: stepNumber, sent: prompt, frame, damaged } = begun;
	const { message, actions } = outcome;
	const { text, thinking, calls } = splitAssistant(message.content);
	const usage = outcome.spent ?? message.usage;

	await recordStep(ws, stepNumber, text, actions, thinking);
	// A rejected call spoke to nobody: the note is `applyCall`'s own, below.
	if (
		actions.some(
			(action) => isSpeaking(ws.data.config.apps, action) && !action.note.startsWith(`${action.name} rejected:`),
		)
	) {
		ws.data.spoke = true;
	}
	const spoke = ws.data.spoke ?? false;
	// A step with no calls ends the turn, unless the person's last message is
	// still unanswered: then it is held open, as `wait` is refused. So is a step
	// whose every call was refused and whose ending was refused before the verb
	// ran — by its schema or the repeat guard: it did nothing either. (A `wait`
	// the turn itself refused has said why, and holds as it did.)
	const apps = ws.data.config.apps;
	const endRefused = (action: Action) =>
		triesToEnd(apps, action) && (action.note.startsWith(REFUSED) || action.note.startsWith(`${action.name} rejected:`));
	const silent = calls.length === 0 || (actions.some(endRefused) && actions.every((action) => refusedAction(action)));
	const held = silent && (ws.data.held?.step === stepNumber || holdSilentEnd(ws));
	const ended = (calls.length === 0 && !held) || actions.some((action) => yieldsTurn(apps, action));

	// What the next step should be shown again, kept before the save so a
	// transcript and the step it belongs to land in the store together.
	contextOf(ws).finish(ws, begun, outcome);
	seen(ws, begun.inbox);
	ws.data.step = stepNumber;
	// What the provider counted for what was estimated, while both are at hand:
	// one request's count, however many the step made. A picture is counted by
	// the provider and not by the estimate, so a step that carried one says
	// nothing about how text is counted.
	const one = message.usage;
	if (one && ws.data.tokens && !begun.messages.some(carriesImage)) {
		const { apps, instructions, features } = ws.data.config;
		ws.data.tokens = observe(ws.data.tokens, {
			overhead: overheadTokens(apps, instructions, features),
			screen: begun.total,
			counted: one.input + one.cacheRead + one.cacheWrite,
		});
	}
	// What of a screen sent whole no window was budgeted for: the next screen is
	// handed that much less. Under a record the messages are not one screen, and
	// the last whole one stands.
	if (ws.data.tokens && contextOf(ws).mode === "fresh") {
		const windows = frame.windows.reduce((sum, win) => sum + (win.onScreen ? win.tokens : 0), 0);
		ws.data.tokens = { ...ws.data.tokens, chrome: Math.max(0, begun.total - windows) };
	}
	ws.save();
	if (usage) ws.recordUsage(usage);
	const reusablePrefixTokens = begun.reused;
	const reusablePrefixShare = begun.total ? begun.reused / begun.total : 0;
	const full: Frame = {
		...frame,
		thinking,
		text,
		actions,
		ended,
		damaged,
		reusablePrefixTokens,
		reusablePrefixShare,
		context: {
			mode: contextOf(ws).mode,
			sent: estimateTokens(prompt),
			painted: begun.painted,
		},
		...(usage
			? {
					usage: {
						input: usage.input,
						output: usage.output,
						cacheRead: usage.cacheRead,
						cacheWrite: usage.cacheWrite,
						cost: usage.cost.total,
					},
				}
			: {}),
		...(message.responseId ? { responseId: message.responseId } : {}),
	};
	ws.appendFrame(full);

	// The trajectory: the screen the model saw, what it did, and what it cost —
	// one self-contained record per step. A no-op unless a trace dir is configured.
	traceStep({
		step: stepNumber,
		prompt,
		thinking,
		text,
		calls: calls.map((c) => ({ name: c.name, arguments: c.arguments as Record<string, unknown> })),
		actions: actions.map((a) => ({ name: a.name, note: a.note })),
		usage: usage
			? {
					input: usage.input,
					output: usage.output,
					cacheRead: usage.cacheRead,
					cacheWrite: usage.cacheWrite,
					cost: usage.cost.total,
				}
			: undefined,
		...(message.responseId ? { responseId: message.responseId } : {}),
		ms: Date.now() - begun.startedAt,
		damaged,
		prefixShare: reusablePrefixShare,
		promptTokens: begun.total,
		// The same frame the workspace keeps, so a trajectory carried out of a
		// container can be replayed *and* watched, not just measured.
		frame: full,
	});

	return {
		step: stepNumber,
		prompt,
		promptTokens: begun.total,
		thinking,
		text,
		actions,
		idle: ended,
		spoke,
		stall: stall(ws),
		damaged,
		reusablePrefixTokens,
		reusablePrefixShare,
		usage,
	};
}

function carriesImage(message: BegunStep["messages"][number]): boolean {
	return Array.isArray(message.content) && message.content.some((block) => block.type === "image");
}

/**
 * Apply one call the model made, and say what happened.
 *
 * Validation is here rather than in the caller because a call that fails its
 * schema is still a step the agent took: it is recorded as a rejection, in the
 * journal and the report, rather than thrown away.
 */
export async function applyCall(ws: Workspace, tools: Tool[], call: ToolCall): Promise<Action> {
	// An installed app called by its name goes through the door, and the note
	// says how it was read, so the next call can be written that way.
	const door = tools.some((tool) => tool.name === call.name) ? undefined : doorCall(ws.data.config.apps, call);
	if (door) {
		const action = await applyCall(ws, tools, door);
		return { ...action, note: `${action.note} [read as app(app="${call.name}", input=…)]` };
	}
	let args: JsonObject;
	try {
		args = validateToolCall(tools, call);
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		return {
			name: call.name,
			arguments: call.arguments,
			note: `${call.name} rejected: ${message}`,
		};
	}
	const result = await applyAction(ws, { ...call, arguments: args });
	return { name: call.name, arguments: args, note: result.note };
}
