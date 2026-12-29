// OTLP over HTTP as JSON, written by hand: a few metrics need no SDK, and the plugin then installs without npm. Totals are
// cumulative since `startedAt`, what Prometheus expects, so a failed export loses nothing: the next one carries it.

import { readFile } from "node:fs/promises";
import type { Gauge, GaugePoint } from "./contract.server.ts";
import { type Attributes, METRICS, type MetricKey, type Sample } from "./metrics.ts";
import type { Target } from "./settings.ts";

/** How long one export may take. */
const TIMEOUT_MS = 10_000;

/** Attributes in OTLP's form. */
const attributesOf = (attributes: Attributes) =>
	Object.entries(attributes).map(([key, value]) => ({ key, value: { stringValue: value } }));

/** Milliseconds since the epoch as OTLP's nanoseconds: a string, as they pass a double's integers. */
const nanos = (ms: number) => `${Math.trunc(ms)}000000`;

/** A gauge's description with the points it answered. */
export type GaugeReading = Pick<Gauge, "name" | "unit" | "description"> & { readonly points: readonly GaugePoint[] };

/** How long before its first value a new series' 0 is stamped. */
const ZERO_BEFORE_MS = 1_000;

/**
 * An `ExportMetricsServiceRequest` of `gauges` and `samples`, totals from `startedAt` to `now` (epoch milliseconds). A
 * series `isNew` says the target doesn't have yet gets a 0 just before its value: Prometheus' `increase()` counts from a
 * series' first sample, so without it the first run or failure would never show.
 */
export function requestOf(
	samples: readonly Sample[],
	gauges: readonly GaugeReading[],
	{
		resource,
		startedAt,
		now,
		isNew,
	}: { resource: Attributes; startedAt: number; now: number; isNew: (sample: Sample) => boolean },
) {
	const sums = (Object.keys(METRICS) as MetricKey[]).flatMap((key) => {
		const dataPoints = samples
			.filter(({ metric }) => metric === key)
			.flatMap((sample) => {
				const point = (at: number, value: number) => ({
					attributes: attributesOf(sample.attributes),
					startTimeUnixNano: nanos(Math.min(startedAt, at)),
					timeUnixNano: nanos(at),
					asDouble: value,
				});
				const latest = point(now, sample.value);
				return isNew(sample) ? [point(now - ZERO_BEFORE_MS, 0), latest] : [latest];
			});
		// 2: AGGREGATION_TEMPORALITY_CUMULATIVE.
		return dataPoints.length === 0
			? []
			: [{ ...METRICS[key], sum: { aggregationTemporality: 2, isMonotonic: true, dataPoints } }];
	});
	const read = gauges
		.filter(({ points }) => points.length > 0)
		.map(({ name, unit, description, points }) => ({
			name,
			unit,
			description,
			gauge: {
				dataPoints: points.map(({ attributes, value }) => ({
					attributes: attributesOf(attributes),
					timeUnixNano: nanos(now),
					asDouble: value,
				})),
			},
		}));
	return {
		resourceMetrics: [
			{
				resource: { attributes: attributesOf(resource) },
				scopeMetrics: [{ scope: { name: "drewinglis.otel" }, metrics: [...sums, ...read] }],
			},
		],
	};
}

/** Sends `request` to `target`; throws unless it was taken. The error never holds the URL or the header. */
export async function send(target: Target, request: ReturnType<typeof requestOf>, signal?: AbortSignal): Promise<void> {
	const headers: Record<string, string> = { "content-type": "application/json" };
	// Read at each export: a rotated secret needs no restart.
	if (target.authorizationFile !== undefined)
		headers.authorization = (await readFile(target.authorizationFile, "utf8")).trim();
	const timeout = AbortSignal.timeout(TIMEOUT_MS);
	const response = await fetch(target.endpoint, {
		method: "POST",
		headers,
		body: JSON.stringify(request),
		// A redirect would turn the POST into a GET, or take it somewhere nobody configured.
		redirect: "error",
		signal: signal === undefined ? timeout : AbortSignal.any([signal, timeout]),
	});
	const text = await response.text();
	if (!response.ok) throw new Error(`HTTP ${response.status}: ${text.trim().slice(0, 300)}`);
}
