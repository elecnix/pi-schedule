/** Deterministic, locale-independent formatting of due times and delays. */

export function formatLocal(timestamp: number): string {
	const date = new Date(timestamp);
	const pad = (value: number) => String(value).padStart(2, "0");
	return (
		`${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}` +
		` ${pad(date.getHours())}:${pad(date.getMinutes())}`
	);
}

/** "2d 3h", "1h 5m", "4m 9s", "8s". */
export function formatDuration(ms: number): string {
	const total = Math.max(0, Math.round(ms / 1000));
	const days = Math.floor(total / 86_400);
	const hours = Math.floor((total % 86_400) / 3600);
	const minutes = Math.floor((total % 3600) / 60);
	const seconds = total % 60;
	if (days > 0) return hours > 0 ? `${days}d ${hours}h` : `${days}d`;
	if (hours > 0) return minutes > 0 ? `${hours}h ${minutes}m` : `${hours}h`;
	if (minutes > 0) return seconds > 0 ? `${minutes}m ${seconds}s` : `${minutes}m`;
	return `${seconds}s`;
}

export function formatRelative(dueAt: number, now: number): string {
	const delta = dueAt - now;
	if (delta <= 0) return `due now`;
	return `in ${formatDuration(delta)}`;
}

/** A job's text on one line: the form the list, a message and a log use. */
export function oneLine(text: string): string {
	return text.replace(/\s+/g, " ").trim();
}
