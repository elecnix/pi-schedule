/**
 * Wiring tests: the extension registers the three tools, delivers through
 * DELIVER_STEER, and reports missed jobs once on session_start.
 */

import { describe, it } from "node:test";
import { strict as assert } from "node:assert";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

import { applySchedule, CUSTOM_TYPE } from "../src/index.ts";
import { FileStore } from "../src/store.ts";
import { FakeClock } from "./fake-clock.ts";

const START = new Date(2026, 10, 28, 20, 0, 0).getTime();
const STEER = { deliverAs: "steer", triggerTurn: true };

interface Sent {
	message: {
		customType: string;
		content: string | unknown[];
		display?: boolean;
		details?: unknown;
	};
	options: unknown;
}

interface FakePi {
	pi: ExtensionAPI;
	tools: Map<string, { name: string; execute: (...args: unknown[]) => Promise<unknown> }>;
	sent: Sent[];
	emit(event: "session_start" | "session_shutdown", ctx?: unknown): Promise<void>;
}

/** The context pi hands a session_start handler. */
function sessionContext(mode = "tui", sessionId = "session-1") {
	return {
		mode,
		sessionManager: { getSessionId: () => sessionId },
	};
}

function fakePi(): FakePi {
	const tools = new Map();
	const handlers = new Map<string, Array<(event: unknown, ctx?: unknown) => unknown>>();
	const sent: Sent[] = [];
	const pi = {
		registerTool(tool: { name: string }) {
			tools.set(tool.name, tool);
		},
		on(event: string, handler: (event: unknown, ctx?: unknown) => unknown) {
			const list = handlers.get(event) ?? [];
			list.push(handler);
			handlers.set(event, list);
			return () => {};
		},
		sendMessage(message: Sent["message"], options: unknown) {
			sent.push({ message, options });
		},
	} as unknown as ExtensionAPI;
	return {
		pi,
		tools,
		sent,
		async emit(event, ctx = sessionContext()) {
			for (const handler of handlers.get(event) ?? []) {
				await handler({ type: event }, ctx);
			}
		},
	};
}

function setup(storePath?: string) {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-schedule-wiring-"));
	const file = storePath ?? path.join(dir, "schedules.json");
	const clock = new FakeClock(START);
	const fake = fakePi();
	const scheduler = applySchedule(fake.pi, { storePath: file, clock });
	return { ...fake, clock, file, scheduler, dir };
}

function job(
	id: string,
	dueAt: number,
	text: string,
	fired = false,
) {
	return { id, dueAt, text, fired };
}

