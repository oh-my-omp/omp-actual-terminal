import { outputLine } from "./output-safety.ts";
import type { ProgramStatusBody, TerminalNotificationBody } from "./terminal-notice.ts";
import type {
	NotificationProtocol,
	NotificationUrgency,
	ProgramStatusKind,
	ProgramStatusState,
	ProgressState,
	SemanticPromptAction,
	TerminalProtocolEvent,
} from "./terminal-protocol.ts";

export const STATUS_ID_MAX = 64;
export const APP_MAX = 64;
export const TITLE_MAX = 120;
export const MESSAGE_MAX = 400;
export const NOTIFICATION_BODY_MAX = 400;
export const PWD_MAX = 240;
export const WINDOW_TITLE_MAX = 120;
export const NOTIFICATION_BURST = 5;
export const NOTIFICATION_WINDOW_MS = 60_000;
export const NOTIFICATION_REPEAT_MS = 10_000;

export type ActiveStatusState = Exclude<ProgramStatusState, "clear">;

export interface ProgramStatusEntry {
	readonly statusId: string;
	readonly state: ActiveStatusState;
	readonly statusKind: ProgramStatusKind | null;
	readonly app: string;
	readonly title: string;
	readonly message: string;
	readonly progress: number | null;
}

export interface ProgressView {
	readonly state: Exclude<ProgressState, "remove">;
	readonly progress: number | null;
}

export interface ProtocolSummary {
	readonly statuses: readonly ProgramStatusEntry[];
	readonly progress: ProgressView | null;
	readonly phase: SemanticPromptAction | null;
	readonly pwd: string | null;
	readonly windowTitle: string | null;
}

export type ProtocolWakeBody = ProgramStatusBody | TerminalNotificationBody;

export interface ProtocolStateOptions {
	readonly onWake: (body: ProtocolWakeBody, current: () => boolean) => void;
	readonly attached: () => boolean;
	readonly now?: () => number;
	readonly setTimeoutFn?: (cb: () => void, ms: number) => unknown;
	readonly clearTimeoutFn?: (handle: unknown) => void;
}

interface NotificationValue {
	readonly protocol: NotificationProtocol;
	readonly title: string;
	readonly body: string;
	readonly urgency: NotificationUrgency | null;
}

interface FoldedNotifications {
	readonly latest: NotificationValue;
	readonly count: number;
}

function realSetTimeout(cb: () => void, ms: number): unknown {
	const handle = setTimeout(cb, ms);
	handle.unref();
	return handle;
}

function realClearTimeout(handle: unknown): void {
	clearTimeout(handle as NodeJS.Timeout);
}

function assertNever(value: never): never {
	throw new Error(`unhandled protocol event: ${JSON.stringify(value)}`);
}

function sameEntry(a: ProgramStatusEntry, b: ProgramStatusEntry): boolean {
	return (
		a.statusId === b.statusId &&
		a.state === b.state &&
		a.statusKind === b.statusKind &&
		a.app === b.app &&
		a.title === b.title &&
		a.message === b.message &&
		a.progress === b.progress
	);
}

function isTransient(entry: ProgramStatusEntry): boolean {
	return entry.state === "working" || entry.state === "blocked";
}

function notificationKey(value: NotificationValue): string {
	return JSON.stringify([value.protocol, value.title, value.body, value.urgency]);
}

function decodePwd(pwd: string): string {
	if (!pwd.startsWith("file://")) return pwd;
	let pathname: string;
	try {
		pathname = new URL(pwd).pathname;
	} catch {
		return pwd;
	}
	try {
		return decodeURIComponent(pathname);
	} catch {
		return pathname;
	}
}

