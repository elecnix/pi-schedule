/**
 * The clock and its bookkeeping: one armed timer for the next due job, the
 * store as the source of truth, and one delivery per job.
 *
 * The clock is injected so tests advance time instead of sleeping.
 */

import {
	FileStore,
	FIRED_RETENTION_MS,
	type Job,
	newJobId,
} from "./store.ts";

export interface Clock {
	now(): number;
	/** `handler` may return a promise; the real clock ignores it. */
	setTimer(handler: () => void | Promise<void>, delayMs: number): unknown;
	clearTimer(handle: unknown): void;
}

export const systemClock: Clock = {
	now: () => Date.now(),
	setTimer: (handler, delayMs) => setTimeout(handler, delayMs),
	clearTimer: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
};

export interface Notifier {
	/** A job came due while this session was running. May throw when the
	 *  session is gone; the job then stays unfired for the next session. */
	fire(job: Job): void;
	/** Jobs came due while no session was running. One call per batch. */
	missed(jobs: Job[]): void;
}

/**
 * Largest delay ever handed to the timer. Every wake re-reads the clock, so a
 * laptop suspend or a forward clock jump fires late instead of never.
 */
export const MAX_ARM_MS = 60_000;

export interface SchedulerOptions {
	store: FileStore;
	clock: Clock;
	notifier: Notifier;
	armMs?: number;
	/** The session these jobs belong to. Read on every operation because the
	 *  session id is only known once pi has started the session. */
	owner?: () => string | undefined;
}

function byDueThenOrder(a: Job, b: Job): number {
	return a.dueAt - b.dueAt;
}

export class Scheduler {
	private timer: unknown;
	private active = false;
	private armMs: number;
	/** Jobs whose delivery threw in this process; a later start retries them. */
	private readonly undeliverable = new Set<string>();
	/** Serializes every operation, so a tick and a tool call never interleave. */
	private chain: Promise<unknown> = Promise.resolve();

	private readonly options: SchedulerOptions;

	constructor(options: SchedulerOptions) {
		this.options = options;
		this.armMs = options.armMs ?? MAX_ARM_MS;
	}

	/**
	 * Session start: fire what came due while no session held the clock, then
	 * arm for whatever is next. Returns the jobs reported as missed.
	 */
	start(): Promise<Job[]> {
		return this.exclusive(async () => {
			this.active = true;
			const missed = await this.options.store.withLock(() => {
				const file = this.options.store.read();
				const now = this.options.clock.now();
				const due = file.jobs
					.filter((job) => !job.fired && job.dueAt <= now && this.mine(job))
					.sort(byDueThenOrder);
				if (due.length > 0) {
					// Deliver before marking: a throw leaves every job pending, so
					// the next session reports them instead of losing them.
					this.options.notifier.missed(due);
					for (const job of due) this.markDelivered(job, now);
				}
				const kept = file.jobs.filter(
					(job) => !job.fired || this.withinRetention(job, now),
				);
				if (due.length > 0 || kept.length !== file.jobs.length) {
					this.options.store.write({ version: file.version, jobs: kept });
				}
				return due;
			});
			this.arm();
			return missed;
		});
	}

	/** Stop arming and firing: the session runtime is being torn down. */
	stop(): void {
		this.active = false;
		this.clearTimer();
	}

	add(text: string, dueAt: number): Promise<Job> {
		return this.exclusive(async () => {
			const trimmed = text.trim();
			if (trimmed === "") throw new Error("the schedule text is empty");
			if (!Number.isFinite(dueAt)) {
				throw new Error("the due time is not a number");
			}
			const job: Job = {
				id: newJobId(),
				dueAt,
				text: trimmed,
				fired: false,
			};
			const owner = this.ownerId();
			if (owner !== undefined) job.owner = owner;
			await this.options.store.withLock(() => {
				const file = this.options.store.read();
				file.jobs.push(job);
				this.options.store.write(file);
			});
			this.arm();
			return job;
		});
	}

