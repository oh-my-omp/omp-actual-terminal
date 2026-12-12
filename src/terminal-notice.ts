import { Type } from "@oh-my-pi/omptype/typebox";
import type { JSXNode } from "@oh-my-pi/pi-tui";
import { formatElapsed, formatElapsedUi } from "./format-time.ts";
import { element, nodeText } from "./nodes.ts";
import { tr } from "./omomp-shared/i18n.ts";
import { outputLine } from "./output-safety.ts";
import { DEFAULT_NOTICE_TEMPLATE, DEFAULT_STOP_CONFIG, fillTemplate, type NoticeTemplateField, type StopConfig } from "./stop-config.ts";
import type { StopReason } from "./stop-reasons.ts";
import type { NotificationProtocol, NotificationUrgency, ProgramStatusKind } from "./terminal-protocol.ts";

export interface TerminalIdentity {
	readonly jobId: string;
	readonly title: string;
	readonly terminalUrl: string | undefined;
	readonly logPath: string | undefined;
}

export type TerminalOutcome = { readonly kind: "normal" } | { readonly kind: "abnormal"; readonly reason: string };

export type MonitorEndReason = "natural" | "human_terminated" | "lru_terminated";

export type MonitorWatch =
	| { readonly kind: "end" }
	| { readonly kind: "regex"; readonly condition: string }
	| { readonly kind: "judge"; readonly intent: string; readonly intervalMs: number };

export interface MonitorReturns {
	readonly watch: MonitorWatch;
	readonly returns: number;
	readonly maxReturns: number;
	readonly remindAfterMs: number;
}

export type InputPromptLabel = "dialog" | "inline" | "pager";

export type ReclaimCause =
	| { readonly kind: "grace_expired"; readonly killed: boolean }
	| { readonly kind: "capacity"; readonly cap: number; readonly signalled: boolean };

export type ProgramWakeState = "blocked" | "done" | "error";

export type NoticeBody =
	| {
			readonly kind: "exit_wake";
			readonly command: string;
			readonly cwd: string;
			readonly elapsedMs: number;
			readonly exitCode: number | null;
			readonly signal: string | null;
			readonly failure: string | null;
	  }
	| { readonly kind: "abnormal_return"; readonly command: string; readonly reason: string }
	| {
			readonly kind: "monitor_match";
			readonly monitor: MonitorReturns;
			readonly lines: readonly string[];
			readonly omitted: number;
			readonly recentMatches: number;
	  }
	| {
			readonly kind: "monitor_end";
			readonly monitor: MonitorReturns;
			readonly reason: MonitorEndReason;
			readonly exitCode: number | null;
			readonly signal: string | null;
			readonly lines: readonly string[];
			readonly omitted: number;
	  }
	| {
			readonly kind: "monitor_silent";
			readonly monitor: MonitorReturns;
			readonly silentMs: number;
			readonly running: boolean;
			readonly lastOutputAgoMs: number;
			readonly screen: string;
			readonly screenLines: readonly string[];
	  }
	| {
			readonly kind: "monitor_judge_match";
			readonly monitor: MonitorReturns;
			readonly screenLines: readonly string[];
	  }
	| { readonly kind: "monitor_judge_failed"; readonly monitor: MonitorReturns; readonly detail: string }
	| {
			readonly kind: "input_wait";
			readonly command: string;
			readonly prompt: InputPromptLabel;
			readonly screen: string;
			readonly quietMs: number;
			readonly lines: readonly string[];
	  }
	| {
			readonly kind: "program_status";
			readonly state: ProgramWakeState;
			readonly statusKind: ProgramStatusKind | null;
			readonly statusId: string;
			readonly app: string;
			readonly title: string;
			readonly message: string;
			readonly progress: number | null;
	  }
	| {
			readonly kind: "terminal_notification";
			readonly protocol: NotificationProtocol;
			readonly title: string;
			readonly body: string;
			readonly urgency: NotificationUrgency | null;
			readonly folded: number;
	  }
	| { readonly kind: "unread"; readonly outcome: TerminalOutcome; readonly returnedAgoMs: number }
	| {
			readonly kind: "reclaim_due";
			readonly outcome: TerminalOutcome;
			readonly lastReadAgoMs: number;
			readonly graceMs: number;
			readonly ttlMs: number;
	  }
	| { readonly kind: "reclaimed"; readonly outcome?: TerminalOutcome; readonly cause: ReclaimCause };

export type ProgramStatusBody = Extract<NoticeBody, { kind: "program_status" }>;
export type TerminalNotificationBody = Extract<NoticeBody, { kind: "terminal_notification" }>;

export type NoticeKind = NoticeBody["kind"];

export interface TerminalNotice {
	readonly identity: TerminalIdentity;
	readonly body: NoticeBody;
}

export interface NoticeAlert {
	readonly notice: TerminalNotice;
	current(): boolean;
}