export class TerminalProtocolState {
	private readonly opts: ProtocolStateOptions;
	private readonly now: () => number;
	private readonly setTimer: (cb: () => void, ms: number) => unknown;
	private readonly clearTimer: (handle: unknown) => void;
	private readonly records = new Map<string, ProgramStatusEntry>();
	private progress: ProgressView | null = null;
	private phase: SemanticPromptAction | null = null;
	private pwd: string | null = null;
	private windowTitle: string | null = null;
	private readonly accepted = new Map<string, number>();
	private windowStart: number | null = null;
	private windowCount = 0;
	private folded: FoldedNotifications | null = null;
	private deferredFold: { readonly value: NotificationValue; readonly folded: number } | null = null;
	private timer: { readonly handle: unknown } | null = null;

	constructor(opts: ProtocolStateOptions) {
		this.opts = opts;
		this.now = opts.now ?? Date.now;
		this.setTimer = opts.setTimeoutFn ?? realSetTimeout;
		this.clearTimer = opts.clearTimeoutFn ?? realClearTimeout;
	}

	apply(event: TerminalProtocolEvent): void {
		switch (event.kind) {
			case "program_status":
				this.applyStatus(event);
				return;
			case "desktop_notification":
				this.applyNotification({
					protocol: event.protocol,
					title: outputLine(event.title, TITLE_MAX),
					body: outputLine(event.body, NOTIFICATION_BODY_MAX),
					urgency: event.urgency ?? null,
				});
				return;
			case "progress":
				this.progress = this.progressView(event.state, event.progress);
				return;
			case "semantic_prompt":
				this.applyPrompt(event.action);
				return;
			case "title_changed":
				this.windowTitle = outputLine(event.title, WINDOW_TITLE_MAX) || null;
				return;
			case "pwd_changed":
				this.pwd = outputLine(decodePwd(event.pwd), PWD_MAX) || null;
				return;
			case "render_hold":
				return;
		}
		assertNever(event);
	}

	exited(): void {
		this.removeTransient();
		this.progress = null;
		this.closeWindow();
	}

	detached(): void {
		const deferred = this.deferredFold;
		if (deferred === null || this.opts.attached()) return;
		this.deferredFold = null;
		this.wakeNotification(deferred.value, deferred.folded);
	}

	blocked(): boolean {
		for (const entry of this.records.values()) if (entry.state === "blocked") return true;
		return false;
	}

	summary(): ProtocolSummary {
		return {
			statuses: [...this.records.values()],
			progress: this.progress,
			phase: this.phase,
			pwd: this.pwd,
			windowTitle: this.windowTitle,
		};
	}

	private applyStatus(event: Extract<TerminalProtocolEvent, { kind: "program_status" }>): void {
		const statusId = outputLine(event.id, STATUS_ID_MAX);
		const state = event.state;
		switch (state) {
			case "clear":
				if (statusId === "") this.records.clear();
				else this.records.delete(statusId);
				return;
			case "idle":
			case "working":
				this.records.set(statusId, this.entryOf(event, statusId, state));
				return;
			case "blocked":
			case "done":
			case "error": {
				const entry = this.entryOf(event, statusId, state);
				this.records.set(statusId, entry);
				const body: ProgramStatusBody = {
					kind: "program_status",
					state,
					statusKind: entry.statusKind,
					statusId: entry.statusId,
					app: entry.app,
					title: entry.title,
					message: entry.message,
					progress: entry.progress,
				};
				const records = this.records;
				const current = state === "blocked"
					? () => {
						const latest = records.get(statusId);
						return latest !== undefined && sameEntry(latest, entry);
					}
					: () => true;
				if (this.opts.attached()) return;
				this.opts.onWake(body, current);
				return;
			}
		}
		assertNever(state);
	}

	private entryOf(
		event: Extract<TerminalProtocolEvent, { kind: "program_status" }>,
		statusId: string,
		state: ActiveStatusState,
	): ProgramStatusEntry {
		return {
			statusId,
			state,
			statusKind: event.statusKind ?? null,
			app: outputLine(event.app, APP_MAX),
			title: outputLine(event.title, TITLE_MAX),
			message: outputLine(event.message, MESSAGE_MAX),
			progress: event.progress ?? null,
		};
	}

