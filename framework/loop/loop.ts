/** One step of the loop, for any host that runs its own.
 *
 * The whole point in ten lines:
 *
 *     render the workspace  ->  one inference  ->  apply the actions
 *
 * bottega steps through this, and so can any other host: what a provider
 * does wrong — a dropped stream, ninety seconds of silence, an answer cut at
 * the output limit, a refusal to route — is the same wherever the loop runs,
 * and each was paid for once. What differs between hosts is handed in as a
 * `Driver`: where the model comes from, and how the screen is sized for it.
 *
 * What the context handed to the model holds is the context strategy's to say
 * (`core/src/context.ts`): by default exactly one user message — this turn's
 * screenshot — so the prompt cannot grow with time, only with screen size.
 * Continuity lives in the windows: the tabs an editor holds open, the directory
 * a file manager is sitting in, the conversation in the chat window.
 */

import { toolsFor } from "@bottega/core/actions.ts";
import type { Action } from "@bottega/core/app.ts";
import { placeCacheMarks } from "@bottega/core/marks.ts";
import { overheadTokens } from "@bottega/core/prompt.ts";
import { applyCall, beginStep, finishStep, runEnded, type StepReport, splitAssistant } from "@bottega/core/step.ts";
import { refused } from "@bottega/core/tokens.ts";
import { type Workspace, WorkspaceError } from "@bottega/core/workspace.ts";
import {
	type Api,
	type AssistantMessage,
	type AssistantMessageEventStream,
	type Context,
	isContextOverflow,
	type Model,
	type Models,
	type RetryPolicy,
	retryAssistantCall,
	type ThinkingLevel,
	type Usage,
} from "@earendil-works/pi-ai";
import { runtimeOf, THINKING_LEVELS } from "./runtime.ts";

/** The model a step asks, and the catalog that streams it. */
export interface Target {
	models: Models;
	model: Model<Api>;
	/** The key to send, when the catalog does not hold one for the provider. */
	apiKey?: string;
}

/**
 * What a host hands the loop: what is its own about a step. Everything else —
 * the retries, the watchdog, what an answer that is no answer looks like — is
 * the loop's, the same in every host.
 */
export interface Driver {
	/** The model this step asks. Called after the screen is drawn; a throw fails the step before anything is asked. */
	target(ws: Workspace): Target;
	/**
	 * Before the screen is drawn: a session opened under a model it has not
	 * counted for — new, reopened from before counts were kept, or switched —
	 * is sized for that model first. Absent, the screen stays as it is.
	 */
	ready?(ws: Workspace): void;
	/** Size the screen again as it stands: after the provider refused one as too large, and the count took the refusal. */
	fit?(ws: Workspace): void;
	/** After a step that stood: keep what it taught about the model, and size the next screen by it. */
	refit?(ws: Workspace): void;
	/** The model to ask again after a failure a change of route mends, or null: OpenRouter's precision floor. */
	reroute?(model: Model<Api>, error: string | undefined): Model<Api> | null;
	/** What a person here does to make the screen smaller, said when it no longer fits. */
	smaller?(ws: Workspace): string;
}

/** The most a turn may write, reasoning included: room for a long file, not for a runaway. */
export const MAX_OUTPUT_TOKENS = 32_000;

/** What one request lets the model write: its own allowance, up to `MAX_OUTPUT_TOKENS`. */
export function outputCap(maxTokens: number): number {
	return Math.min(maxTokens, MAX_OUTPUT_TOKENS);
}

export interface SessionResult {
	/** The last step actually taken. */
	steps: number;
	/** Why the session ended: `done`, `idle`, `steps_exhausted`, `looping: …`, `inference_error: …`. */
	outcome: string;
}

/**
 * Step until the agent yields, the budget runs out, or it starts circling.
 *
 * This lives here rather than in the CLI because *when a run ends* is a property
 * of the harness, not of one command. The world says when the agent has ended
 * a run — by yielding, or by circling — and names the ending (`runEnded`), so
 * that a run under pi ends the same way and says the same word. What is this
 * loop's own is the failure it alone can see: an inference error must not
 * wedge the run, because a benchmark waits out its whole timeout on a dead
 * process, so the loop exits cleanly and lets the caller report.
 */