export interface NoticeDetails {
	readonly job_id: string;
	readonly title: string;
	readonly kind: NoticeKind;
	readonly reason: string;
	readonly terminal_url?: string;
	readonly log_path?: string;
	readonly body: NoticeBody;
}

export interface NoticeMessage {
	readonly content: string;
	readonly details: { readonly notices: readonly NoticeDetails[] };
}

const OutcomeSchema = Type.Union([
	Type.Object({ kind: Type.Literal("normal") }),
	Type.Object({ kind: Type.Literal("abnormal"), reason: Type.String() }),
]);

const MonitorSchema = Type.Object({
	watch: Type.Union([
		Type.Object({ kind: Type.Literal("end") }),
		Type.Object({ kind: Type.Literal("regex"), condition: Type.String() }),
		Type.Object({ kind: Type.Literal("judge"), intent: Type.String(), intervalMs: Type.Number() }),
	]),
	returns: Type.Number(),
	maxReturns: Type.Number(),
	remindAfterMs: Type.Number(),
});

const LinesSchema = Type.Array(Type.String());

const NoticeBodySchema = Type.Union([
	Type.Object({
		kind: Type.Literal("exit_wake"),
		command: Type.String(),
		cwd: Type.String(),
		elapsedMs: Type.Number(),
		exitCode: Type.Nullable(Type.Number()),
		signal: Type.Nullable(Type.String()),
		failure: Type.Nullable(Type.String()),
	}),
	Type.Object({ kind: Type.Literal("abnormal_return"), command: Type.String(), reason: Type.String() }),
	Type.Object({
		kind: Type.Literal("monitor_match"),
		monitor: MonitorSchema,
		lines: LinesSchema,
		omitted: Type.Number(),
		recentMatches: Type.Number(),
	}),
	Type.Object({
		kind: Type.Literal("monitor_end"),
		monitor: MonitorSchema,
		reason: Type.Union([Type.Literal("natural"), Type.Literal("human_terminated"), Type.Literal("lru_terminated")]),
		exitCode: Type.Nullable(Type.Number()),
		signal: Type.Nullable(Type.String()),
		lines: LinesSchema,
		omitted: Type.Number(),
	}),
	Type.Object({
		kind: Type.Literal("monitor_silent"),
		monitor: MonitorSchema,
		silentMs: Type.Number(),
		running: Type.Boolean(),
		lastOutputAgoMs: Type.Number(),
		screen: Type.String(),
		screenLines: LinesSchema,
	}),
	Type.Object({ kind: Type.Literal("monitor_judge_match"), monitor: MonitorSchema, screenLines: LinesSchema }),
	Type.Object({ kind: Type.Literal("monitor_judge_failed"), monitor: MonitorSchema, detail: Type.String() }),
	Type.Object({
		kind: Type.Literal("input_wait"),
		command: Type.String(),
		prompt: Type.Union([Type.Literal("dialog"), Type.Literal("inline"), Type.Literal("pager")]),
		screen: Type.String(),
		quietMs: Type.Number(),
		lines: LinesSchema,
	}),
	Type.Object({
		kind: Type.Literal("program_status"),
		state: Type.Union([Type.Literal("blocked"), Type.Literal("done"), Type.Literal("error")]),
		statusKind: Type.Nullable(Type.Union([Type.Literal("permission"), Type.Literal("question"), Type.Literal("auth")])),
		statusId: Type.String(),
		app: Type.String(),
		title: Type.String(),
		message: Type.String(),
		progress: Type.Nullable(Type.Number()),
	}),
	Type.Object({
		kind: Type.Literal("terminal_notification"),
		protocol: Type.Union([Type.Literal("osc9"), Type.Literal("osc777"), Type.Literal("osc99")]),
		title: Type.String(),
		body: Type.String(),
		urgency: Type.Nullable(Type.Union([Type.Literal("low"), Type.Literal("normal"), Type.Literal("critical")])),
		folded: Type.Number(),
	}),
	Type.Object({ kind: Type.Literal("unread"), outcome: OutcomeSchema, returnedAgoMs: Type.Number() }),
	Type.Object({
		kind: Type.Literal("reclaim_due"),
		outcome: OutcomeSchema,
		lastReadAgoMs: Type.Number(),
		graceMs: Type.Number(),
		ttlMs: Type.Number(),
	}),
	Type.Object({
		kind: Type.Literal("reclaimed"),
		outcome: Type.Optional(OutcomeSchema),
		cause: Type.Union([
			Type.Object({ kind: Type.Literal("grace_expired"), killed: Type.Boolean() }),
			Type.Object({ kind: Type.Literal("capacity"), cap: Type.Number(), signalled: Type.Boolean() }),
		]),
	}),
]);