	private progressView(state: ProgressState, progress: number | undefined): ProgressView | null {
		switch (state) {
			case "remove":
				return null;
			case "set":
			case "error":
			case "indeterminate":
			case "pause":
				return { state, progress: progress ?? null };
		}
	}

	private applyPrompt(action: SemanticPromptAction): void {
		this.phase = action;
		switch (action) {
			case "prompt_start":
				this.removeTransient();
				this.progress = null;
				return;
			case "input_start":
			case "output_start":
			case "command_end":
				return;
		}
		assertNever(action);
	}

	private removeTransient(): void {
		for (const [statusId, entry] of this.records) {
			if (isTransient(entry)) this.records.delete(statusId);
		}
	}

	private applyNotification(value: NotificationValue): void {
		if (value.title === "" && value.body === "") return;
		if (this.opts.attached()) return;
		const now = this.now();
		for (const [key, at] of this.accepted) if (now - at >= NOTIFICATION_REPEAT_MS) this.accepted.delete(key);
		const key = notificationKey(value);
		if (this.accepted.has(key)) return;
		this.accepted.set(key, now);
		if (this.windowStart !== null && now - this.windowStart >= NOTIFICATION_WINDOW_MS) this.closeWindow();
		if (this.windowStart === null) {
			this.windowStart = now;
			this.windowCount = 0;
		}
		if (this.windowCount < NOTIFICATION_BURST) {
			this.windowCount++;
			this.wakeNotification(value, 0);
			return;
		}
		this.folded = { latest: value, count: (this.folded?.count ?? 0) + 1 };
		if (this.timer === null) {
			const remaining = Math.max(0, this.windowStart + NOTIFICATION_WINDOW_MS - now);
			this.timer = {
				handle: this.setTimer(() => {
					this.timer = null;
					this.closeWindow();
				}, remaining),
			};
		}
	}

	private closeWindow(): void {
		if (this.timer !== null) {
			this.clearTimer(this.timer.handle);
			this.timer = null;
		}
		const folded = this.folded;
		this.folded = null;
		this.windowStart = null;
		this.windowCount = 0;
		if (folded === null) return;
		if (this.opts.attached()) {
			const earlier = this.deferredFold;
			this.deferredFold = {
				value: folded.latest,
				folded: folded.count - 1 + (earlier === null ? 0 : earlier.folded + 1),
			};
			return;
		}
		this.wakeNotification(folded.latest, folded.count - 1);
	}

	private wakeNotification(value: NotificationValue, folded: number): void {
		const body: TerminalNotificationBody = {
			kind: "terminal_notification",
			protocol: value.protocol,
			title: value.title,
			body: value.body,
			urgency: value.urgency,
			folded,
		};
		this.opts.onWake(body, () => true);
	}
}

function statusLine(entry: ProgramStatusEntry): string {
	let line = `status: ${entry.app === "" ? "program" : entry.app} ${entry.state}`;
	if (entry.statusKind !== null) line += ` (${entry.statusKind})`;
	if (entry.progress !== null) line += ` ${entry.progress}%`;
	const text = [entry.title, entry.message].filter((part) => part !== "").join(" — ");
	if (text !== "") line += `: ${text}`;
	if (entry.statusId !== "") line += ` [id=${entry.statusId}]`;
	return line;
}

function progressLine(view: ProgressView): string {
	switch (view.state) {
		case "set":
			return `progress: ${view.progress ?? 0}%`;
		case "indeterminate":
			return "progress: indeterminate";
		case "error":
			return view.progress === null ? "progress: error" : `progress: error ${view.progress}%`;
		case "pause":
			return view.progress === null ? "progress: paused" : `progress: paused ${view.progress}%`;
	}
}

export function protocolSummaryLines(summary: ProtocolSummary): string[] {
	const lines = summary.statuses.map(statusLine);
	if (summary.progress !== null) lines.push(progressLine(summary.progress));
	if (summary.pwd !== null) lines.push(`cwd: ${summary.pwd}`);
	return lines;
}
