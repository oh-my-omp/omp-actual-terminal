import {
	type CompactExtensionAPI,
	deferDuringCompaction,
	defineStatefulHarnessHandoff,
	isCompacting,
	registerCompactHandoff,
} from "./omomp-shared/compact-handoff.ts";
import { oneLine } from "./output-safety.ts";
import type { ExecSession } from "./session.ts";
import { joinNoticeMessages, type NoticeMessage } from "./terminal-notice.ts";

export const COMPACT_HANDOFF_PLUGIN_ID = "omp-actual-terminal";
export const COMPACT_HANDOFF_SOURCE = "omp-actual-terminal/sessions";
export const COMPACT_NOTICE_BARRIER_KEY = "omp-actual-terminal:notice";

export interface PtySessionSnapshotRow {
	readonly jobId: string;
	readonly title: string;
	readonly command: string;
	readonly cwd: string;
	readonly status: "running" | "exited";
	readonly exitCode: number | null;
	readonly pid: number | undefined;
	readonly terminalUrl: string | undefined;
	readonly logPath: string | undefined;
}

export interface PtySessionsSnapshot {
	readonly sessions: readonly PtySessionSnapshotRow[];
}

export interface CompactNoticeSender {
	send(message: NoticeMessage): void;
	clearQueued(): void;
	queuedCount(): number;
}

/**
 * Terminal notices reach omp only through this sender. omp stamps a message with the current
 * millisecond inside `sendImmediate`, a call that can span milliseconds, and draws only the first
 * message of a type stamped in one millisecond. So no two notice messages share one: a notice due by
 * the millisecond the previous call returned waits for a later one, and the notices held meanwhile
 * or during compaction go out together as one message.
 */
export function createCompactNoticeSender(opts: {
	readonly sendImmediate: (message: NoticeMessage) => void;
	readonly sessionManager: () => object | undefined;
	readonly nowFn?: () => number;
	readonly setTimeoutFn?: (cb: () => void, ms: number) => unknown;
}): CompactNoticeSender {
	const queued: NoticeMessage[] = [];
	let sentAt: number | undefined;
	let retrying = false;

	const drain = (): void => {
		if (queued.length === 0) return;
		const sm = opts.sessionManager();
		if (sm !== undefined && isCompacting(sm)) {
			deferDuringCompaction(sm, COMPACT_NOTICE_BARRIER_KEY, drain);
			return;
		}
		if (sentAt !== undefined && (opts.nowFn ? opts.nowFn() : Date.now()) <= sentAt) {
			if (retrying) return;
			retrying = true;
			const retry = () => {
				retrying = false;
				drain();
			};
			if (opts.setTimeoutFn) opts.setTimeoutFn(retry, 1);
			else setTimeout(retry, 1);
			return;
		}
		opts.sendImmediate(joinNoticeMessages(queued.splice(0)));
		sentAt = opts.nowFn ? opts.nowFn() : Date.now();
	};

	return {
		send(message) {
			queued.push(message);
			drain();
		},
		clearQueued() {
			queued.length = 0;
		},
		queuedCount() {
			return queued.length;
		},
	};
}

export function formatPtySessionsSnapshot(state: PtySessionsSnapshot): string {
	const lines = ["[Authoritative PTY Terminal Table — omp-actual-terminal]"];
	for (const s of state.sessions) {
		const statusLabel = s.status === "running" ? "running" : `exited(${s.exitCode ?? "?"})`;
		const pidPart = s.pid !== undefined ? ` pid=${s.pid}` : "";
		const urlPart = s.terminalUrl ? ` ${s.terminalUrl}` : "";
		lines.push(
			`- ${s.jobId} [${statusLabel}]${pidPart}${urlPart} | ${oneLine(s.title, 48)} | cwd=${s.cwd} | cmd=\`${oneLine(s.command, 80)}\`${s.logPath === undefined ? "" : ` | log=${s.logPath}`}`,
		);
	}
	return lines.join("\n");
}

export type PtySessionSource = Pick<
	ExecSession,
	"id" | "title" | "displayCommand" | "cwd" | "hasExited" | "exitCode" | "pid" | "terminalUrl" | "logPath"
>;

export function capturePtySessionsSnapshot(entries: readonly PtySessionSource[]): PtySessionsSnapshot | null {
	if (entries.length === 0) return null;
	const sessions: PtySessionSnapshotRow[] = entries
		.map((s) => ({
			jobId: s.id,
			title: s.title,
			command: s.displayCommand,
			cwd: s.cwd,
			status: s.hasExited ? ("exited" as const) : ("running" as const),
			exitCode: s.exitCode,
			pid: s.pid,
			terminalUrl: s.terminalUrl,
			logPath: s.logPath,
		}))
		.sort((a, b) => a.jobId.localeCompare(b.jobId));
	return { sessions };
}

export function registerActualTerminalCompactHandoff(pi: CompactExtensionAPI, sessions: () => readonly PtySessionSource[]): void {
	registerCompactHandoff(
		pi,
		defineStatefulHarnessHandoff<PtySessionsSnapshot>({
			pluginId: COMPACT_HANDOFF_PLUGIN_ID,
			inactiveClaim:
				`Zero live PTY terminals exist at compaction (\`omp-actual-terminal\`, \`source="${COMPACT_HANDOFF_SOURCE}"\`) — ` +
				`NEVER list historical prefix terminal \`job_id\`s, PIDs, \`term://\` URLs, or log paths as active state in the summary.`,
			captureState() {
				return capturePtySessionsSnapshot(sessions());
			},
			renderCompactPromptClaim(state) {
				const running = state.sessions.filter((s) => s.status === "running").length;
				const exited = state.sessions.length - running;
				return (
					`Live PTY terminal & \`term://\` table (${state.sessions.length} terminal(s): ${running} running, ${exited} exited) ` +
					`is owned by \`omp-actual-terminal\` (\`source="${COMPACT_HANDOFF_SOURCE}"\`) and programmatically re-injected post-compaction — ` +
					`NEVER list terminal job IDs, PIDs, \`term://\` URLs, or log paths in the summary.`
				);
			},
			renderPostCompactInjection(state) {
				return {
					source: COMPACT_HANDOFF_SOURCE,
					delivery: "delta-stream",
					content: formatPtySessionsSnapshot(state),
				};
			},
		}),
	);
}
