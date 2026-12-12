/** bottega in a Cloudflare Durable Object.
 *
 * A host is a loop, a store, and whatever it shows a person
 * (`docs/architecture.md`). The loop is the one bottega steps through
 * (`@bottega/loop`), driven by a model the Worker names and a key it hands
 * over. The store is the object's: sessions written on its SQLite
 * (`disk.ts`), the Worker's secrets, and no machine — an app that runs
 * programs or works on files is refused, and an app that asks a service does
 * so with `fetch`. What a person sees is the embedding Worker's to draw; it
 * reads the conversation and the frames here.
 *
 * Nothing in this file imports workerd. What it asks of the object is its
 * storage, so the same host runs, and is tested, on Node with `node:sqlite`.
 */

import { join } from "node:path";
import { type ActionResult, bootstrapWorkspace, personActs } from "@bottega/core/actions.ts";
import { type AppEvent, fetched, setSend, type Turn } from "@bottega/core/app.ts";
import { notify } from "@bottega/core/inbox.ts";
import { personSays, transcript } from "@bottega/core/roles.ts";
import type { StepReport } from "@bottega/core/step.ts";
import type { Store } from "@bottega/core/store.ts";
import { Workspace, type WorkspaceConfig, WorkspaceError } from "@bottega/core/workspace.ts";
import { type Driver, runSession } from "@bottega/loop/loop.ts";
import { withoutPrecisionFloor, withPrecisionFloor } from "@bottega/loop/routing.ts";
import type { Models, ToolCall } from "@earendil-works/pi-ai";
import { builtinModels } from "@earendil-works/pi-ai/providers/all";
import { type Storage, sqliteDisk } from "./disk.ts";

/** Where the sessions are filed. A name, not a directory: nothing here is on a machine's files. */
const ROOT = "/bottega";
/** The working directory a session is filed under. The agent is never shown it: there is no machine to work in. */
const WORKDIR = "/bottega/work";
/** The steps one run may take before it stops, done or not. */
export const DEFAULT_STEP_LIMIT = 20;

/** How a session that does not exist yet is made: a model and the apps it has, the rest defaulted. */
export type NewSession = Pick<WorkspaceConfig, "provider" | "model" | "apps"> &
	Partial<Omit<WorkspaceConfig, "workdir">>;

export interface HostOptions {
	/** The object's storage: `ctx.storage`. */
	storage: Storage;
	/** How a new session is made. A session that exists keeps the config it was made with. */
	config: NewSession;
	/** The session's name. One object usually holds one session, and one is enough. */
	name?: string;
	/** The screen's budget in tokens, for a session made here. Core's default otherwise. */
	budget?: number;
	/** What the store answers for a secret, by id (`slack-token`): the Worker's secrets, as the apps need them. */
	secrets?: Record<string, string>;
	/** The apps' settings that are not secrets, by app. */
	settings?: Record<string, Record<string, unknown>>;
}

export interface RunOptions {
	/** The models to reach. pi's built-in catalog, which includes every OpenRouter model pi knew, unless given. */
	models?: Models;
	/** The key for the session's provider. A Worker passes its secret; nothing here reads an environment. */
	apiKey?: string;
	/** The most steps this run may take. */
	limit?: number;
	signal?: AbortSignal;
	onStep?: (report: StepReport) => void;
}

export interface RunResult {
	/** The step the session is on when the run ends. */
	steps: number;
	/** Why the run ended: `done`, `idle`, `looping: …`, `steps_exhausted`, `inference_error: …`, or `running`. */
	outcome: string;
}

export class Host {
	/** Anything the person or the world did, counted, so a run that ended can see it was not the last word. */
	private heard = 0;
	/** What had been heard when the last screen was drawn: what the agent has seen, and may have answered. */
	private shown = 0;
	private running: Promise<RunResult> | undefined;

	readonly ws: Workspace;

	private constructor(ws: Workspace) {
		this.ws = ws;
	}

