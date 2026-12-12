/** Asking a service: `curl` on a machine, `fetch` where there is none, and
 * the same request either way.
 *
 *     node --test src/http.test.ts
 */

import assert from "node:assert/strict";
import { createServer, type IncomingMessage } from "node:http";
import type { AddressInfo } from "node:net";
import { after, afterEach, before, describe, test } from "node:test";
import { setExec } from "./exec.ts";
import { curl, fetched, request, setSend } from "./http.ts";

const post = {
	url: "https://slack.example/api/chat.postMessage",
	method: "POST",
	headers: { "Content-Type": "application/json; charset=utf-8" },
	secrets: { Authorization: "Bearer xoxb-test" },
	body: JSON.stringify({ channel: "C1", text: 'it\'s "quoted"' }),
};

describe("on a machine", () => {
	const ran: { argv: string[]; input: string }[] = [];
	before(() =>
		setExec(async (argv, { input }) => {
			ran.push({ argv, input });
			return '{"ok":true}';
		}),
	);
	after(() => setExec(null));
	afterEach(() => {
		ran.length = 0;
	});

	test("a request is curl, with the secret down its stdin and nowhere in its argv", async () => {
		assert.equal(await request(post), '{"ok":true}');
		assert.deepEqual(ran, [
			{
				argv: [
					"curl",
					"-sS",
					"-X",
					"POST",
					"-H",
					"@-",
					"-H",
					"Content-Type: application/json; charset=utf-8",
					"-d",
					post.body,
					post.url,
				],
				input: "Authorization: Bearer xoxb-test",
			},
		]);
	});

	test("a plain GET is the shortest curl there is", async () => {
		await curl({ url: "https://example.test/a?b=c" });
		assert.deepEqual(ran, [{ argv: ["curl", "-sS", "https://example.test/a?b=c"], input: "" }]);
	});
});

describe("where there is no machine", () => {
	let url = "";
	const heard: { method?: string; headers: IncomingMessage["headers"]; body: string }[] = [];
	const server = createServer((req, res) => {
		let body = "";
		req.on("data", (chunk) => (body += chunk));
		req.on("end", () => {
			heard.push({ method: req.method, headers: req.headers, body });
			res.writeHead(req.url === "/refuse" ? 403 : 200, { "content-type": "application/json" });
			res.end(req.url === "/refuse" ? '{"ok":false,"error":"invalid_auth"}' : '{"ok":true}');
		});
	});
	before(async () => {
		await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
		url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
		setSend(fetched);
	});
	after(() => {
		setSend(null);
		server.close();
	});

	test("the same request goes over the wire, the secret as the header it is", async () => {
		assert.equal(await request({ ...post, url: `${url}/chat.postMessage` }), '{"ok":true}');
		const [got] = heard;
		assert.equal(got?.method, "POST");
		assert.equal(got?.headers.authorization, "Bearer xoxb-test");
		assert.equal(got?.headers["content-type"], "application/json; charset=utf-8");
		assert.equal(got?.body, post.body);
	});

	test("a refusal is an answer, read by the app as curl's output is", async () => {
		assert.equal(await request({ url: `${url}/refuse` }), '{"ok":false,"error":"invalid_auth"}');
	});

	test("no answer at all says where it was asked", async () => {
		await assert.rejects(request({ url: "http://127.0.0.1:9/" }), /127\.0\.0\.1:9 did not answer/);
	});
});
