// What a session spent between two readings of Durable's ledger (`pi.usage`), as samples. The ledger holds every model
// request, compactions, failed attempts and prompt cache refreshes included, and is committed with what it counts: a
// restart neither loses nor repeats any of it, as a hook could.

import type { Sample } from "./metrics.ts";

/** The ledger's counters of one model, as far as they are exported. */
type Spent = {
	readonly input: number;
	readonly output: number;
	readonly cacheRead: number;
	readonly cacheWrite: number;
	readonly cost: { readonly total: number };
};

/** The ledger's models, each keyed `provider/model`. */
export type SpentByModel = Readonly<Record<string, Spent>>;

/**
 * What `now` holds beyond `before`. `providerName` names the model provider a key starts with: in Pi Roam that is a
 * thing's id, which means nothing in a dashboard.
 */
export function spentSince(
	before: SpentByModel,
	now: SpentByModel,
	providerName: (provider: string) => string,
): Sample[] {
	return Object.entries(now).flatMap(([key, spent]) => {
		const old = Object.hasOwn(before, key) ? before[key] : undefined;
		// A model's id may hold slashes itself (`openai/gpt-5`): only the first one ends the provider.
		const slash = key.indexOf("/");
		const attributes = { provider: providerName(key.slice(0, slash)), model: key.slice(slash + 1) };
		const tokens = (kind: string, value: number): Sample => ({
			metric: "tokens",
			attributes: { ...attributes, kind },
			value,
		});
		const samples: Sample[] = [
			tokens("input", spent.input - (old?.input ?? 0)),
			tokens("output", spent.output - (old?.output ?? 0)),
			tokens("cache_read", spent.cacheRead - (old?.cacheRead ?? 0)),
			tokens("cache_write", spent.cacheWrite - (old?.cacheWrite ?? 0)),
			{ metric: "cost", attributes, value: spent.cost.total - (old?.cost.total ?? 0) },
		];
		return samples.filter(({ value }) => value > 0);
	});
}