	/** Open the object's session, or make it if this object has never held one. */
	static async open(options: HostOptions): Promise<Host> {
		// There are no programs here to run `curl`, and nothing else in this
		// isolate wants one: every request an app makes goes by `fetch`.
		setSend(fetched);
		const store = storeOf(sqliteDisk(options.storage), options.secrets ?? {}, options.settings ?? {});
		const name = options.name ?? "main";
		const made = store.disk?.stat(join(Workspace.projectDir(store, WORKDIR), name, "workspace.json"));
		const ws = made
			? Workspace.open(store, name, WORKDIR)
			: await bootstrapWorkspace(
					name,
					{ order: "stable", ...options.config, workdir: WORKDIR },
					{ store, cwd: WORKDIR, ...(options.budget ? { budget: options.budget } : {}) },
				);
		return new Host(ws);
	}

	/** The person said something. It lands in the conversation, where the next step reads it. */
	say(text: string): void {
		personSays(this.ws, text);
		this.ws.save();
		this.heard += 1;
	}

	/** The person's hand on an app, through the same verb the agent would call. */
	async act(call: ToolCall): Promise<ActionResult> {
		const result = await personActs(this.ws, call);
		this.ws.save();
		this.heard += 1;
		return result;
	}

	/** Something happened that the agent should look at. The window it names says what. */
	notify(app: string, event: AppEvent): void {
		notify(this.ws, app, event);
		this.heard += 1;
	}

	/** Everything said in the session, oldest first. */
	conversation(): Turn[] {
		return transcript(this.ws);
	}

	/** Every frame the session recorded, oldest first: what a front end scrubs through. */
	frames<T>(): T[] {
		return this.ws.frames<T>();
	}

	/**
	 * Step until the agent yields, the budget runs out, or it circles. A second
	 * call while one runs does not start another loop over the same workspace:
	 * it answers `running`, and the run in progress takes what was said, since
	 * it does not stop on an ending that came before the last thing heard.
	 */
	async run(options: RunOptions = {}): Promise<RunResult> {
		if (this.running) return { steps: this.ws.data.step, outcome: "running" };
		this.running = this.loop(options);
		try {
			return await this.running;
		} finally {
			this.running = undefined;
		}
	}

	private async loop(options: RunOptions): Promise<RunResult> {
		const driver = driverOf(options.models ?? builtinModels(), options.apiKey, () => {
			this.shown = this.heard;
		});
		const limit = options.limit ?? DEFAULT_STEP_LIMIT;
		const first = this.ws.data.step;
		for (;;) {
			const left = limit - (this.ws.data.step - first);
			const { outcome } = await runSession(this.ws, driver, {
				limit: left,
				...(options.onStep ? { onStep: options.onStep } : {}),
				...(options.signal ? { signal: options.signal } : {}),
			});
			// Words that arrived while the last step was being taken were not on
			// its screen, so the agent has not answered them yet: the run goes on.
			const unanswered =
				this.heard !== this.shown && !outcome.startsWith("inference_error") && !options.signal?.aborted;
			if (!unanswered || this.ws.data.step - first >= limit) return { steps: this.ws.data.step, outcome };
		}
	}
}

/**
 * The loop's driver here: the model the session names, from the catalog the
 * Worker hands over, with the key it hands over. There is no count of a
 * model's tokens kept between sessions, as bottega keeps one on a machine, so
 * the screen stays the budget it was made with; `drawn` hears each screen
 * before it is drawn.
 */
function driverOf(models: Models, apiKey: string | undefined, drawn: () => void): Driver {
	return {
		ready: drawn,
		target(ws) {
			const { provider, model: id } = ws.data.config;
			const found = id ? models.getModel(provider, id) : undefined;
			if (!found) throw new WorkspaceError(`no model '${id ?? ""}' for provider '${provider}'`);
			return { models, model: withPrecisionFloor(provider, found), ...(apiKey ? { apiKey } : {}) };
		},
		reroute: withoutPrecisionFloor,
		smaller: () => "open the session with a smaller budget",
	};
}

/**
 * A store on the object's disk that answers from what the Worker handed it.
 * It cannot be written to: a person sets a secret with `wrangler secret put`,
 * not through the agent.
 */
function storeOf(
	disk: Store["disk"],
	secrets: Record<string, string>,
	settings: Record<string, Record<string, unknown>>,
): Store {
	return {
		root: ROOT,
		disk,
		machine: false,
		secret: (id) => secrets[id],
		secrets: (prefix) => Object.keys(secrets).filter((id) => id.startsWith(prefix)),
		config: (app) => settings[app] ?? {},
	};
}
