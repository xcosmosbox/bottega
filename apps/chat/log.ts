/** The conversation: what the person and the agent have said to each other.
 *
 * An append-only log beside the session, like `usage.jsonl` and `frames.jsonl`,
 * on whatever the session is written on.
 * A message costs one line appended and nothing else is touched — where a
 * transcript kept in window state cost a rewrite of the whole `workspace.json`
 * per message, which put a ceiling on "keep everything" in write cost rather
 * than in policy. A project's record is meant to outlast any one sitting, and
 * throwing away the oldest is the one thing that cannot be undone.
 *
 * ## It is not app state, and that is the point
 *
 * The chat *window* is a rendering of this, the way a `channels` window is a
 * rendering of a channel that lives in Slack: an app that projects something it
 * does not own. Both faces read the same log — the agent through a window
 * budgeted like any other, the person through their own scrollback — so no
 * front end reaches into a window's private state for the transcript.
 *
 * Every read parses the whole file: a few milliseconds for a few thousand
 * turns. The shape that replaces it, if it ever needs replacing, is a tail read
 * and an index — not a cache, which would go stale exactly when a second writer
 * appears, and a second writer is what this log exists to allow.
 */

import { join } from "node:path";
import type { Turn, Workspace } from "@bottega/core/app.ts";

function pathOf(ws: Workspace): string {
	return join(ws.root, "conversation.jsonl");
}

/**
 * The whole conversation, oldest first.
 *
 * A line that will not parse is skipped rather than thrown on. This is a log:
 * one torn write at the end of a killed process must not take the other four
 * hundred messages with it.
 */
export function conversation(ws: Workspace): Turn[] {
	return turnsOf(ws.disk.read(pathOf(ws)) ?? "");
}

function turnsOf(log: string): Turn[] {
	const turns: Turn[] = [];
	for (const line of log.split("\n")) {
		if (!line.trim()) continue;
		try {
			const turn = JSON.parse(line) as Turn;
			if (turn && typeof turn.text === "string") turns.push(turn);
		} catch {
			// A half-written last line. Everything before it is still a record.
		}
	}
	return turns;
}

/** Add a message, and answer with it. */
export function append(ws: Workspace, who: Turn["who"], text: string, step: number): Turn {
	const path = pathOf(ws);
	const log = ws.disk.read(path) ?? "";
	const turn: Turn = { id: `m${turnsOf(log).length + 1}`, step, who, text, at: Math.floor(Date.now() / 1000) };
	// Separate a torn write from the new turn without rewriting the log.
	const boundary = log && !log.endsWith("\n") ? "\n" : "";
	ws.disk.append(path, `${boundary}${JSON.stringify(turn)}\n`);
	return turn;
}
