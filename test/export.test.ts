// End to end: a real Pi Roam server with this plugin, a session's worker answering with a scripted model, and a
// collector. With `OTEL_TEST_ENDPOINT` the counts also go to a real one (README, "Develop").
import assert from "node:assert/strict";
import { cp, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, it } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { inspect } from "node:util";
import {
	BACKGROUND_CONTEXT as context,
	idOf,
	type SessionId,
	sessionOf,
	ThingsList,
	until,
	uuidv7,
	withTicks,
} from "@earendil-works/pi-roam/v1";
import { makeWorkspace, Things } from "@earendil-works/pi-roam/v1/server";
import { AgentConversation, AgentKind, SessionWorkspace } from "@earendil-works/pi-roam/v1/sessions";
import {
	callAnswer,
	ids,
	owner as machineOwner,
	type PagePerson,
	TEST_MODEL_PROVIDER,
	type TestServer,
	testModelProvider,
	testServer,
	within,
} from "@earendil-works/pi-roam/v1/testing";
import type { requestOf } from "../otlp.ts";

const ROOT = fileURLToPath(new URL("../", import.meta.url));

type Received = { readonly authorization: string | undefined; readonly body: ReturnType<typeof requestOf> };

let t: TestServer;
let owner: PagePerson;
let session: SessionId;
let folder: string;
let collector: Server;
let received: Received[];
/** What the collector answers. */
let status: number;

beforeEach(async () => {
	received = [];
	status = 200;
	collector = createServer(async (request, response) => {
		let text = "";
		for await (const chunk of request) text += chunk;
		received.push({ authorization: request.headers.authorization, body: JSON.parse(text) });
		response.writeHead(status).end("{}");
	});
	await new Promise<void>((resolve) => collector.listen(0, "127.0.0.1", resolve));
	folder = await mkdtemp(join(tmpdir(), "pi-roam-otel-"));
	// A copy of the plugin alone: a server takes the Pi Roam in this repository's `node_modules` for plugins inside it.
	const plugin = join(folder, "plugin");
	for (const file of await readdir(ROOT))
		if (file === "plugin.json" || file.endsWith(".ts")) await cp(join(ROOT, file), join(plugin, file));
	t = await testServer({ plugins: [plugin, await gaugesPlugin(plugin), TEST_MODEL_PROVIDER] }, context);
	owner = await machineOwner(t, context);
	session = await t.host.root(async (ctx) => {
		const things = await ctx.get(Things, {});
		const pi = await things.pi({}, ctx);
		const script = [callAnswer("codemode", { code: "return 1" }), "Done.", "Done again."];
		const provider = await testModelProvider(t, { workspace: pi, by: owner, script }, ctx);
		const by = { kind: "person", person: owner.person } as const;
		const input = { model: { provider, model: ids.model("faux-1"), thinking: "off" } } as const;
		const made = await makeWorkspace(things, SessionWorkspace, { workspace: pi, name: "S", input, by }, ctx);
		return sessionOf(made.workspace);
	}, context);
});

afterEach(async () => {
	await t?.close(context);
	collector.close();
	await rm(folder, { recursive: true, force: true });
});

/** Another plugin, which adds two gauges through the contract of the one at `otel`; `POLLS_BROKEN` breaks one. */
async function gaugesPlugin(otel: string): Promise<string> {
	const polls = join(folder, "polls");
	const installed = join(polls, "node_modules/pi-roam-otel");
	await cp(otel, installed, { recursive: true });
	await cp(join(ROOT, "package.json"), join(installed, "package.json"));
	const manifest = { name: "acme.polls", version: "0.1.0", title: "Polls", description: "Polls.", icon: "monitoring" };
	await writeFile(join(polls, "plugin.json"), JSON.stringify(manifest));
	const dependencies = { "pi-roam-otel": "0.2.0" };
	await writeFile(join(polls, "package.json"), JSON.stringify({ name: "polls", type: "module", dependencies }));
	await writeFile(
		join(polls, "server.ts"),
		`import { defineFacet } from "@earendil-works/pi-roam/v1";
import { Gauges } from "pi-roam-otel/contract.server";

export default defineFacet((_host, self) => {
	const gauge = { unit: "{poll}", description: "Polls." };
	const open = async () => [{ attributes: { state: "open" }, value: 0 }];
	const votes = async () => {
		if (process.env.POLLS_BROKEN) throw new Error("no votes");
		return [{ attributes: {}, value: 3 }];
	};
	self.contribute(Gauges, [
		{ ...gauge, name: "pi_roam.polls.open", read: open },
		{ ...gauge, name: "pi_roam.polls.votes", read: votes },
	]);
});
`,
	);
	return polls;
}

/** Writes the plugin's config file; the running server takes it up by itself. */
async function configure(endpoint: string): Promise<void> {
	const authorizationFile = join(folder, "authorization");
	await writeFile(authorizationFile, "Bearer t0ken\n");
	await writeFile(
		join(t.dataDir, "drewinglis.otel.json"),
		JSON.stringify({ endpoint, authorizationFile, intervalSeconds: 1 }),
	);
}

