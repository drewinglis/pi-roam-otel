// The plugin's own names, which its facets share: no public API, so no other plugin imports them.

import { arr, map, method, num, obj, oneOf, Server, str } from "@earendil-works/pi-roam/v1";
import { otelPlugin } from "./plugin.ts";

/**
 * Takes what a session's worker counted since its last report. The totals live on the server because a worker stops
 * after a few idle minutes: a counter there would start over each time, and every session would be a series.
 */
export const MetricsSink = otelPlugin.remote("sink", {
	version: 1,
	params: {},
	hostAddress: () => Server(),
	// Session workers only (`server.ts`).
	admission: obj({}),
	state: {},
	methods: {
		add: method(
			obj({
				samples: arr(
					obj({
						metric: oneOf("tokens", "cost", "responses", "tools", "runs"),
						attributes: map(str()),
						value: num(),
					}),
				),
			}),
		),
	},
});