/** How many times one step is asked again after the provider fails it, and the waits between. */
const INFERENCE_RETRIES = 4;
const RETRY_DELAYS_MS: readonly number[] = [5_000, 15_000, 45_000, 90_000];

let retryDelays = RETRY_DELAYS_MS;

/** Stand in for the waits between one step's tries, or `null` for the real ones: a test does not wait ninety seconds. */
export function setRetryDelays(ms: readonly number[] | null): void {
	retryDelays = ms ?? RETRY_DELAYS_MS;
}

/**
 * How many times a step whose every answer was cut is tried again, with the
 * failure on the screen. Each try is up to `retries + 1` answers at the output
 * limit, so at the provider-failure allowance a stuck step wrote twenty of
 * them — $1.60 of reasoning on qwen3.8-27b, an order of magnitude more on a
 * frontier model — for an answer the screen note rarely changes.
 */
const CUT_RETRIES = 1;

/**
 * The most answers at the output limit one step may cost, over every try of
 * it, whatever else fails between them. Counting tries alone let a provider
 * failure in the middle restart the count: a deepseek trial on 2026-10-26
 * could have written seventeen.
 */
const MAX_CUT_ANSWERS = 8;

/** Every answer to one step was cut at the output limit: the step failed, not the provider. */
export class CutShortError extends WorkspaceError {}

export async function runSession(
	ws: Workspace,
	driver: Driver,
	options: { limit: number; onStep?: (report: StepReport) => void; signal?: AbortSignal },
): Promise<SessionResult> {
	let steps = 0;
	let outcome = "steps_exhausted";
	// A try the provider failed spends one of the run's steps, as it did when
	// the retry was this loop going round, and a run with none left is not
	// asked again: its ending is the budget's, not the failure's.
	const spent = new AbortController();
	const signal = options.signal ? AbortSignal.any([options.signal, spent.signal]) : spent.signal;
	for (let i = 0; i < options.limit; i += 1) {
		let report: StepReport;
		try {
			report = await stepWithRetries(ws, driver, signal, undefined, () => {
				i += 1;
				if (i >= options.limit) spent.abort();
			});
		} catch (error) {
			if (!signal.aborted) outcome = `inference_error: ${error instanceof Error ? error.message : String(error)}`;
			break;
		}
		steps = report.step;
		options.onStep?.(report);
		const ended = runEnded(report);
		if (ended) {
			outcome = ended;
			break;
		}
	}
	return { steps, outcome };
}

/**
 * Wait `ms`, or until `signal` fires: a person who stops the agent is not
 * kept for the rest of a wait that can be ninety seconds.
 */
function pause(ms: number, signal?: AbortSignal): Promise<void> {
	return new Promise((done) => {
		if (signal?.aborted) return done();
		const over = () => {
			clearTimeout(timer);
			signal?.removeEventListener("abort", over);
			done();
		};
		const timer = setTimeout(over, ms);
		signal?.addEventListener("abort", over, { once: true });
	});
}

/**
 * One step, asked again when the provider fails it: what a run and a session
 * with a person in it both take their steps through.
 *
 * It was the headless run's alone, and a session's turn ended on the first
 * failure: on 2026-11-12 two of seven long-running sessions were lost to one
 * "Request timed out." that a run would have carried through.
 *
 * `onRetry` hears each retry before its wait, in a sentence for whoever is
 * watching. A stop — `signal` — ends the wait at once and the step is not
 * asked again; that, and a step out of tries, throw what `step` threw.
 */
