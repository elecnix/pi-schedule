/** Tests for the store file: its shape, its mode, and its lock. */

import { describe, it } from "node:test";
import { strict as assert } from "node:assert";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import {
	FileStore,
	StoreUnreadableError,
	type ScheduleFile,
} from "../src/store.ts";

function tempStore(): { dir: string; file: string; store: FileStore } {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-schedule-store-"));
	const file = path.join(dir, "schedules.json");
	return { dir, file, store: new FileStore(file) };
}

const FILE: ScheduleFile = {
	version: 1,
	jobs: [
		{ id: "aaaa1111", dueAt: 1_800_000_000_000, text: "one", fired: false },
		{ id: "bbbb2222", dueAt: 1_800_000_060_000, text: "two", fired: true },
	],
};

describe("FileStore", () => {
	it("returns an empty file when the store does not exist", () => {
		const { store } = tempStore();
		assert.deepEqual(store.read(), { version: 1, jobs: [] });
	});

	it("round-trips the documented shape", () => {
		const { store } = tempStore();
		store.write(FILE);
		assert.deepEqual(store.read(), FILE);
	});

	it("creates the store with mode 0600 and leaves no temporary file", () => {
		const { dir, file, store } = tempStore();
		store.write(FILE);
		assert.equal(fs.statSync(file).mode & 0o777, 0o600);
		assert.deepEqual(
			fs.readdirSync(dir).filter((name) => name.endsWith(".tmp")),
			[],
		);
	});

	it("keeps mode 0600 when a file with looser permissions is rewritten", () => {
		const { file, store } = tempStore();
		store.write(FILE);
		fs.chmodSync(file, 0o644);
		store.write(FILE);
		assert.equal(fs.statSync(file).mode & 0o777, 0o600);
	});

	it("reports an unreadable store instead of silently emptying it", () => {
		const { file, store } = tempStore();
		fs.writeFileSync(file, "{ not json");
		assert.throws(() => store.read(), StoreUnreadableError);
	});

	it("drops entries that do not match the shape", () => {
		const { file, store } = tempStore();
		fs.writeFileSync(
			file,
			JSON.stringify({
				version: 1,
				jobs: [
					{ id: "good", dueAt: 1, text: "keep", fired: false },
					{ id: "missing-fired", dueAt: 1, text: "drop" },
					null,
					42,
				],
			}),
		);
		assert.deepEqual(store.read().jobs, [
			{ id: "good", dueAt: 1, text: "keep", fired: false },
		]);
	});

	it("serializes two writers and releases the lock on a throw", async () => {
		const { store } = tempStore();
		const events: string[] = [];
		const first = store.withLock(async () => {
			events.push("first in");
			await new Promise((resolve) => setTimeout(resolve, 25));
			events.push("first out");
		});
		// Let the first writer take the lock, then start the second.
		await new Promise((resolve) => setTimeout(resolve, 5));
		const second = store.withLock(() => {
			events.push("second in");
			events.push("second out");
		});
		await Promise.all([first, second]);
		assert.deepEqual(events, [
			"first in",
			"first out",
			"second in",
			"second out",
		]);

		await assert.rejects(
			store.withLock(() => {
				throw new Error("boom");
			}),
			/boom/,
		);
		// The lock file is gone, so the store can be used again.
		await store.withLock(() => events.push("after throw"));
		assert.equal(events.at(-1), "after throw");
	});
});
