/**
 * Bookkeeping tests: each one advances a fake clock instead of sleeping.
 */

import { describe, it } from "node:test";
import { strict as assert } from "node:assert";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { FakeClock } from "./fake-clock.ts";
import { MAX_ARM_MS, Scheduler } from "../src/scheduler.ts";
import { FileStore, type Job } from "../src/store.ts";

const START = new Date(2026, 10, 28, 20, 0, 0).getTime();

interface Harness {
	clock: FakeClock;
	store: FileStore;
	fired: Job[];
	missed: Job[][];
	scheduler: Scheduler;
	dir: string;
}

function harness(
	options: {
		start?: number;
		file?: string;
		deliver?: (job: Job) => void;
		armMs?: number;
	} = {},
): Harness {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-schedule-"));
	const store = new FileStore(options.file ?? path.join(dir, "schedules.json"));
	const clock = new FakeClock(options.start ?? START);
	const fired: Job[] = [];
	const missed: Job[][] = [];
	const scheduler = new Scheduler({
		store,
		clock,
		armMs: options.armMs,
		notifier: {
			fire(job) {
				if (options.deliver) {
					options.deliver(job);
					return;
				}
				fired.push(job);
			},
			missed(jobs) {
				missed.push(jobs);
				fired.push(...jobs);
			},
		},
	});
	return { clock, store, fired, missed, scheduler, dir };
}

describe("Scheduler: a job fires exactly once", () => {
	it("fires a one-second job on the tick that reaches it", async () => {
		const h = harness();
		await h.scheduler.start();
		const job = await h.scheduler.add("take the bread out", h.clock.now() + 1_000);

		await h.clock.advance(999);
		assert.equal(h.fired.length, 0, "must not fire early");

		await h.clock.advance(1);
		assert.equal(h.fired.length, 1);
		assert.equal(h.fired[0].id, job.id);
		assert.equal(h.store.read().jobs[0].fired, true);
	});

	it("never fires the same job twice", async () => {
		const h = harness();
		await h.scheduler.start();
		await h.scheduler.add("one shot", h.clock.now() + 1_000);
		await h.clock.advance(1_000);
		await h.clock.advance(24 * 3_600_000);
		assert.equal(h.fired.length, 1);
		assert.equal(h.clock.armed().length, 0);
	});

	it("does not fire on a later start", async () => {
		const h = harness();
		await h.scheduler.start();
		await h.scheduler.add("already done", h.clock.now() + 1_000);
		await h.clock.advance(1_000);
		assert.deepEqual(h.store.read().jobs.map((job) => job.fired), [true]);

		const next = new Scheduler({
			store: h.store,
			clock: new FakeClock(h.clock.now()),
			notifier: {
				fire: () => assert.fail("a fired job must not fire again"),
				missed: () => assert.fail("a fired job is not missed"),
			},
		});
		await next.start();
	});
});

describe("Scheduler: two jobs at the same time", () => {
	it("fires both, in the order they were added", async () => {
		const h = harness();
		await h.scheduler.start();
		const dueAt = h.clock.now() + 60_000;
		await h.scheduler.add("first", dueAt);
		await h.scheduler.add("second", dueAt);

		await h.clock.advance(60_000);
		assert.deepEqual(
			h.fired.map((job) => job.text),
			["first", "second"],
		);
		assert.equal(h.store.read().jobs.filter((job) => !job.fired).length, 0);
	});

	it("fires an earlier job first", async () => {
		const h = harness();
		await h.scheduler.start();
		await h.scheduler.add("later", h.clock.now() + 60_000);
		await h.scheduler.add("earlier", h.clock.now() + 30_000);
		await h.clock.advance(60_000);
		assert.deepEqual(
			h.fired.map((job) => job.text),
			["earlier", "later"],
		);
	});
});

describe("Scheduler: removing a job", () => {
	it("cancels the timer and leaves nothing armed", async () => {
		const h = harness();
		await h.scheduler.start();
		const job = await h.scheduler.add("cancel me", h.clock.now() + 60_000);
		assert.equal(h.clock.armed().length, 1, "the job is armed");

		assert.equal(await h.scheduler.remove(job.id), true);
		assert.equal(h.clock.armed().length, 0, "nothing is armed after removal");
		await h.clock.advance(10 * 60_000);
		assert.equal(h.fired.length, 0);
		assert.equal(h.store.read().jobs.length, 0);
	});

	it("reports an unknown id without touching the store", async () => {
		const h = harness();
		await h.scheduler.start();
		await h.scheduler.add("keep me", h.clock.now() + 60_000);
		assert.equal(await h.scheduler.remove("nope"), false);
		assert.equal(h.store.read().jobs.length, 1);
	});
});

