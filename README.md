# OpenTelemetry metrics

A Pi Roam plugin (`drewinglis.otel`) that exports what your agents use as OpenTelemetry metrics, straight to Prometheus
or to any OTLP collector. It has no dependencies, and sends nothing until you configure an endpoint.

## Metrics

| Metric | In Prometheus | Attributes |
| --- | --- | --- |
| `pi_roam.tokens` | `pi_roam_tokens_total` | `provider`, `model`, `kind` (`input`, `output`, `cache_read`, `cache_write`) |
| `pi_roam.cost` | `pi_roam_cost_USD_total` | `provider`, `model` |
| `pi_roam.model.responses` | `pi_roam_model_responses_total` | `provider`, `model`, `stop` |
| `pi_roam.tool.calls` | `pi_roam_tool_calls_total` | `tool`, `outcome` (`ok`, `error`) |
| `pi_roam.runs` | `pi_roam_runs_total` | `outcome` (`answered`, or why it wasn't) |

Tokens and cost include compactions, failed attempts and prompt cache refreshes. Cost is the model catalog's list price,
so with a subscription it is not what you pay. Prompts, answers, tool arguments, people and session names are never sent.

Other plugins add their own, such as the pull requests watched by
[pi-roam-pr-events](https://github.com/drewinglis/pi-roam-pr-events).

## Set it up

1. Let Prometheus take OTLP: start it with `--web.enable-otlp-receiver`. The receiver has no authentication of its own.
2. Install the plugin:

   ```sh
   pi-roam plugin install /path/to/pi-roam-otel
   ```

3. Write `drewinglis.otel.json` in the Pi's config folder (`~/.config/pi/server/default/`):

   ```jsonc
   {
     "endpoint": "http://prometheus.example.com:9090/api/v1/otlp/v1/metrics",
     // The rest is optional.
     "authorizationFile": "/run/secrets/prometheus-authorization",
     "intervalSeconds": 30,
     "resourceAttributes": { "deployment.environment.name": "home" }
   }
   ```

Changes to the file apply as you save it. `pi-roam config check` says what is wrong with it.

- `endpoint` is the whole URL. For a collector it usually ends in `:4318/v1/metrics`.
- `authorizationFile` holds the whole header value, such as `Bearer abc123`. It is read at each export.
- `service.name` is `pi-roam` (Prometheus' `job`) and `service.instance.id` the host name (`instance`). Set them in
  `resourceAttributes` where several Pis run on one host: two with the same pair would overwrite each other.

Some queries:

```promql
sum by (model) (increase(pi_roam_cost_USD_total[1d]))
sum by (model, kind) (rate(pi_roam_tokens_total[5m]))
sum by (tool) (increase(pi_roam_tool_calls_total{outcome="error"}[1h]))
```

## Add a gauge

Depend on this repository at a commit:

```json
"dependencies": {
  "pi-roam-otel": "https://codeload.github.com/drewinglis/pi-roam-otel/tar.gz/<commit>"
}
```

Then contribute it from your `server.ts`, all of a plugin's gauges in one array:

```ts
import { Gauges } from "pi-roam-otel/contract.server";

self.contribute(Gauges, [
	{
		name: "pi_roam.polls.open",
		unit: "{poll}",
		description: "Polls that take votes.",
		read: async (ctx) => [{ attributes: {}, value: await openPolls(ctx) }],
	},
]);
```

- `read` runs at each export, and only while an endpoint is configured. It has 5 seconds, after which `ctx` aborts.
- Give a 0 where that is the value: a series you leave out goes stale.
- One that throws is left out of that export, and reported once until it works again.
- Keep attributes low-cardinality: no sessions, people, paths or prompts.

Don't name `drewinglis.otel` in your `plugin.json`'s `requires`: without this plugin, your gauge isn't read, and the rest
of your plugin works. Where it was never installed, Pi Roam notes that nothing serves `drewinglis.otel.gauges`, which is
harmless.

## How it works

Each session's worker counts, and reports to the Pi's server about once a second. The server keeps the totals and exports
them. Workers stop after a few idle minutes, so counters kept there would keep starting over.

- **Totals are in memory.** They start at 0 when the server restarts or the plugin reloads, which `rate()` and
  `increase()` handle. What wasn't exported yet, at most one interval, is lost.
- **An outage loses nothing** while the server runs: totals are cumulative, so the next export catches up.
- **A new series starts with a 0**, sent just before its first value, so `increase()` counts the first run or failure
  after a restart too.

## Develop

```sh
npm install --ignore-scripts
npm run format
npm run check
npm test
```

`npm test` starts a real Pi Roam server with a scripted model. To send its counts to a real Prometheus as well:

```sh
OTEL_TEST_ENDPOINT=http://localhost:9090/api/v1/otlp/v1/metrics npm test
```

On NixOS, npm's Biome binary doesn't run: set `BIOME_BINARY` to one from nixpkgs or Biome's static `musl` build.

## License

[MIT](LICENSE)
