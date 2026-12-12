/** What a runtime's sessions are written on.
 *
 * Core keeps a session as a few files under the store's root — a snapshot
 * that is replaced whole, logs that only grow, and what apps keep beside them
 * — and names each by its path. What a path is written on is the runtime's to
 * say. bottega's is this machine's files, `files` below; a host with no
 * machine keeps the same paths in whatever it has instead, such as a Durable
 * Object's SQLite. A path is a name here, not a promise that a program can
 * open it: whatever needs a real directory — a shell, a command-line tool —
 * belongs to an app that needs the machine, and the app says so.
 *
 * Every call is synchronous. The machine's files are, and so is the storage a
 * host without them is likely to have; an asynchronous disk would make every
 * step that saves wait on a promise for what is, in both, a local write.
 */

import { randomBytes } from "node:crypto";
import {
	appendFileSync,
	closeSync,
	existsSync,
	type FSWatcher,
	mkdirSync,
	openSync,
	readdirSync,
	readFileSync,
	readSync,
	renameSync,
	rmSync,
	statSync,
	watch,
	writeFileSync,
} from "node:fs";
import { dirname } from "node:path";

/** What a disk knows of the thing at a path. */
export interface Stat {
	/** In bytes. */
	size: number;
	/** When it last changed, in epoch milliseconds. */
	modified: number;
}

export interface Disk {
	/** The text at a path, or nothing when nothing is there. */
	read(path: string): string | undefined;
	/** The bytes at a path from an offset on: how a log is read as it grows. Empty when there are none. */
	readFrom(path: string, offset: number): Uint8Array;
	/** How big the thing at a path is and when it changed, or nothing when nothing is there. */
	stat(path: string): Stat | undefined;
	/** The names directly under a path, in no particular order; none when nothing is under it. */
	list(path: string): string[];
	/**
	 * Put text at a path, whole. A reader sees what was there or what is there
	 * now and never half of either, and a write that fails leaves what was
	 * there. What is above the path is made.
	 */
	write(path: string, text: string): void;
	/**
	 * Add text to the end of what is at a path, starting it when nothing is.
	 * One call is one write, so a line appended by another writer is never cut
	 * into this one's. What is above the path is made.
	 */
	append(path: string, text: string): void;
	/** Take away a path and everything under it. Nothing there is no error. */
	remove(path: string): void;
	/** Do `body` while no other writer to this disk holds the lock on `path`, and hold it meanwhile. */
	locked<R>(path: string, body: () => R): R;
	/**
	 * Be told when something directly under a directory changes, named when
	 * the disk can say. Returns the way to stop. For a disk that other
	 * processes write to, so one session hears what another wrote; absent on a
	 * disk only this process writes, whose writers the inbox hears itself.
	 */
	watch?(dir: string, heard: (name?: string) => void): () => void;
}

class DiskError extends Error {}

const LOCK_STALE_MS = 5000;
const LOCK_WAIT_MS = 3000;