export async function stepWithRetries(
	ws: Workspace,
	driver: Driver,
	signal?: AbortSignal,
	onProgress?: (progress: Progress) => void,
	onRetry?: (said: string) => void,
): Promise<StepReport> {
	for (;;) {
		let report: StepReport;
		try {
			report = await step(ws, driver, signal, onProgress);
		} catch (error) {
			// A step that was stopped did not fail, and nobody is waiting for it.
			if (signal?.aborted) throw error;
			const message = error instanceof Error ? error.message : String(error);
			// A provider that refused or dropped one request has not ended the
			// work: the workspace is untouched, so the step is asked again, with
			// the failure on the screen so the retry is not the identical request.
			// A screen that no longer fits is not a provider failure, and is not
			// retried. Measured on Terminal-Bench 4.0 (2026-09-16): five of 48 runs
			// ended on one of these — a content filter, a torn stream, a provider
			// error, ninety seconds of silence — where pi and Claude Code carry on.
			const failures = (ws.data.inferenceFailures?.count ?? 0) + 1;
			// A step the limit has cut once is a step that writes to the limit: any
			// failure of it after that is held to the cut's allowance.
			const cuts = ws.data.cutAnswers?.step === ws.data.step + 1 ? ws.data.cutAnswers.count : 0;
			const cutShort = error instanceof CutShortError || cuts > 0;
			const allowance = cutShort ? CUT_RETRIES : INFERENCE_RETRIES;
			if (failures > allowance || cuts >= MAX_CUT_ANSWERS) throw error;
			// A screen the provider would not take is retried smaller: the request
			// drops by a third and the windows stand down to fit, which is what a
			// person does when told "too long". With the model's tokens counted,
			// the refusal is a ceiling the session keeps, because the next step's
			// refit would otherwise size the screen straight back to what failed.
			if (message.includes("no longer fits")) {
				const before = ws.data.viewport.budget;
				const { apps, instructions, features } = ws.data.config;
				if (ws.data.tokens && driver.fit) {
					ws.data.tokens = refused(ws.data.tokens, overheadTokens(apps, instructions, features), before, 16_000);
					driver.fit(ws);
				} else {
					ws.data.viewport.budget = Math.max(16_000, Math.floor(before * 0.66));
					if (ws.data.viewport.room) ws.data.viewport.room = Math.floor(ws.data.viewport.room * 0.66);
				}
				console.error(
					`! the provider refused the screen as too large; budget ${before} → ${ws.data.viewport.budget} for the retry`,
				);
			}
			ws.data.inferenceFailures = { count: failures, last: message, step: ws.data.step };
			ws.save();
			// A provider is given time to come back; a step cut short is not waiting on anyone.
			const delay = cutShort ? 0 : (retryDelays[failures - 1] ?? 60_000);
			// Out loud, into the run's log: a retry that leaves no trace looks like
			// an agent that stopped thinking (2026-09-18, a run that lost its last
			// minutes this way and was killed at the cap).
			console.error(
				`! inference failed (${message.slice(0, 600)}) — retry ${failures} of ${INFERENCE_RETRIES} in ${delay / 1000}s`,
			);
			// What failed, without the advice `step` adds after its dash for when
			// the failure is the last word: "say anything to try the step again"
			// is not what to tell someone while it is being tried again.
			const what = (message.split(" — ")[0] ?? message).slice(0, 200);
			onRetry?.(`${what} — trying again ${delay ? `in ${delay / 1000}s` : "now"}, retry ${failures} of ${allowance}`);
			await pause(delay, signal);
			if (signal?.aborted) throw error;
			continue;
		}
		if (ws.data.inferenceFailures) {
			delete ws.data.inferenceFailures;
			ws.save();
		}
		return report;
	}
}

/**
 * How long the provider may stay *silent* before the call is treated as dead.
 *
 * Silence, not total duration. The first version of this was a 180s cap on the
 * whole call, which is wrong in both directions: a stalled connection can hold
 * one open for hours, and a real answer can legitimately take longer than that.
 * Measured on the session that prompted it: the agent was writing a document, the
 * response streamed 732 chunks over **256 seconds**, and the longest gap between
 * chunks was 0.6s. A cap would have killed it four minutes in, every time.
 *
 * `BOTTEGA_IDLE_TIMEOUT_MS` overrides it.
 */
