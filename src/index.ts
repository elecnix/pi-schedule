/**
 * pi-schedule — give a pi session a clock.
 *
 * Registers three tools:
 *   schedule_add     a delay ("in 30m") or an absolute local time
 *   schedule_list    pending and recently fired jobs
 *   schedule_remove  cancel one by id
 *
 * A due job is delivered with the same steering message the fleet's other
 * extensions use ({ deliverAs: "steer", triggerTurn: true }), so an idle
 * session starts a turn. A job that came due while no session was running is
 * reported once at the next session start.
 */

import type { AgentToolResult, ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import type { Static } from "typebox";

import { formatLocal, formatRelative } from "./format.ts";
import { parseWhen } from "./parse-when.ts";
import {
	type Clock,
	type Notifier,
	Scheduler,
	systemClock,
} from "./scheduler.ts";
import {
	DEFAULT_STORE_PATH,
	FileStore,
	type Job,
} from "./store.ts";

export const CUSTOM_TYPE = "schedule-notification";

/** The fleet's delivery path: queue at the next boundary and wake an idle session. */
const DELIVER_STEER = { deliverAs: "steer", triggerTurn: true } as const;

/**
 * Outside the TUI the session is already submitting its own prompt when it
 * starts: a print, json or rpc session drives its own turns. Starting a run at
 * session_start races that prompt and the run it was meant to start throws
 * "Agent is already processing". Queue the missed jobs for the run that is
 * already coming instead.
 */
const DELIVER_NEXT_TURN = { deliverAs: "nextTurn" } as const;

const ScheduleAddParams = Type.Object({
	text: Type.String({
		description: "What the session should be told when the job comes due.",
	}),
	when: Type.String({
		description:
			'A delay such as "in 30m" or "in 1h30m", or a local time such as "21:05" or "2026-12-01 09:30". A clock time already past today means tomorrow.',
	}),
});

const ScheduleListParams = Type.Object({});

const ScheduleRemoveParams = Type.Object({
	id: Type.String({ description: "The id shown by schedule_list." }),
});

export interface ApplyOptions {
	storePath?: string;
	store?: FileStore;
	clock?: Clock;
	armMs?: number;
}

export default function register(pi: ExtensionAPI): void {
	applySchedule(pi);
}

export function applySchedule(
	pi: ExtensionAPI,
	options: ApplyOptions = {},
): Scheduler {
	const store =
		options.store ??
		new FileStore(
			options.storePath ??
				process.env.PI_SCHEDULE_STORE ??
				DEFAULT_STORE_PATH,
		);
	const clock = options.clock ?? systemClock;

	/** The session this process carries, known once pi starts the session. */
	let sessionId: string | undefined;
	/** How a missed job is handed to pi, which depends on that session's mode. */
	let missedDelivery: typeof DELIVER_STEER | typeof DELIVER_NEXT_TURN =
		DELIVER_STEER;

	const notifier: Notifier = {
		fire(job) {
			pi.sendMessage(
				{
					customType: CUSTOM_TYPE,
					content: `[schedule] Due ${formatLocal(job.dueAt)}\n\n${job.text}`,
					display: true,
					details: { jobId: job.id, dueAt: job.dueAt, text: job.text, missed: false },
				},
				DELIVER_STEER,
			);
		},
		missed(jobs) {
			const heading =
				jobs.length === 1
					? "[schedule] Missed one notification, due before this session picked up the clock:"
					: `[schedule] Missed ${jobs.length} notifications, due before this session picked up the clock:`;
			const lines = jobs.map(
				(job) => `- due ${formatLocal(job.dueAt)}: ${job.text}`,
			);
			pi.sendMessage(
				{
					customType: CUSTOM_TYPE,
					content: `${heading}\n\n${lines.join("\n")}`,
					display: true,
					details: {
						missed: true,
						jobs: jobs.map((job) => ({
							jobId: job.id,
							dueAt: job.dueAt,
							text: job.text,
						})),
					},
				},
				missedDelivery,
			);
		},
	};

	const scheduler = new Scheduler({
		store,
		clock,
		notifier,
		armMs: options.armMs,
		owner: () => sessionId,
	});

	pi.on("session_start", async (_event, ctx) => {
		sessionId = ctx?.sessionManager?.getSessionId();
		missedDelivery =
			ctx?.mode === undefined || ctx.mode === "tui"
				? DELIVER_STEER
				: DELIVER_NEXT_TURN;
		try {
			await scheduler.start();
		} catch (err) {
			// An unreadable store must be said out loud, not swallowed: its
			// jobs are not going to be delivered.
			const message =
				err instanceof Error ? err.message : String(err);
			try {
				pi.sendMessage(
					{
						customType: CUSTOM_TYPE,
						content: `[schedule] ${message}`,
						display: true,
						details: { error: true },
					},
					DELIVER_STEER,
				);
			} catch {
				// The session is already gone, so there is nowhere to report to.
			}
		}
	});

	pi.on("session_shutdown", () => {
		scheduler.stop();
	});

	pi.registerTool({
		name: "schedule_add",
		label: "Schedule",
		description:
			"Schedule a notification for this session. Give a delay such as `in 30m` or `in 1h30m`, or a local time such as `21:05` or `2026-12-01 09:30`. When the job comes due the session is woken with a message, even after it has gone idle. The job belongs to this session and no other session delivers it. A job that came due while no session was running is reported at the next session start of the session that scheduled it.",
		promptSnippet: "Schedule a notification for later in this session",
		promptGuidelines: [
			"Use schedule_add when the user asks to be reminded later, or when something must be checked again after the current turn.",
			"The message wakes an idle session; it cannot wake a session that has ended.",
		],
		parameters: ScheduleAddParams,
		async execute(
			_toolCallId,
			params: Static<typeof ScheduleAddParams>,
		): Promise<AgentToolResult<{ job?: Job; error?: string }>> {
			const parsed = parseWhen(params.when, clock.now());
			if (!parsed.ok) {
				return {
					content: [{ type: "text" as const, text: parsed.error }],
					details: { error: parsed.error },
				};
			}
			const job = await scheduler.add(params.text, parsed.dueAt);
			const now = clock.now();
			return {
				content: [
					{
						type: "text" as const,
						text:
							`Scheduled ${job.id} for ${formatLocal(job.dueAt)} ` +
							`(${formatRelative(job.dueAt, now)}).`,
					},
				],
				details: { job },
			};
		},
	});

	pi.registerTool({
		name: "schedule_list",
		label: "Scheduled jobs",
		description:
			"List scheduled notifications with their ids, due times, and whether they have fired.",
		promptSnippet: "List scheduled notifications",
		parameters: ScheduleListParams,
		async execute() {
			const jobs = await scheduler.list();
			return {
				content: [
					{ type: "text" as const, text: renderList(jobs, clock.now()) },
				],
				details: { jobs },
			};
		},
	});

	pi.registerTool({
		name: "schedule_remove",
		label: "Remove scheduled job",
		description:
			"Remove a scheduled notification by id, which cancels its armed timer.",
		promptSnippet: "Cancel a scheduled notification",
		parameters: ScheduleRemoveParams,
		async execute(_toolCallId, params: Static<typeof ScheduleRemoveParams>) {
			const removed = await scheduler.remove(params.id);
			return {
				content: [
					{
						type: "text" as const,
						text: removed
							? `Removed ${params.id}.`
							: `No scheduled job has the id ${params.id}.`,
					},
				],
				details: { id: params.id, removed },
			};
		},
	});

	return scheduler;
}

function renderList(jobs: Job[], now: number): string {
	if (jobs.length === 0) return "No scheduled notifications.";
	const lines = jobs.map((job) => {
		const state = job.fired ? "fired  " : "pending";
		const when = job.fired
			? formatLocal(job.dueAt)
			: `${formatLocal(job.dueAt)} (${formatRelative(job.dueAt, now)})`;
		return `- ${job.id}  ${state}  ${when}  ${oneLine(job.text)}`;
	});
	const pending = jobs.filter((job) => !job.fired).length;
	return `${jobs.length} scheduled (${pending} pending):\n${lines.join("\n")}`;
}

function oneLine(text: string): string {
	return text.replace(/\s+/g, " ").trim();
}

export type { Job } from "./store.ts";
export { formatDuration, formatLocal, formatRelative } from "./format.ts";
export { parseWhen } from "./parse-when.ts";
export { Scheduler } from "./scheduler.ts";
export { FileStore, DEFAULT_STORE_PATH } from "./store.ts";
