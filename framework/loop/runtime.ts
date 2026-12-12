/** The loop's knobs on a workspace: where the call goes, how hard the model thinks, how often to retry.
 *
 * Core carries a workspace's `runtime` and never reads inside it, because what
 * a runtime needs to know about a model call is the runtime's business: pi
 * keeps its own retries and its own reasoning setting, and a field core spelled
 * out for bottega was a field pi had to fill in with a value nothing read. This
 * is the reading of that object by the loop bottega steps through (`loop.ts`),
 * with a default for whatever is absent.
 */

import type { WorkspaceConfig } from "@bottega/core/workspace.ts";
import type { ThinkingLevel } from "@earendil-works/pi-ai";

/** What `--thinking` and the desktop's picker take. A workspace stores `null` for off. */
export const THINKING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;
export type Thinking = (typeof THINKING_LEVELS)[number];

// A type, not an interface: a workspace carries it as `Record<string, unknown>`,
// which an interface without an index signature is not assignable to.
export type Runtime = {
	/** Overrides the model's endpoint: a proxy, a gateway, a self-hosted server. */
	baseUrl: string | null;
	thinking: ThinkingLevel | null;
	/** Attempts on a transient provider failure before a step fails. */
	retries: number;
};

/** A workspace's runtime knobs as the loop reads them; absent ones are its defaults. */
export function runtimeOf(config: WorkspaceConfig): Runtime {
	const given = (config.runtime ?? {}) as Partial<Runtime>;
	return {
		baseUrl: given.baseUrl ?? null,
		thinking: given.thinking ?? null,
		retries: given.retries ?? 3,
	};
}
