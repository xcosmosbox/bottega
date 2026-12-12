/** What a new session starts with, decided once for the desktop and the command line.
 *
 * The desktop and the headless command each made a workspace of their own, and
 * the two drifted: the same setting spelled twice is two defaults, and the
 * settings file grew keys — a default provider and model — that neither ever
 * read. So the config is made here, from what was chosen, then what the
 * settings file says, then what the front end decides for itself.
 *
 * One thing a front end does decide for itself, on purpose: the reasoning
 * effort, `off` for the command, which the bench runs without a `--thinking`
 * flag, so its baseline is measured with reasoning off, and `medium` for the
 * desktop, where a person is waiting on the answer and wants it thought about.
 * The context it leaves alone: a session nobody gave a size gets its model's
 * whole window, as pi gives one, since the screen is drawn again from the apps
 * at whatever size it is given.
 */

import { existsSync, mkdirSync } from "node:fs";
import { resolve } from "node:path";
import { DEFAULT_APPS } from "@bottega/apps/index.ts";
import { bootstrapWorkspace } from "@bottega/core/actions.ts";
import { getApp, missingConfig } from "@bottega/core/app.ts";
import { type CachePrices, COMPACT_SCREEN, keepsRecord, snapshotScreen } from "@bottega/core/context.ts";
import { FEATURES, isFeature } from "@bottega/core/features.ts";
import { overheadTokens } from "@bottega/core/prompt.ts";
import { scaleOf, startCount, type TokenScale } from "@bottega/core/tokens.ts";
import {
	DEFAULT_CONTEXT_BUDGET,
	type Order,
	steadyBudget,
	type Workspace,
	type WorkspaceConfig,
} from "@bottega/core/workspace.ts";
import { bottegaStore } from "@bottega/host/store.ts";
import { rememberTokens, tokenPrior } from "@bottega/host/tokens.ts";
import type { Runtime, Thinking } from "@bottega/loop/runtime.ts";
import { FAUX_PROVIDER, knownModel, modelBound, screenBudget, tokenModel } from "./models.ts";
import { type Settings, settingsFile } from "./settings.ts";

export class ConfigError extends Error {}

/** What was chosen for a session, by a flag or a dialog. Everything absent is defaulted. */
export interface WorkspaceChoice {
	provider?: string;
	model?: string | null;
	baseUrl?: string | null;
	thinking?: Thinking | null;
	workdir: string;
	apps?: string[];
	order?: Order;
	retries?: number;
	contextBudget?: number;
	instructions?: string | null;
	/** Features to turn on, by name; an unknown name is a `ConfigError`. */
	features?: string[];
}

/** What a front end decides for itself: the model when neither the choice nor the settings say, and the rest whenever the choice does not. */
export interface OwnDefaults {
	/** The context when nothing chose one; absent, the model's whole window, as pi gives one. */
	contextBudget?: number;
	thinking: Thinking;
	/** A last resort for the provider: what the keys on this machine suggest, if anything. */
	suggest?: () => { provider: string; model?: string | null } | null;
}

function pickTarget(
	choice: WorkspaceChoice,
	defaults: Settings["defaults"],
	suggest: OwnDefaults["suggest"],
): { provider: string; model: string | null } {
	if (choice.provider) {
		// The offline provider has one model, so nobody should have to name it.
		const fallback = choice.provider === FAUX_PROVIDER ? FAUX_PROVIDER : null;
		return { provider: choice.provider, model: choice.model ?? fallback };
	}
	if (defaults.provider) return { provider: defaults.provider, model: choice.model ?? defaults.model ?? null };
	const suggested = suggest?.();
	if (suggested) return { provider: suggested.provider, model: choice.model ?? suggested.model ?? null };
	throw new ConfigError(
		`no provider to run on — pass one (\`bottega models\` lists them), set defaults.provider in ${settingsFile()}, ` +
			"or add a key for one",
	);
}