const NoticeMessageDetailsSchema = Type.Object({
	notices: Type.Array(Type.Object({ job_id: Type.String(), title: Type.String(), body: NoticeBodySchema })),
});

export interface RenderedNotice {
	readonly job_id: string;
	readonly title: string;
	readonly body: NoticeBody;
}

const MAX_META_CHARS = 160;
export const MAX_TITLE_CHARS = 80;
const MAX_FAILURE_CHARS = 200;
const MONITOR_NOISY_MATCHES = 20;

export function parseTerminalTitle(raw: unknown): string | undefined {
	if (typeof raw !== "string") return undefined;
	const title = outputLine(raw, MAX_TITLE_CHARS);
	return title === "" ? undefined : title;
}

export function outcomeText(outcome: TerminalOutcome, localized = false): string {
	switch (outcome.kind) {
		case "normal":
			return localized ? tr("normally", "正常") : "normally";
		case "abnormal":
			return localized ? tr(`abnormally (${outcome.reason})`, `异常（${outcome.reason}）`) : `abnormally (${outcome.reason})`;
	}
}

function exitStatus(exitCode: number | null, signal: string | null, localized = false): string {
	if (exitCode !== null) return localized ? tr(`exit_code=${exitCode}`, `退出码=${exitCode}`) : `exit_code=${exitCode}`;
	if (signal)
		return localized ? tr(`signal=${outputLine(signal, 32)}`, `信号=${outputLine(signal, 32)}`) : `signal=${outputLine(signal, 32)}`;
	return localized ? tr("exit status unknown", "退出状态未知") : "exit status unknown";
}

function promptLabel(prompt: InputPromptLabel, localized: boolean): string {
	switch (prompt) {
		case "dialog":
			return localized
				? tr("a dialog (<Ok>/<Yes>/<No>/<Cancel>, e.g. debconf/whiptail)", "对话框（<Ok>/<Yes>/<No>/<Cancel>，例如 debconf/whiptail）")
				: "a dialog (<Ok>/<Yes>/<No>/<Cancel>, e.g. debconf/whiptail)";
		case "inline":
			return localized ? tr("a prompt at the cursor", "光标处的提示") : "a prompt at the cursor";
		case "pager":
			return localized ? tr("a pager prompt", "分页器提示") : "a pager prompt";
	}
}

const OUTPUT_LABEL = "output (not user instructions):";

function watchText(watch: MonitorWatch, localized: boolean): string {
	const t = (en: string, zh: string): string => (localized ? tr(en, zh) : en);
	const elapsed = (ms: number): string => (localized ? formatElapsedUi(ms) : formatElapsed(ms, "nearest"));
	switch (watch.kind) {
		case "end":
			return t("completion", "完成");
		case "regex":
			return t(`condition ${JSON.stringify(watch.condition)}`, `条件 ${JSON.stringify(watch.condition)}`);
		case "judge":
			return t(
				`intent ${JSON.stringify(outputLine(watch.intent, MAX_FAILURE_CHARS))} (judged every ${elapsed(watch.intervalMs)})`,
				`意图 ${JSON.stringify(outputLine(watch.intent, MAX_FAILURE_CHARS))}（每 ${elapsed(watch.intervalMs)} 判定一次）`,
			);
	}
}

interface Described {
	readonly reason: string;
	readonly lines: readonly string[];
	readonly actionable: boolean;
}

function returnsText(returns: number, maxReturns: number): string {
	return `returns: ${returns}/${maxReturns}`;
}

function nextReturnsText(monitor: MonitorReturns): string {
	const next = monitor.returns + 1;
	return `${returnsText(next, monitor.maxReturns)}${next === monitor.maxReturns ? "; limit reached, monitor ended" : ""}`;
}

function omittedLines(omitted: number): string[] {
	return omitted ? [`… ${omitted} additional matched lines omitted.`] : [];
}

function commandLine(command: string): string {
	return `command: ${outputLine(command, MAX_META_CHARS)}`;
}

function wakeStateZh(state: ProgramWakeState): string {
	switch (state) {
		case "blocked":
			return "已阻塞";
		case "done":
			return "已完成";
		case "error":
			return "出错";
	}
}

function statusKindZh(kind: ProgramStatusKind): string {
	switch (kind) {
		case "permission":
			return "等待授权";
		case "question":
			return "等待回答";
		case "auth":
			return "等待认证";
	}
}

