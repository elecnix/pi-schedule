/**
 * Turn the `when` argument of `schedule_add` into an epoch millisecond due
 * time. Two forms are accepted: a delay (`in 30m`, `in 1h30m`) and an absolute
 * local time (`21:05`, `2026-12-01 09:30`).
 */

export type ParseResult =
	| { ok: true; dueAt: number }
	| { ok: false; error: string };

const USAGE =
	'Use a delay such as "in 30m" or "in 1h30m", or a local time such as "21:05" or "2026-12-01 09:30".';

const DURATION_UNITS: Record<string, number> = {
	s: 1000,
	sec: 1000,
	secs: 1000,
	second: 1000,
	seconds: 1000,
	m: 60_000,
	min: 60_000,
	mins: 60_000,
	minute: 60_000,
	minutes: 60_000,
	h: 3_600_000,
	hr: 3_600_000,
	hrs: 3_600_000,
	hour: 3_600_000,
	hours: 3_600_000,
	d: 86_400_000,
	day: 86_400_000,
	days: 86_400_000,
	w: 604_800_000,
	week: 604_800_000,
	weeks: 604_800_000,
};

/** An ISO timestamp that carries a zone is already absolute; leave it to Date. */
const ISO_WITH_ZONE =
	/^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(?::\d{2})?(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})$/i;

const ISO_LOCAL =
	/^(\d{4})-(\d{2})-(\d{2})[T ](\d{1,2}):(\d{2})(?::(\d{2}))?$/;

const CLOCK_TIME = /^(\d{1,2})(?::(\d{2}))?(?::(\d{2}))?\s*(am|pm)?$/i;

export function parseWhen(input: string, now: number): ParseResult {
	const raw = input.trim();
	if (raw === "") return fail('a time is required');

	const duration = /^in\s+(.+)$/i.exec(raw);
	if (duration) {
		const ms = parseDuration(duration[1]);
		if (ms === null) return fail(`cannot read the delay "${duration[1]}"`);
		return { ok: true, dueAt: now + ms };
	}

	if (ISO_WITH_ZONE.test(raw)) {
		const dueAt = Date.parse(raw);
		if (Number.isNaN(dueAt)) return fail(`cannot read the time "${raw}"`);
		if (dueAt <= now) return fail(`"${raw}" is in the past`);
		return { ok: true, dueAt };
	}

	const absolute = ISO_LOCAL.exec(raw);
	if (absolute) {
		const [, year, month, day, hour, minute, second] = absolute;
		const local = localDate(
			Number(year),
			Number(month),
			Number(day),
			Number(hour),
			Number(minute),
			Number(second ?? 0),
		);
		if (!local) return fail(`"${raw}" is not a real date and time`);
		if (local <= now) return fail(`"${raw}" is in the past`);
		return { ok: true, dueAt: local };
	}

	const clock = CLOCK_TIME.exec(raw.replace(/^at\s+/i, ""));
	if (clock) {
		const [, hourText, minuteText, secondText, meridiem] = clock;
		const hour = to24Hour(Number(hourText), meridiem);
		const minute = Number(minuteText ?? 0);
		const second = Number(secondText ?? 0);
		if (hour === null || minute > 59 || second > 59) {
			return fail(`"${raw}" is not a real time of day`);
		}
		const today = new Date(now);
		let dueAt = localDate(
			today.getFullYear(),
			today.getMonth() + 1,
			today.getDate(),
			hour,
			minute,
			second,
		);
		if (dueAt === null) return fail(`"${raw}" is not a real time of day`);
		// A bare clock time means the next occurrence, so 21:05 said at 22:00
		// is tomorrow.
		if (dueAt <= now) {
			dueAt = localDate(
				today.getFullYear(),
				today.getMonth() + 1,
				today.getDate() + 1,
				hour,
				minute,
				second,
			) as number;
		}
		return { ok: true, dueAt };
	}

	return fail(`cannot read "${raw}"`);
}

function fail(error: string): ParseResult {
	return { ok: false, error: `${error}. ${USAGE}` };
}

function parseDuration(spec: string): number | null {
	const pattern = /(\d+(?:\.\d+)?)\s*([a-z]+)/gi;
	let total = 0;
	for (const match of spec.matchAll(pattern)) {
		const unit = DURATION_UNITS[match[2].toLowerCase()];
		if (unit === undefined) return null;
		total += Number(match[1]) * unit;
	}
	if (total <= 0) return null;
	const rest = spec.replace(pattern, "").replace(/[\s,]+/g, "");
	return rest === "" ? total : null;
}

function to24Hour(hour: number, meridiem: string | undefined): number | null {
	if (!meridiem) return hour >= 0 && hour <= 23 ? hour : null;
	if (hour < 1 || hour > 12) return null;
	const lower = meridiem.toLowerCase();
	const base = hour % 12;
	return lower === "pm" ? base + 12 : base;
}

/**
 * Build a local Date and reject the values the Date constructor would
 * silently roll over, such as 31 February.
 */
function localDate(
	year: number,
	month: number,
	day: number,
	hour: number,
	minute: number,
	second: number,
): number | null {
	const date = new Date(year, month - 1, day, hour, minute, second, 0);
	if (
		date.getFullYear() !== year ||
		date.getMonth() !== month - 1 ||
		date.getDate() !== day ||
		date.getHours() !== hour ||
		date.getMinutes() !== minute ||
		date.getSeconds() !== second
	) {
		return null;
	}
	return date.getTime();
}
