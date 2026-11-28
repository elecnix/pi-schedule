/** A clock the tests advance by hand, so no test sleeps. */

import type { Clock } from "../src/scheduler.ts";

interface FakeTimer {
	at: number;
	handler: () => void | Promise<void>;
}

export class FakeClock implements Clock {
	private current: number;
	private nextId = 1;
	private readonly timers = new Map<number, FakeTimer>();

	constructor(start: number) {
		this.current = start;
	}

	now(): number {
		return this.current;
	}

	setTimer(handler: () => void | Promise<void>, delayMs: number): unknown {
		const id = this.nextId++;
		this.timers.set(id, {
			at: this.current + Math.max(0, delayMs),
			handler,
		});
		return id;
	}

	clearTimer(handle: unknown): void {
		this.timers.delete(handle as number);
	}

	/** The timers currently armed, in no particular order. */
	armed(): Array<{ id: number; at: number }> {
		return [...this.timers.entries()]
			.map(([id, timer]) => ({ id, at: timer.at }))
			.sort((a, b) => a.at - b.at);
	}

	/** Move the clock forward, running every timer that comes due on the way. */
	async advance(ms: number): Promise<void> {
		const target = this.current + ms;
		for (let guard = 0; guard < 1_000; guard++) {
			const due = [...this.timers.entries()]
				.filter(([, timer]) => timer.at <= target)
				.sort((a, b) => a[1].at - b[1].at)[0];
			if (!due) break;
			const [id, timer] = due;
			this.timers.delete(id);
			this.current = Math.max(this.current, timer.at);
			await timer.handler();
		}
		this.current = target;
	}
}