/** Merge a choice, the settings and the front end's own defaults into one config. */
export function newWorkspaceConfig(choice: WorkspaceChoice, settings: Settings, own: OwnDefaults): WorkspaceConfig {
	const { provider, model } = pickTarget(choice, settings.defaults, own.suggest);
	const thinking = choice.thinking ?? own.thinking;
	// The choice beats the bench's `BOTTEGA_APPS`, which beats what the settings
	// say, which beats the whole standard set.
	const named = process.env.BOTTEGA_APPS?.split(",")
		.map((app) => app.trim())
		.filter(Boolean);
	const base = named?.length ? named : (settings.defaults.apps ?? [...DEFAULT_APPS]);
	const apps = [...new Set(choice.apps ?? base)];
	const instructions = choice.instructions ?? null;
	// Only ever chosen for the one session — `--feature`, a host's `features`,
	// a bench's arm — and never a setting: each is an experiment against the
	// one procedure (`core/src/features.ts`).
	const features = choice.features ?? [];
	const unknown = features.filter((name) => !isFeature(name));
	if (unknown.length) {
		throw new ConfigError(
			`no feature named ${unknown.join(", ")} — the features are ${Object.keys(FEATURES).join(", ")}`,
		);
	}
	const runtime: Runtime = {
		baseUrl: choice.baseUrl ?? null,
		thinking: thinking === "off" ? null : thinking,
		retries: choice.retries ?? 3,
	};
	// A size picked for this session, else the settings', else the front end's; else, below, the model's whole window.
	const size = choice.contextBudget ?? settings.defaults.context ?? own.contextBudget;
	const config: WorkspaceConfig = {
		provider,
		model,
		runtime,
		workdir: resolve(choice.workdir),
		apps,
		order: choice.order ?? "stable",
		contextBudget: size ?? DEFAULT_CONTEXT_BUDGET,
		instructions: instructions?.trim() ? instructions : null,
		...(features.length ? { features: features.filter(isFeature) } : {}),
	};
	if (size === undefined) config.contextBudget = defaultContext(config);
	return config;
}

/** The context a session works within when nothing chose one: its model's whole window, as pi gives one, else `DEFAULT_CONTEXT_BUDGET`. */
export function defaultContext(config: WorkspaceConfig): number {
	return knownModel(config)?.contextWindow ?? DEFAULT_CONTEXT_BUDGET;
}

/**
 * How much screen a configuration affords: what was asked for, clamped by what
 * the model can hold. Recomputed whenever either changes, which is what makes
 * the context size something you can turn on a session that already exists —
 * the screen is a projection of the apps, not a record of them, so it can
 * simply be projected again at a different size.
 */
export function screenFor(config: WorkspaceConfig, tokens?: TokenScale | null): number {
	const screen = screenBudget(config, overheadTokens(config.apps, config.instructions, config.features), tokens);
	// The windows take half the room and the record the rest, but under a host's fresh screen.
	if (!keepsRecord(config.features)) return screen;
	// A screen is a compaction, and small whatever the context.
	return Math.min(snapshotScreen(screen, tokens?.chrome ?? 0), COMPACT_SCREEN);
}

/**
 * What the model's provider charges a token, in dollars, from the catalog's
 * prices: of its prefix cache read back, and written, where a provider with no
 * charge of its own for writing is paid its input price; and of what the model
 * writes. None where the model or its prices are not known: a local model.
 */
export function cachePricesOf(config: WorkspaceConfig): CachePrices | undefined {
	const cost = (
		knownModel(config) as { cost?: { input: number; output: number; cacheRead: number; cacheWrite: number } } | null
	)?.cost;
	if (!cost) return undefined;
	const write = cost.cacheWrite > 0 ? cost.cacheWrite : cost.input;
	if (!(write > 0)) return undefined;
	return { read: Math.max(0, cost.cacheRead) / 1e6, write: write / 1e6, output: Math.max(0, cost.output) / 1e6 };
}

/**
 * The room the context leaves for messages: the whole screen the session
 * would draw every step under a fresh screen, its chrome included. Kept
 * as it is rather than read back from the windows' budget, which is held
 * steady around its target and moves with the chrome: on H2's DeepSeek week
 * at 32k the room was 6% over what the budget gave back.
 */
function roomFor(config: WorkspaceConfig, tokens?: TokenScale | null): number | undefined {
	if (!keepsRecord(config.features)) return undefined;
	const screen = screenBudget(config, overheadTokens(config.apps, config.instructions, config.features), tokens);
	return screen + (tokens?.chrome ?? 0);
}

/** The viewport's room, or none, as `roomFor` sizes it. */
function setRoom(ws: Workspace, config: WorkspaceConfig, tokens?: TokenScale | null): void {
	const room = roomFor(config, tokens);
	if (room === undefined) delete ws.data.viewport.room;
	else ws.data.viewport.room = room;
	const prices = keepsRecord(config.features) ? cachePricesOf(config) : undefined;
	if (prices === undefined) delete ws.data.viewport.cache;
	else ws.data.viewport.cache = prices;
	setBound(ws, config, tokens);
}

