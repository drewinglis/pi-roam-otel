// The metrics' vocabulary, and the counters' values: pure values, so a session's worker (which counts) and the server
// (which totals and exports) share it. Attributes are low-cardinality on purpose: no session, person, path or prompt.

/** Every metric, by the short name an increment carries. */
export const METRICS = {
	tokens: { name: "pi_roam.tokens", unit: "{token}", description: "Tokens the agents' model requests used." },
	cost: { name: "pi_roam.cost", unit: "USD", description: "The model requests' cost, at the catalog's prices." },
	responses: {
		name: "pi_roam.model.responses",
		unit: "{response}",
		description: "Model responses, by how they ended.",
	},
	tools: { name: "pi_roam.tool.calls", unit: "{call}", description: "Tool calls, by tool and outcome." },
	runs: { name: "pi_roam.runs", unit: "{run}", description: "Agent runs that ended, by outcome." },
} as const;

/** A metric's short name. */
export type MetricKey = keyof typeof METRICS;

/** A series' attributes. */
export type Attributes = Readonly<Record<string, string>>;

/** One series' value: a total, or what to add to one. */
export type Sample = { readonly metric: MetricKey; readonly attributes: Attributes; readonly value: number };

/** A sample's series, as a key: the same whatever its attributes' order. */
export function seriesOf({ metric, attributes }: Sample): string {
	return JSON.stringify([metric, Object.entries(attributes).sort(([a], [b]) => (a < b ? -1 : 1))]);
}

/** Counters by metric and attributes: they only rise. */
export class Counters {
	readonly #samples = new Map<string, Sample>();

	/** Adds `sample`; a value that is no positive finite number is dropped, as a counter never falls. */
	add(sample: Sample): void {
		if (!Number.isFinite(sample.value) || sample.value <= 0) return;
		const key = seriesOf(sample);
		const value = (this.#samples.get(key)?.value ?? 0) + sample.value;
		this.#samples.set(key, { ...sample, value });
	}

	/** Every series now. */
	samples(): Sample[] {
		return [...this.#samples.values()];
	}

	/** Every series now, emptied. */
	take(): Sample[] {
		const taken = this.samples();
		this.#samples.clear();
		return taken;
	}
}