	list(): Promise<Job[]> {
		return this.exclusive(() => {
			const file = this.options.store.read();
			return [...file.jobs].sort(byDueThenOrder);
		});
	}

	remove(id: string): Promise<boolean> {
		return this.exclusive(async () => {
			const removed = await this.options.store.withLock(() => {
				const file = this.options.store.read();
				const kept = file.jobs.filter((job) => job.id !== id);
				if (kept.length === file.jobs.length) return false;
				this.options.store.write({ version: file.version, jobs: kept });
				return true;
			});
			this.arm();
			return removed;
		});
	}

	/** Fire everything that has come due, oldest first, then re-arm. */
	tick(): Promise<void> {
		return this.exclusive(async () => {
			if (!this.active) return;
			// A bounded drain keeps a store full of long-overdue jobs from
			// spinning forever; the re-armed timer picks up any remainder.
			for (let i = 0; i < 1_000; i++) {
				if (!this.active) return;
				if (!(await this.fireNextDue())) break;
			}
			this.arm();
		});
	}

	private async fireNextDue(): Promise<boolean> {
		return this.options.store.withLock(() => {
			const file = this.options.store.read();
			const now = this.options.clock.now();
			const job = file.jobs
				.filter(
					(candidate) =>
						!candidate.fired &&
						candidate.dueAt <= now &&
						!this.undeliverable.has(candidate.id) &&
						this.mine(candidate),
				)
				.sort(byDueThenOrder)[0];
			if (!job) return false;
			try {
				this.options.notifier.fire(job);
			} catch {
				// The session is gone. Leave the job unfired; the next session
				// reports it as missed. Do not retry it in this process.
				this.undeliverable.add(job.id);
				return false;
			}
			this.markDelivered(job, now);
			this.options.store.write(file);
			return true;
		});
	}

	private markDelivered(job: Job, now: number): void {
		job.fired = true;
		job.firedAt = now;
		const owner = this.ownerId();
		if (owner !== undefined) job.deliveredBy = owner;
	}

	/** How long a fired job stays in the store, counted from its delivery. A
	 *  job that fires days late was delivered a moment ago, so its record is
	 *  kept. Jobs fired by an older version carry no delivery time, and their
	 *  due time is the best answer available. */
	private withinRetention(job: Job, now: number): boolean {
		const deliveredAt = job.firedAt ?? job.dueAt;
		return deliveredAt > now - FIRED_RETENTION_MS;
	}

	private ownerId(): string | undefined {
		return this.options.owner?.();
	}

	/** A job belongs to the session that scheduled it. A job with no recorded
	 *  owner predates ownership, and any session may deliver it. */
	private mine(job: Job): boolean {
		return job.owner === undefined || job.owner === this.ownerId();
	}

	private arm(): void {
		this.clearTimer();
		if (!this.active) return;
		let next: Job | undefined;
		const now = this.options.clock.now();
		try {
			next = this.options.store
				.read()
				.jobs.filter(
					(job) =>
						!job.fired &&
						!this.undeliverable.has(job.id) &&
						this.mine(job),
				)
				.sort(byDueThenOrder)[0];
		} catch {
			// An unreadable store was already reported by start(); leave nothing
			// armed rather than crash the session.
			return;
		}
		if (!next) return;
		// A job already due gets a zero-delay wake, never a negative one.
		const delay = Math.max(0, Math.min(next.dueAt - now, this.armMs));
		this.timer = this.options.clock.setTimer(
			() =>
				this.tick().catch((err) => {
					console.error("[schedule] tick failed:", err);
				}),
			delay,
		);
	}

	private clearTimer(): void {
		if (this.timer === undefined) return;
		this.options.clock.clearTimer(this.timer);
		this.timer = undefined;
	}

	private exclusive<T>(fn: () => T | Promise<T>): Promise<T> {
		const run = this.chain.then(fn, fn);
		this.chain = run.then(
			() => undefined,
			() => undefined,
		);
		return run;
	}
}
