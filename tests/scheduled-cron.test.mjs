import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { test } from "node:test";
import { normalizeScheduleCron } from "../src/utils/schedule-cron.utils.ts";

const require = createRequire(import.meta.url);
// Test the actual installed scheduler's matching logic, not a mock.
const TimeMatcher = require("node-cron/src/time-matcher");
const odd = Array.from({ length: 30 }, (_, index) => index * 2 + 1);
const even = Array.from({ length: 30 }, (_, index) => index * 2);
const all = Array.from({ length: 60 }, (_, index) => index);

function matchingMinutes(expression, timezone = "Asia/Singapore", hour = 8) {
	const matcher = new TimeMatcher(expression, timezone);
	return all.filter(minute => matcher.match(new Date(Date.UTC(2026, 11, 22, hour, minute, 0))));
}

test("numeric minute range steps alternate exactly with ordinary even steps", () => {
	const add = normalizeScheduleCron("1-59/2 * * * *");
	const remove = normalizeScheduleCron("*/2 * * * *");
	assert.deepEqual(matchingMinutes(add), odd);
	assert.deepEqual(matchingMinutes(remove), even);
	assert.equal(matchingMinutes(add).filter(minute => matchingMinutes(remove).includes(minute)).length, 0);
	assert.deepEqual(matchingMinutes(add, "Asia/Singapore", 9), odd);
	assert.deepEqual(matchingMinutes(add, "America/Chicago"), odd);
});

test("range steps anchor to their start, and can be combined with minute lists", () => {
	assert.deepEqual(matchingMinutes(normalizeScheduleCron("4-18/5 * * * *")), [4, 9, 14]);
	assert.deepEqual(matchingMinutes(normalizeScheduleCron("1-7/3,12,20-30/4 * * * *")), [1, 4, 7, 12, 20, 24, 28]);
	assert.deepEqual(matchingMinutes(normalizeScheduleCron("1-3/2,*/15 * * * *")), [0, 1, 3, 15, 30, 45]);
});

test("ordinary schedules and the explicit odd-minute workaround remain valid", () => {
	for (const expression of ["0 9 * * *", "*/2 * * * *", "0 9 * * MON-FRI", odd.join(",") + " * * * *"]) {
		assert.equal(normalizeScheduleCron(expression), expression);
	}
	assert.deepEqual(matchingMinutes(normalizeScheduleCron(odd.join(",") + " * * * *")), odd);
});

test("invalid range steps and invalid five-field cron expressions are rejected", () => {
	for (const expression of ["1-59/0 * * * *", "1-60/2 * * * *", "59-1/2 * * * *", "1-9999999999999999/2 * * * *", "1-59/9007199254740992 * * * *", "1-59/2 * * *", "1-59/2 * * * * *", "1-59/2 99 * * *"]) {
		assert.throws(() => normalizeScheduleCron(expression), /Invalid/);
	}
});
