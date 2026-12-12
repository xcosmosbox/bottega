/** What a session is written on: the machine's files, and a disk that is not
 * them — the same session, step for step, with nothing on the machine.
 *
 *     node --test src/disk.test.ts
 */

import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, test } from "node:test";
import { bootstrapWorkspace, personActs } from "./actions.ts";
import { type AppDef, ctxOf, registerApps, replaceBuffer, shared } from "./app.ts";
import { type Disk, files, memoryDisk } from "./disk.ts";
import { listen, notify, unseen } from "./inbox.ts";
import { envStore } from "./store.ts";
import { Workspace } from "./workspace.ts";

const roots: string[] = [];
after(() => {
	for (const root of roots) rmSync(root, { recursive: true, force: true });
});

function scratch(): string {
	const root = mkdtempSync(join(tmpdir(), "bottega-disk-"));
	roots.push(root);
	return root;
}

/** A counter that keeps its count where the session keeps it, as an app would. */
const tally: AppDef = {
	name: "tally",
	summary: "a count kept beside the session",
	openAtStart: "",
	verbs: [
		{
			name: "bump",
			description: "Count one more.",
			run: (_args, ctx) => {
				const count = shared(join(ctx.dataDir("session"), "count.json"), () => ({ n: 0 }), ctx.disk);
				return `now ${count.update((value) => ++value.n)}`;
			},
		},
	],
	open(_arg, win, ctx) {
		const count = shared(join(ctx.dataDir("session"), "count.json"), () => ({ n: 0 }), ctx.disk);
		replaceBuffer(win, `count ${count.read().n}`);
	},
};
registerApps(tally);

const bump = { type: "toolCall" as const, id: "u1", name: "tally_bump", arguments: {} };

/** What every disk owes core, said once and asked of each. */
function behaves(name: string, make: () => { disk: Disk; root: string }): void {
	describe(name, () => {
		test("reads back what was written, whole, and nothing where nothing was", () => {
			const { disk, root } = make();
			const path = join(root, "a", "b.json");
			assert.equal(disk.read(path), undefined);
			assert.equal(disk.stat(path), undefined);
			disk.write(path, "one");
			disk.write(path, "two");
			assert.equal(disk.read(path), "two");
			assert.equal(disk.stat(path)?.size, 3);
			assert.deepEqual(disk.list(join(root, "a")), ["b.json"]);
			assert.deepEqual(disk.list(join(root, "nowhere")), []);
		});

		test("grows a log, and reads it from an offset in bytes", () => {
			const { disk, root } = make();
			const path = join(root, "log.jsonl");
			disk.append(path, "é\n");
			disk.append(path, "b\n");
			assert.equal(disk.read(path), "é\nb\n");
			assert.equal(new TextDecoder().decode(disk.readFrom(path, 3)), "b\n");
			assert.equal(disk.readFrom(path, 99).byteLength, 0);
			assert.equal(disk.readFrom(join(root, "none"), 0).byteLength, 0);
		});

		test("takes a directory away with what is under it", () => {
			const { disk, root } = make();
			disk.write(join(root, "s", "x"), "x");
			disk.write(join(root, "s", "y", "z"), "z");
			disk.write(join(root, "sibling"), "kept");
			disk.remove(join(root, "s"));
			assert.equal(disk.read(join(root, "s", "y", "z")), undefined);
			assert.deepEqual(disk.list(join(root, "s")), []);
			assert.equal(disk.read(join(root, "sibling")), "kept");
			disk.remove(join(root, "never"));
		});

		test("runs a session: created, stepped on, saved, opened again", async () => {
			const { disk, root } = make();
			const store = { ...envStore(root, {}), disk };
			const workdir = join(root, "project");
			const ws = await bootstrapWorkspace(
				"s1",
				{ provider: "faux", model: "faux", workdir, apps: ["tally"], order: "stable" },
				{ store, cwd: workdir },
			);
			await personActs(ws, bump);
			await personActs(ws, bump);
			ws.appendFrame({ step: 1 });
			ws.save();

			const again = Workspace.open(store, "s1", workdir);
			assert.equal(again.windows.length, ws.windows.length);
			assert.deepEqual(again.frames(), [{ step: 1 }]);
			assert.deepEqual(
				Workspace.sessions(store, workdir).map((session) => session.id),
				["s1"],
			);
			assert.deepEqual(Workspace.projectRoots(store), [workdir]);
			const count = shared(join(ctxOf(again, "agent", tally).dataDir("session"), "count.json"), () => ({ n: 0 }), disk);
			assert.equal(count.read().n, 2);
			assert.notEqual(count.stamp(), "");

			// A notification lands in the inbox the session is on, and rings whoever listens there.
			let rang = 0;
			const stop = listen(again, () => rang++);
			notify(again, "tally", { subject: "count", line: "counted", urgency: "wake" });
			stop();
			assert.equal(rang, 1);
			assert.equal(unseen(again).at(-1)?.line, "counted");

			assert.equal(Workspace.remove(store, "s1", workdir), true);
			assert.deepEqual(Workspace.sessions(store, workdir), []);
		});
	});
}

behaves("the machine's files", () => ({ disk: files, root: scratch() }));
behaves("a disk in memory", () => ({ disk: memoryDisk(), root: "/bottega" }));

describe("the machine's files, as a session needs them", () => {
	test("replace a file by rename, keeping its permissions and leaving no scratch behind", () => {
		const root = scratch();
		const path = join(root, "workspace.json");
		writeFileSync(path, "old");
		chmodSync(path, 0o600);
		files.write(path, "new");
		assert.equal(files.read(path), "new");
		assert.equal(statSync(path).mode & 0o777, 0o600);
		assert.deepEqual(readdirSync(root), ["workspace.json"]);
	});

	test("keep the last whole copy when a write cannot be finished", () => {
		const root = scratch();
		const path = join(root, "workspace.json");
		files.write(path, "whole");
		chmodSync(root, 0o500);
		try {
			assert.throws(() => files.write(path, "torn"));
		} finally {
			chmodSync(root, 0o700);
		}
		assert.equal(files.read(path), "whole");
		assert.deepEqual(readdirSync(root), ["workspace.json"]);
	});

	test("lay a session out where bottega always has, so what reads it there still finds it", async () => {
		const root = scratch();
		const workdir = join(root, "project");
		const store = envStore(root, {});
		const ws = await bootstrapWorkspace(
			"s1",
			{ provider: "faux", model: "faux", workdir, apps: ["tally"], order: "stable" },
			{ store, cwd: workdir },
		);
		await personActs(ws, bump);
		const dir = Workspace.projectDir(store, workdir);
		assert.equal(ws.root, join(dir, "s1"));
		for (const name of ["workspace.json", "inbox.jsonl", "apps/tally/count.json"]) {
			assert.ok(existsSync(join(ws.root, name)), name);
		}
		assert.ok(existsSync(join(dir, "project.txt")));
	});
});
