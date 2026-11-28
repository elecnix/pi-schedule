/** Tests for the `when` parser. No clock is read: `now` is always passed in. */

import { describe, it } from "node:test";
import { strict as assert } from "node:assert";

import { parseWhen } from "../src/parse-when.ts";

const NOW = new Date(2026, 10, 28, 20, 0, 0).getTime(); // 2026-11-28 20:00 local

function dueAt(input: string, now = NOW): number {
	const result = parseWhen(input, now);
	assert.equal(result.ok, true, `${input} should parse`);
	return result.ok ? result.dueAt : 0;
}

function errorOf(input: string, now = NOW): string {
	const result = parseWhen(input, now);
	assert.equal(result.ok, false, `${input} should be rejected`);
	return result.ok ? "" : result.error;
}

describe("parseWhen: delays", () => {
	it("reads minutes, hours, seconds and days", () => {
		assert.equal(dueAt("in 30m"), NOW + 30 * 60_000);
		assert.equal(dueAt("in 45s"), NOW + 45_000);
		assert.equal(dueAt("in 2h"), NOW + 2 * 3_600_000);
		assert.equal(dueAt("in 2 days"), NOW + 2 * 86_400_000);
	});

	it("adds compound delays and tolerates spacing", () => {
		assert.equal(dueAt("in 1h30m"), NOW + 90 * 60_000);
		assert.equal(dueAt("in 1h 30m"), NOW + 90 * 60_000);
		assert.equal(dueAt("in 90 minutes"), NOW + 90 * 60_000);
	});

	it("rejects a delay with no unit or no amount", () => {
		assert.match(errorOf("in 30"), /cannot read the delay/);
		assert.match(errorOf("in soon"), /cannot read the delay/);
		assert.match(errorOf("in"), /cannot read/);
	});
});

describe("parseWhen: local clock times", () => {
	it("takes a 24-hour time later today", () => {
		assert.equal(dueAt("21:05"), new Date(2026, 10, 28, 21, 5).getTime());
	});

	it("rolls a past clock time to tomorrow", () => {
		assert.equal(
			dueAt("19:30"),
			new Date(2026, 10, 29, 19, 30).getTime(),
		);
	});

	it("reads a 12-hour time and accepts a leading at", () => {
		assert.equal(
			dueAt("at 9:05pm"),
			new Date(2026, 10, 28, 21, 5).getTime(),
		);
		assert.equal(dueAt("9pm"), new Date(2026, 10, 28, 21, 0).getTime());
		assert.equal(dueAt("12am"), new Date(2026, 10, 29, 0, 0).getTime());
	});

	it("rejects an impossible time of day", () => {
		assert.match(errorOf("25:00"), /not a real time/);
	});
});

describe("parseWhen: absolute local dates", () => {
	it("reads YYYY-MM-DD HH:MM as local time", () => {
		assert.equal(
			dueAt("2026-12-01 09:30"),
			new Date(2026, 11, 1, 9, 30).getTime(),
		);
	});

	it("accepts a T separator", () => {
		assert.equal(
			dueAt("2026-12-01T09:30:15"),
			new Date(2026, 11, 1, 9, 30, 15).getTime(),
		);
	});

	it("leaves an ISO timestamp with a zone to Date", () => {
		assert.equal(
			dueAt("2026-12-01T09:30:00Z"),
			Date.parse("2026-12-01T09:30:00Z"),
		);
	});

	it("rejects a date the calendar does not have", () => {
		assert.match(errorOf("2026-02-31 10:00"), /not a real date/);
	});

	it("rejects a time in the past", () => {
		assert.match(errorOf("2026-11-01 09:00"), /is in the past/);
		assert.match(errorOf("2020-01-01T00:00:00Z"), /is in the past/);
	});
});

describe("parseWhen: unreadable input", () => {
	it("explains the accepted forms instead of guessing", () => {
		assert.match(errorOf("tomorrow morning"), /cannot read/);
		assert.match(errorOf("tomorrow morning"), /in 30m/);
		assert.match(errorOf(""), /a time is required/);
	});
});
