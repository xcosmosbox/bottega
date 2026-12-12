/** A runtime with no machine: the apps that need one are refused, and the
 * agent is shown no directory it could not work in.
 *
 *     node --test src/machine.test.ts
 */

import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { bootstrapWorkspace, setApps } from "./actions.ts";
import { type AppDef, registerApps, replaceBuffer, runsOn } from "./app.ts";
import { memoryDisk } from "./disk.ts";
import { renderScreen } from "./render.ts";
import { envStore, type Store } from "./store.ts";

const shell: AppDef = {
	name: "shell",
	summary: "runs programs here",
	machine: true,
	verbs: [{ name: "sh", description: "Run one.", run: () => "ran" }],
};
const memo: AppDef = {
	name: "memo",
	summary: "a line kept in its window",
	openAtStart: "",
	verbs: [{ name: "keep", description: "Keep it.", run: () => "kept" }],
	open(_arg, win) {
		replaceBuffer(win, "remember the milk");
	},
};
registerApps(shell, memo);

const workdir = "/work";
const config = (apps: string[]) => ({ provider: "faux", model: "faux", workdir, apps, order: "stable" as const });
const nowhere = (): Store => ({ ...envStore("/bottega", {}), disk: memoryDisk(), machine: false });

describe("a runtime with no machine", () => {
	test("says which apps it can run", () => {
		assert.equal(runsOn(nowhere(), memo), true);
		assert.equal(runsOn(nowhere(), shell), false);
		assert.equal(runsOn(envStore("/bottega", {}), shell), true);
	});

	test("starts no session with an app that needs one", async () => {
		await assert.rejects(
			bootstrapWorkspace("s", config(["memo", "shell"]), { store: nowhere(), cwd: workdir }),
			/shell needs a machine, and this runtime has none/,
		);
	});

	test("adds no such app to a session it has", async () => {
		const ws = await bootstrapWorkspace("s", config(["memo"]), { store: nowhere(), cwd: workdir });
		await assert.rejects(setApps(ws, ["memo", "shell"]), /shell needs a machine/);
		assert.deepEqual(ws.data.config.apps, ["memo"]);
	});

	test("shows the agent its windows and no working directory", async () => {
		const ws = await bootstrapWorkspace("s", config(["memo"]), { store: nowhere(), cwd: workdir });
		const { text } = renderScreen(ws);
		assert.match(text, /remember the milk/);
		assert.doesNotMatch(text, /workdir/);
	});

	test("while a runtime with one still names it", async () => {
		const store = { ...envStore("/bottega", {}), disk: memoryDisk() };
		const ws = await bootstrapWorkspace("s", config(["memo", "shell"]), { store, cwd: workdir });
		assert.match(renderScreen(ws).text, /WORKSPACE · workdir \/work/);
	});
});