function idleTimeoutMs(): number {
	// Read per call, not once at import: a constant frozen at module load cannot be
	// overridden by anything that happens afterwards, which includes every test
	// that would like this to fire in two seconds rather than ninety.
	return Number(process.env.BOTTEGA_IDLE_TIMEOUT_MS) || 90_000;
}

/**
 * What a step is doing right now, for a front end that wants to say so.
 *
 * Two states, and the type is the argument: either a tool call has a name — in
 * which case *that* is what is happening — or the model is producing text
 * nobody will read, which is thinking whatever the stream calls it.
 *
 * There used to be more. `calling` and `acting` distinguished the model writing
 * out `sh pytest -q` from the shell running it, which is a fact about the
 * harness and not about the work: it is one wait, and by far the longer half is
 * the writing. `writing` distinguished prose from reasoning, which matters to
 * nobody either — the only thing a person ever sees is what the agent posts into
 * the conversation, so loose prose is the model muttering to itself.
 */
export interface Progress {
	/** Characters of thinking, prose and tool arguments so far. */
	chars: number;
	/** The tool this step is on, from the moment the provider names it. */
	action?: string;
	arguments?: Record<string, unknown>;
}

/**
 * What the stream has got to, named as early as the provider names it.
 *
 * A tool call is *mostly* the wait for the model to write it: the arguments of
 * an `sh` or a `write` are the bulk of a step's latency, and the action at the
 * end takes milliseconds. So the moment the partial message says which tool this
 * is, that is what the step is doing — reporting a character count until the
 * call lands describes the typing rather than the work.
 *
 * The count comes from the deltas themselves, not from `partial`, which
 * reported 53 characters for two and a half minutes: the growing text of a tool
 * call lives on the event's `delta` and lands in `partial` only when the block
 * closes. A progress line that does not move is worse than none — it says
 * "stuck" rather than "working".
 */
function progressOf(
	event: { type: string; delta?: string; contentIndex?: number; partial?: { content?: unknown[] } },
	before: number,
): Progress {
	const chars = before + (typeof event.delta === "string" ? event.delta.length : 0);
	if (!event.type.startsWith("toolcall")) return { chars };
	const block = event.partial?.content?.[event.contentIndex ?? -1] as
		| { name?: string; arguments?: Record<string, unknown> }
		| undefined;
	return { chars, action: block?.name, arguments: block?.arguments };
}

/**
 * One model call, streamed, with a watchdog on the gaps between events.
 *
 * Streamed, though only the finished message is used. Two things need the
 * events: a watchdog that can tell a working call from a dead one, and a
 * caller that would like to say which it is while it happens. Neither is
 * possible from a promise that resolves once, at the end. `starved` says the
 * watchdog ended the call, which the message itself cannot: it only says
 * `aborted`, and a person's stop looks the same.
 */
async function streamWithWatchdog(
	open: (watchdog: AbortSignal) => AssistantMessageEventStream,
	onProgress?: (progress: Progress) => void,
): Promise<{ message: AssistantMessage; starved: boolean }> {
	const watchdog = new AbortController();
	let starved = false;
	const stream = open(watchdog.signal);
	const bark = () =>
		setTimeout(() => {
			starved = true;
			watchdog.abort();
		}, idleTimeoutMs());
	let timer = bark();
	let chars = 0;
	try {
		for await (const event of stream) {
			clearTimeout(timer);
			timer = bark();
			const progress = progressOf(event, chars);
			chars = progress.chars;
			onProgress?.(progress);
		}
		return { message: await stream.result(), starved };
	} finally {
		clearTimeout(timer);
	}
}

/** The message without its pictures, for a model that takes text only. */
function textOnly<M extends { content: unknown }>(message: M): M {
	if (!Array.isArray(message.content)) return message;
	const content = (message.content as { type: string }[]).filter((block) => block.type !== "image");
	return { ...message, content };
}

