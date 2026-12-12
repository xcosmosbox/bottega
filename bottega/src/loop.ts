/** bottega's step: the shared loop (`@bottega/loop/loop.ts`), driven by bottega.
 *
 * The loop is the same in every host that runs its own; what is bottega's is
 * where a model comes from — the machine's keys, its custom endpoints, the
 * ChatGPT login, the faux provider's script in the session — and how a screen
 * is sized for it, by what earlier sessions on this machine taught about how
 * the model counts. This file hands those to the loop and keeps the names the
 * rest of bottega steps through.
 */

import type { StepReport } from "@bottega/core/step.ts";
import type { Workspace } from "@bottega/core/workspace.ts";
import * as loop from "@bottega/loop/loop.ts";
import { withoutPrecisionFloor } from "@bottega/loop/routing.ts";
import { countTokens, fitScreen, refitScreen } from "./config.ts";
import { FAUX_PROVIDER, resolveTarget } from "./models.ts";

export { CutShortError, type Progress, type SessionResult, setRetryDelays } from "@bottega/loop/loop.ts";

export const driver: loop.Driver = {
	target(ws) {
		const config = ws.data.config;
		const script = config.provider === FAUX_PROVIDER ? (ws.shiftScript() ?? "") : "";
		return resolveTarget(config, script, () => ws.shiftScript());
	},
	ready(ws) {
		if (countTokens(ws)) fitScreen(ws);
	},
	fit: (ws) => fitScreen(ws),
	refit: refitScreen,
	reroute: withoutPrecisionFloor,
	smaller: (ws) => `lower the context budget (\`bottega set ${ws.name} --context N\`) or shrink a window`,
};

export function runSession(
	ws: Workspace,
	options: { limit: number; onStep?: (report: StepReport) => void },
): Promise<loop.SessionResult> {
	return loop.runSession(ws, driver, options);
}

export function stepWithRetries(
	ws: Workspace,
	signal?: AbortSignal,
	onProgress?: (progress: loop.Progress) => void,
	onRetry?: (said: string) => void,
): Promise<StepReport> {
	return loop.stepWithRetries(ws, driver, signal, onProgress, onRetry);
}

export function step(
	ws: Workspace,
	signal?: AbortSignal,
	onProgress?: (progress: loop.Progress) => void,
): Promise<StepReport> {
	return loop.step(ws, driver, signal, onProgress);
}
