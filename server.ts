// The server's side: every session's counts added up, and exported on an interval while `drewinglis.otel.json` names an
// endpoint. Without the file nothing leaves the Pi.

import { hostname } from "node:os";
import { setTimeout as sleep } from "node:timers/promises";
import {
	allow,
	BACKGROUND_CONTEXT,
	type Context,
	type Ctx,
	constant,
	contribute,
	defineFacet,
	deny,
	map,
	type PiRoamPrincipal,
	reportError,
	unknown,
	withAbortSignal,
} from "@earendil-works/pi-roam/v1";
import {
	type ConfigEntryReport,
	ConfigFiles,
	configFile,
	defineConfigFile,
	type LayerRead,
	ServerRuntime,
} from "@earendil-works/pi-roam/v1/server";
import { Gauges } from "./contract.server.ts";
import { Counters, type Sample, seriesOf } from "./metrics.ts";
import { type GaugeReading, requestOf, send } from "./otlp.ts";
import { MetricsSink } from "./own.ts";
import { otelPlugin } from "./plugin.ts";
import { type Target, targetOf } from "./settings.ts";

const EXPORTER = otelPlugin.id("exporter");

/** How long one export waits for the gauges. */
const GAUGES_MS = 5_000;

/** The plugin's config file. What `pi-roam config` shows: which fields are set, never their values. */
const OtelFile = defineConfigFile({
	name: "drewinglis.otel.json",
	format: "jsonc",
	schema: map(unknown()),
	display: { "/*": "present" },
	reporters: [EXPORTER],
});

/** A layer's value: the one read, the last good one while it can't be read, none when the file is absent. */
function settingsIn(layer: LayerRead<Record<string, unknown>>): Record<string, unknown> | undefined {
	if (layer.kind === "read") return layer.value;
	return layer.kind === "unreadable" ? layer.held?.value : undefined;
}

export default defineFacet((host, self) => {
	const totals = new Counters();
	const startedAt = Date.now();

	host.serve(
		MetricsSink,
		() => ({
			add: async ({ samples }) => {
				for (const sample of samples) totals.add(sample);
				return null;
			},
		}),
		{
			admit: (_params, principal) =>
				constant(principal.kind === "worker" ? allow({}) : deny("otel: a session's worker only")),
		},
	);

	host.serve(Gauges, { compose: (table) => table.flatMap(({ value }) => value) });

	self.contribute(ConfigFiles, [OtelFile]);
	contribute(host, EXPORTER, (own) => {
		const file = configFile(own, OtelFile);
		const runtime = own.registry(ServerRuntime);
		const gauges = own.registry(Gauges);
		/** The gauges that failed at the last export, by name. */
		let unread = new Set<string>();
		let target: Target | undefined;
		/** Ends the wait under way, so a new target is used at once. */
		let wake = new AbortController();
		let failing = false;
		/** The series the target took a value of: any other starts with a 0 (`requestOf`). */
		let sent = new Set<string>();

		/** Every gauge's points now, without those that can't be read. */
		const readGauges = async (ctx: Ctx<PiRoamPrincipal>, stop?: AbortSignal): Promise<GaugeReading[]> => {
			const failed = new Set<string>();
			const read = await Promise.all(
				gauges.value.map(async ({ name, unit, description, read }) => {
					try {
						return [{ name, unit, description, points: await read(ctx) }];
					} catch (error) {
						failed.add(name);
						// Once per outage, not once per interval.
						if (!unread.has(name) && stop?.aborted !== true)
							reportError(`otel: the gauge ${name} can't be read`, error, BACKGROUND_CONTEXT);
						return [];
					}
				}),
			);
			unread = failed;
			return read.flat();
		};

		const exportNow = async (ctx: Context) => {
			if (target === undefined) return;
			const signal = ctx.abortSignal;
			const limit = AbortSignal.timeout(GAUGES_MS);
			const bounded = withAbortSignal(signal === undefined ? limit : AbortSignal.any([signal, limit]), ctx);
			try {
				const readings = await runtime.value.host.root((root) => readGauges(root, signal), bounded);
				const samples = totals.samples();
				// The settings may have changed meanwhile.
				if (target === undefined || (samples.length === 0 && readings.length === 0)) return;
				// One instance per machine: a restart is a counter reset, which Prometheus handles, not a new series.
				const resource = {
					"service.name": "pi-roam",
					"service.instance.id": hostname(),
					...target.resource,
				};
				const known = sent;
				const isNew = (sample: Sample) => !known.has(seriesOf(sample));
				await send(target, requestOf(samples, readings, { resource, startedAt, now: Date.now(), isNew }), signal);
				for (const sample of samples) known.add(seriesOf(sample));
				failing = false;
			} catch (error) {
				// Once per outage, not once per interval.
				if (!failing && signal?.aborted !== true) reportError("otel: the export failed", error, BACKGROUND_CONTEXT);
				failing = true;
			}
		};

		own.on(own.follow(file.attach), ({ value: state }) => {
			const entries: ConfigEntryReport[] = [];
			// The Pi's own file, else the device's.
			const layer = settingsIn(state.layers.pi) === undefined ? "admin" : "pi";
			const value = settingsIn(state.layers[layer]);
			const read = value === undefined ? undefined : targetOf(value);
			target = undefined;
			if (read !== undefined && "endpoint" in read) {
				target = read;
				entries.push({ at: "/", layer, status: "applied", text: "exporting" });
			} else {
				for (const { at, text } of read ?? []) entries.push({ at, layer, status: "not-applied", text });
			}
			file.report({ generation: state.generation, reporter: EXPORTER, entries });
			failing = false;
			// Another target, or another resource, has none of them.
			sent = new Set();
			wake.abort();
		});

		own.onLive(async (ctx) => {
			const ended = ctx.abortSignal;
			const live = () => ended?.aborted !== true;
			while (live()) {
				wake = new AbortController();
				const signal = ended === undefined ? wake.signal : AbortSignal.any([ended, wake.signal]);
				await sleep(target?.intervalMs ?? 3_600_000, undefined, { signal, ref: false }).catch(() => {});
				if (live()) await exportNow(ctx);
			}
		});
	});
});