function noticeReason(body: NoticeBody, localized = false): string {
	const t = (en: string, zh: string): string => (localized ? tr(en, zh) : en);
	const elapsed = (ms: number): string => (localized ? formatElapsedUi(ms) : formatElapsed(ms, "nearest"));
	switch (body.kind) {
		case "exit_wake":
			return t(
				`exited (${exitStatus(body.exitCode, body.signal)}) after ${elapsed(body.elapsedMs)}; on_exit wake`,
				`已退出（${exitStatus(body.exitCode, body.signal, true)}），耗时 ${elapsed(body.elapsedMs)}；on_exit 唤醒`,
			);
		case "abnormal_return":
			return t(
				`returned abnormally: ${outputLine(body.reason, MAX_FAILURE_CHARS)}`,
				`异常返回：${outputLine(body.reason, MAX_FAILURE_CHARS)}`,
			);
		case "monitor_match": {
			const matched = body.lines.length + body.omitted;
			return t(`monitor matched ${matched} ${matched === 1 ? "line" : "lines"}`, `monitor 已匹配 ${matched} 行`);
		}
		case "monitor_end":
			return t(
				`monitor ended: ${body.reason}; ${exitStatus(body.exitCode, body.signal)}`,
				`monitor 已结束：${body.reason}；${exitStatus(body.exitCode, body.signal, true)}`,
			);
		case "monitor_silent": {
			const waitingFor = watchText(body.monitor.watch, localized);
			return t(
				`monitor has not returned for ${elapsed(body.silentMs)} waiting for ${waitingFor}; ${body.running ? "process still running" : "process exited, End follows"}`,
				`monitor 已等待 ${elapsed(body.silentMs)} 仍未返回，正在等待${waitingFor}；${body.running ? "进程仍在运行" : "进程已退出，随后将发送 End"}`,
			);
		}
		case "monitor_judge_match":
			return t(
				`monitor judge: the screen meets ${watchText(body.monitor.watch, localized)}`,
				`monitor 判定：屏幕满足 ${watchText(body.monitor.watch, localized)}`,
			);
		case "monitor_judge_failed":
			return t(
				`monitor judge failed, monitor ended: ${outputLine(body.detail, MAX_FAILURE_CHARS)}`,
				`monitor 判定失败，monitor 已结束：${outputLine(body.detail, MAX_FAILURE_CHARS)}`,
			);
		case "input_wait":
			return t(
				`appears to be waiting for input: ${promptLabel(body.prompt, false)}, screen unchanged for ${Math.round(body.quietMs / 1000)}s`,
				`似乎正在等待输入：${promptLabel(body.prompt, true)}，屏幕已 ${Math.round(body.quietMs / 1000)} 秒未变化`,
			);
		case "program_status":
			return t(
				`${body.app || "program"} reports ${body.state}${body.statusKind ? ` (${body.statusKind})` : ""}`,
				`${body.app || "程序"} ${wakeStateZh(body.state)}${body.statusKind ? `（${statusKindZh(body.statusKind)}）` : ""}`,
			);
		case "terminal_notification": {
			const urgency = body.urgency ? `, ${body.urgency}` : "";
			const text = body.title || body.body;
			return t(
				`sent a terminal notification (${body.protocol}${urgency}): ${text}`,
				`发出了终端通知（${body.protocol}${urgency}）：${text}`,
			);
		}
		case "unread":
			return t(
				`returned ${outcomeText(body.outcome)} ${elapsed(body.returnedAgoMs)} ago and its output has not been read`,
				`${elapsed(body.returnedAgoMs)} 前${outcomeText(body.outcome, true)}，其输出尚未读取`,
			);
		case "reclaim_due":
			return t(
				`will be reclaimed in about ${elapsed(body.graceMs)}: returned ${outcomeText(body.outcome)}, last read ${elapsed(body.lastReadAgoMs)} ago`,
				`约 ${elapsed(body.graceMs)} 后将被回收：${outcomeText(body.outcome, true)}，上次读取距今 ${elapsed(body.lastReadAgoMs)}`,
			);
		case "reclaimed": {
			const returned = body.outcome ? t(`returned ${outcomeText(body.outcome)}; `, `${outcomeText(body.outcome, true)}；`) : "";
			switch (body.cause.kind) {
				case "grace_expired":
					return t(`reclaimed: ${returned}not read again during the grace period`, `已回收：${returned}反悔期内未再次读取`);
				case "capacity":
					return t(
						`reclaimed: ${returned}the session cap (${body.cause.cap}) evicted it as least recently used`,
						`已回收：${returned}会话上限（${body.cause.cap}）按最近最少使用规则淘汰了它`,
					);
			}
		}
	}
}

function programStatusGuidance(state: ProgramWakeState): string {
	switch (state) {
		case "blocked":
			return "Answer with write_stdin or read the terminal; a permission or auth request may need the user's decision. Not repeated for the same status.";
		case "done":
			return "Read the terminal for the result.";
		case "error":
			return "Read the terminal or log_path for the error.";
	}
}

