/** Model wiring, on top of pi's LLM layer.
 *
 * pi owns provider catalogs, auth resolution and the wire protocols, so this is
 * thin: resolve a model from the built-in catalog, and offer a scripted `faux`
 * provider for offline runs.
 *
 * `faux` matters more here than in a normal harness: the interesting behaviour
 * of this experiment is *what the workspace looks like after N steps*, and that
 * can be exercised without an API key by queueing scripted turns
 * (`bottega script <ws> '...'`).
 */

import type { FauxTurn } from "@bottega/core/faux.ts";
import type { TokenScale } from "@bottega/core/tokens.ts";
import {
	type ModelWindow,
	modelBound as modelBoundOf,
	type ScreenRun,
	screenBudget as screenBudgetOf,
	type WorkspaceConfig,
} from "@bottega/core/workspace.ts";
import { tokenPrior } from "@bottega/host/tokens.ts";
import { outputCap } from "@bottega/loop/loop.ts";
import { withPrecisionFloor } from "@bottega/loop/routing.ts";
import { runtimeOf } from "@bottega/loop/runtime.ts";
import {
	type Api,
	type FauxContentBlock,
	fauxAssistantMessage,
	fauxProvider,
	fauxText,
	fauxThinking,
	fauxToolCall,
	getSupportedThinkingLevels,
	type JsonObject,
	type Model,
	type Models,
	type MutableModels,
	parseJsonWithRepair,
} from "@earendil-works/pi-ai";
import { builtinModels } from "@earendil-works/pi-ai/providers/all";
import { withLiveCatalogs } from "./catalog.ts";
import { chatgptCredentials, nameChatGPT } from "./chatgpt.ts";
import { registerCustom } from "./providers.ts";

export { MAX_OUTPUT_TOKENS, outputCap } from "@bottega/loop/loop.ts";
export { withoutPrecisionFloor } from "@bottega/loop/routing.ts";

/** Offline provider id: responses come from the workspace's script queue. */
export const FAUX_PROVIDER = "faux";
const FAUX_MODEL = "faux";

export class ModelError extends Error {}

export interface Target {
	models: Models;
	model: Model<Api>;
}

/** The one store, so every collection this process makes reads the same logins. */
const credentials = chatgptCredentials();

/**
 * A `Models` collection with every provider pi ships registered — and every one
 * this machine has been told about, and the ChatGPT login Codex holds.
 *
 * Both, in one call, because everything downstream asks the same question of it:
 * `resolveTarget` looks a workspace's model up here, the app's picker lists what
 * is here, and an endpoint you have to remember to register separately is one
 * that works in the picker and fails in the loop.
 */
export function allModels(): MutableModels {
	const models = builtinModels({ credentials });
	nameChatGPT(models);
	registerCustom(models);
	// And whatever the services themselves last said. pi's catalog is generated
	// into a build and shipped, so on its own this list is as fresh as the pinned
	// dependency and no fresher; `refreshCatalog` is what keeps it current, and
	// this reads what that left on disk.
	withLiveCatalogs(models);
	return models;
}

/** One model a session can run on now, as `bottega models --json` prints it for a host to offer. */
export interface Listed {
	provider: string;
	/** The provider's name, where it has one besides its id. */
	providerName?: string;
	/** The model's id at its provider: a session opens on `provider` and this. */
	id: string;
	name?: string;
	contextWindow: number;
	/** The reasoning levels it takes, pi's menu in bottega's spelling; one without reasoning takes `off` alone. */
	thinking: string[];
	/** The settings' default, `defaults.provider` and `defaults.model`. */
	default?: true;
}

/**
 * The models a session can open on now: those of every provider that has a
 * key or a login here (pi's `getAvailable`), or of the one named. The
 * offline provider is not among them; it runs only what a script queued.
 */
