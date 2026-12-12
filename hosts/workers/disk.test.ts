/** The session's disk in an object's SQLite: paths as rows, logs as chunks.
 *
 *     node --test disk.test.ts
 */

import assert from "node:assert/strict";
import { test } from "node:test";
import { sqliteDisk } from "./disk.ts";
import { memoryStorage } from "./testing.ts";

const decode = (bytes: Uint8Array) => new TextDecoder().decode(bytes);
const rows = (storage: ReturnType<typeof memoryStorage>, path: string) =>
	storage.sql
		.exec("SELECT start FROM bottega_chunk WHERE path = ? ORDER BY start", path)
		.toArray()
		.map((row) => row.start);

test("a file written is read back whole, by another disk over the same storage", () => {
	const storage = memoryStorage();
	const disk = sqliteDisk(storage);
	assert.equal(disk.read("/s/workspace.json"), undefined);
	disk.write("/s/workspace.json", '{"step":1}');
	disk.write("/s/workspace.json", '{"step":2}');
	disk.write("/s/empty", "");
	const woken = sqliteDisk(storage);
	assert.equal(woken.read("/s/workspace.json"), '{"step":2}');
	assert.equal(woken.read("/s/empty"), "");
	assert.equal(woken.stat("/s/workspace.json")?.size, 10);
});

test("a log grows in chunks, and is read from any offset", () => {
	const storage = memoryStorage();
	const disk = sqliteDisk(storage);
	const line = `${"é".repeat(999)}\n`; // 1,999 bytes, two to a character
	for (let i = 0; i < 100; i += 1) disk.append("/s/frames.jsonl", line);
	const size = 100 * 1999;
	assert.equal(disk.stat("/s/frames.jsonl")?.size, size);
	assert.equal(disk.read("/s/frames.jsonl"), line.repeat(100));
	// 64 KiB a chunk: lines added to the last while they fit, a new one when not.
	assert.equal(rows(storage, "/s/frames.jsonl").length, 4);
	const whole = new TextEncoder().encode(line.repeat(100));
	for (const offset of [0, 1999, 65_000, 65_536, 131_072 + 1999, size - 1999]) {
		assert.deepEqual(disk.readFrom("/s/frames.jsonl", offset), whole.subarray(offset), `from ${offset}`);
	}
	assert.equal(decode(disk.readFrom("/s/frames.jsonl", size - 1999)), line);
	assert.equal(disk.readFrom("/s/frames.jsonl", size).byteLength, 0);
	assert.equal(disk.readFrom("/s/none", 0).byteLength, 0);
});

test("an append too big for a chunk is split, and a rewrite leaves none of the old chunks", () => {
	const storage = memoryStorage();
	const disk = sqliteDisk(storage);
	disk.append("/s/log", "a");
	disk.append("/s/log", "b".repeat(150 * 1024));
	assert.deepEqual(rows(storage, "/s/log"), [0, 1, 1 + 65_536, 1 + 131_072]);
	assert.equal(disk.read("/s/log"), `a${"b".repeat(150 * 1024)}`);
	disk.write("/s/log", "short");
	assert.deepEqual(rows(storage, "/s/log"), [0]);
	assert.equal(disk.read("/s/log"), "short");
});

test("a directory is listed and taken away by its prefix, and nothing beside it is", () => {
	const disk = sqliteDisk(memoryStorage());
	for (const path of ["/p/s1/workspace.json", "/p/s1/apps/notes/n.json", "/p/s10/workspace.json", "/p/s1-x"]) {
		disk.write(path, "x");
	}
	assert.deepEqual(disk.list("/p").sort(), ["s1", "s1-x", "s10"]);
	assert.deepEqual(disk.list("/p/s1").sort(), ["apps", "workspace.json"]);
	disk.remove("/p/s1");
	assert.deepEqual(disk.list("/p").sort(), ["s1-x", "s10"]);
	assert.equal(disk.read("/p/s10/workspace.json"), "x");
});

test("each write moves the stamp on, however fast they come", () => {
	const disk = sqliteDisk(memoryStorage());
	disk.write("/d", "a");
	const first = disk.stat("/d")?.modified ?? 0;
	disk.write("/d", "b");
	assert.ok((disk.stat("/d")?.modified ?? 0) > first);
});