/** Sends the session's agent `text`. */
async function say(text: string): Promise<void> {
	const client = await t.client(owner, context);
	await client.root(async (ctx) => {
		const things = await ctx.get(ThingsList, { workspace: session, kind: AgentKind.name, from: "" });
		const [row] = (await until(things.list, (list) => list.rows.length > 0, within("the agent", ctx))).rows;
		const agent = await ctx.get(AgentKind.contract, { workspace: session, thing: idOf(AgentKind, row!)! });
		const main = (await until(agent.main, (key) => key !== null, within("its conversation", ctx)))!;
		const feed = await ctx.get(AgentConversation, { session, conversation: main });
		await withTicks(feed, "send")!.submit({ parts: [text], whenBusy: "steer", requestId: uuidv7() }, ctx);
	}, context);
}

/** The newest export's values, by `name{attribute values}`. */
function values(): Record<string, number> {
	const metrics = received.at(-1)?.body.resourceMetrics[0]?.scopeMetrics[0]?.metrics ?? [];
	return Object.fromEntries(
		metrics.flatMap((metric) =>
			("sum" in metric ? metric.sum : metric.gauge).dataPoints.map(({ attributes, asDouble }) => [
				`${metric.name}{${attributes.map(({ value }) => value.stringValue).join(",")}}`,
				asDouble,
			]),
		),
	);
}

/** Waits until the newest export passes `test`. */
async function exported(test: (now: Record<string, number>) => boolean): Promise<Record<string, number>> {
	const end = Date.now() + 30_000;
	while (!test(values())) {
		assert.ok(Date.now() < end, `not exported in time: ${JSON.stringify(values())}`);
		await sleep(50);
	}
	return values();
}

const ANSWERED = "pi_roam.runs{answered}";
const total = (now: Record<string, number>, name: string) =>
	Object.entries(now).reduce((sum, [key, value]) => (key.startsWith(`${name}{`) ? sum + value : sum), 0);

it("counts a session's runs, tools and tokens, across its worker's restarts", async () => {
	const port = (collector.address() as AddressInfo).port;
	await configure(process.env.OTEL_TEST_ENDPOINT ?? `http://127.0.0.1:${port}/v1/metrics`);
	await say("Hi!");
	if (process.env.OTEL_TEST_ENDPOINT !== undefined) {
		await sleep(8_000);
		assert.deepEqual(t.errors, []);
		return;
	}
	const first = await exported((now) => now[ANSWERED] === 1 && total(now, "pi_roam.tokens") > 0);
	assert.equal(received.at(-1)?.authorization, "Bearer t0ken");
	assert.equal(first["pi_roam.tool.calls{codemode,ok}"], 1);
	assert.equal(total(first, "pi_roam.model.responses"), 2);
	// The provider is its kind's name, never its thing's id.
	assert.doesNotMatch(JSON.stringify(first), /[0-9a-f]{8}-[0-9a-f]{4}-/);

	// The worker stops after 300 idle milliseconds; the next message starts another, whose ledger holds the first run's
	// tokens: they must not count again.
	await sleep(3_000);
	await say("Again!");
	await exported((now) => now[ANSWERED] === 2 && total(now, "pi_roam.model.responses") === 3);
	await sleep(2_500);
	const settled = values();
	const output = "pi_roam.tokens{faux,faux-1,output}";
	// The scripted answers are about as long: the first run's tokens counted twice would more than double it.
	assert.ok(settled[output]! > first[output]! && settled[output]! < 2 * first[output]!, JSON.stringify(settled));
	assert.equal(settled["pi_roam.tool.calls{codemode,ok}"], 1);
	assert.deepEqual(t.errors, []);
});

it("exports another plugin's gauges before any session ran, and one that breaks stops no other", async (test) => {
	await configure(`http://127.0.0.1:${(collector.address() as AddressInfo).port}/v1/metrics`);
	const open = { "pi_roam.polls.open{open}": 0 };
	assert.deepEqual(await exported((now) => Object.keys(now).length > 0), { ...open, "pi_roam.polls.votes{}": 3 });
	assert.deepEqual(t.errors, []);
	const log = test.mock.method(console, "error", () => {});
	process.env.POLLS_BROKEN = "1";
	try {
		assert.deepEqual(await exported((now) => Object.keys(now).length === 1), open);
		const count = received.length;
		while (received.length < count + 2) await sleep(50);
		const reports = log.mock.calls.map((call) => inspect(call.arguments));
		assert.equal(reports.filter((text) => text.includes("pi_roam.polls.votes can't be read")).length, 1);
	} finally {
		delete process.env.POLLS_BROKEN;
	}
});

it("keeps its totals through an outage", async () => {
	status = 503;
	await configure(`http://127.0.0.1:${(collector.address() as AddressInfo).port}/v1/metrics`);
	await say("Hi!");
	await exported((now) => now[ANSWERED] === 1);
	const refused = received.length;
	status = 200;
	while (received.length < refused + 2) await sleep(50);
	assert.equal(values()[ANSWERED], 1);
	assert.equal(t.errors.filter((error) => JSON.stringify(error).includes("otel")).length <= 1, true);
});

it("sends nothing without a config file", async () => {
	await say("Hi!");
	await sleep(4_000);
	assert.equal(received.length, 0);
	assert.deepEqual(t.errors, []);
});