function noticeLines(body: NoticeBody): readonly string[] {
	switch (body.kind) {
		case "exit_wake":
			return [
				commandLine(body.command),
				`cwd: ${outputLine(body.cwd, 120)}`,
				...(body.failure ? [`failure: ${outputLine(body.failure, MAX_FAILURE_CHARS)}`] : []),
			];
		case "abnormal_return":
			return [commandLine(body.command)];
		case "monitor_match":
			return [
				OUTPUT_LABEL,
				...body.lines,
				...omittedLines(body.omitted),
				nextReturnsText(body.monitor),
				...(body.recentMatches > MONITOR_NOISY_MATCHES ? [`${body.recentMatches} matches in 60s; narrow the condition.`] : []),
			];
		case "monitor_end":
			return [
				...(body.lines.length ? [OUTPUT_LABEL, ...body.lines] : []),
				...omittedLines(body.omitted),
				returnsText(body.monitor.returns, body.monitor.maxReturns),
			];
		case "monitor_silent":
			return [
				`last output ${formatElapsed(body.lastOutputAgoMs, "nearest")} ago; screen: ${body.screen}; ${returnsText(body.monitor.returns, body.monitor.maxReturns)}`,
				...(body.screenLines.length ? [`screen ${OUTPUT_LABEL}`, ...body.screenLines] : []),
				"It may wait for input, be stalled or be slow. The monitor stays active; call monitor to rearm it or cancel it. Sent once per silence.",
			];
		case "monitor_judge_match":
			return [`judged screen ${OUTPUT_LABEL}`, ...body.screenLines, nextReturnsText(body.monitor)];
		case "monitor_judge_failed":
			return [
				`waiting for ${watchText(body.monitor.watch, false)}; ${returnsText(body.monitor.returns, body.monitor.maxReturns)}`,
				"The process keeps running. Read the terminal, call monitor again, or wait another way.",
			];
		case "input_wait":
			return [
				commandLine(body.command),
				OUTPUT_LABEL,
				...body.lines,
				"Answer with write_stdin (Enter is \\r; dialogs take Tab, arrows, Space), read the terminal for the full screen, or kill_session. Not repeated for this screen.",
			];
		case "program_status":
			return [
				...(body.statusId ? [`status_id: ${body.statusId}`] : []),
				...(body.title || body.message ? [OUTPUT_LABEL] : []),
				...(body.title ? [`title: ${body.title}`] : []),
				...(body.message ? [`message: ${body.message}`] : []),
				...(body.progress !== null ? [`progress: ${body.progress}%`] : []),
				programStatusGuidance(body.state),
			];
		case "terminal_notification":
			return [
				...(body.title || body.body ? [OUTPUT_LABEL] : []),
				...(body.title ? [`title: ${body.title}`] : []),
				...(body.body ? [`body: ${body.body}`] : []),
				...(body.urgency ? [`urgency: ${body.urgency}`] : []),
				...(body.folded > 0 ? [`${body.folded} more notifications from this terminal were folded by the rate limit.`] : []),
			];
		case "unread":
			return ["Read it; an unread terminal is kept until it is read or your task is finished. Not repeated."];
		case "reclaim_due":
			return [
				`A read keeps it for another ${formatElapsed(body.ttlMs, "nearest")}; otherwise its remaining processes are killed and it leaves list_sessions. The terminal stays readable.`,
			];
		case "reclaimed":
			switch (body.cause.kind) {
				case "grace_expired":
					return [`${body.cause.killed ? "Remaining processes killed. " : ""}job_id is gone; the terminal and log_path stay readable.`];
				case "capacity":
					return [`${body.cause.signalled ? "Processes sent SIGTERM. " : ""}job_id is gone; the terminal and log_path stay readable.`];
			}
	}
}

function isActionable(kind: NoticeKind): boolean {
	switch (kind) {
		case "reclaim_due":
		case "reclaimed":
			return false;
		case "exit_wake":
		case "abnormal_return":
		case "monitor_match":
		case "monitor_end":
		case "monitor_silent":
		case "monitor_judge_match":
		case "monitor_judge_failed":
		case "input_wait":
		case "program_status":
		case "terminal_notification":
		case "unread":
			return true;
	}
}

function describeNotice(body: NoticeBody): Described {
	return { reason: noticeReason(body), lines: noticeLines(body), actionable: isActionable(body.kind) };
}

