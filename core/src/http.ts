/** Asking a service over HTTP, for any app that does.
 *
 * On a machine a request is `curl`, run through the program seam (`exec.ts`):
 * the person's proxy settings apply to it as they do to everything else they
 * run, a test that stands in for programs stands in for the service too, and
 * the headers that carry a secret go down curl's stdin, never onto a command
 * line every process of the same user can read. A runtime with no programs
 * to run — a Durable Object — sends the same request with `fetch` instead
 * (`setSend`), and an app that asks through here runs in either.
 *
 * What comes back is the body, whatever the status: a service that refuses
 * says why in what it answers (`{"ok": false}`, `{"code": …}`), and the app
 * reads that, as it reads curl's output without `--fail`.
 */

import { run } from "./exec.ts";

export interface HttpRequest {
	url: string;
	/** Absent, `GET`. */
	method?: string;
	/** Headers anyone may see: a content type. */
	headers?: Record<string, string>;
	/** Headers that carry a secret — a bearer token is the whole permission model — and are kept off any command line. */
	secrets?: Record<string, string>;
	body?: string;
	/** Seconds before the request is given up on. Absent, 30. */
	seconds?: number;
}

/** How a runtime sends a request: the body of the answer, or a throw when there was none. */
export type Send = (request: HttpRequest) => Promise<string>;

const DEFAULT_SECONDS = 30;

const lines = (headers: Record<string, string> | undefined) =>
	Object.entries(headers ?? {}).map(([name, value]) => `${name}: ${value}`);

/** A request as `curl`, through the program seam: what a runtime with a machine sends. */
export const curl: Send = ({ url, method, headers, secrets, body, seconds }) => {
	const hidden = lines(secrets);
	const argv = [
		"curl",
		"-sS",
		...(method && method !== "GET" ? ["-X", method] : []),
		// `-H @-` reads header lines from stdin, so a secret leaves this process only down a pipe.
		...(hidden.length ? ["-H", "@-"] : []),
		...lines(headers).flatMap((line) => ["-H", line]),
		// One argument, whatever is in it: the program seam takes argv, never a shell line.
		...(body === undefined ? [] : ["-d", body]),
		url,
	];
	return run(argv, { seconds: seconds ?? DEFAULT_SECONDS, input: hidden.join("\n") });
};

/** A request as `fetch`: what a runtime with no programs to run sends. */
export const fetched: Send = async ({ url, method, headers, secrets, body, seconds }) => {
	try {
		const response = await fetch(url, {
			method: method ?? "GET",
			headers: { ...headers, ...secrets },
			...(body === undefined ? {} : { body }),
			signal: AbortSignal.timeout((seconds ?? DEFAULT_SECONDS) * 1000),
		});
		return await response.text();
	} catch (error) {
		// `fetch failed` says nothing of where; the cause says why.
		const cause = error instanceof Error ? ((error.cause as Error | undefined)?.message ?? error.message) : error;
		throw new Error(`${new URL(url).host} did not answer: ${cause}`);
	}
};

let send: Send = curl;

/** How this process sends requests from now on, or `null` for `curl` again. */
export function setSend(fn: Send | null): void {
	send = fn ?? curl;
}

/** Ask a service, and answer with what it said. */
export function request(req: HttpRequest): Promise<string> {
	return send(req);
}
