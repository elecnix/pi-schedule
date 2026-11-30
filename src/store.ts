/**
 * The schedule store: one JSON file, mode 0600, written atomically, with a
 * lock file beside it so two pi sessions cannot deliver the same job.
 */

import { randomBytes } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

export interface Job {
	/** Short random id, unique within the store. */
	id: string;
	/** Epoch milliseconds. */
	dueAt: number;
	/** What the session is told when the job comes due. */
	text: string;
	/** True once the job has been delivered and must not fire again. */
	fired: boolean;
	/** The session that scheduled the job. A job with no owner was written
	 *  by an older version, and any session may deliver it. */
	owner?: string;
	/** When the job was delivered, in epoch milliseconds. */
	firedAt?: number;
	/** The session that delivered it. */
	deliveredBy?: string;
}

export interface ScheduleFile {
	version: 1;
	jobs: Job[];
}

export const STORE_VERSION = 1;

export const DEFAULT_STORE_PATH = path.join(
	os.homedir(),
	".pi",
	"agent",
	"schedules.json",
);

/** How long a fired job is kept so `schedule_list` can still show it. */
export const FIRED_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;

const LOCK_STALE_MS = 15_000;
const LOCK_TIMEOUT_MS = 5_000;
const LOCK_RETRY_MS = 10;

export function newJobId(): string {
	return randomBytes(4).toString("hex");
}

export function emptyScheduleFile(): ScheduleFile {
	return { version: STORE_VERSION, jobs: [] };
}

/**
 * A store file that exists but cannot be read is reported, not treated as
 * empty: treating it as empty would silently drop every pending job.
 */
export class StoreUnreadableError extends Error {
	constructor(filePath: string, cause: unknown) {
		super(
			`cannot read the schedule store at ${filePath}: ${
				cause instanceof Error ? cause.message : String(cause)
			}`,
		);
		this.name = "StoreUnreadableError";
	}
}

export class FileStore {
	readonly filePath: string;
	readonly lockPath: string;

	constructor(filePath: string = DEFAULT_STORE_PATH) {
		this.filePath = filePath;
		this.lockPath = `${filePath}.lock`;
	}

	read(): ScheduleFile {
		let raw: string;
		try {
			raw = fs.readFileSync(this.filePath, "utf8");
		} catch (err) {
			if ((err as NodeJS.ErrnoException).code === "ENOENT") {
				return emptyScheduleFile();
			}
			throw new StoreUnreadableError(this.filePath, err);
		}
		if (raw.trim() === "") return emptyScheduleFile();
		let parsed: unknown;
		try {
			parsed = JSON.parse(raw);
		} catch (err) {
			throw new StoreUnreadableError(this.filePath, err);
		}
		return normalize(this.filePath, parsed);
	}

	/** Write through a temporary file so a reader never sees a partial store. */
	write(file: ScheduleFile): void {
		const dir = path.dirname(this.filePath);
		fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
		const tmp = `${this.filePath}.${process.pid}.${randomBytes(3).toString("hex")}.tmp`;
		try {
			fs.writeFileSync(tmp, `${JSON.stringify(file, null, 2)}\n`, {
				mode: 0o600,
			});
			fs.renameSync(tmp, this.filePath);
			fs.chmodSync(this.filePath, 0o600);
		} catch (err) {
			try {
				fs.unlinkSync(tmp);
			} catch {
				// The temporary file may already be gone.
			}
			throw err;
		}
	}

	/**
	 * Run a read-modify-write while holding a lock file that other pi
	 * processes respect. The lock is released even when `fn` throws.
	 */
	async withLock<T>(fn: () => T | Promise<T>): Promise<T> {
		const deadline = Date.now() + LOCK_TIMEOUT_MS;
		for (;;) {
			let fd: number | undefined;
			try {
				fd = fs.openSync(this.lockPath, "wx", 0o600);
			} catch (err) {
				if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
				if (this.reclaimStaleLock()) continue;
				if (Date.now() >= deadline) {
					throw new Error(`the schedule store is locked: ${this.lockPath}`);
				}
				await sleep(LOCK_RETRY_MS);
				continue;
			}
			try {
				return await fn();
			} finally {
				fs.closeSync(fd);
				try {
					fs.unlinkSync(this.lockPath);
				} catch {
					// Another process reclaimed a lock we considered stale.
				}
			}
		}
	}

	private reclaimStaleLock(): boolean {
		try {
			const age = Date.now() - fs.statSync(this.lockPath).mtimeMs;
			if (age <= LOCK_STALE_MS) return false;
			fs.unlinkSync(this.lockPath);
			return true;
		} catch {
			// The owner released it between our open and our stat.
			return false;
		}
	}
}

function normalize(filePath: string, parsed: unknown): ScheduleFile {
	if (
		typeof parsed !== "object" ||
		parsed === null ||
		!Array.isArray((parsed as { jobs?: unknown }).jobs)
	) {
		throw new StoreUnreadableError(filePath, "the file has no jobs array");
	}
	const jobs: Job[] = [];
	for (const entry of (parsed as { jobs: unknown[] }).jobs) {
		if (typeof entry !== "object" || entry === null) continue;
		const job = entry as Partial<Job>;
		if (
			typeof job.id !== "string" ||
			typeof job.dueAt !== "number" ||
			!Number.isFinite(job.dueAt) ||
			typeof job.text !== "string" ||
			typeof job.fired !== "boolean"
		) {
			continue;
		}
		const entryJob: Job = {
			id: job.id,
			dueAt: job.dueAt,
			text: job.text,
			fired: job.fired,
		};
		if (typeof job.owner === "string") entryJob.owner = job.owner;
		if (typeof job.firedAt === "number" && Number.isFinite(job.firedAt)) {
			entryJob.firedAt = job.firedAt;
		}
		if (typeof job.deliveredBy === "string") {
			entryJob.deliveredBy = job.deliveredBy;
		}
		jobs.push(entryJob);
	}
	return { version: STORE_VERSION, jobs };
}

function sleep(ms: number): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, ms));
}