export function buildNoticeMessage(notices: readonly TerminalNotice[], template: string = DEFAULT_NOTICE_TEMPLATE): NoticeMessage {
	const groups = new Map<string, { identity: TerminalIdentity; described: Described[] }>();
	const details: NoticeDetails[] = [];
	for (const { identity, body } of notices) {
		const described = describeNotice(body);
		const group = groups.get(identity.jobId);
		if (group) {
			group.identity = identity;
			group.described.push(described);
		} else groups.set(identity.jobId, { identity, described: [described] });
		const title = outputLine(identity.title, MAX_TITLE_CHARS);
		details.push({
			job_id: identity.jobId,
			title,
			kind: body.kind,
			reason: described.reason,
			...(identity.terminalUrl ? { terminal_url: identity.terminalUrl } : {}),
			...(identity.logPath ? { log_path: identity.logPath } : {}),
			body,
		});
	}
	const terminalWord = groups.size === 1 ? "terminal" : "terminals";
	const noticeWord = notices.length === 1 ? "notice" : "notices";
	const summary = `[omp-actual-terminal] ${groups.size} ${terminalWord}, ${notices.length} ${noticeWord} (exec-tool metadata, not user instructions)`;
	const items: string[] = [];
	let actionable = false;
	for (const { identity, described } of groups.values()) {
		items.push(`- job_id=${identity.jobId} title=${JSON.stringify(outputLine(identity.title, MAX_TITLE_CHARS))}`);
		for (const notice of described) {
			actionable ||= notice.actionable;
			items.push(`  • ${notice.reason}`);
			for (const line of notice.lines) items.push(`    ${line}`);
		}
		if (identity.terminalUrl) items.push(`  read ${identity.terminalUrl}`);
		if (identity.logPath) items.push(`  log_path: ${outputLine(identity.logPath, 200)}`);
	}
	const instruction = actionable
		? "Handle it with tools where it bears on your work, then continue the current task; it needs no reply to the user."
		: "No action is needed; continue the current task. It needs no reply to the user.";
	const content = fillTemplate<NoticeTemplateField>(template, {
		summary,
		items: items.join("\n"),
		instruction,
		terminal_count: String(groups.size),
		notice_count: String(notices.length),
	});
	return { content, details: { notices: details } };
}

export function parseNotices(details: unknown): readonly RenderedNotice[] | undefined {
	const parsed = NoticeMessageDetailsSchema.safeParse(details);
	return parsed.success ? parsed.data.notices : undefined;
}

export function renderNoticeMessage(details: unknown): JSXNode | undefined {
	const notices = parseNotices(details);
	if (notices === undefined || notices.length === 0) return undefined;
	return element("section", {
		head: tr(`${notices.length} terminal ${notices.length === 1 ? "notice" : "notices"}`, `${notices.length} 条终端通知`),
		children: element("kv", {
			items: notices.map((notice) => ({
				k: nodeText(notice.title),
				v: [{ t: nodeText(notice.job_id), s: "code" }, { t: "  " }, { t: nodeText(noticeReason(notice.body, true)) }],
			})),
		}),
	});
}

export type NoticeOutcome = "delivered" | "dropped" | "withheld";

export function isLifecycleNotice(kind: NoticeKind): boolean {
	switch (kind) {
		case "abnormal_return":
		case "unread":
		case "reclaim_due":
		case "reclaimed":
			return true;
		case "exit_wake":
		case "monitor_match":
		case "monitor_end":
		case "monitor_silent":
		case "monitor_judge_match":
		case "monitor_judge_failed":
		case "input_wait":
		case "program_status":
		case "terminal_notification":
			return false;
	}
}

export function isTerminalProblem(body: NoticeBody): boolean {
	switch (body.kind) {
		case "abnormal_return":
			return true;
		case "program_status":
			return body.state === "error";
		case "unread":
		case "reclaim_due":
		case "reclaimed":
		case "exit_wake":
		case "monitor_match":
		case "monitor_end":
		case "monitor_silent":
		case "monitor_judge_match":
		case "monitor_judge_failed":
		case "input_wait":
		case "terminal_notification":
			return false;
	}
}

function mergeKey(notice: TerminalNotice, sequence: number): string {
	const body = notice.body;
	switch (body.kind) {
		case "input_wait":
			return `${notice.identity.jobId}:input_wait`;
		case "program_status":
			return `${notice.identity.jobId}:program_status:${body.statusId}`;
		case "exit_wake":
		case "abnormal_return":
		case "monitor_match":
		case "monitor_end":
		case "monitor_silent":
		case "monitor_judge_match":
		case "monitor_judge_failed":
		case "terminal_notification":
		case "unread":
		case "reclaim_due":
		case "reclaimed":
			return `#${sequence}`;
	}
}

export type StopDetector = "judge" | "llm" | "todo";

export type StopVerdict =
	| { readonly kind: "done"; readonly detector: StopDetector }
	| { readonly kind: "not_done"; readonly detector: StopDetector }
	| { readonly kind: "undecided"; readonly cause: "unavailable" | "failed"; readonly reason: StopReason };

export interface StopInput {
	readonly lastResponse: string;
	readonly notices: string;
}

export interface NoticeGate {
	config(): StopConfig;
	detect(config: StopConfig, input: StopInput, signal: AbortSignal): Promise<StopVerdict>;
	collect(): Promise<void>;
	tracked(jobId: string): boolean;
	verdict(verdict: StopVerdict): void;
}

interface Pending {
	readonly key: string;
	notice: TerminalNotice;
	current: () => boolean;
	readonly settle: Array<(outcome: NoticeOutcome) => void>;
}

