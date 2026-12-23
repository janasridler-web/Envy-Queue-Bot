import { createRequire } from "node:module";

import { validate } from "node-cron";

// The same matcher the scheduler uses, so both always agree
const TimeMatcher = createRequire(import.meta.url)("node-cron/src/time-matcher.js");
const MINUTE_MS = 60_000;
const MAX_LOOKBACK_MS = 35 * 24 * 60 * MINUTE_MS;

/**
 * node-cron 3.0.3 filters range steps with value % step === 0.
 * Expand numeric minute range steps before validation and registration so
 * 1-59/2 means 1,3,...,59. Preserve the original expression in the database.
 * Other cron fields retain their existing library behavior.
 */
export function normalizeScheduleCron(expression: string): string {
	if (typeof expression !== "string") throw new Error("Invalid cron");
	const fields = expression.trim().split(/\s+/);
	if (fields.length !== 5) throw new Error("Invalid cron");

	const minutes = fields[0].split(",");
	// Only change fields containing a numeric range step. Leave ordinary
	// expressions (including */2) to the installed scheduler.
	if (minutes.some(part => /^\d+-\d+\/\d+$/.test(part))) {
		fields[0] = minutes.map(part => {
			if (!part.includes("/")) return part;
			const match = /^(?:(\d+)-(\d+)|\*)\/(\d+)$/.exec(part);
			if (!match) throw new Error("Invalid minute step");

			const start = match[1] === undefined ? 0 : Number(match[1]);
			const end = match[2] === undefined ? 59 : Number(match[2]);
			const step = Number(match[3]);
			if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) ||
				!Number.isSafeInteger(step) || start < 0 || end > 59 ||
				start > end || step < 1) {
				throw new Error("Invalid minute range or step");
			}

			const values: number[] = [];
			for (let minute = start; minute <= end; minute += step) values.push(minute);
			return values.join(",");
		}).join(",");
	}

	const normalized = fields.join(" ");
	if (!validate(normalized)) throw new Error("Invalid cron");
	return normalized;
}

/** The latest time a schedule was due after `from` and up to `to`, or undefined if it wasn't. Looks back 35 days at most. */
export function findLastRun(expression: string, timezone: string | undefined, from: number, to: number): number | undefined {
	const matcher = new TimeMatcher(normalizeScheduleCron(expression), timezone);
	const earliest = Math.max(from, to - MAX_LOOKBACK_MS);
	for (let time = Math.floor(to / MINUTE_MS) * MINUTE_MS; time > earliest; time -= MINUTE_MS) {
		if (matcher.match(new Date(time))) return time;
	}
}