export async function listAvailable(
	models: Models,
	saved: { provider?: string; model?: string },
	providerId?: string,
): Promise<Listed[]> {
	const available = await models.getAvailable(providerId);
	return available
		.filter((model) => model.provider !== FAUX_PROVIDER)
		.map((model) => {
			const providerName = models.getProvider(model.provider)?.name;
			return {
				provider: model.provider,
				...(providerName && providerName !== model.provider ? { providerName } : {}),
				id: model.id,
				...(model.name && model.name !== model.id ? { name: model.name } : {}),
				contextWindow: model.contextWindow,
				thinking: getSupportedThinkingLevels(model),
				...(saved.provider === model.provider && saved.model === model.id ? { default: true as const } : {}),
			};
		});
}

/**
 * What the catalog knows of a configuration's model, or null when it knows
 * nothing worth trusting.
 *
 * A `baseUrl` points a catalogued name at a server nobody here has asked. The
 * id may say `claude-opus-5` and the endpoint may be a proxy in front of a
 * 32k model; the catalog is describing the provider's own service, not that
 * one. Treat it as unknown, because the two mistakes are not symmetrical —
 * keeping a reserve costs tokens, and trusting a window that is not there
 * kills the run at the first crowded turn.
 */
export function knownModel(config: WorkspaceConfig): ModelWindow | null {
	if (config.provider === FAUX_PROVIDER || !config.model || runtimeOf(config).baseUrl) return null;
	return allModels().getModel(config.provider, config.model) ?? null;
}

/**
 * Whose tokens a configuration's requests are counted in, as the machine's
 * record of them is keyed: `<provider>/<model>`. Null for the offline provider,
 * whose counts are made up and would teach a session nothing true.
 */
export function tokenModel(config: WorkspaceConfig): string | null {
	if (config.provider === FAUX_PROVIDER || !config.model) return null;
	return `${config.provider}/${config.model}`;
}

/**
 * The screen budget for a configuration: the smaller of what was asked for and
 * what the model can hold, with the model read from bottega's own catalog, in
 * the model's tokens — as a session has counted them, or else as the machine
 * last learned them or the model's family was measured. The arithmetic is
 * core's; this is only the lookup.
 */
export function screenBudget(config: WorkspaceConfig, overheadTokens: number, tokens?: TokenScale | null): number {
	return screenBudgetOf(screenRun(config, tokens), overheadTokens);
}

/** Where the model, not the context asked for, sizes a configuration's screen: both bounds, or null (core's `modelBound`). */
export function modelBound(
	config: WorkspaceConfig,
	overheadTokens: number,
	tokens?: TokenScale | null,
): { policy: number; model: number } | null {
	return modelBoundOf(screenRun(config, tokens), overheadTokens);
}

function screenRun(config: WorkspaceConfig, tokens?: TokenScale | null): ScreenRun {
	const counted = tokenModel(config);
	const model = knownModel(config);
	return {
		contextBudget: config.contextBudget,
		// What the reply needs room for is what a request asks for, not the
		// catalog's whole allowance: OpenRouter lists qwen3.8-27b's as 235,929
		// of its 262,144, and kept whole it left a 64k session a quarter of
		// its screen.
		model: model?.maxTokens ? { ...model, maxTokens: outputCap(model.maxTokens) } : model,
		tokens: tokens ?? (counted ? tokenPrior(counted) : null),
	};
}

export function resolveTarget(config: WorkspaceConfig, script = "", next?: () => string | undefined): Target {
	if (config.provider === FAUX_PROVIDER) return fauxTarget(script, next);

	if (!config.model) {
		throw new ModelError(
			`workspace has no model set — pi has no per-provider default, pick one with \`bottega models ${config.provider}\``,
		);
	}
	const models = allModels();
	if (!models.getProvider(config.provider)) {
		throw new ModelError(`unknown provider '${config.provider}' — \`bottega models\` lists the available ones`);
	}
	const found = models.getModel(config.provider, config.model);
	if (!found) {
		throw new ModelError(
			`unknown model '${config.model}' for provider '${config.provider}' — ` +
				`\`bottega models ${config.provider}\` lists the available ones`,
		);
	}
	const { baseUrl } = runtimeOf(config);
	const routed = withPrecisionFloor(config.provider, found);
	const model = baseUrl ? { ...routed, baseUrl } : routed;
	return { models, model };
}

