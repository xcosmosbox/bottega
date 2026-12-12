# workers

bottega in a Cloudflare Durable Object: one session for each object, written
on the object's SQLite, stepped by the loop bottega steps through.

A Durable Object has no machine. Its `/tmp` goes with the object, it cannot
run a program, and the only thing in it that lasts is its storage. Core asks
for none of the first two: what it keeps is named by path and written on the
store's disk (`core/src/disk.ts`), which here is the object's SQLite
([`disk.ts`](disk.ts)). The store says there is no machine, so an app that
runs programs or works on files is refused when a session is made with it, and
the agent is shown no working directory. An app that asks a service does it
with `fetch` here and with `curl` on a machine, through core's `request`.

The loop is [`@bottega/loop`](../../framework/loop/): a provider failure is
asked again, an answer the output limit cut is asked again with less thinking,
a stream that goes quiet is ended by a watchdog, and OpenRouter is asked for
fp8 or finer, as in bottega.

## Use it

In the Worker's Durable Object, open the session once, before any request
reaches it, and hand it the person's words:

```ts
import { Host } from "@bottega/workers/host.ts";

export class Agent extends DurableObject<Env> {
	host!: Host;

	constructor(ctx: DurableObjectState, env: Env) {
		super(ctx, env);
		ctx.blockConcurrencyWhile(async () => {
			this.host = await Host.open({
				storage: ctx.storage,
				config: { provider: "openrouter", model: "anthropic/claude-sonnet-4.5", apps: ["chat", "notes"] },
			});
		});
	}

	async say(text: string) {
		this.host.say(text);
		return this.host.run({ apiKey: this.env.OPENROUTER_API_KEY });
	}
}
```

Register the apps with core before the first session opens, as any host
does. The object's class needs a SQLite migration (`new_sqlite_classes`), and
the Worker needs `nodejs_compat`.

`run` steps until the agent yields, circles, or takes `limit` steps (20 by
default), and answers how it ended. Words that arrive during a step were not
on its screen, so the run goes on until a screen has shown them; a second
`run` while one is going answers `running`. `act` is the person's hand on an
app, `notify` an event from outside, `conversation` what was said, `frames`
what each step looked like.

[`example/`](example/) is a whole Worker, one object per person. With
`PROVIDER=faux` it answers by repeating what it heard, so it runs without a
key:

```sh
cd hosts/workers/example
npx wrangler@4 dev
curl -X POST --data 'hello' 'http://localhost:8787/say?who=me'
```

## What it does not do

- **The screen is not sized by the model.** A session gets the budget it was
  opened with. bottega refits a screen from what earlier sessions on the
  machine taught about how the model counts, and there is no machine here to
  have taught it.
- **No doorbell.** Nothing outside the object writes to its inbox: the Worker
  calls `notify`, and decides when to `run`.
- **No machine apps.** The terminal, the editor, the files, the browser, Raft
  and every app over a command-line program or an MCP server need one
  (`AppDef.machine`).

The example's Worker bundles to 5,189 KiB, 712 KiB gzipped.
