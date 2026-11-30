/**
 * The schedule store: one JSON file per session, mode 0600, written
 * atomically, with a lock file beside it so two pi sessions cannot deliver
 * the same job.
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

/** What a scheduler needs from a store file. */
export interface ScheduleStore {
	/** The file this store reads and writes, for a message about it. */
	readonly filePath: string;
	read(): ScheduleFile;
	write(file: ScheduleFile): void;
	withLock<T>(fn: () => T | Promise<T>): Promise<T>;
	/** A lock shared by every store in this directory, and the job ids those
	 *  stores already hold. A store with one file has no siblings, and leaves
	 *  both out. A migration uses them to run once for the directory rather
	 *  than once per session. */
	withDirectoryLock?<T>(fn: () => T | Promise<T>): Promise<T>;
	heldJobIds?(): Set<string>;
}

export const STORE_VERSION = 1;

/** One store file per session, so no process can read another's clock. */
export const STORE_DIR = path.join(os.homedir(), ".pi", "agent", "schedules");

/** The marker whose lock file serializes a migration across the directory. */
const ADOPTION_MARKER = ".adoption";

/** The single file every session shared before the store was split. Written
 *  by older versions, read by this one, never written again. */
export const LEGACY_STORE_PATH = path.join(
	os.homedir(),
	".pi",
	"agent",
	"schedules.json",
);

/** The store of one session. `encodeURIComponent` keeps an id with a slash or
 *  a dot in it inside a single file name. */
export function sessionStorePath(
	sessionId: string,
	dir: string = STORE_DIR,
): string {
	return path.join(dir, `${encodeURIComponent(sessionId)}.json`);
}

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

export class FileStore implements ScheduleStore {
	readonly filePath: string;
	readonly lockPath: string;

	constructor(filePath: string) {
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
		const carried = this.carryThrough(file);
		const dir = path.dirname(this.filePath);
		fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
		const tmp = `${this.filePath}.${process.pid}.${randomBytes(3).toString("hex")}.tmp`;
		try {
			fs.writeFileSync(tmp, `${JSON.stringify(carried, null, 2)}\n`, {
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
	 * A caller hands over the jobs it knows about. Every field it did not build
	 * is carried through from the copy already on disk, so a record rebuilt from
	 * the four original keys cannot erase the owner, the delivery record, or a
	 * field a later version adds. Dropping `owner` this way once cost a session
	 * its clock: an older pi process rewrote the shared store, the job lost its
	 * owner, and the next process to tick delivered it into the wrong session.
	 */
	private carryThrough(file: ScheduleFile): ScheduleFile {
		let onDisk: ScheduleFile;
		try {
			onDisk = this.read();
		} catch {
			// An unreadable store has nothing to carry. The caller's record stands,
			// and reading it was already reported where it mattered.
			return file;
		}
		if (onDisk.jobs.length === 0) return file;
		const present = new Map(onDisk.jobs.map((job) => [job.id, job]));
		return {
			version: file.version,
			jobs: file.jobs.map((job) => {
				const previous = present.get(job.id);
				if (previous === undefined) return job;
				return { ...previous, ...job };
			}),
		};
	}

	/**
	 * Run a read-modify-write while holding a lock file that other pi
	 * processes respect. The lock is released even when `fn` throws.
	 */
	async withLock<T>(fn: () => T | Promise<T>): Promise<T> {
		// A session's own store may sit in a directory that no write has created
		// yet, and the lock cannot be opened before it exists.
		fs.mkdirSync(path.dirname(this.lockPath), { recursive: true, mode: 0o700 });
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

/** The fields this version reads and writes. Every other field is carried
 *  through untouched, so a version that adds one keeps it after a rewrite. */
const KNOWN_JOB_KEYS = new Set([
	"id",
	"dueAt",
	"text",
	"fired",
	"owner",
	"firedAt",
	"deliveredBy",
]);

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
		const job = entry as Record<string, unknown>;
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
		// Carry through what this version does not know, so reading and writing
		// is not the way a field added later disappears.
		const record = entryJob as unknown as Record<string, unknown>;
		for (const [key, value] of Object.entries(job)) {
			if (!KNOWN_JOB_KEYS.has(key)) record[key] = value;
		}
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

/**
 * The store of one session, under `~/.pi/agent/schedules/<session-id>.json`.
 * pi names a session only when it starts it, so the file is bound on first
 * use, and rebound if the session id changes.
 *
 * A store of its own is what keeps a process started before ownership shipped
 * from reading, delivering and rewriting another session's clock. Such a
 * process knows only the legacy file, which it holds to itself.
 */
export class SessionStore implements ScheduleStore {
	readonly dir: string;
	private readonly sessionId: () => string | undefined;
	private bound: FileStore | undefined;
	private boundFor: string | undefined;

	constructor(dir: string, sessionId: () => string | undefined) {
		this.dir = dir;
		this.sessionId = sessionId;
	}

	get filePath(): string {
		return this.store().filePath;
	}

	read(): ScheduleFile {
		return this.store().read();
	}

	write(file: ScheduleFile): void {
		this.store().write(file);
	}

	withLock<T>(fn: () => T | Promise<T>): Promise<T> {
		return this.store().withLock(fn);
	}

	/** The per-store locks are separate, so this one is what two sessions
	 *  starting together share. It reuses the lock protocol every version of
	 *  this package understands, and the marker itself is never written. */
	withDirectoryLock<T>(fn: () => T | Promise<T>): Promise<T> {
		const guard = new FileStore(path.join(this.dir, ADOPTION_MARKER));
		return guard.withLock(fn);
	}

	/** Every job id held by a store file beside this one, this one included. */
	heldJobIds(): Set<string> {
		const ids = new Set<string>();
		let names: string[];
		try {
			names = fs.readdirSync(this.dir);
		} catch {
			return ids;
		}
		for (const name of names) {
			if (!name.endsWith(".json")) continue;
			try {
				for (const job of new FileStore(path.join(this.dir, name)).read().jobs) {
					ids.add(job.id);
				}
			} catch {
				// A store that cannot be read reports itself to its own session.
			}
		}
		return ids;
	}

	private store(): FileStore {
		const sessionId = this.sessionId();
		if (sessionId === undefined) {
			throw new Error(
				"the schedule store has no path until pi starts the session",
			);
		}
		if (this.bound === undefined || this.boundFor !== sessionId) {
			this.bound = new FileStore(sessionStorePath(sessionId, this.dir));
			this.boundFor = sessionId;
		}
		return this.bound;
	}
}

function sleep(ms: number): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, ms));
}