/** This machine's files: the disk every runtime with a machine has, and the one a store that names none is on. */
export const files: Disk = {
	read(path) {
		return existsSync(path) ? readFileSync(path, "utf8") : undefined;
	},
	readFrom(path, offset) {
		const size = statSync(path, { throwIfNoEntry: false })?.size ?? 0;
		if (size <= offset) return new Uint8Array(0);
		const buffer = Buffer.alloc(size - offset);
		const fd = openSync(path, "r");
		try {
			// A file that shrank since its size was taken reads short, and what was read is what there is.
			return buffer.subarray(0, readSync(fd, buffer, 0, buffer.length, offset));
		} finally {
			closeSync(fd);
		}
	},
	stat(path) {
		const stat = statSync(path, { throwIfNoEntry: false });
		return stat && { size: stat.size, modified: stat.mtimeMs };
	},
	list(path) {
		return existsSync(path) ? readdirSync(path) : [];
	},
	write(path, text) {
		mkdirSync(dirname(path), { recursive: true });
		// Written beside and renamed over, so the last whole copy survives a
		// write that fails or a process that dies halfway: a session's snapshot
		// is the one file that, torn, loses the session. The scratch name is
		// the writer's own, so two writers never share one, and the file keeps
		// whatever permissions it was given.
		const scratch = `${path}.${randomBytes(6).toString("hex")}.tmp`;
		const mode = statSync(path, { throwIfNoEntry: false })?.mode ?? 0o666;
		try {
			const fd = openSync(scratch, "wx", mode & 0o777);
			try {
				writeFileSync(fd, text);
			} finally {
				closeSync(fd);
			}
			renameSync(scratch, path);
		} catch (error) {
			rmSync(scratch, { force: true });
			throw error;
		}
	},
	append(path, text) {
		mkdirSync(dirname(path), { recursive: true });
		appendFileSync(path, text);
	},
	remove(path) {
		rmSync(path, { recursive: true, force: true });
	},
	locked(path, body) {
		const lock = `${path}.lock`;
		mkdirSync(dirname(path), { recursive: true });
		const deadline = Date.now() + LOCK_WAIT_MS;
		for (;;) {
			try {
				closeSync(openSync(lock, "wx"));
				break;
			} catch {
				// A holder that died leaves its lock behind; past a few seconds it is nobody's.
				try {
					if (Date.now() - statSync(lock).mtimeMs > LOCK_STALE_MS) rmSync(lock, { force: true });
				} catch {}
				if (Date.now() > deadline) throw new DiskError(`${path} is held by another session`);
				Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 15);
			}
		}
		try {
			return body();
		} finally {
			rmSync(lock, { force: true });
		}
	},
	watch(dir, heard) {
		let watcher: FSWatcher | undefined;
		try {
			watcher = watch(dir, (_kind, name) => heard(name ?? undefined));
			watcher.on("error", () => {});
			// Being told is no reason for a process to stay up.
			watcher.unref();
		} catch {
			// A directory that cannot be watched says nothing, and whoever asked looks for itself.
		}
		return () => watcher?.close();
	},
};

/**
 * A disk held in this process's memory: nothing outlives the process. For a
 * test, and as the shape a host's own disk takes — a map from path to bytes.
 */
export function memoryDisk(): Disk {
	const held = new Map<string, { bytes: Uint8Array; modified: number }>();
	const encoder = new TextEncoder();
	const put = (path: string, bytes: Uint8Array) => held.set(path, { bytes, modified: Date.now() });
	const under = (path: string) => `${path.replace(/\/+$/, "")}/`;
	return {
		read: (path) => {
			const file = held.get(path);
			return file && new TextDecoder().decode(file.bytes);
		},
		readFrom: (path, offset) => held.get(path)?.bytes.slice(offset) ?? new Uint8Array(0),
		stat: (path) => {
			const file = held.get(path);
			return file && { size: file.bytes.byteLength, modified: file.modified };
		},
		list: (path) => {
			const head = under(path);
			const names = new Set<string>();
			for (const key of held.keys())
				if (key.startsWith(head)) names.add(key.slice(head.length).split("/")[0] as string);
			return [...names];
		},
		write: (path, text) => put(path, encoder.encode(text)),
		append: (path, text) => {
			const before = held.get(path)?.bytes ?? new Uint8Array(0);
			const added = encoder.encode(text);
			const bytes = new Uint8Array(before.byteLength + added.byteLength);
			bytes.set(before);
			bytes.set(added, before.byteLength);
			put(path, bytes);
		},
		remove: (path) => {
			const head = under(path);
			for (const key of [...held.keys()]) if (key === path || key.startsWith(head)) held.delete(key);
		},
		// One process, and every call runs to its end before the next begins: nobody else can hold it.
		locked: (_path, body) => body(),
	};
}
