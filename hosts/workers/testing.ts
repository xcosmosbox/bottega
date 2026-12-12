/** A Durable Object's `ctx.storage`, as far as the disk uses it, over `node:sqlite`.
 *
 * The object binds a blob as an `ArrayBuffer` and Node's driver takes a byte
 * array instead, so the stand-in converts on the way in; on the way out Node
 * answers with a byte array, which the disk takes as readily as the object's
 * `ArrayBuffer`. A transaction is the object's `transactionSync`: all of it,
 * or nothing if it throws.
 */

import { DatabaseSync } from "node:sqlite";
import type { Storage } from "./disk.ts";

export function memoryStorage(): Storage & { db: DatabaseSync } {
	const db = new DatabaseSync(":memory:");
	return {
		db,
		sql: {
			exec(query, ...bindings) {
				const statement = db.prepare(query);
				const args = bindings.map((value) => (value instanceof ArrayBuffer ? new Uint8Array(value) : value)) as never[];
				if (/^\s*select/i.test(query)) {
					const rows = statement.all(...args) as Record<string, unknown>[];
					return { toArray: () => rows };
				}
				statement.run(...args);
				return { toArray: () => [] };
			},
		},
		transactionSync(body) {
			db.exec("BEGIN");
			try {
				const result = body();
				db.exec("COMMIT");
				return result;
			} catch (error) {
				db.exec("ROLLBACK");
				throw error;
			}
		},
	};
}