/** One thinking level below `level`, never below minimal: a model that always reasons refuses off. */
function lessThinking(level: ThinkingLevel | null): ThinkingLevel | null {
	const at = level ? THINKING_LEVELS.indexOf(level) : -1;
	return at > 1 ? (THINKING_LEVELS[at - 1] as ThinkingLevel) : level;
}

/**
 * Whether an answer is one the output limit cut. The provider says so with
 * `length`, or does not: a deepseek-v4.1-flash trial on 2026-10-26 wrote
 * answers of 32,000 tokens that stopped as calls, each a half-written `write`
 * or `notes_add`. An answer that reached the limit was stopped by it, whatever
 * it is called, and a call it carries may have been cut anywhere — a string
 * cut short still parses.
 */
function cutShort(message: AssistantMessage, limit: number): boolean {
	return message.stopReason === "length" || message.usage.output >= limit;
}

/**
 * Whether an answer said nothing and did nothing — no call, no text, reasoning
 * at most — though it stopped as finished, short of the output limit.
 */
function saysNothing(message: AssistantMessage, limit: number): boolean {
	if (message.stopReason !== "stop" || cutShort(message, limit)) return false;
	return message.content.every((block) => block.type === "thinking" || (block.type === "text" && !block.text.trim()));
}

/** Two calls' usage as one: what a step that asked more than once cost. */
function addUsage(a: Usage, b: Usage): Usage {
	return {
		input: a.input + b.input,
		output: a.output + b.output,
		cacheRead: a.cacheRead + b.cacheRead,
		cacheWrite: a.cacheWrite + b.cacheWrite,
		totalTokens: a.totalTokens + b.totalTokens,
		cost: {
			input: a.cost.input + b.cost.input,
			output: a.cost.output + b.cost.output,
			cacheRead: a.cost.cacheRead + b.cost.cacheRead,
			cacheWrite: a.cost.cacheWrite + b.cost.cacheWrite,
			total: a.cost.total + b.cost.total,
		},
	};
}

/** A provider that started answering and then lost the connection: worth asking again. */
function brokenStream(message: AssistantMessage): boolean {
	return (
		message.stopReason === "error" &&
		/stream error|h2 protocol|ECONNRESET|socket hang up|upstream error|terminated|network error/i.test(
			message.errorMessage ?? "",
		)
	);
}