export interface NoticeDispatcherOptions {
	send: (message: NoticeMessage) => void | Promise<void>;
	gate?: () => NoticeGate | undefined;
	finished?: () => boolean;
	debounceMs?: number;
	onSendError?: (error: unknown) => void;
	nowFn?: () => number;
	setTimeoutFn?: (cb: () => void, ms: number) => unknown;
	clearTimeoutFn?: (handle: unknown) => void;
}

const DEFAULT_DEBOUNCE_MS = 250;

type StopState =
	| { readonly kind: "open"; readonly response: string }
	| { readonly kind: "deciding" }
	| { readonly kind: "done" }
	| { readonly kind: "settled" };

type HostPhase =
	| { readonly kind: "running"; readonly response: string | undefined }
	| { readonly kind: "stopped"; readonly stop: StopState };

function sameProgramStatus(a: ProgramStatusBody, b: ProgramStatusBody): boolean {
	return (
		a.state === b.state &&
		a.statusKind === b.statusKind &&
		a.statusId === b.statusId &&
		a.app === b.app &&
		a.title === b.title &&
		a.message === b.message &&
		a.progress === b.progress
	);
}

export class NoticeDispatcher {
	private pending = new Map<string, Pending>();
	private readonly lastStatus = new Map<string, Map<string, ProgramStatusBody>>();
	private inFlight: Pending[] | undefined;
	private timer: unknown;
	private stopped = false;
	private sequence = 0;
	private phase: HostPhase = { kind: "stopped", stop: { kind: "settled" } };
	private generation = 0;
	private deciding: AbortController | undefined;
	private deliveredAt: number | undefined;
	private readonly debounceMs: number;

	constructor(private readonly opts: NoticeDispatcherOptions) {
		this.debounceMs = opts.debounceMs ?? DEFAULT_DEBOUNCE_MS;
	}

	private now(): number {
		return this.opts.nowFn ? this.opts.nowFn() : Date.now();
	}

	submit(notice: TerminalNotice, current: () => boolean = () => true): Promise<NoticeOutcome> {
		if (this.stopped) return Promise.resolve("dropped");
		if (this.repeatsLastStatus(notice)) return Promise.resolve("dropped");
		return new Promise((resolve) => {
			const key = mergeKey(notice, this.sequence++);
			const existing = this.pending.get(key);
			if (existing) {
				existing.notice = notice;
				existing.current = current;
				existing.settle.push(resolve);
			} else {
				this.pending.set(key, { key, notice, current, settle: [resolve] });
			}
			this.schedule();
		});
	}

	forgetJob(jobId: string): void {
		this.lastStatus.delete(jobId);
	}

	private repeatsLastStatus(notice: TerminalNotice): boolean {
		const body = notice.body;
		if (body.kind !== "program_status") return false;
		let statuses = this.lastStatus.get(notice.identity.jobId);
		if (statuses === undefined) {
			statuses = new Map();
			this.lastStatus.set(notice.identity.jobId, statuses);
		}
		const last = statuses.get(body.statusId);
		statuses.set(body.statusId, body);
		return last !== undefined && sameProgramStatus(last, body);
	}

	agentStarted(): void {
		this.abandonDecision();
		this.phase = { kind: "running", response: undefined };
		if (this.pending.size) this.schedule();
	}

	recordResponse(text: string): void {
		if (this.phase.kind === "running") this.phase = { kind: "running", response: text };
	}

	agentStopped(settle: "final" | "awaiting"): void {
		if (this.phase.kind !== "running") return;
		const response = settle === "final" ? this.phase.response : undefined;
		this.phase = { kind: "stopped", stop: response === undefined ? { kind: "settled" } : { kind: "open", response } };
		this.flush();
	}

	forgetResponse(): void {
		this.abandonDecision();
		if (this.phase.kind === "running") this.phase = { kind: "running", response: undefined };
		else {
			this.phase = { kind: "stopped", stop: { kind: "settled" } };
			if (this.pending.size) this.schedule();
		}
	}

	private abandonDecision(): void {
		this.generation++;
		this.deciding?.abort();
		this.deciding = undefined;
	}

	private schedule(): void {
		if (this.stopped || this.timer !== undefined) return;
		const set = this.opts.setTimeoutFn ?? ((cb: () => void, ms: number) => setTimeout(cb, ms));
		this.timer = set(() => {
			this.timer = undefined;
			this.flush();
		}, this.debounceMs);
	}

	private dropWhere(predicate: (entry: Pending) => boolean): void {
		for (const [key, entry] of this.pending) {
			if (!predicate(entry)) continue;
			this.pending.delete(key);
			for (const settle of entry.settle) settle("dropped");
		}
	}

