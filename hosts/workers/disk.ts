/** A session's disk in a Durable Object's SQLite.
 *
 * Core names what it keeps by path and leaves what a path is written on to
 * the runtime (`core/src/disk.ts`). A Durable Object has no files that last —
 * workerd's `/tmp` goes with the object — and it has a database that does, so
 * each path is a row here: one for what it is, and its bytes in chunks.
 *
 * A log is kept in chunks because a value may not pass 2 MB, and because what
 * a log is asked is what came after an offset (`readFrom`), which a chunk's
 * start answers without reading what came before. An append adds to the last
 * chunk while it is small and starts another when it is not, so a line costs
 * at most a chunk's rewrite and a long log a row per chunk.
 *
 * Nothing in this file imports workerd. What it asks of the object is its
 * storage's `sql` and `transactionSync`, so it runs, and is tested, on Node
 * with `node:sqlite` too.
 */

import type { Disk } from "@bottega/core/app.ts";

/**
 * What the disk needs of a database: `ctx.storage.sql` in a Durable Object,
 * which it is shaped after. A blob is bound as an `ArrayBuffer`, as the object
 * takes one, and may come back as an `ArrayBuffer` or a byte array.
 */
export interface Sql {
	exec(query: string, ...bindings: unknown[]): { toArray(): Record<string, unknown>[] };
}

/** An object's storage, as far as the disk uses it: `ctx.storage`. */
export interface Storage {
	sql: Sql;
	/** Runs `body` as one transaction: all of its writes, or none if it throws. */
	transactionSync<T>(body: () => T): T;
}

/** The most a chunk holds. Small, so an append rewrites little; an object's SQLite would take up to 2 MB. */
const CHUNK = 64 * 1024;

const encoder = new TextEncoder();
const decoder = new TextDecoder();

/** The disk a session in this object is written on. Its tables are made here, if they are not there yet. */
export function sqliteDisk(storage: Storage): Disk {
	const { sql } = storage;
	sql.exec(
		"CREATE TABLE IF NOT EXISTS bottega_file (path TEXT PRIMARY KEY, size INTEGER NOT NULL, modified INTEGER NOT NULL)",
	);
	sql.exec(
		"CREATE TABLE IF NOT EXISTS bottega_chunk (path TEXT NOT NULL, start INTEGER NOT NULL, data BLOB NOT NULL, PRIMARY KEY (path, start))",
	);
	// A stamp that moves on every write, so two writes in one millisecond are still two changes (`shared().stamp`).
	let clock = 0;
	const tick = () => {
		clock = Math.max(Date.now(), clock + 1);
		return clock;
	};
	const sizeOf = (path: string): number | undefined => {
		const row = sql.exec("SELECT size FROM bottega_file WHERE path = ?", path).toArray()[0];
		return row ? Number(row.size) : undefined;
	};
	const chunksFrom = (path: string, offset: number) =>
		sql
			.exec(
				"SELECT start, data FROM bottega_chunk WHERE path = ? AND start + length(data) > ? ORDER BY start",
				path,
				offset,
			)
			.toArray()
			.map((row) => ({ start: Number(row.start), bytes: bytesOf(row.data) }));
	const insert = (path: string, start: number, bytes: Uint8Array) => {
		for (let at = 0; at < bytes.byteLength; at += CHUNK) {
			const piece = bytes.subarray(at, at + CHUNK);
			sql.exec("INSERT INTO bottega_chunk (path, start, data) VALUES (?, ?, ?)", path, start + at, bufferOf(piece));
		}
	};
	const keep = (path: string, size: number) =>
		sql.exec(
			"INSERT INTO bottega_file (path, size, modified) VALUES (?, ?, ?) ON CONFLICT(path) DO UPDATE SET size = excluded.size, modified = excluded.modified",
			path,
			size,
			tick(),
		);

	return {
		read(path) {
			if (sizeOf(path) === undefined) return undefined;
			return decoder.decode(concat(chunksFrom(path, 0).map((chunk) => chunk.bytes)));
		},
		readFrom(path, offset) {
			const chunks = chunksFrom(path, offset);
			const first = chunks[0];
			if (first && first.start < offset) first.bytes = first.bytes.subarray(offset - first.start);
			return concat(chunks.map((chunk) => chunk.bytes));
		},
		stat(path) {
			const row = sql.exec("SELECT size, modified FROM bottega_file WHERE path = ?", path).toArray()[0];
			return row && { size: Number(row.size), modified: Number(row.modified) };
		},
		list(path) {
			const [from, to] = under(path);
			const names = new Set<string>();
			for (const row of sql.exec("SELECT path FROM bottega_file WHERE path > ? AND path < ?", from, to).toArray()) {
				names.add(String(row.path).slice(from.length).split("/")[0] as string);
			}
			return [...names];
		},
		write(path, text) {
			const bytes = encoder.encode(text);
			storage.transactionSync(() => {
				sql.exec("DELETE FROM bottega_chunk WHERE path = ?", path);
				insert(path, 0, bytes);
				keep(path, bytes.byteLength);
			});
		},
		append(path, text) {
			const bytes = encoder.encode(text);
			storage.transactionSync(() => {
				const size = sizeOf(path) ?? 0;
				const last = sql
					.exec("SELECT start, data FROM bottega_chunk WHERE path = ? ORDER BY start DESC LIMIT 1", path)
					.toArray()[0];
				const held = last ? bytesOf(last.data) : undefined;
				if (last && held && held.byteLength + bytes.byteLength <= CHUNK) {
					sql.exec(
						"UPDATE bottega_chunk SET data = ? WHERE path = ? AND start = ?",
						bufferOf(concat([held, bytes])),
						path,
						Number(last.start),
					);
				} else insert(path, size, bytes);
				keep(path, size + bytes.byteLength);
			});
		},
		remove(path) {
			const [from, to] = under(path);
			storage.transactionSync(() => {
				for (const table of ["bottega_file", "bottega_chunk"]) {
					sql.exec(`DELETE FROM ${table} WHERE path = ? OR (path > ? AND path < ?)`, path, from, to);
				}
			});
		},
		// One object, whose every call here runs to its end before another begins: nobody else can hold it.
		locked: (_path, body) => body(),
	};
}

/** The range of paths under a directory: after `dir/` and before `dir0`, `0` being the character after `/`. */
function under(path: string): [string, string] {
	const dir = path.replace(/\/+$/, "");
	return [`${dir}/`, `${dir}0`];
}

function bytesOf(value: unknown): Uint8Array {
	if (value instanceof Uint8Array) return value;
	if (value instanceof ArrayBuffer) return new Uint8Array(value);
	throw new Error(`a kept chunk is not bytes: ${typeof value}`);
}

/** A copy that owns its buffer, as a Durable Object binds a blob: a view's `.buffer` is the whole of what it views. */
function bufferOf(bytes: Uint8Array): ArrayBuffer {
	const copy = new Uint8Array(bytes.byteLength);
	copy.set(bytes);
	return copy.buffer;
}

function concat(parts: Uint8Array[]): Uint8Array {
	if (parts.length === 1) return parts[0] as Uint8Array;
	const out = new Uint8Array(parts.reduce((sum, part) => sum + part.byteLength, 0));
	let at = 0;
	for (const part of parts) {
		out.set(part, at);
		at += part.byteLength;
	}
	return out;
}