/**
 * Where the model's own window, not the context asked for, sizes the screen:
 * kept with the session's settings, and said once on stderr when it starts,
 * since a model that binds below the context usually means a catalog's
 * numbers moved (core's `modelBound`).
 */
function setBound(ws: Workspace, config: WorkspaceConfig, tokens?: TokenScale | null): void {
	const bound = modelBound(config, overheadTokens(config.apps, config.instructions, config.features), tokens);
	if (!bound) {
		delete ws.data.viewport.bound;
		return;
	}
	if (ws.data.viewport.bound === undefined) {
		console.error(
			`! ${config.provider}/${config.model} leaves a screen of ${bound.model} after its reply, ` +
				`under the ${bound.policy} a context of ${config.contextBudget ?? DEFAULT_CONTEXT_BUDGET} asks for`,
		);
	}
	ws.data.viewport.bound = bound.model;
}

/**
 * The room as a session's screen is sized now, for a front end that sizes the
 * screen itself (`screenFor`) rather than through `fitScreen`: a bench runner.
 * Without it the room is read back from the windows' budget.
 */
export function sizeRoom(ws: Workspace): void {
	setRoom(ws, ws.data.config, ws.data.tokens && scaleOf(ws.data.tokens));
}

/**
 * Count a workspace's tokens for the model it talks to now: carry on with the
 * count it has, or start one from what is known of the model when the model is
 * new to it. Says whether it started one, because a screen sized under another
 * model's count has to be sized again.
 */
export function countTokens(ws: Workspace): boolean {
	const model = tokenModel(ws.data.config);
	if (ws.data.tokens?.model === (model ?? undefined)) return false;
	if (model) ws.data.tokens = startCount(model, tokenPrior(model));
	else delete ws.data.tokens;
	return true;
}

/**
 * Size a workspace's screen as it stands: its setting, its model, and how the
 * model has been counting. `asked` is a person setting the size, which lifts a
 * ceiling a refusal set; `context` is what a front end takes the setting to be
 * when a session made before settings were recorded has none.
 */
export function fitScreen(ws: Workspace, options: { asked?: boolean; context?: number } = {}): void {
	countTokens(ws);
	if (options.asked && ws.data.tokens) delete ws.data.tokens.ceiling;
	const config = { ...ws.data.config, contextBudget: ws.data.config.contextBudget ?? options.context };
	ws.data.viewport.budget = screenFor(config, ws.data.tokens && scaleOf(ws.data.tokens));
	setRoom(ws, config, ws.data.tokens && scaleOf(ws.data.tokens));
}

/**
 * After a step: keep what it taught about the model for the next session, and
 * size the next screen by it, within the band that keeps a screen steady. A session made before settings were recorded has
 * no setting to hold to, so its screen stays what its front end made it.
 */
export function refitScreen(ws: Workspace): void {
	if (!ws.data.tokens) return;
	rememberTokens(ws.data.tokens);
	if (ws.data.config.contextBudget == null) return;
	ws.data.viewport.budget = steadyBudget(ws.data.viewport.budget, screenFor(ws.data.config, scaleOf(ws.data.tokens)));
	setRoom(ws, ws.data.config, scaleOf(ws.data.tokens));
	ws.save();
}

/**
 * A fresh session in `config.workdir`, its directory made and its apps checked
 * before anything is written — that each exists, and that each has what it
 * declared it needs, in the words core refuses with. Keyed by the working
 * directory, as every session is: one directory per project under the home.
 */
export async function createWorkspace(
	name: string,
	config: WorkspaceConfig,
	options: { bare?: boolean } = {},
): Promise<Workspace> {
	if (!existsSync(config.workdir)) mkdirSync(config.workdir, { recursive: true });
	const store = bottegaStore();
	for (const app of config.apps) {
		const missing = missingConfig(store, getApp(app)); // fail early on a typo, or on a token nobody gave
		if (missing.length) throw new ConfigError(`${app} needs ${missing.join(", ")} — set it up first`);
	}
	const ws = await bootstrapWorkspace(name, config, {
		store,
		budget: screenFor(config),
		cwd: config.workdir,
		bare: options.bare,
	});
	countTokens(ws);
	// The room and the cache's prices from the start, as `refitScreen` keeps them after each step.
	setRoom(ws, config, ws.data.tokens && scaleOf(ws.data.tokens));
	ws.save();
	return ws;
}
