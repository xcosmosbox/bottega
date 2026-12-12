/** Where a runtime keeps sessions, and how it answers for secrets.
 *
 * Core owns no directory and reads no environment. A runtime hands every
 * workspace a `Store`: the root its sessions are written under, what they are
 * written on, and a way to ask for a secret by id. bottega's store is `~/.bottega` with a key file beside the
 * sessions; a bench container's is a scratch directory with the secrets in
 * its environment; a host harness's is wherever that harness keeps things.
 *
 * What core does fix is the spelling of a secret when it travels as an
 * environment variable — `BOTTEGA_KEY_<ID>` — because that is the one form an
 * app and any runtime have to agree on for a container to be configured.
 */

import { type Disk, files } from "./disk.ts";

/** A runtime's store, given to every workspace it creates or opens. */
export interface Store {
	/** Sessions live under `<root>/projects/<project slug>/<session id>/`. */
	root: string;
	/** What the paths under `root` are written on (`disk.ts`). Absent, this machine's files. */
	disk?: Disk;
	/**
	 * Whether there is a machine here for apps to work on: programs to run,
	 * and a working directory of real files. Absent, there is. `false` is a
	 * runtime with none, such as a Durable Object: it will not enable an app
	 * that needs one (`AppDef.machine`), and shows the agent no working
	 * directory.
	 */
	machine?: boolean;
	/**
	 * Where what apps keep beyond one session lives, when that is not this
	 * runtime's alone: two runtimes on one machine that name the same place
	 * share a project's state as they share its files. Absent, `root`.
	 */
	shared?: string;
	/** A secret by id — `slack-token`, `my-proxy` — or nothing. */
	secret(id: string): string | undefined;
	/** The ids of every secret whose id starts with a prefix, lower-case and dash-separated. */
	secrets(prefix: string): string[];
	/** An app's settings, the ones that are not secrets, as the runtime keeps them. */
	config(app: string): Record<string, unknown>;
	/** Keep an app's settings. Absent on a store that cannot write, such as an environment. */
	setConfig?(app: string, values: Record<string, unknown>): void;
	/** Keep a secret under an id, or forget it with `undefined`. Absent on a store that cannot write. */
	setSecret?(id: string, value: string | undefined): void;
}

/** Whether a store's runtime has a machine for apps to work on. */
export function hasMachine(store: Pick<Store, "machine">): boolean {
	return store.machine !== false;
}

/** What a store's sessions are written on. */
export function diskOf(store: Pick<Store, "disk">): Disk {
	return store.disk ?? files;
}

/** The environment variable a setting that is not a secret travels in: `slack`/`baseUrl` → `BOTTEGA_SLACK_BASE_URL`. */
export function configVar(app: string, field: string): string {
	const words = field.replace(/([a-z0-9])([A-Z])/g, "$1_$2");
	return `BOTTEGA_${keySuffix(app)}_${keySuffix(words)}`;
}

export const KEY_PREFIX = "BOTTEGA_KEY_";

function keySuffix(id: string): string {
	return id.toUpperCase().replace(/[^A-Z0-9]+/g, "_");
}

/** The environment variable a secret travels in: `my-proxy` → `BOTTEGA_KEY_MY_PROXY`. */
export function keyVar(id: string): string {
	return `${KEY_PREFIX}${keySuffix(id)}`;
}

/**
 * A store whose secrets are the process environment. What a container, a CI
 * job or a test has; also what a runtime that loads its own key file into the
 * environment ends up with.
 */
export function envStore(root: string, env: NodeJS.ProcessEnv = process.env): Store {
	return {
		root,
		secret: (id) => env[keyVar(id)] || undefined,
		// Settings an environment names: `BOTTEGA_SLACK_BASE_URL=…`. The field is
		// found by its variable, so the caller passes what it is looking for.
		config: (app) => {
			const head = `BOTTEGA_${keySuffix(app)}_`;
			const values: Record<string, unknown> = {};
			for (const [name, value] of Object.entries(env)) {
				if (name.startsWith(head) && !name.startsWith(KEY_PREFIX) && value) values[name.slice(head.length)] = value;
			}
			return values;
		},
		secrets(prefix) {
			const head = keyVar(prefix);
			const ids = new Set<string>();
			for (const name of Object.keys(env)) {
				if (name.startsWith(head) && env[name]) ids.add(name.slice(head.length).toLowerCase().replace(/_/g, "-"));
			}
			return [...ids];
		},
	};
}
