// A session's worker: counts what its agents do and reports it to the server (`MetricsSink`). Tokens and cost come from
// Durable's committed ledger (`usage.ts`), the rest from its hooks, which only watch. Counting never fails a run: a
// report that doesn't arrive is kept and sent with the next.

import { BACKGROUND_CONTEXT, contribute, defineFacet, reportError } from "@earendil-works/pi-roam/v1";
import {
	defineExtension,
	GenerationTask,
	type Harness,
	hook,
	ToolTask,
	WorkerBusy,
} from "@earendil-works/pi-roam/v1/worker";
import { HarnessPlugins, HeldThings, SessionHarness } from "@earendil-works/pi-roam/v1/worker/harness";
import { Counters, type Sample } from "./metrics.ts";
import { MetricsSink } from "./own.ts";
import { otelPlugin } from "./plugin.ts";
import { type SpentByModel, spentSince } from "./usage.ts";

/** How long counts gather before they are reported together. */
const REPORT_AFTER_MS = 1_000;

/** How long after a failed report the next is tried, and how often before the worker may stop with it unsent. */
const RETRY_MS = 5_000;
const TRIES = 5;

export default defineFacet((host) => {
	contribute(host, otelPlugin.id("reporter"), (self) => {
		const sink = self.get(MetricsSink, {});
		const held = self.registry(HeldThings);
		const harness = self.registry(SessionHarness);
		const pending = new Counters();
		// Unreported counts keep the worker alive: they are nowhere else.
		const busy = self.writable(0);
		self.contribute(WorkerBusy, busy);
		let timer: ReturnType<typeof setTimeout> | undefined;
		let closed = false;

		const report = async (tries: number): Promise<void> => {
			timer = undefined;
			const samples = pending.take();
			let failed = false;
			try {
				if (samples.length > 0) await sink.add({ samples }, BACKGROUND_CONTEXT);
			} catch (error) {
				failed = true;
				for (const sample of samples) pending.add(sample);
				if (tries === 1 && !closed) reportError("otel: reporting to the server failed", error, BACKGROUND_CONTEXT);
			}
			if (closed || timer !== undefined) return;
			const more = pending.samples().length > 0;
			if (more && (!failed || tries < TRIES)) schedule(failed ? RETRY_MS : REPORT_AFTER_MS, failed ? tries + 1 : 1);
			else busy.set(0);
		};
		const schedule = (delay: number, tries: number) => {
			timer = setTimeout(() => void report(tries), delay);
		};
		const count = (samples: readonly Sample[]) => {
			if (closed || samples.length === 0) return;
			for (const sample of samples) pending.add(sample);
			if (busy.value === 0) busy.set(1);
			if (timer === undefined) schedule(REPORT_AFTER_MS, 1);
		};

		/** A model provider's kind (`anthropic`) for its thing's id, the id itself once it is no longer held. */
		const names = new Map<string, string>();
		const providerName = (provider: string): string => {
			for (const things of held.value?.things.values() ?? [])
				for (const { thing, kind } of things) names.set(thing, kind.replace(/^pi\.providers\./, ""));
			return names.get(provider) ?? provider;
		};

		self.contribute(HarnessPlugins, [
			defineExtension({
				name: otelPlugin.id("counts"),
				hooks: [
					hook(GenerationTask, {
						afterResponse: ({ provider, model, stopReason }) =>
							count([
								{
									metric: "responses",
									attributes: { provider: providerName(provider), model, stop: stopReason },
									value: 1,
								},
							]),
						onRunEnd: (end) => {
							const outcome = end.kind === "answered" ? "answered" : end.reason;
							count([{ metric: "runs", attributes: { outcome }, value: 1 }]);
						},
					}),
					hook(ToolTask, {
						afterTool: ({ name }, result) => {
							// A name the model made up is no tool: kept, each would be a series of its own.
							const known = result.diagnostics?.every(({ code }) => code !== "tool_unavailable") ?? true;
							const outcome = result.isError === true ? "error" : "ok";
							count([
								{ metric: "tools", attributes: { tool: known ? name : "unavailable", outcome }, value: 1 },
							]);
							return undefined;
						},
					}),
				],
			}),
		]);

		/** Follows `durable`'s ledger from now on; the function ends it. */
		const follow = (durable: Harness): (() => void) => {
			let before: SpentByModel | undefined;
			let ended = false;
			// One reading at a time, in order: two at once could count a request twice.
			let reading = Promise.resolve();
			const read = () => {
				reading = reading.then(async () => {
					if (ended) return;
					try {
						const { models } = await durable.usage(BACKGROUND_CONTEXT);
						// The first reading is where counting starts: what the session spent earlier was counted then.
						if (before !== undefined) count(spentSince(before, models, providerName));
						before = structuredClone(models);
					} catch (error) {
						if (!ended) reportError("otel: reading the session's usage failed", error, BACKGROUND_CONTEXT);
					}
				});
			};
			const observation = durable.observeCommits({
				advance: ({ changes }) => {
					if (changes.some((change) => change.type === "document" && change.record.kind === "pi.usage")) read();
				},
				end: () => {},
			});
			read();
			return () => {
				ended = true;
				observation.detach();
			};
		};

		self.onLive(async (ctx) => {
			let followed: Harness | undefined;
			let stop = () => {};
			const attach = () => {
				const durable = harness.value?.durable;
				if (durable === followed) return;
				stop();
				followed = durable;
				stop = durable === undefined ? () => {} : follow(durable);
			};
			const watch = await harness.watch(ctx);
			watch.start(async () => attach());
			attach();
			ctx.abortSignal?.addEventListener(
				"abort",
				() => {
					closed = true;
					stop();
					clearTimeout(timer);
				},
				{ once: true },
			);
		});
	});
});