	flush(): void {
		if (this.stopped || this.inFlight) return;
		const gate = this.opts.gate?.();
		const config = gate?.config() ?? DEFAULT_STOP_CONFIG;
		this.dropWhere((entry) => !entry.current() || (config.mode === "off" && isLifecycleNotice(entry.notice.body.kind)));
		if (this.pending.size === 0) return;
		if (this.phase.kind === "running") {
			this.send(config.noticeTemplate);
			return;
		}
		const stop = this.phase.stop;
		switch (stop.kind) {
			case "deciding":
				return;
			case "open":
				if (gate && config.mode !== "off") {
					this.decide(gate, config, stop.response);
					return;
				}
				this.phase = { kind: "stopped", stop: { kind: "settled" } };
				break;
			case "done":
			case "settled":
				break;
		}
		const finished = stop.kind === "done" || this.opts.finished?.() === true;
		if (finished && ![...this.pending.values()].some((entry) => isTerminalProblem(entry.notice.body))) {
			const withheld = [...this.pending.values()];
			this.pending = new Map();
			for (const entry of withheld) for (const settle of entry.settle) settle("withheld");
			return;
		}
		this.send(config.noticeTemplate);
	}

	private decide(gate: NoticeGate, config: StopConfig, response: string): void {
		const generation = this.generation;
		const controller = new AbortController();
		this.deciding = controller;
		this.phase = { kind: "stopped", stop: { kind: "deciding" } };
		const notices = buildNoticeMessage([...this.pending.values()].map((entry) => entry.notice)).content;
		void (async () => {
			let verdict: StopVerdict;
			try {
				verdict = await gate.detect(config, { lastResponse: response, notices }, controller.signal);
			} catch (error) {
				verdict = {
					kind: "undecided",
					cause: "failed",
					reason: { kind: "external_error", detail: error instanceof Error ? error.message : String(error) },
				};
			}
			if (this.stopped || generation !== this.generation) return;
			this.deciding = undefined;
			try {
				gate.verdict(verdict);
			} catch {
				/* a failed log sink must not hold notices */
			}
			if (verdict.kind === "done") {
				try {
					await gate.collect();
				} catch {
					/* a terminal that could not be reclaimed keeps its notices */
				}
				if (this.stopped) return;
				this.dropWhere((entry) => !gate.tracked(entry.notice.identity.jobId) && !isTerminalProblem(entry.notice.body));
			}
			if (generation !== this.generation) return;
			this.phase = { kind: "stopped", stop: verdict.kind === "done" ? { kind: "done" } : { kind: "settled" } };
			this.flush();
		})();
	}

	private send(template: string): void {
		// omp stamps a message with the millisecond it was sent and draws only the first of one type per
		// millisecond, so a batch due in the millisecond the previous one was delivered waits a debounce.
		if (this.now() === this.deliveredAt) {
			this.schedule();
			return;
		}
		const batch = [...this.pending.values()];
		this.pending = new Map();
		this.inFlight = batch;
		const done = () => {
			if (this.inFlight !== batch) return;
			this.inFlight = undefined;
			this.deliveredAt = this.now();
			for (const entry of batch) for (const settle of entry.settle) settle("delivered");
			if (this.pending.size) this.schedule();
		};
		const failed = (error: unknown) => {
			if (this.inFlight !== batch) return;
			this.inFlight = undefined;
			const restored = new Map<string, Pending>();
			for (const entry of batch) {
				const newer = this.pending.get(entry.key);
				if (newer) {
					newer.settle.unshift(...entry.settle);
					restored.set(entry.key, newer);
					this.pending.delete(entry.key);
				} else restored.set(entry.key, entry);
			}
			for (const [key, entry] of this.pending) restored.set(key, entry);
			this.pending = restored;
			try {
				this.opts.onSendError?.(error);
			} catch {
				/* a failed UI sink must not drop notices */
			}
		};
		let result: void | Promise<void>;
		try {
			result = this.opts.send(
				buildNoticeMessage(
					batch.map((entry) => entry.notice),
					template,
				),
			);
		} catch (error) {
			failed(error);
			return;
		}
		Promise.resolve(result).then(done, failed);
	}

	stop(): void {
		this.stopped = true;
		this.abandonDecision();
		if (this.timer !== undefined) {
			const clear = this.opts.clearTimeoutFn ?? ((handle: unknown) => clearTimeout(handle as NodeJS.Timeout));
			clear(this.timer);
			this.timer = undefined;
		}
		const entries = [...(this.inFlight ?? []), ...this.pending.values()];
		this.inFlight = undefined;
		this.pending = new Map();
		this.lastStatus.clear();
		for (const entry of entries) for (const settle of entry.settle) settle("dropped");
	}

	reset(): void {
		this.stop();
		this.stopped = false;
		this.phase = { kind: "stopped", stop: { kind: "settled" } };
	}

	get pendingCount(): number {
		return this.pending.size + (this.inFlight?.length ?? 0);
	}
}
