// The plugin's server contract: how another plugin's server code adds a gauge to the export. Without this plugin, what
// they add waits unread.

import type { Ctx, PiRoamPrincipal } from "@earendil-works/pi-roam/v1";
import { otelPlugin } from "./plugin.ts";

export type GaugePoint = {
	/** Low-cardinality: no session, person, path or prompt. */
	readonly attributes: Readonly<Record<string, string>>;
	readonly value: number;
};

export type Gauge = {
	/** The metric's whole name, such as `pi_roam.polls.open`. */
	readonly name: string;
	/** Its unit in UCUM, such as `{poll}`. */
	readonly unit: string;
	readonly description: string;
	/** Its points now, read at each export; it stops when `ctx` aborts. A series left out goes stale, so give a 0 where that is the value. */
	readonly read: (ctx: Ctx<PiRoamPrincipal>) => Promise<readonly GaugePoint[]>;
};

/** Every plugin's gauges, in plugin order. */
export const Gauges = otelPlugin.registry<readonly Gauge[], readonly Gauge[]>("gauges", { version: 1 });
