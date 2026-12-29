// The pure parts: the ledger's differences, the counters, the config file's check and the OTLP request.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { Counters } from "../metrics.ts";
import { requestOf } from "../otlp.ts";
import { targetOf } from "../settings.ts";
import { spentSince } from "../usage.ts";

const spent = (input: number, output: number, total: number) => ({
	input,
	output,
	cacheRead: 0,
	cacheWrite: 0,
	cost: { total },
});

describe("spentSince", () => {
	it("gives only what was added, the provider named and a model's own slashes kept", () => {
		const before = { "p1/openai/gpt": spent(10, 5, 1) };
		const now = { "p1/openai/gpt": spent(25, 5, 1.5), "p2/claude": spent(0, 7, 0) };
		assert.deepEqual(
			spentSince(before, now, (id) => (id === "p1" ? "openrouter" : id)),
			[
				{ metric: "tokens", attributes: { provider: "openrouter", model: "openai/gpt", kind: "input" }, value: 15 },
				{ metric: "cost", attributes: { provider: "openrouter", model: "openai/gpt" }, value: 0.5 },
				{ metric: "tokens", attributes: { provider: "p2", model: "claude", kind: "output" }, value: 7 },
			],
		);
	});
});

describe("Counters", () => {
	it("adds up a series whatever its attributes' order, and never falls", () => {
		const counters = new Counters();
		counters.add({ metric: "tools", attributes: { tool: "read", outcome: "ok" }, value: 1 });
		counters.add({ metric: "tools", attributes: { outcome: "ok", tool: "read" }, value: 2 });
		counters.add({ metric: "tools", attributes: { outcome: "ok", tool: "read" }, value: -5 });
		assert.deepEqual(
			counters.samples().map(({ value }) => value),
			[3],
		);
	});
});

describe("targetOf", () => {
	it("fills in the defaults", () => {
		assert.deepEqual(targetOf({ endpoint: "http://localhost:9090/api/v1/otlp/v1/metrics" }), {
			endpoint: "http://localhost:9090/api/v1/otlp/v1/metrics",
			authorizationFile: undefined,
			intervalMs: 30_000,
			resource: {},
		});
	});

	it("names every field that is wrong, never its value", () => {
		const problems = targetOf({
			endpoint: "http://me:secret@localhost",
			authorizationFile: "token",
			intervalSeconds: 0,
			resourceAttributes: { env: 1 },
			extra: true,
		});
		assert.ok(Array.isArray(problems));
		assert.deepEqual(
			problems.map(({ at }) => at),
			["/extra", "/endpoint", "/authorizationFile", "/intervalSeconds", "/resourceAttributes"],
		);
		assert.doesNotMatch(JSON.stringify(problems), /secret/);
	});
});

describe("requestOf", () => {
	it("is a cumulative, monotonic sum in OTLP's JSON", () => {
		const request = requestOf([{ metric: "runs", attributes: { outcome: "answered" }, value: 2 }], [], {
			resource: { "service.name": "pi-roam" },
			startedAt: 1_000,
			now: 2_000,
			isNew: () => false,
		});
		assert.deepEqual(request.resourceMetrics[0]?.scopeMetrics[0]?.metrics, [
			{
				name: "pi_roam.runs",
				unit: "{run}",
				description: "Agent runs that ended, by outcome.",
				sum: {
					aggregationTemporality: 2,
					isMonotonic: true,
					dataPoints: [
						{
							attributes: [{ key: "outcome", value: { stringValue: "answered" } }],
							startTimeUnixNano: "1000000000",
							timeUnixNano: "2000000000",
							asDouble: 2,
						},
					],
				},
			},
		]);
	});

	it("gives a gauge its value as it is, a 0 too, and leaves out one without points", () => {
		const gauge = { name: "pi_roam.polls.open", unit: "{poll}", description: "Open polls." };
		const request = requestOf(
			[],
			[
				{ ...gauge, points: [{ attributes: { state: "open" }, value: 0 }] },
				{ ...gauge, name: "pi_roam.polls.none", points: [] },
			],
			{ resource: {}, startedAt: 1_000, now: 2_000, isNew: () => true },
		);
		assert.deepEqual(request.resourceMetrics[0]?.scopeMetrics[0]?.metrics, [
			{
				...gauge,
				gauge: {
					dataPoints: [
						{
							attributes: [{ key: "state", value: { stringValue: "open" } }],
							timeUnixNano: "2000000000",
							asDouble: 0,
						},
					],
				},
			},
		]);
	});

	it("starts a new series with a 0 just before its value", () => {
		const sample = { metric: "runs", attributes: { outcome: "answered" }, value: 2 } as const;
		const request = requestOf([sample], [], { resource: {}, startedAt: 1_000, now: 5_000, isNew: () => true });
		const metric = request.resourceMetrics[0]?.scopeMetrics[0]?.metrics[0];
		assert.deepEqual(
			metric !== undefined &&
				"sum" in metric &&
				metric.sum.dataPoints.map((point) => [point.timeUnixNano, point.asDouble]),
			[
				["4000000000", 0],
				["5000000000", 2],
			],
		);
	});
});
