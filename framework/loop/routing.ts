/** Where OpenRouter may send a request: the precision floor every host asks for.
 *
 * A host that resolves an OpenRouter model passes it through
 * `withPrecisionFloor`, and hands `withoutPrecisionFloor` to the loop as its
 * `reroute` (`loop.ts`), so a model nobody serves on the floor is asked again
 * without it.
 */

import type { Api, Model } from "@earendil-works/pi-ai";

/**
 * What every OpenRouter request asks for unless told otherwise: a provider
 * serving the model at fp8 or finer, with OpenRouter free to move between
 * those. Left to itself, OpenRouter sent 24% of qwen3.8-27b's calls and 52% of
 * deepseek-v4.1-flash's to 4-bit endpoints (2026-10-26, 3,600 calls), and
 * which precision a call got followed the hour. A model no provider serves at
 * a precision it names — every closed model reports none — is answered with a
 * 404, and `withoutPrecisionFloor` takes the floor off for it.
 */
const PRECISION_FLOOR = { quantizations: ["fp8", "fp16", "bf16", "fp32"] };

/** Models OpenRouter said it serves at no precision on the floor, this process. */
const unfloored = new Set<string>();

/**
 * OpenRouter's provider preferences (`provider` on the request: order, only,
 * quantizations, allow_fallbacks…): the precision floor, or what
 * `BOTTEGA_OPENROUTER_ROUTING` says as JSON, or with `default` none, leaving
 * OpenRouter to route. The variable is a bench's switch, not a setting:
 * OpenRouter spreads an open model over providers whose prices for the same
 * tokens differ up to 3×, so a measurement pins one
 * (`bench/terminal_bench/providers.toml`). pi-ai sends it on the
 * OpenAI-compatible API only, not on Anthropic's.
 */
export function withPrecisionFloor(provider: string, model: Model<Api>): Model<Api> {
	if (provider !== "openrouter") return model;
	const raw = process.env.BOTTEGA_OPENROUTER_ROUTING;
	if (raw === "default" || (!raw && unfloored.has(model.id))) return model;
	const compat = (model as { compat?: Record<string, unknown> }).compat ?? {};
	return { ...model, compat: { ...compat, openRouterRouting: raw ? JSON.parse(raw) : PRECISION_FLOOR } } as Model<Api>;
}

/**
 * The model to ask again when OpenRouter refused a request for having no
 * endpoint on the precision floor, or null for any other failure. The floor is
 * a preference: past the refusal the model is OpenRouter's to route, for the
 * rest of the process. A pin a bench asked for is not, and fails as it should.
 */
export function withoutPrecisionFloor(model: Model<Api>, error: string | undefined): Model<Api> | null {
	const compat = (model as { compat?: Record<string, unknown> }).compat;
	if (compat?.openRouterRouting !== PRECISION_FLOOR || !/no endpoints found.*quantization/i.test(error ?? "")) {
		return null;
	}
	unfloored.add(model.id);
	const { openRouterRouting: _, ...rest } = compat;
	return { ...model, compat: rest } as Model<Api>;
}