// -- faux provider ------------------------------------------------------------

/**
 * Parse one scripted turn. Recognised lines:
 *
 *     think: I should look around first
 *     text: opening a shell
 *     action: open {"app": "shell"}
 *     json: {"thinking": "...", "text": "...", "calls": [{"name": "open", "arguments": {}}]}
 *     stop: length
 *     stop: error the provider's words
 *
 * `action:` is spelled that way because that is what the tools are here.
 * `stop:` is how the turn ended, when not as its calls say: `length` is an
 * answer the provider cut at the output limit, `error` a request it failed.
 *
 * The first three are for humans to write. `json:` is the lossless form the
 * trajectory recorder emits and `bottega replay` consumes: the line-oriented
 * spellings eat leading whitespace, which is fine for a hand-written script and
 * fatal for a replay meant to reproduce a recording byte for byte.
 */
export function parseFauxScript(text: string): FauxContentBlock[] {
	const blocks: FauxContentBlock[] = [];
	for (const line of text.split(/\r?\n/)) {
		const match = /^\s*(think|text|action|tool_call|json):\s*(.*)$/.exec(line);
		if (!match) continue;
		const [, kind, rest = ""] = match;
		if (kind === "think") {
			blocks.push(fauxThinking(rest));
		} else if (kind === "text") {
			blocks.push(fauxText(rest));
		} else if (kind === "json") {
			let turn: FauxTurn;
			try {
				turn = parseJsonWithRepair<FauxTurn>(rest);
			} catch (error) {
				throw new ModelError(`faux script: 'json:' turn is not valid JSON: ${rest} (${String(error)})`);
			}
			if (turn.thinking) blocks.push(fauxThinking(turn.thinking));
			if (turn.text) blocks.push(fauxText(turn.text));
			for (const call of turn.calls ?? []) {
				blocks.push(fauxToolCall(call.name, (call.arguments ?? {}) as JsonObject));
			}
		} else {
			const space = rest.indexOf(" ");
			const name = space < 0 ? rest : rest.slice(0, space);
			const rawArgs = space < 0 ? "{}" : rest.slice(space + 1).trim() || "{}";
			let args: JsonObject;
			try {
				args = parseJsonWithRepair<JsonObject>(rawArgs);
			} catch (error) {
				throw new ModelError(`faux script: arguments for '${name}' are not valid JSON: ${rawArgs} (${String(error)})`);
			}
			blocks.push(fauxToolCall(name, args));
		}
	}
	return blocks;
}

/** One scripted turn as the provider would return it. */
function fauxTurn(script: string) {
	const blocks = parseFauxScript(script);
	const content: FauxContentBlock[] = blocks.length
		? blocks
		: [fauxText("(faux: no scripted turns left — queue one with `bottega script <workspace> '...'`)")];
	const stop = /^\s*stop:\s*(length|error)\s*(.*)$/m.exec(script);
	return fauxAssistantMessage(content, {
		stopReason:
			(stop?.[1] as "length" | "error" | undefined) ??
			(content.some((block) => block.type === "toolCall") ? "toolUse" : "stop"),
		...(stop?.[1] === "error" ? { errorMessage: stop[2] || "faux: the request failed" } : {}),
	});
}

/** How many times one step may ask the scripted provider again. */
const FAUX_ASKS = 8;

/**
 * The scripted provider for one step: the step's turn, and — should the step
 * ask again, as it does an answer cut short — the next ones, from `next`.
 */
function fauxTarget(script: string, next?: () => string | undefined): Target {
	const faux = fauxProvider({ provider: FAUX_PROVIDER, models: [{ id: FAUX_MODEL, reasoning: true }] });
	faux.setResponses([
		fauxTurn(script),
		...Array.from({ length: next ? FAUX_ASKS : 0 }, () => () => fauxTurn(next?.() ?? "")),
	]);
	const models = allModels();
	models.setProvider(faux.provider);
	const model = models.getModel(FAUX_PROVIDER, FAUX_MODEL);
	if (!model) throw new ModelError("failed to register the faux provider");
	return { models, model };
}
