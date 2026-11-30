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
import { FileStore, SessionStore, type Job } from "../src/store.ts";

const START = new Date(2026, 10, 28, 20, 0, 0).getTime();

interface Harness {
	clock: FakeClock;
	store: FileStore;
	fired: Job[];
	missed: Job[][];
	logs: string[];
	scheduler: Scheduler;
	dir: string;
}

function harness(
	options: {
		start?: number;
		file?: string;
		deliver?: (job: Job) => void;
		armMs?: number;
		owner?: () => string | undefined;
		legacyStore?: FileStore;
	} = {},
): Harness {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-schedule-"));
	const store = new FileStore(options.file ?? path.join(dir, "schedules.json"));
	const clock = new FakeClock(options.start ?? START);
	const fired: Job[] = [];
	const missed: Job[][] = [];
	const logs: string[] = [];
	const scheduler = new Scheduler({
		store,
		clock,
		armMs: options.armMs,
		owner: options.owner,
		legacyStore: options.legacyStore,
		log: (line) => logs.push(line),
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
	return { clock, store, fired, missed, logs, scheduler, dir };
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

describe("Scheduler: a job belongs to the session that scheduled it", () => {
	interface Pair {
		clock: FakeClock;
		a: Scheduler;
		b: Scheduler;
		aFired: Job[];
		bFired: Job[];
	}

	function pair(file: string, start: number): Pair {
		const clock = new FakeClock(start);
		const aFired: Job[] = [];
		const bFired: Job[] = [];
		const a = new Scheduler({
			store: new FileStore(file),
			clock,
			owner: () => "session-a",
			notifier: {
				fire: (job) => aFired.push(job),
				missed: (jobs) => aFired.push(...jobs),
			},
		});
		const b = new Scheduler({
			store: new FileStore(file),
			clock,
			owner: () => "session-b",
			notifier: {
				fire: (job) => bFired.push(job),
				missed: (jobs) => bFired.push(...jobs),
			},
		});
		return { clock, a, b, aFired, bFired };
	}

	function sharedFile(): string {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-schedule-"));
		return path.join(dir, "schedules.json");
	}

	it("delivers each job in the session that scheduled it, not the first to tick", async () => {
		const p = pair(sharedFile(), START);
		await p.a.start();
		await p.b.start();
		// A's timer reaches B's due time first. Before the fix it delivered
		// B's job into A's session.
		await p.a.add("job owned by A", p.clock.now() + 63_000);
		await p.b.add("job owned by B", p.clock.now() + 66_000);

		await p.clock.advance(66_000);
		assert.deepEqual(
			p.aFired.map((job) => job.text),
			["job owned by A"],
		);
		assert.deepEqual(
			p.bFired.map((job) => job.text),
			["job owned by B"],
		);
	});

	it("reports a missed job only to the session that scheduled it", async () => {
		const file = sharedFile();
		const store = new FileStore(file);
		store.write({
			version: 1,
			jobs: [
				{
					id: "aaaa1111",
					dueAt: START - 60_000,
					text: "A's overdue job",
					fired: false,
					owner: "session-a",
				},
			],
		});

		const bFired: Job[] = [];
		const stranger = new Scheduler({
			store: new FileStore(file),
			clock: new FakeClock(START),
			owner: () => "session-b",
			notifier: { fire: (j) => bFired.push(j), missed: (js) => bFired.push(...js) },
		});
		const reportedToStranger = await stranger.start();
		assert.deepEqual(bFired, [], "another session must not report it");
		assert.deepEqual(reportedToStranger, []);
		assert.equal(
			store.read().jobs[0].fired,
			false,
			"it stays pending for its owner",
		);

		const ownerFired: Job[] = [];
		const owner = new Scheduler({
			store: new FileStore(file),
			clock: new FakeClock(START + 5_000),
			owner: () => "session-a",
			notifier: { fire: (j) => ownerFired.push(j), missed: (js) => ownerFired.push(...js) },
		});
		await owner.start();
		assert.deepEqual(
			ownerFired.map((job) => job.text),
			["A's overdue job"],
		);
		assert.equal(store.read().jobs[0].fired, true);
	});

	it("still delivers a job that records no owner", async () => {
		// Jobs written by an older version carry no owner, so any session may
		// deliver them rather than strand them.
		const file = sharedFile();
		new FileStore(file).write({
			version: 1,
			jobs: [
				{ id: "bbbb2222", dueAt: START - 60_000, text: "legacy job", fired: false },
			],
		});
		const fired: Job[] = [];
		const any = new Scheduler({
			store: new FileStore(file),
			clock: new FakeClock(START),
			owner: () => "session-z",
			notifier: { fire: (j) => fired.push(j), missed: (js) => fired.push(...js) },
		});
		await any.start();
		assert.deepEqual(
			fired.map((job) => job.text),
			["legacy job"],
		);
	});

	it("picks its own pending job up again after a restart", async () => {
		const file = sharedFile();
		const clock = new FakeClock(START);
		const first = new Scheduler({
			store: new FileStore(file),
			clock,
			owner: () => "session-a",
			notifier: { fire: () => {}, missed: () => {} },
		});
		await first.start();
		await first.add("survive the restart", clock.now() + 5 * 3_600_000);
		first.stop();

		const fired: Job[] = [];
		const resumedClock = new FakeClock(clock.now() + 60_000);
		const resumed = new Scheduler({
			store: new FileStore(file),
			clock: resumedClock,
			owner: () => "session-a",
			notifier: { fire: (j) => fired.push(j), missed: (js) => fired.push(...js) },
		});
		await resumed.start();
		await resumedClock.advance(5 * 3_600_000);
		assert.deepEqual(
			fired.map((job) => job.text),
			["survive the restart"],
		);
	});

	it("records when and by which session a job was delivered", async () => {
		const file = sharedFile();
		const clock = new FakeClock(START);
		const scheduler = new Scheduler({
			store: new FileStore(file),
			clock,
			owner: () => "session-a",
			notifier: { fire: () => {}, missed: () => {} },
		});
		await scheduler.start();
		await scheduler.add("note the delivery", clock.now() + 1_000);
		await clock.advance(1_500);

		const [job] = new FileStore(file).read().jobs;
		assert.equal(job.fired, true);
		assert.equal(job.owner, "session-a");
		assert.equal(job.firedAt, START + 1_000);
		assert.equal(job.deliveredBy, "session-a");
	});
});

describe("Scheduler: a job armed in the legacy store", () => {
	function legacyFile(
		jobs: Array<Record<string, unknown>>,
	): { legacy: FileStore; before: string } {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-schedule-legacy-"));
		const legacy = new FileStore(path.join(dir, "schedules.json"));
		const before = `${JSON.stringify({ version: 1, jobs }, null, 2)}\n`;
		fs.writeFileSync(legacy.filePath, before);
		return { legacy, before };
	}

	it("adopts a legacy job that is still due, exactly once, and names it", async () => {
		const { legacy, before } = legacyFile([
			{
				id: "8d3188b1",
				dueAt: START + 10 * 60_000,
				text: "check the hourly build",
				fired: false,
			},
		]);
		const h = harness({ legacyStore: legacy, owner: () => "session-a" });

		await h.scheduler.start();
		const adopted = h.store.read().jobs;
		assert.equal(adopted.length, 1, "the job moves into the session store");
		assert.equal(adopted[0].id, "8d3188b1");
		assert.equal(adopted[0].owner, "session-a");
		assert.equal(adopted[0].dueAt, START + 10 * 60_000);
		assert.equal(h.logs.length, 1, "the adoption is said once");
		assert.match(h.logs[0], /8d3188b1/);
		assert.equal(
			fs.readFileSync(legacy.filePath, "utf8"),
			before,
			"the legacy store is never written",
		);

		// A second start over the same session store adopts nothing again.
		h.scheduler.stop();
		await h.scheduler.start();
		assert.equal(h.store.read().jobs.length, 1);
		assert.equal(h.logs.length, 1);
	});

	it("adopts a legacy job in one session, not in every session of the directory", async () => {
		// Two sessions starting together would each copy the same unowned job
		// into a store of its own, and both would deliver it.
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-schedule-legacy-"));
		const legacy = new FileStore(path.join(dir, "schedules.json"));
		legacy.write({
			version: 1,
			jobs: [
				{
					id: "8d3188b1",
					dueAt: START + 10 * 60_000,
					text: "one legacy job",
					fired: false,
				},
			],
		});
		const storeDir = path.join(dir, "sessions");
		const a = new Scheduler({
			store: new SessionStore(storeDir, () => "session-a"),
			legacyStore: legacy,
			clock: new FakeClock(START),
			owner: () => "session-a",
			log: () => {},
			notifier: {
				fire: () => assert.fail("not due yet"),
				missed: () => assert.fail("not due yet"),
			},
		});
		await a.start();
		assert.equal(
			new SessionStore(storeDir, () => "session-a").read().jobs.length,
			1,
		);

		const logs: string[] = [];
		const b = new Scheduler({
			store: new SessionStore(storeDir, () => "session-b"),
			legacyStore: legacy,
			clock: new FakeClock(START),
			owner: () => "session-b",
			log: (line) => logs.push(line),
			notifier: {
				fire: () => assert.fail("the job was already adopted"),
				missed: () => assert.fail("the job was already adopted"),
			},
		});
		await b.start();
		assert.deepEqual(logs, [], "the second session adopts nothing, and says so");
		assert.equal(
			new SessionStore(storeDir, () => "session-b").read().jobs.length,
			0,
		);
	});

	it("does not re-run a legacy job that has already fired", async () => {
		// The record left behind when an old process delivered the job: fired,
		// with neither firedAt nor deliveredBy.
		const { legacy } = legacyFile([
			{
				id: "8d3188b1",
				dueAt: START - 3_600_000,
				text: "already delivered",
				fired: true,
			},
		]);
		const h = harness({ legacyStore: legacy, owner: () => "session-a" });

		await h.scheduler.start();
		assert.deepEqual(h.fired, []);
		assert.deepEqual(h.store.read().jobs, []);
	});

	it("leaves a legacy job that belongs to another session alone", async () => {
		const { legacy } = legacyFile([
			{
				id: "cccc7777",
				dueAt: START + 10 * 60_000,
				text: "another session's job",
				fired: false,
				owner: "session-b",
			},
		]);
		const h = harness({ legacyStore: legacy, owner: () => "session-a" });

		await h.scheduler.start();
		assert.deepEqual(h.store.read().jobs, []);
	});

	it("does not deliver a legacy job that is already past due", async () => {
		// Past-due legacy jobs were armed by an old process, which still holds
		// the only copy of the clock that can deliver them. Delivering one here
		// would be the second delivery the defect produced.
		const { legacy } = legacyFile([
			{
				id: "dddd8888",
				dueAt: START - 60_000,
				text: "armed long ago",
				fired: false,
			},
		]);
		const h = harness({ legacyStore: legacy, owner: () => "session-a" });

		await h.scheduler.start();
		assert.deepEqual(h.fired, []);
		assert.deepEqual(h.store.read().jobs, []);
	});
});

describe("Scheduler: another session's job in a shared store", () => {
	it("refuses it, and says so once", async () => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-schedule-shared-"));
		const file = path.join(dir, "schedules.json");
		new FileStore(file).write({
			version: 1,
			jobs: [
				{
					id: "ffff6666",
					dueAt: START + 60_000,
					text: "someone else's job",
					fired: false,
					owner: "session-a",
				},
			],
		});
		const logs: string[] = [];
		const stranger = new Scheduler({
			store: new FileStore(file),
			clock: new FakeClock(START),
			owner: () => "session-b",
			log: (line) => logs.push(line),
			notifier: {
				fire: () => assert.fail("another session's job must not be delivered"),
				missed: () => assert.fail("nor reported"),
			},
		});

		await stranger.start();
		assert.equal(logs.length, 1, "the refusal is said once");
		assert.match(logs[0], /ffff6666/);

		// A reload starts over the same store and says nothing new.
		await stranger.start();
		assert.equal(logs.length, 1);
	});
});

describe("Scheduler: the fired record outlives the reap", () => {
	it("keeps the delivery record of a job that came due nine days before the start", async () => {
		// The reap must count from the delivery, not from the due time. A job
		// nine days late has just been delivered, so its record is the one a
		// reader needs most.
		const h = harness({ owner: () => "session-a" });
		h.store.write({
			version: 1,
			jobs: [
				{
					id: "latejob1",
					dueAt: START - 9 * 24 * 3_600_000,
					text: "nine days late",
					fired: false,
					owner: "session-a",
				},
			],
		});

		await h.scheduler.start();
		const jobs = h.store.read().jobs;
		assert.equal(jobs.length, 1, "the record survives the reap");
		assert.equal(jobs[0].fired, true);
		assert.equal(jobs[0].firedAt, START);
		assert.equal(jobs[0].deliveredBy, "session-a");
	});

	it("drops a fired job seven days after it was delivered", async () => {
		const h = harness();
		h.store.write({
			version: 1,
			jobs: [
				{
					id: "oldjob01",
					dueAt: START - 8 * 24 * 3_600_000,
					text: "long gone",
					fired: true,
					firedAt: START - 8 * 24 * 3_600_000,
				},
			],
		});
		await h.scheduler.start();
		assert.deepEqual(h.store.read().jobs, []);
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