describe("extension wiring", () => {
	it("registers the three tools", () => {
		const s = setup();
		assert.deepEqual([...s.tools.keys()].sort(), [
			"schedule_add",
			"schedule_list",
			"schedule_remove",
		]);
	});

	it("reports a job missed while the session was down, once, through steer", async () => {
		const s = setup();
		new FileStore(s.file).write({
			version: 1,
			jobs: [job("aaaa1111", START - 3_600_000, "check the build")],
		});

		await s.emit("session_start");
		assert.equal(s.sent.length, 1);
		const [message] = s.sent;
		assert.equal(message.message.customType, CUSTOM_TYPE);
		assert.match(String(message.message.content), /Missed/);
		assert.match(String(message.message.content), /check the build/);
		assert.match(String(message.message.content), /2026-11-28 19:00/);
		assert.deepEqual(message.options, STEER);

		// A reload in the same process must not repeat the report.
		await s.emit("session_shutdown");
		await s.emit("session_start");
		assert.equal(s.sent.length, 1);
	});

	it("adds a job by delay and wakes the session when it comes due", async () => {
		const s = setup();
		await s.emit("session_start");

		const add = s.tools.get("schedule_add") as {
			execute: (id: string, params: { text: string; when: string }) => Promise<{
				content: Array<{ text: string }>;
			}>;
		};
		const result = await add.execute("call-1", {
			text: "stretch your legs",
			when: "in 1m",
		});
		assert.match(result.content[0].text, /Scheduled [0-9a-f]{8} for 2026-11-28 20:01/);

		await s.clock.advance(59_000);
		assert.equal(s.sent.length, 0);

		await s.clock.advance(1_000);
		assert.equal(s.sent.length, 1);
		assert.match(String(s.sent[0].message.content), /Due 2026-11-28 20:01/);
		assert.match(String(s.sent[0].message.content), /stretch your legs/);
		assert.deepEqual(s.sent[0].options, STEER);
	});

	it("rejects an unreadable time without scheduling anything", async () => {
		const s = setup();
		await s.emit("session_start");
		const add = s.tools.get("schedule_add") as {
			execute: (id: string, params: { text: string; when: string }) => Promise<{
				content: Array<{ text: string }>;
			}>;
		};
		const result = await add.execute("call-1", {
			text: "never",
			when: "next tuesday-ish",
		});
		assert.match(result.content[0].text, /cannot read/);
		assert.deepEqual(new FileStore(s.file).read().jobs, []);
	});

	it("lists pending and fired jobs, and removes one by id", async () => {
		const s = setup();
		await s.emit("session_start");
		const add = s.tools.get("schedule_add") as {
			execute: (id: string, params: { text: string; when: string }) => Promise<unknown>;
		};
		const list = s.tools.get("schedule_list") as {
			execute: () => Promise<{ content: Array<{ text: string }> }>;
		};
		const remove = s.tools.get("schedule_remove") as {
			execute: (id: string, params: { id: string }) => Promise<{
				content: Array<{ text: string }>;
			}>;
		};

		await add.execute("c1", { text: "one", when: "in 5m" });
		await add.execute("c2", { text: "two", when: "in 10m" });
		const id = new FileStore(s.file).read().jobs[0].id;

		assert.match((await list.execute()).content[0].text, /2 scheduled \(2 pending\)/);
		assert.match((await remove.execute("c3", { id })).content[0].text, /Removed/);
		assert.match((await list.execute()).content[0].text, /1 scheduled \(1 pending\)/);
		assert.match(
			(await remove.execute("c4", { id: "missing" })).content[0].text,
			/No scheduled job/,
		);
	});

	it("scopes a new job to the session that scheduled it", async () => {
		const s = setup();
		await s.emit("session_start", sessionContext("tui", "session-7"));
		const add = s.tools.get("schedule_add") as {
			execute: (id: string, params: { text: string; when: string }) => Promise<unknown>;
		};
		await add.execute("call-1", { text: "mine", when: "in 5m" });
		assert.equal(new FileStore(s.file).read().jobs[0].owner, "session-7");
	});

	it("reports another session's job to nobody but its owner", async () => {
		const s = setup();
		new FileStore(s.file).write({
			version: 1,
			jobs: [
				{
					id: "ffff6666",
					dueAt: START - 60_000,
					text: "someone else's job",
					fired: false,
					owner: "session-other",
				},
			],
		});
		await s.emit("session_start", sessionContext("tui", "session-1"));
		assert.deepEqual(s.sent, []);
		assert.equal(new FileStore(s.file).read().jobs[0].fired, false);
	});

	it("queues a missed job for the next turn outside the TUI", async () => {
		// A print, json or rpc session submits its own prompt at startup, so an
		// extension that starts a run there races it and the job is lost. Queue
		// the notice for the run that is already coming instead.
		const s = setup();
		new FileStore(s.file).write({
			version: 1,
			jobs: [job("eeee5555", START - 3_600_000, "check the build")],
		});
		await s.emit("session_start", sessionContext("print", "session-9"));
		assert.equal(s.sent.length, 1);
		assert.match(String(s.sent[0].message.content), /Missed/);
		assert.match(String(s.sent[0].message.content), /check the build/);
		assert.deepEqual(s.sent[0].options, { deliverAs: "nextTurn" });
		assert.equal(new FileStore(s.file).read().jobs[0].fired, true);
	});

	it("stops arming when the session shuts down", async () => {
		const s = setup();
		await s.emit("session_start");
		const add = s.tools.get("schedule_add") as {
			execute: (id: string, params: { text: string; when: string }) => Promise<unknown>;
		};
		await add.execute("c1", { text: "too late", when: "in 1m" });
		await s.emit("session_shutdown");
		assert.equal(s.clock.armed().length, 0);
		await s.clock.advance(120_000);
		assert.equal(s.sent.length, 0);
	});

	it("says so when the store cannot be read", async () => {
		const s = setup();
		fs.writeFileSync(s.file, "not json");
		await s.emit("session_start");
		assert.equal(s.sent.length, 1);
		assert.match(String(s.sent[0].message.content), /cannot read the schedule store/);
	});
});
