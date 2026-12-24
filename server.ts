// The server's side: every session's counts added up, and exported on an interval while `drewinglis.otel.json` names an
// endpoint. Without the file nothing leaves the Pi.

import { hostname } from "node:os";
import { setTimeout as sleep } from "node:timers/promises";
import {
	allow,
	BACKGROUND_CONTEXT,
	constant,
	contribute,
	defineFacet,
	deny,
	map,
	reportError,
	unknown,
} from "@earendil-works/pi-roam/v1";
import {
	type ConfigEntryReport,
	ConfigFiles,
	configFile,
	defineConfigFile,
	type LayerRead,
} from "@earendil-works/pi-roam/v1/server";
import { Counters, type Sample, seriesOf } from "./metrics.ts";
import { requestOf, send } from "./otlp.ts";
import { MetricsSink } from "./own.ts";
import { otelPlugin } from "./plugin.ts";
import { type Target, targetOf } from "./settings.ts";

const EXPORTER = otelPlugin.id("exporter");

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

	self.contribute(ConfigFiles, [OtelFile]);
	contribute(host, EXPORTER, (own) => {
		const file = configFile(own, OtelFile);
		let target: Target | undefined;
		/** Ends the wait under way, so a new target is used at once. */
		let wake = new AbortController();
		let failing = false;
		/** The series the target took a value of: any other starts with a 0 (`requestOf`). */
		let sent = new Set<string>();

		const exportNow = async (signal?: AbortSignal) => {
			const samples = totals.samples();
			if (target === undefined || samples.length === 0) return;
			// One instance per machine: a restart is a counter reset, which Prometheus handles, not a new series.
			const resource = {
				"service.name": "pi-roam",
				"service.instance.id": hostname(),
				...target.resource,
			};
			const known = sent;
			const isNew = (sample: Sample) => !known.has(seriesOf(sample));
			try {
				await send(target, requestOf(samples, { resource, startedAt, now: Date.now(), isNew }), signal);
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
				if (live()) await exportNow(ended);
			}
		});
	});
});
