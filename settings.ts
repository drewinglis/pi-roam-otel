// The plugin's config file, `drewinglis.otel.json`, checked by hand so each problem names its field. Problems are
// value-free: an endpoint may hold a credential.

import { isAbsolute } from "node:path";
import type { Attributes } from "./metrics.ts";

/** Where and how often to export. */
export type Target = {
	/** The full OTLP metrics URL. */
	readonly endpoint: string;
	/** A file holding the whole `Authorization` header, such as `Bearer …`. */
	readonly authorizationFile: string | undefined;
	readonly intervalMs: number;
	readonly resource: Attributes;
};

/** A field that keeps the file from applying. */
export type Problem = { readonly at: string; readonly text: string };

const FIELDS: ReadonlySet<string> = new Set([
	"$schema",
	"endpoint",
	"authorizationFile",
	"intervalSeconds",
	"resourceAttributes",
]);

/** The target `value` (the file's raw object) sets, or every problem it has. */
export function targetOf(value: Readonly<Record<string, unknown>>): Target | readonly Problem[] {
	const problems: Problem[] = Object.keys(value)
		.filter((key) => !FIELDS.has(key))
		.map((key) => ({ at: `/${key.replaceAll("~", "~0").replaceAll("/", "~1")}`, text: "unknown field" }));
	const { endpoint, authorizationFile, intervalSeconds = 30, resourceAttributes = {} } = value;
	if (typeof endpoint !== "string" || !isEndpoint(endpoint))
		problems.push({ at: "/endpoint", text: "must be an http or https URL without a user or password" });
	if (authorizationFile !== undefined && (typeof authorizationFile !== "string" || !isAbsolute(authorizationFile)))
		problems.push({ at: "/authorizationFile", text: "must be a full path" });
	if (typeof intervalSeconds !== "number" || intervalSeconds < 1 || intervalSeconds > 3600)
		problems.push({ at: "/intervalSeconds", text: "must be a number from 1 to 3600" });
	if (!isAttributes(resourceAttributes))
		problems.push({ at: "/resourceAttributes", text: "must be an object of strings" });
	if (problems.length > 0) return problems;
	return {
		endpoint: endpoint as string,
		authorizationFile: authorizationFile as string | undefined,
		intervalMs: (intervalSeconds as number) * 1000,
		resource: resourceAttributes as Attributes,
	};
}

/** Whether `text` is a URL `fetch` can post to (it refuses one holding a user). */
function isEndpoint(text: string): boolean {
	const url = URL.parse(text);
	return url !== null && /^https?:$/.test(url.protocol) && url.username === "" && url.password === "";
}

/** Whether `value` is an object of strings. */
function isAttributes(value: unknown): value is Attributes {
	return (
		typeof value === "object" &&
		value !== null &&
		!Array.isArray(value) &&
		Object.values(value).every((each) => typeof each === "string")
	);
}