describe("Scheduler: the clock is re-read on every tick", () => {
	it("arms at most a minute ahead, even for a job hours away", async () => {
		const h = harness();
		await h.scheduler.start();
		await h.scheduler.add("much later", h.clock.now() + 5 * 3_600_000);
		const armed = h.clock.armed();
		assert.equal(armed.length, 1);
		assert.ok(
			armed[0].at - h.clock.now() <= MAX_ARM_MS,
			"a long delay must be split into short re-checks",
		);
		assert.ok(armed[0].at - h.clock.now() <= 60_000);
	});

	it("fires late, not never, when the process was suspended", async () => {
		const h = harness();
		await h.scheduler.start();
		await h.scheduler.add("after the sleep", h.clock.now() + 30 * 60_000);

		// The laptop sleeps for two hours: time jumps in one step, and the only
		// timer that comes due is the one-minute re-check.
		await h.clock.advance(2 * 3_600_000);
		assert.equal(h.fired.length, 1);
		assert.equal(h.fired[0].text, "after the sleep");
	});
});

describe("Scheduler: jobs missed while the process was down", () => {
	it("reports past-due jobs once at session start, marked missed", async () => {
		const first = harness();
		await first.scheduler.start();
		await first.scheduler.add("check the build", first.clock.now() + 60_000);
		await first.scheduler.add("water the plants", first.clock.now() + 120_000);
		first.scheduler.stop();

		// The session ended. Two hours later a new one starts over the same store.
		const second = new Scheduler({
			store: first.store,
			clock: new FakeClock(first.clock.now() + 2 * 3_600_000),
			notifier: {
				fire: () => assert.fail("nothing is due at runtime"),
				missed: (jobs) => first.missed.push(jobs),
			},
		});
		await second.start();

		assert.equal(first.missed.length, 1, "one note for the batch");
		assert.deepEqual(
			first.missed[0].map((job) => job.text),
			["check the build", "water the plants"],
		);
		assert.deepEqual(
			first.store.read().jobs.map((job) => job.fired),
			[true, true],
		);

		// A third start must not say it again.
		const third = new Scheduler({
			store: first.store,
			clock: new FakeClock(first.clock.now() + 3 * 3_600_000),
			notifier: {
				fire: () => assert.fail("already fired"),
				missed: () => assert.fail("already reported"),
			},
		});
		await third.start();
	});

	it("leaves a job pending when delivery throws, for the next start", async () => {
		const h = harness({
			deliver: () => {
				throw new Error("the session is gone");
			},
		});
		await h.scheduler.start();
		await h.scheduler.add("undeliverable", h.clock.now() + 1_000);
		await h.clock.advance(1_000);

		assert.equal(h.store.read().jobs[0].fired, false);
		assert.equal(h.clock.armed().length, 0, "no retry loop in a dead session");

		const missed: Job[][] = [];
		const next = new Scheduler({
			store: h.store,
			clock: new FakeClock(h.clock.now() + 60_000),
			notifier: { fire: () => {}, missed: (jobs) => missed.push(jobs) },
		});
		await next.start();
		assert.deepEqual(
			missed[0].map((job) => job.text),
			["undeliverable"],
		);
	});
});

describe("Scheduler: two sessions over one store", () => {
	it("delivers a shared job exactly once", async () => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-schedule-"));
		const file = path.join(dir, "schedules.json");
		const clock = new FakeClock(START);
		const delivered: Job[] = [];
		const notifier = {
			fire: (job: Job) => {
				delivered.push(job);
			},
			missed: (jobs: Job[]) => delivered.push(...jobs),
		};
		const a = new Scheduler({ store: new FileStore(file), clock, notifier });
		const b = new Scheduler({ store: new FileStore(file), clock, notifier });
		await a.start();
		await a.add("one job, two sessions", clock.now() + 1_000);
		// The second session starts after the job exists, so it arms the same
		// job from the same store.
		await b.start();
		assert.equal(clock.armed().length, 2, "both sessions armed a timer");

		await clock.advance(1_000);
		assert.equal(delivered.length, 1);
		assert.equal(
			new FileStore(file).read().jobs.filter((job) => job.fired).length,
			1,
		);
	});
});