export async function step(
	ws: Workspace,
	driver: Driver,
	signal?: AbortSignal,
	onProgress?: (progress: Progress) => void,
): Promise<StepReport> {
	const config = ws.data.config;
	const tools = toolsFor(config.apps);
	driver.ready?.(ws);
	const begun = beginStep(ws);

	const target = driver.target(ws);
	const { models, apiKey } = target;
	let { model } = target;

	// A model that cannot look at a picture is not sent one; the screen's own
	// line for it says what it is missing.
	const sees = (model as { input?: string[] }).input?.includes("image") ?? false;
	const messages = sees ? begun.messages : begun.messages.map(textOnly);
	const context: Context = { systemPrompt: begun.systemPrompt, messages, tools };
	// A rate limit or a dropped connection should not end a conversation. pi
	// classifies which failures are worth repeating and owns the backoff.
	const runtime = runtimeOf(config);
	const retry: RetryPolicy = { enabled: runtime.retries > 0, maxRetries: runtime.retries, baseDelayMs: 1000 };
	let starved = false;
	let thinking = runtime.thinking;
	const ask = () =>
		retryAssistantCall(
			async () => {
				const streamed = await streamWithWatchdog(
					(watchdog) =>
						models.streamSimple(model, context, {
							sessionId: `bottega:${ws.name}`,
							...(apiKey ? { apiKey } : {}),
							// Where a provider offers a socket and a stream, the stream. The
							// ChatGPT plan's backend offers both, and through this machine's
							// proxy a socket-first request went unanswered past 90 s, twice, while
							// the stream answered in 6 s (2026-10-28).
							transport: "sse",
							...(thinking ? { reasoning: thinking } : {}),
							// A turn is a few tool calls; what a model may write is bounded so
							// the request's ceiling is the prompt plus this, not the prompt plus
							// the model's whole output allowance. Left unset, a provider added
							// its own default and refused an 85k-token screen against a
							// million-token window as "exceeded the context window".
							maxTokens: outputCap(model.maxTokens),
							// So a person can stop a turn that is already in flight. Waiting for
							// the model to finish before noticing is not an interrupt, it is a
							// promise to interrupt later.
							signal: signal ? AbortSignal.any([signal, watchdog]) : watchdog,
							// The screen's cache marks, which pi-ai's converters drop (`core/src/marks.ts`).
							onPayload: (payload) => placeCacheMarks(context.messages, payload),
						}),
					onProgress,
				);
				starved = streamed.starved;
				return streamed.message;
			},
			retry,
			undefined,
		);
	let assistant = await ask();
	// OpenRouter serves this model at no precision on the host's floor — every
	// closed model, which names none — and refuses rather than routing past it.
	// The floor is a preference, so the step is asked again without it.
	const routed = assistant.stopReason === "error" ? (driver.reroute?.(model, assistant.errorMessage) ?? null) : null;
	if (routed) {
		model = routed;
		console.error(`! no ${model.id} endpoint at fp8 or finer; OpenRouter routes it from here on`);
		assistant = await ask();
	}
	// A stream that broke mid-answer is not an answer, and pi's retry does not
	// see it — the call "succeeded" with an error inside. The workspace is
	// untouched, so the step is asked again, a few times, before giving up.
	// Measured on one evening: five of seven deepseek runs died to one.
	for (let attempt = 1; attempt <= runtime.retries && brokenStream(assistant) && !signal?.aborted; attempt += 1) {
		await new Promise((done) => setTimeout(done, 1000 * attempt));
		assistant = await ask();
	}
	const limit = outputCap(model.maxTokens);
	// An answer that says nothing and does nothing, short of the limit, is not
	// an answer either: it would end the turn as if the agent had finished. On
	// Terminal-Bench (2026-10-26) a deepseek-v4.1-flash trial's fourth answer
	// was reasoning alone, stopped mid-sentence at 1,189 tokens, and the run
	// ended with nothing written. It is asked once more, at the same thinking —
	// the length did not stop it — and a second like it stands as the end.
	const unanswered: Usage[] = [];
	if (saysNothing(assistant, limit) && !signal?.aborted) {
		unanswered.push(assistant.usage);
		console.error(
			`! an answer with no call and no text (${assistant.usage.output} tokens), short of the output limit — asking again`,
		);
		assistant = await ask();
	}
	// An answer cut at the output limit is not an answer. Reasoning that never
	// reached an action would end the turn as if the agent had finished, and a
	// call cut mid-way carries arguments that stop wherever the limit fell — a
	// file written half. Nothing has been applied yet, so the step is asked
	// again, out loud, and what the cut answers cost is kept on the one that
	// stands. Measured on Terminal-Bench (2026-10-26): all four qwen3.8-27b
	// trials that died did so on one step of 32,000 reasoning tokens.
	const cut: Usage[] = [];
	let cuts = ws.data.cutAnswers?.step === begun.step ? ws.data.cutAnswers.count : 0;
	// For this step only, one level less thinking once it has been cut: the cut
	// was the thinking. A step tried again after a cut starts there.
	if (cuts) thinking = lessThinking(runtime.thinking);
	while (cutShort(assistant, limit) && !signal?.aborted) {
		cuts += 1;
		ws.data.cutAnswers = { step: begun.step, count: cuts };
		cut.push(assistant.usage);
		if (cut.length > runtime.retries || cuts >= MAX_CUT_ANSWERS) break;
		thinking = lessThinking(runtime.thinking);
		console.error(
			`! answer cut at the output limit (${assistant.usage.output} tokens) before any action — asking again (${cut.length} of ${runtime.retries}) at thinking ${thinking ?? "off"}`,
		);
		assistant = await ask();
	}
	const written = assistant.usage.output;
	const standing = !cutShort(assistant, limit);
	// What the step's other answers cost goes on its bill, not on the answer in
	// hand, which keeps its own (`StepOutcome.spent` says why). The answer in
	// hand is the last of `cut` when it too was cut.
	const earlier = [...(standing ? cut : cut.slice(0, -1)), ...unanswered];
	const spent = () => earlier.reduce(addUsage, assistant.usage);
	if (!standing) {
		// Paid for whether or not a step comes of it: a run's bill reads this record.
		ws.recordUsage(spent());
		throw new CutShortError(
			`the answer was cut at the output limit (${written} tokens) ${cut.length} times before any action, ${cuts} in all for this step — the workspace is untouched`,
		);
	}
	// "Off" is sent as no effort at all, which a model that always reasons
	// refuses outright — on 2026-10-24, four of the eight models measured on
	// OpenRouter (gpt-6-astra, gpt-6.1-sol, claude-sonnet-5.5, claude-opus-5.5).
	// The nearest thing to off is the lowest level, kept for the session.
	if (!thinking && assistant.stopReason === "error" && /reasoning is mandatory/i.test(assistant.errorMessage ?? "")) {
		thinking = "minimal";
		config.runtime = { ...config.runtime, thinking };
		console.error(`! ${model.id} always reasons; reasoning set to minimal for this session`);
		assistant = await ask();
	}
	if (assistant.stopReason === "error" || assistant.stopReason === "aborted") {
		// The watchdog, not a person. Said plainly, because the shape of this
		// failure from the outside is silence: the request is open, nothing
		// arrives, and without a name for it the session looks like an agent that
		// has stopped thinking rather than a provider that has stopped answering.
		if (starved && !signal?.aborted) {
			throw new WorkspaceError(
				`${config.provider} went quiet for ${idleTimeoutMs() / 1000}s mid-answer — the workspace is untouched, so say anything to try the step again`,
			);
		}
		// Overflow is the one failure this design is supposed to prevent, so name it
		// for what it is rather than reporting a generic provider error.
		if (isContextOverflow(assistant, model.contextWindow)) {
			// The provider's own words go in: what it called an overflow is not
			// always one (2026-09-18, a 76k-token screen against a 1M window).
			const smaller = driver.smaller?.(ws) ?? "lower the context budget or shrink a window";
			throw new WorkspaceError(
				`the screen no longer fits in ${model.contextWindow} tokens — ${smaller} (provider: ${assistant.errorMessage ?? "no message"})`,
			);
		}
		// The workspace is untouched, so recovery is always: fix, then retry.
		throw new WorkspaceError(
			`inference ${assistant.stopReason}: ${assistant.errorMessage ?? "no error message from the provider"}`,
		);
	}

	// The step stands: what cut it before is behind it.
	delete ws.data.cutAnswers;
	const { calls } = splitAssistant(assistant.content);
	const actions: Action[] = [];
	for (const call of calls) {
		// Said before the tool runs — the same sentence as while it was being
		// written, because from the outside it is the same thing still happening.
		onProgress?.({ chars: 0, action: call.name, arguments: call.arguments as Record<string, unknown> });
		actions.push(await applyCall(ws, tools, call));
	}

	// A turn with no tool calls is the end of the turn, and the only end there is.
	//
	// There used to be a `done` tool, and it was a tool for the harness's benefit
	// rather than the agent's: something had to tell the loop to stop spending.
	// But a model that has finished already signals it the way every model does —
	// it stops calling tools — and making it also remember a verb bought nothing
	// and cost a failure mode: the run that does the work and then burns its step
	// budget because nobody said the word.
	//
	// The text of that turn is *not* a message. Text and thinking are the same
	// thing here — neither has a window, so neither exists for anyone but the
	// model. Posting into the conversation is the only way to speak, because saying something is an
	// action taken in an app, like everything else the agent does.
	const report = await finishStep(ws, begun, {
		message: assistant,
		actions,
		...(earlier.length ? { spent: spent() } : {}),
	});
	driver.refit?.(ws);
	return report;
}
