import { statSync } from "node:fs";
import { readFile, rm } from "node:fs/promises";
import { constants as osConstants } from "node:os";
import { resolve } from "node:path";
import { type Static, Type } from "@oh-my-pi/omptype/typebox";
import type {
	AgentToolResult,
	AgentToolUpdateCallback,
	ExtensionAPI,
	ExtensionContext,
	ImageAttachmentEntry,
	SessionStopEvent,
	SessionSwitchEvent,
	Settings,
	Skill,
	ToolDefinition,
	ToolTier,
} from "@oh-my-pi/pi-coding-agent";
import type { ResolveContext } from "@oh-my-pi/pi-coding-agent/internal-urls/types";

import { type AgentHost, RunAnchor, runOpen, watchRun } from "./agent-run.ts";
import {
	type BashSchema,
	bashParameters,
	DEFAULT_TERMINAL_YIELD_MS,
	MAX_PTY_COLS,
	MAX_PTY_ROWS,
	MAX_YIELD_TIME_MS,
	MIN_PTY_COLS,
	MIN_PTY_ROWS,
	MIN_YIELD_TIME_MS,
	parseBashCall,
	type TerminalRequest,
} from "./bash-tool.ts";
import { type CollectResult, NO_OUTPUT } from "./collect.ts";
import { createCompactNoticeSender, registerActualTerminalCompactHandoff } from "./compact-handoff-wiring.ts";
import { CompletionCoordinator, type OnExitPolicy, type OnExitStatus, sanitizeMeta } from "./completion.ts";
import { loadInitFile } from "./exec-init.ts";
import { formatElapsed, nowUtcIso } from "./format-time.ts";
import type { AsyncJobManagerApi, BoundSession } from "./host-internals.ts";
import { waitForExitOrDeadline } from "./long-wait.ts";
import { MonitorError, type MonitorStatus, type MonitorWatchStatus } from "./monitor-subscription.ts";
import { sleep } from "./notify.ts";
import { language, tr } from "./omomp-shared/i18n.ts";
import { readTodos } from "./omomp-shared/todo-read.ts";
import { nativeToolIncrement, omompTool, verbatim } from "./omomp-shared/tool-entry.ts";
import { type ActivatedExtension, type ActivateOptions, bashToolHooks, withHostPresentation } from "./omp-presentation.ts";
import { oneLine, sanitizeOutputText } from "./output-safety.ts";
import { type PluginSettingsReader, parseBackend, type SettingRead, type TerminalBackend } from "./plugin-settings.ts";
import type { SpawnedChild } from "./pty.ts";
import { type ScreenJudge, screenJudge } from "./screen-judge.ts";
import type { MonitorScriptResult } from "./script-result.ts";
import { ExecSession } from "./session.ts";
import { bindingContext, bindSession, type HostBindingState, jobsOf, recheckBinding } from "./session-binding.ts";
import { SessionStore } from "./session-store.ts";
import { chooseShell, IS_WINDOWS, resolveBinary, resolveWindowsShell, type TerminalShell } from "./shell.ts";
import { noShellHost, type ShellHost } from "./shell-host.ts";
import { outcomeReport, placeOf, type StepPlace, type StepsReport } from "./step-report.ts";
import { STEP_FOREGROUND_MS, StepRun, StepRuns } from "./step-run.ts";
import { parseSteps, type Step } from "./steps.ts";
import { DEFAULT_STOP_CONFIG, loadStopConfig, type StopConfig } from "./stop-config.ts";
import { detectStop } from "./stop-gate.ts";
import { renderStopConfigReason, renderStopReason } from "./stop-reasons.ts";
import type { SessionSeed, TerminalHost } from "./terminal-host.ts";
import { TerminalJob } from "./terminal-job.ts";
import { planLaunch } from "./terminal-launch.ts";
import { identityOf, TerminalEndings } from "./terminal-lifecycle.ts";
import {
	NoticeDispatcher,
	type NoticeGate,
	type NoticeMessage,
	type NoticeTimers,
	parseTerminalTitle,
	renderNoticeMessage,
} from "./terminal-notice.ts";
import { provideOpener, type TerminalOpener } from "./terminal-opener.ts";
import { type ProtocolSummary, protocolSummaryLines } from "./terminal-protocol-state.ts";
import { type RecordCause, type RecordPlace, recordPlace } from "./terminal-record.ts";
import { closedTerminal, refusedTerminal, type TerminalOperations, TerminalResourceError } from "./terminal-resource.ts";
import type { TerminalAppearance } from "./terminal-screen.ts";
import type { PanelStart } from "./tern-link.ts";
import { type OpenedPanel, openTernPanel, ternPanels } from "./tern-panel.ts";
import {
	bashDocumentation,
	killSessionDocumentation,
	listSessionsDocumentation,
	monitorDocumentation,
	setOnExitDocumentation,
	terminalStepsDocumentation,
} from "./tool-docs.ts";
import {
	deliveredReturn,
	finalizeKillResult,
	finalizeProcessResult,
	type KillResultDetails,
	type ProcessOperation,
	type ProcessResultDetails,
	type ProcessUpdateDetails,
	renderKillResultText,
	renderProcessResultText,
	returnedAbnormally,
	terminalViewDetails,
} from "./tool-result.ts";

const TERMINAL_WRITE_YIELD_MS = 250;
const MAX_STEPS_BYTES = 1024 * 1024;
const REMINDER_SCREEN_LINES = 8;
const TERMINAL_ID_DESCRIPTION = "The random `job_id` returned to you when you opened the terminal, for example by `bash` with `pty: true`.";
const CLOSING_LIMIT_MS = 5_000;
const SHUTDOWN_TERM_GRACE_MS = 1000;
const SHUTDOWN_KILL_GRACE_MS = 250;
const SHUTDOWN_LOG_CLOSE_GRACE_MS = 250;
const MAX_SESSIONS = 64;
const WARNING_SESSIONS = 60;
const OUTPUT_POLL_INTERVAL_MS = 250; // exec/input streaming updates
const INPUT_WAIT_QUIET_MS = 5_000;
const DEADLINE_KILL_GRACE_MS = 2000;
const SESSION_UI_KEY = "omp-actual-terminal.sessions";
/** How results name the session's own shell (omp's shell process, bash 5.3 syntax). */
const SESSION_SHELL_LABEL = "pi-shell (session)";

function clamp(n: number, lo: number, hi: number): number {
	return Math.min(hi, Math.max(lo, n));
}

function clampYield(ms: number | undefined, defaultMs: number): number {
	const v = typeof ms === "number" && !Number.isNaN(ms) ? ms : defaultMs;
	return clamp(Math.floor(v), MIN_YIELD_TIME_MS, MAX_YIELD_TIME_MS);
}

function normalizeSignal(raw: string | undefined): NodeJS.Signals {
	if (!raw) return "SIGTERM";
	let name = raw.trim().toUpperCase();
	if (!name.startsWith("SIG")) name = `SIG${name}`;
	if (!(name in osConstants.signals)) {
		throw new Error(`unknown signal "${raw}" (use SIGTERM, SIGINT, SIGKILL, …)`);
	}
	return name as NodeJS.Signals;
}

const textEncoder = new TextEncoder();

type ResponseShape = ProcessResultDetails;

function encode(str: string): Uint8Array {
	return textEncoder.encode(str);
}

interface ExtensionCtx {
	readonly store: SessionStore;
	readonly coordinator: CompletionCoordinator;
	readonly notices: NoticeDispatcher;
	readonly endings: TerminalEndings;
	readonly steps: StepRuns;
	readonly anchor: RunAnchor | undefined;
	readonly runOpen: () => boolean;
	ui: ExtensionContext["ui"] | undefined;
	readonly jobs: Map<string, TerminalJob>;
	shuttingDown: boolean;
	readonly appearance: () => TerminalAppearance;
	readonly terminalHost: TerminalHost;
	readonly shellHost: ShellHost;
	readonly invalidateGithubCache: ((command: string) => void) | undefined;
	readonly pluginSettings: PluginSettingsReader | undefined;
}

const terminalStepsParameters = Type.Object(
	{
		job_id: Type.String({ description: TERMINAL_ID_DESCRIPTION }),
		steps: verbatim(
			Type.Optional(
				Type.String({
					description:
						"Operations, one per line, run in order: `line TEXT` types TEXT and presses Enter; `text TEXT` types without Enter; `key Up Ctrl+c`; `paste <<END` … `END`; `hex 1b 5b 41`; `idle 2s` waits until the terminal is quiet that long; `exit` waits for the end. To wait for particular output, use `monitor`. While earlier operations are in the background, only `key Ctrl+c` is accepted. Text is literal, without escapes. Mutually exclusive with file.",
				}),
			),
		),
		file: Type.Optional(
			Type.String({
				description: "File holding the operations: a path, or a URL such as `local://steps.txt`. Mutually exclusive with steps.",
			}),
		),
	},
	{ additionalProperties: false },
);
export type TerminalStepsParams = Static<typeof terminalStepsParameters>;

const setOnExitParameters = Type.Object({
	job_id: Type.String({ description: TERMINAL_ID_DESCRIPTION }),
	on_exit: Type.Enum(["none", "wake"], {
		description:
			'"none": disarm as soon as auto-resume is unwanted. "wake": arm auto-resume while the terminal is open, only when the human explicitly asked.',
	}),
});
export type SetOnExitParams = Static<typeof setOnExitParameters>;

const monitorParameters = Type.Object({
	job_id: Type.String({ description: TERMINAL_ID_DESCRIPTION }),
	action: Type.Optional(
		Type.Enum(["start", "cancel"], { description: "start (default) establishes or replaces; cancel removes silently." }),
	),
	condition: Type.Optional(
		Type.String({ description: "JavaScript regex source without / delimiters. Omit both condition and judge to await completion only." }),
	),
	judge: Type.Optional(
		Type.String({
			description:
				'Intent the judge checks each new screen against, e.g. "the server is ready to accept requests"; each screen judged met wakes you. Excludes condition.',
		}),
	),
	judge_interval_ms: Type.Optional(
		Type.Number({
			description: "With judge: time between judgments; default 60000, integer 1–2147483647. An unchanged screen is not judged again.",
		}),
	),
	max_returns: Type.Optional(
		Type.Number({
			description:
				"Positive safe integer; default 10 returns (matched batches or met screens). End does not count; the last return ends the monitor, not the process.",
		}),
	),
	remind_after_ms: Type.Optional(
		Type.Number({
			description:
				"Silence before one reminder quoting the current screen; default 1200000 (20 minutes), integer 1–2147483647. A return restarts it; the reminder neither counts toward max_returns nor ends the monitor.",
		}),
	),
});
export type MonitorParams = Static<typeof monitorParameters>;

const killSessionParameters = Type.Object({
	job_id: Type.String({ description: TERMINAL_ID_DESCRIPTION }),
	signal: Type.Optional(
		Type.String({
			description: 'Initial signal (default "SIGTERM"). Examples: SIGINT, SIGHUP, SIGKILL.',
		}),
	),
});
export type KillSessionParams = Static<typeof killSessionParameters>;

const listSessionsParameters = Type.Object({});
export type ListSessionsParams = Static<typeof listSessionsParameters>;

export interface SetOnExitDetails {
	readonly job_id: string;
	readonly on_exit: OnExitPolicy;
	readonly status: OnExitStatus;
	readonly wake_armed: boolean;
	readonly command: string;
	readonly log_path: string | undefined;
	readonly tool_time_utc: string;
}

export interface ListedSession {
	readonly job_id: string;
	readonly title: string;
	readonly command: string;
	readonly cwd: string;
	readonly shell: string;
	readonly pid: number | undefined;
	readonly started_at_ms: number;
	readonly elapsed_ms: number;
	readonly wake_armed: boolean;
	readonly monitor: MonitorStatus | undefined;
	readonly failure_message: string | undefined;
	readonly output_bytes_total: number;
	readonly log_path: string | undefined;
	readonly terminal_url: string | undefined;
	readonly protocol: ProtocolSummary;
}

export interface ListSessionsDetails {
	readonly sessions: readonly ListedSession[];
	readonly tool_time_utc: string;
}

export type KillSessionDetails = KillResultDetails;

function watchLabel(watch: MonitorWatchStatus): string {
	switch (watch.kind) {
		case "end":
			return "completion";
		case "regex":
			return `condition=${JSON.stringify(watch.condition)}`;
		case "judge":
			return `judge=${JSON.stringify(watch.intent)} every=${formatElapsed(watch.interval_ms)}`;
	}
}

export class InvalidStepsError extends Error {
	readonly code = "invalid_steps";

	constructor(reasons: readonly string[]) {
		super(["invalid_steps: nothing was sent.", ...reasons].join("\n"));
		this.name = "InvalidStepsError";
	}
}

async function readSteps(
	{ steps, file }: TerminalStepsParams,
	host: TerminalHost,
	context: ResolveContext & { readonly cwd: string },
): Promise<readonly Step[]> {
	if ((steps === undefined) === (file === undefined)) {
		throw new InvalidStepsError([`pass exactly one of \`steps\` and \`file\`; ${steps === undefined ? "neither" : "both"} given.`]);
	}
	const url = file === undefined ? undefined : host.urlPath(file);
	const source =
		steps ??
		(url === undefined ? await readFile(resolve(context.cwd, file!), "utf8") : await host.urlText(url, context, MAX_STEPS_BYTES + 1));
	if (Buffer.byteLength(source) > MAX_STEPS_BYTES) throw new InvalidStepsError([`the operations exceed ${MAX_STEPS_BYTES} bytes.`]);
	const parsed = parseSteps(source);
	if (parsed.kind === "invalid") throw new InvalidStepsError(parsed.problems.map(({ line, reason }) => `line ${line}: ${reason}`));
	return parsed.steps;
}

function workdirProblem(dir: string): string | undefined {
	try {
		return statSync(dir).isDirectory() ? undefined : `Working directory is not a directory: ${dir}`;
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return `Working directory does not exist: ${dir}`;
		throw error;
	}
}

type SessionBash = NonNullable<ReturnType<BoundSession["getToolByName"]>>;

function commandTier({ approval }: SessionBash, command: string): ToolTier {
	const decision = typeof approval === "function" ? approval({ command }) : approval;
	if (decision === undefined) return "exec";
	return typeof decision === "string" ? decision : decision.tier;
}

/** The calling session as a terminal launch reads it, captured when its `bash` call starts. */
interface CallingSession {
	readonly cwd: string;
	readonly sessionId: string | undefined;
	readonly sessionFile: string | undefined;
	readonly settings: Settings;
	readonly localProtocolOptions: ExtensionContext["localProtocolOptions"];
	readonly skills: readonly Skill[] | undefined;
	readonly attachments: readonly ImageAttachmentEntry[];
	readonly agentId: string;
	readonly records: () => RecordPlace;
	readonly bash: SessionBash;
	/** Where the session's terminals become omp jobs; undefined when the session is unbound or omp gives it no job manager. */
	readonly jobs: AsyncJobManagerApi | undefined;
	readonly mainAgent: boolean;
}

type OpeningAgent = Pick<CallingSession, "cwd" | "agentId" | "records" | "mainAgent">;

type PanelAttempt =
	| { readonly kind: "off" }
	| { readonly kind: "opened"; readonly panel: OpenedPanel }
	| { readonly kind: "failed"; readonly reason: string };

async function tryTernPanel(
	ctx: ExtensionCtx,
	caller: OpeningAgent,
	start: PanelStart,
	signal: AbortSignal | undefined,
): Promise<PanelAttempt> {
	if (!caller.mainAgent || !ctx.pluginSettings) return { kind: "off" };
	let backend: SettingRead<TerminalBackend>;
	try {
		backend = parseBackend(await ctx.pluginSettings(caller.cwd));
	} catch (error) {
		return { kind: "failed", reason: `could not read plugin settings: ${error instanceof Error ? error.message : String(error)}` };
	}
	if (backend.kind === "invalid") return { kind: "failed", reason: `plugin setting ${backend.key} must be ghostty or tern` };
	if (backend.value === "ghostty") return { kind: "off" };
	const panels = ternPanels();
	if (panels === undefined) return { kind: "failed", reason: "omp is not running in a Tern pane" };
	try {
		return { kind: "opened", panel: await openTernPanel(panels, start, signal) };
	} catch (error) {
		signal?.throwIfAborted();
		return { kind: "failed", reason: error instanceof Error ? error.message : String(error) };
	}
}

/** A located working directory: a host directory, or a URL directory only the session's shell can enter. */
type TerminalCwd = { readonly kind: "host"; readonly path: string } | { readonly kind: "url"; readonly url: string };

async function expireSession(ctx: ExtensionCtx, session: ExecSession, seconds: number): Promise<void> {
	if (session.hasExited) return;
	ctx.endings.noteDeadline(session.id, seconds);
	session.recordDeadline(seconds);
	session.kill("SIGTERM");
	await waitForExitOrDeadline({ exited: session.exited, durationMs: DEADLINE_KILL_GRACE_MS });
	if (!session.hasExited && !IS_WINDOWS) session.kill("SIGKILL");
}

function limitRefusal(ctx: ExtensionCtx): string | undefined {
	if (ctx.store.size < MAX_SESSIONS) return undefined;
	return `terminal limit reached: this agent has ${MAX_SESSIONS} open terminals, the most it can have. Close one with kill_session first; list_sessions lists them.`;
}

function refuseAfterRunEnd(ctx: ExtensionCtx): void {
	if (ctx.shuttingDown || !ctx.runOpen()) {
		throw new Error("omp-actual-terminal: this agent's run has ended; no terminal opened.");
	}
}

async function runTerminal(
	ctx: ExtensionCtx,
	request: TerminalRequest,
	caller: CallingSession,
	signal: AbortSignal | undefined,
	onUpdate: AgentToolUpdateCallback<ProcessUpdateDetails> | undefined,
	toolCallId: string,
): Promise<ResponseShape> {
	refuseAfterRunEnd(ctx);
	const host = ctx.terminalHost;
	const urlCwd = request.cwd === undefined ? undefined : host.urlPath(request.cwd);
	const cwd: TerminalCwd =
		urlCwd !== undefined
			? { kind: "url", url: urlCwd }
			: { kind: "host", path: request.cwd === undefined ? caller.cwd : resolve(caller.cwd, request.cwd) };
	// A URL directory has no host path: the process starts in the session cwd and enters it.
	const hostCwd = cwd.kind === "host" ? cwd.path : caller.cwd;
	const shownCwd = cwd.kind === "host" ? cwd.path : cwd.url;
	const yieldTimeMs = request.detached ? 0 : clampYield(request.yieldTimeMs, DEFAULT_TERMINAL_YIELD_MS);
	const setupFailure = (shell: string, failure: string, backend?: string): ResponseShape =>
		finalizeProcessResult({
			operation: "bash",
			wallTimeSec: 0,
			collected: NO_OUTPUT,
			terminalId: undefined,
			running: false,
			exitCode: -1,
			signal: null,
			failure,
			logPath: undefined,
			cwd: shownCwd,
			shell,
			command: request.command,
			yieldTimeMs,
			extra: { backend },
		});

	const chosen = chooseShell(request.shell, ctx.shellHost.isCmdShell);
	if (chosen.kind === "refused") {
		ctx.ui?.notify(
			tr(
				"omp-actual-terminal: not launching cmd (from the shell argument); omit shell to run in the session's shell, or pass a bash executable path.",
				"omp-actual-terminal：不启动 cmd（来自 shell 参数）；省略 shell 以使用会话的 shell，或传入 bash 可执行文件路径。",
			),
			"warning",
		);
		return setupFailure(
			chosen.shell,
			`shell "${chosen.shell}" is not supported: omp-actual-terminal never launches cmd. Omit shell to run in the session's shell, or pass a bash executable path.`,
		);
	}
	const shell: TerminalShell =
		chosen.kind === "session"
			? chosen
			: {
					kind: "explicit",
					shell: /[\\/]/.test(chosen.shell)
						? resolve(hostCwd, chosen.shell)
						: IS_WINDOWS
							? resolveWindowsShell(chosen.shell)
							: resolveBinary(chosen.shell),
				};
	const shellLabel = shell.kind === "session" ? SESSION_SHELL_LABEL : shell.shell;
	const jobs = caller.jobs;
	if (jobs === undefined) {
		return setupFailure(
			shellLabel,
			"every terminal is an omp job, and this session has no omp job manager (omp's agent registry does not resolve it, or omp gave it none); no terminal opened.",
		);
	}
	const full = limitRefusal(ctx);
	if (full !== undefined) return setupFailure(shellLabel, full);

	const tier = commandTier(caller.bash, request.command);
	const resolveContext: ResolveContext = {
		cwd: caller.cwd,
		settings: caller.settings,
		signal,
		sessionId: caller.sessionId,
		sessionFile: caller.sessionFile,
		localProtocolOptions: caller.localProtocolOptions,
		skills: caller.skills,
	};
	switch (cwd.kind) {
		case "host": {
			const problem = workdirProblem(cwd.path);
			if (problem) return setupFailure(shellLabel, problem);
			break;
		}
		case "url": {
			if (shell.kind === "explicit") {
				return setupFailure(
					shellLabel,
					`Working directory ${cwd.url} is a URL directory, which only the session's shell can enter. Omit shell, or pass a host directory.`,
				);
			}
			const directory = await host.urlDirectory(cwd.url, resolveContext, tier);
			switch (directory.kind) {
				case "directory":
					break;
				case "missing":
					return setupFailure(shellLabel, `Working directory does not exist: ${cwd.url}`);
				case "not_directory":
					return setupFailure(shellLabel, `Working directory is not a directory: ${cwd.url}`);
				case "unavailable":
					return setupFailure(shellLabel, `Working directory ${cwd.url} is unavailable: ${directory.reason}`);
			}
			break;
		}
	}

	const initFile = await loadInitFile(ctx.pluginSettings, caller.cwd);
	let seed: SessionSeed;
	try {
		seed = await host.seed({ sessionId: caller.sessionId, cwd: hostCwd, settings: caller.settings, signal });
	} catch (error) {
		return setupFailure(shellLabel, `could not read the session shell's state: ${error instanceof Error ? error.message : String(error)}`);
	}
	const env = host.terminalEnv({
		...seed.env,
		PI_SESSION_ID: caller.sessionId ?? "",
		PI_SESSION_FILE: caller.sessionFile ?? "",
		PI_TOOL_CALL_ID: toolCallId,
	});
	const launch = await planLaunch({
		host,
		shell,
		command: request.command,
		initFile,
		mounts: shell.kind === "session" ? await host.mounts(resolveContext, tier, caller.attachments) : "",
		seedScript: shell.kind === "session" ? seed.script : "",
		urlCwd: cwd.kind === "url" ? cwd.url : undefined,
	});
	if (launch.kind === "unusable") return setupFailure(shellLabel, launch.reason);
	const dropScratch = async (): Promise<void> => {
		if (launch.scratch !== undefined) await rm(launch.scratch, { recursive: true, force: true });
	};
	ctx.invalidateGithubCache?.(request.command);

	let opened: OpenedTerminal;
	try {
		opened = await launchTerminal(
			ctx,
			jobs,
			caller,
			request,
			{ command: launch.argv, shell: shellLabel, cwd: hostCwd, shownCwd, env },
			signal,
		);
	} catch (error) {
		await dropScratch();
		throw error;
	}
	if (opened.kind === "refused") {
		await dropScratch();
		return setupFailure(shellLabel, opened.reason, opened.backend);
	}
	const { session } = opened;
	session.onExit(() => void dropScratch());
	if (request.deadline.kind === "after") {
		const seconds = request.deadline.seconds;
		const timer = setTimeout(() => void expireSession(ctx, session, seconds), seconds * 1000);
		timer.unref?.();
		session.onExit(() => clearTimeout(timer));
	}
	return observeOpened(ctx, opened, {
		yieldTimeMs,
		notify: request.notify,
		onExit: request.onExit,
		shownCwd,
		backend: opened.backend,
		signal,
		onUpdate,
	});
}

function panelBackend(attempt: PanelAttempt): string | undefined {
	switch (attempt.kind) {
		case "off":
			return undefined;
		case "opened":
			return `tern panel ${attempt.panel.block}`;
		case "failed":
			return `ghostty (no Tern panel: ${attempt.reason})`;
	}
}

interface OpeningCall {
	readonly yieldTimeMs: number;
	readonly notify: string | undefined;
	readonly onExit: OnExitPolicy | undefined;
	readonly shownCwd: string;
	readonly backend: string | undefined;
	readonly signal: AbortSignal | undefined;
	readonly onUpdate: AgentToolUpdateCallback<ProcessUpdateDetails> | undefined;
}

async function observeOpened(ctx: ExtensionCtx, { session, job }: RunningTerminal, call: OpeningCall): Promise<ResponseShape> {
	const { yieldTimeMs, notify, onExit, shownCwd, backend, signal, onUpdate } = call;
	const wantsWake = onExit === "wake";
	const detachCall = session.attach();
	try {
		const start = Date.now();
		const notifyMatched = new AbortController();
		const monitor = notify === undefined ? undefined : await startNotifyMonitor(ctx, session, notify, signal, notifyMatched);
		const deadlineMs = start + yieldTimeMs;
		const pollStream = startStreaming(session, "bash", onUpdate, deadlineMs, signal);
		let collected = await session.collect({
			deadlineMs,
			externalAbort: signal === undefined ? notifyMatched.signal : AbortSignal.any([signal, notifyMatched.signal]),
			beforeObserve: () => ctx.coordinator.detachMonitor(session.id),
		});
		pollStream.stop();
		if (ctx.shuttingDown && !session.hasExited) {
			await waitForExitOrDeadline({ exited: session.exited, durationMs: SHUTDOWN_TERM_GRACE_MS + SHUTDOWN_KILL_GRACE_MS });
			if (session.hasExited) collected = await session.collect({ deadlineMs: Date.now() });
		}
		const running = !session.hasExited;
		const ended = !running || ctx.shuttingDown;
		if (ended) {
			ctx.coordinator.cancelMonitor(session.id);
		} else {
			if (wantsWake) ctx.coordinator.register(session);
			ctx.endings.track(session);
		}
		return finalizeProcessResult({
			operation: "bash",
			wallTimeSec: (Date.now() - start) / 1000,
			collected,
			totalBytes: session.totalBytesSeen,
			terminalId: session.id,
			running,
			exitCode: running ? undefined : session.exitCode,
			signal: session.signal,
			failure: running && ended ? "ended with its agent's run; exit not confirmed" : ended ? session.failureMessage : null,
			logPath: session.logPath,
			cwd: shownCwd,
			shell: session.shell,
			command: session.displayCommand,
			yieldTimeMs,
			extra: {
				backend,
				on_exit: onExit,
				...(ended
					? wantsWake
						? { completion_delivery: "direct" as const, tool_time_utc: nowUtcIso() }
						: {}
					: { ...(wantsWake ? { completion_notification: "armed" as const } : {}), tool_time_utc: nowUtcIso() }),
				monitor,
			},
		});
	} finally {
		detachCall();
		if (session.hasExited) job.release();
		else job.background();
	}
}

interface SessionLaunch {
	readonly command: readonly string[];
	readonly shell: string;
	readonly cwd: string;
	readonly shownCwd: string;
	readonly env: NodeJS.ProcessEnv;
}

type SessionRequest = Pick<TerminalRequest, "command" | "label" | "cols" | "rows">;

interface RunningTerminal {
	readonly session: ExecSession;
	readonly job: TerminalJob;
}

type OpenedSession = ({ readonly kind: "open" } & RunningTerminal) | { readonly kind: "refused"; readonly reason: string };
type OpenedTerminal = OpenedSession & { readonly backend: string | undefined };

async function launchTerminal(
	ctx: ExtensionCtx,
	jobs: AsyncJobManagerApi,
	agent: OpeningAgent,
	request: SessionRequest,
	launch: SessionLaunch,
	signal: AbortSignal | undefined,
): Promise<OpenedTerminal> {
	refuseAfterRunEnd(ctx);
	const full = limitRefusal(ctx);
	if (full !== undefined) return { kind: "refused", reason: full, backend: undefined };
	const attempt = await tryTernPanel(
		ctx,
		agent,
		{ command: launch.command, cwd: launch.cwd, env: launch.env, title: request.label },
		signal,
	);
	const child = attempt.kind === "opened" ? attempt.panel.child : undefined;
	let opened: OpenedSession | undefined;
	try {
		opened = openTerminalSession(ctx, jobs, agent, request, launch, child);
	} finally {
		if (opened?.kind !== "open") child?.kill("SIGKILL");
	}
	return { ...opened, backend: panelBackend(attempt) };
}

function openTerminalSession(
	ctx: ExtensionCtx,
	jobs: AsyncJobManagerApi,
	agent: OpeningAgent,
	request: SessionRequest,
	launch: SessionLaunch,
	child: SpawnedChild | undefined,
): OpenedSession {
	refuseAfterRunEnd(ctx);
	const full = limitRefusal(ctx);
	if (full !== undefined) return { kind: "refused", reason: full };
	let spawned: ExecSession | undefined;
	let job: TerminalJob;
	try {
		ctx.anchor?.hold();
		job = TerminalJob.open(jobs, {
			label: request.label,
			command: request.command,
			cwd: launch.shownCwd,
			pids: () => (spawned !== undefined && !spawned.hasExited && spawned.pid !== undefined ? [spawned.pid] : []),
			cancelled: () => {
				if (spawned !== undefined) void terminateSession(ctx, spawned, "SIGTERM", "human");
			},
			screen: () => spawned?.liveSnapshot(),
			status: () => (spawned ? protocolSummaryLines(spawned.protocolSummary()) : []),
		});
	} catch (error) {
		if (ctx.store.size === 0) ctx.anchor?.release();
		return { kind: "refused", reason: error instanceof Error ? error.message : String(error) };
	}
	const session = ExecSession.spawn({
		command: launch.command,
		shell: launch.shell,
		cwd: launch.cwd,
		env: launch.env,
		cols: request.cols !== undefined ? clamp(Math.floor(request.cols), MIN_PTY_COLS, MAX_PTY_COLS) : undefined,
		rows: request.rows !== undefined ? clamp(Math.floor(request.rows), MIN_PTY_ROWS, MAX_PTY_ROWS) : undefined,
		displayCommand: request.command,
		title: request.label,
		agentId: agent.agentId,
		records: agent.records,
		child,
		appearance: ctx.appearance,
		inputWait: { quietMs: INPUT_WAIT_QUIET_MS, onAlert: (alert) => ctx.coordinator.alertNotice(alert) },
		onProtocolAlert: (alert) => ctx.coordinator.alertNotice(alert),
	});
	spawned = session;
	if (session.hasExited) {
		job.release();
		job.returned(session, session.failureMessage);
		if (ctx.store.size === 0) ctx.anchor?.release();
		return { kind: "refused", reason: session.failureMessage ?? "the terminal did not start" };
	}
	ctx.jobs.set(session.id, job);
	session.operatedBy(terminalOperations(ctx, session));
	session.onPanelClosed(() => {
		if (!session.hasExited) void terminateSession(ctx, session, "SIGHUP", "human");
	});
	session.onScreenChange(() => job.screenChanged());
	session.onExit(() => {
		ctx.jobs.delete(session.id);
		job.returned(session, session.failureMessage);
		ctx.notices.forgetTerminal(session.id);
	});
	ctx.store.insert(session);
	if (ctx.store.size >= WARNING_SESSIONS) {
		ctx.ui?.notify(
			tr(
				`omp-actual-terminal: ${ctx.store.size}/${MAX_SESSIONS} sessions open`,
				`omp-actual-terminal：已打开 ${ctx.store.size}/${MAX_SESSIONS} 个会话`,
			),
			"warning",
		);
	}
	return { kind: "open", session, job };
}

function openerFor(ctx: ExtensionCtx, jobs: AsyncJobManagerApi | undefined, agent: OpeningAgent): TerminalOpener {
	return {
		open: async (launch, openSignal) => {
			if (openSignal?.aborted) throw new Error("omp-actual-terminal: the call was cancelled; no terminal opened.");
			if (jobs === undefined) {
				throw new Error("omp-actual-terminal: this session has no omp job manager, and every terminal is an omp job; no terminal opened.");
			}
			const opened = await launchTerminal(
				ctx,
				jobs,
				agent,
				{
					command: launch.displayCommand,
					label: parseTerminalTitle(launch.title) ?? launch.displayCommand,
					cols: launch.cols,
					rows: launch.rows,
				},
				{
					command: launch.command,
					shell: launch.shell,
					cwd: launch.cwd,
					shownCwd: launch.cwd,
					env: launch.env,
				},
				openSignal,
			);
			if (opened.kind === "refused") throw new Error(`omp-actual-terminal: ${opened.reason}`);
			const { session, backend } = opened;
			return {
				id: session.id,
				observe: async ({ input, yieldTimeMs, signal, onUpdate }) => {
					if (input !== undefined && input !== "") session.write(encode(input));
					return processResult(
						await observeOpened(ctx, opened, {
							yieldTimeMs: clampYield(yieldTimeMs, DEFAULT_TERMINAL_YIELD_MS),
							notify: undefined,
							onExit: undefined,
							shownCwd: launch.cwd,
							backend,
							signal,
							onUpdate,
						}),
					);
				},
			};
		},
	};
}

function processResult(shape: ResponseShape): AgentToolResult<ResponseShape> {
	return {
		content: [{ type: "text", text: renderProcessResultText(shape) }],
		details: shape,
		...(returnedAbnormally(shape) ? { isError: true } : {}),
	};
}

/** `notify` on a terminal call: a monitor with its regex as `condition` and every other option at its default. */
async function startNotifyMonitor(
	ctx: ExtensionCtx,
	session: ExecSession,
	condition: string,
	signal: AbortSignal | undefined,
	matched: AbortController,
): Promise<string> {
	try {
		const status = await ctx.coordinator.startMonitor(session, { condition }, signal, { kind: "attached", matched: () => matched.abort() });
		return `started ${watchLabel(status.watch)}`;
	} catch (error) {
		if (!(error instanceof MonitorError)) throw error;
		return `not started (${error.code}): ${error.detail}`;
	}
}

interface InputResult {
	readonly start: number;
	readonly collected: CollectResult;
	readonly failure: string | null;
	readonly extra: Partial<ResponseShape>;
}

function inputResult(ctx: ExtensionCtx, session: ExecSession, toolCallId: string, result: InputResult): ResponseShape {
	const running = !session.hasExited;
	const armed = ctx.coordinator.isArmed(session.id);
	if (running) ctx.coordinator.releaseObservation(session.id, toolCallId);
	else ctx.coordinator.markPendingTerminal(session.id, toolCallId);
	return finalizeProcessResult({
		operation: "terminal_steps",
		wallTimeSec: (Date.now() - result.start) / 1000,
		collected: result.collected,
		totalBytes: session.totalBytesSeen,
		terminalId: session.id,
		running,
		exitCode: running ? undefined : session.exitCode,
		signal: session.signal,
		failure: running ? result.failure : session.failureMessage,
		logPath: session.logPath,
		cwd: session.cwd,
		shell: session.shell,
		command: session.displayCommand,
		extra: {
			...result.extra,
			...(running
				? { tool_time_utc: nowUtcIso(), ...(armed ? { on_exit: "wake" as const, completion_notification: "armed" as const } : {}) }
				: terminalWriteExtra(armed)),
		},
	});
}

function screenTail(text: string, limit: number): readonly string[] {
	return sanitizeOutputText(text)
		.split("\n")
		.map((line) => line.trimEnd())
		.filter((line) => line !== "")
		.slice(-limit);
}

async function reportStepsEnd(ctx: ExtensionCtx, session: ExecSession, report: StepsReport): Promise<void> {
	const final = session.hasExited ? await session.collect({ deadlineMs: Date.now() }) : undefined;
	const text = final?.kind === "final-screen" ? final.projection.screenLines.join("\n") : (session.liveSnapshot()?.text ?? "");
	ctx.coordinator.alertNotice({
		notice: { identity: identityOf(session), body: { kind: "steps_end", report, screenLines: screenTail(text, Number.POSITIVE_INFINITY) } },
		current: () => true,
	});
}

function reportStepsSilent(ctx: ExtensionCtx, session: ExecSession, at: StepPlace, silentMs: number, current: () => boolean): void {
	ctx.coordinator.alertNotice({
		notice: {
			identity: identityOf(session),
			body: {
				kind: "steps_silent",
				at,
				silentMs,
				lastOutputAgoMs: Date.now() - session.lastOutputAt,
				screenLines: screenTail(session.liveSnapshot()?.text ?? "", REMINDER_SCREEN_LINES),
			},
		},
		current,
	});
}

async function runSteps(
	ctx: ExtensionCtx,
	session: ExecSession,
	steps: readonly Step[],
	signal: AbortSignal | undefined,
	onUpdate: AgentToolUpdateCallback<ProcessUpdateDetails> | undefined,
	toolCallId: string,
): Promise<ResponseShape> {
	const start = Date.now();
	const run = await ctx.steps.start(session.id, steps, () => {
		signal?.throwIfAborted();
		ctx.coordinator.beginObservation(session.id, toolCallId);
		return new StepRun(session, steps, (bytes) => ctx.endings.noteInput(session.id, bytes));
	});
	const detachCall = session.attach();
	const deadlineMs = run.startedAt + STEP_FOREGROUND_MS;
	const pollStream = startStreaming(session, "terminal_steps", onUpdate, deadlineMs, signal);
	const waited = new AbortController();
	let background = false;
	try {
		await Promise.race([
			run.finished,
			sleep(STEP_FOREGROUND_MS, signal === undefined ? waited.signal : AbortSignal.any([signal, waited.signal])),
		]);
		if (signal?.aborted) await run.cancel();
		const collected = await session.collect({ deadlineMs: Date.now() });
		if (session.hasExited) await run.finished;
		const { outcome } = run;
		background = outcome === undefined && !run.allExecuted;
		const report: StepsReport =
			outcome !== undefined
				? outcomeReport(steps.length, outcome)
				: background
					? { state: "background", total: steps.length, at: placeOf(run.current) }
					: { state: "done", total: steps.length };
		return inputResult(ctx, session, toolCallId, {
			start,
			collected,
			failure: null,
			extra: { steps: report },
		});
	} catch (error) {
		ctx.coordinator.releaseObservation(session.id, toolCallId);
		throw error;
	} finally {
		waited.abort();
		pollStream.stop();
		detachCall();
		if (background) {
			ctx.steps.background(session.id, run, {
				finished: (outcome) => void reportStepsEnd(ctx, session, outcomeReport(steps.length, outcome)),
				silent: (at, silentMs, current) => reportStepsSilent(ctx, session, placeOf(at), silentMs, current),
			});
		} else ctx.steps.release(session.id, run);
	}
}

async function writeToSession(
	ctx: ExtensionCtx,
	session: ExecSession,
	bytes: Uint8Array,
	signal: AbortSignal | undefined,
	toolCallId: string,
): Promise<ResponseShape> {
	const start = Date.now();
	ctx.coordinator.beginObservation(session.id, toolCallId);
	const detachCall = session.attach();
	try {
		const delivered = session.write(bytes);
		if (delivered) {
			ctx.endings.noteInput(session.id, bytes);
			await sleep(100, signal);
		} else {
			await waitForExitOrDeadline({ exited: session.exited, externalAbort: signal, durationMs: CLOSING_LIMIT_MS });
		}
		const collected = await session.collect({ deadlineMs: start + TERMINAL_WRITE_YIELD_MS, externalAbort: signal });
		return inputResult(ctx, session, toolCallId, {
			start,
			collected,
			failure: delivered ? null : "PTY write failed: the terminal no longer accepts input; bytes were not delivered",
			extra: { yield_time_ms: TERMINAL_WRITE_YIELD_MS },
		});
	} catch (err) {
		ctx.coordinator.releaseObservation(session.id, toolCallId);
		throw err;
	} finally {
		detachCall();
	}
}

function terminalWriteExtra(wakeWasArmed: boolean): Partial<ResponseShape> {
	return {
		completion_delivery: "direct",
		tool_time_utc: nowUtcIso(),
		...(wakeWasArmed ? { on_exit: "wake" as const, on_exit_wake: "consumed" as const } : {}),
	};
}

interface TerminateOutcome {
	escalated: boolean;
	collected: CollectResult;
	killed: boolean;
}

async function terminateSession(
	ctx: ExtensionCtx,
	session: ExecSession,
	initial: NodeJS.Signals,
	origin: "model" | "human",
): Promise<TerminateOutcome> {
	const { id } = session;
	if (origin === "model") {
		ctx.coordinator.cancelMonitor(id);
		void ctx.steps.drop(id);
	}
	const job = ctx.jobs.get(id);
	job?.cancel();
	// Explicit kill: suppress the wake BEFORE signaling so the induced exit can
	// never race a wake enqueue, and mark the coming return as a normal ending.
	ctx.coordinator.suppress(id);
	ctx.endings.noteKill(id);
	session.noteEnd({ kind: "killed" });
	if (origin === "human") ctx.coordinator.monitorEndReason(id, "human_terminated");
	session.kill(initial);
	const escalated = await escalateUntilExit(session);
	const collected = await session.collect({ deadlineMs: Date.now() + 100 });
	const killed = session.hasExited;
	if (killed) {
		ctx.coordinator.confirmKill(id);
	} else {
		ctx.coordinator.restoreAfterFailedKill(id);
		ctx.coordinator.monitorEndReason(id, "natural");
		ctx.endings.killFailed(id);
		job?.killFailed();
	}
	return { escalated, collected, killed };
}

/** After a terminal was signalled: wait for its exit, SIGKILL it if it does not exit, and report whether it took SIGKILL. */
async function escalateUntilExit(session: ExecSession): Promise<boolean> {
	await waitForExitOrDeadline({ exited: session.exited, durationMs: 2000 });
	if (session.hasExited || IS_WINDOWS) return false;
	session.kill("SIGKILL");
	await waitForExitOrDeadline({ exited: session.exited, durationMs: 500 });
	return true;
}

function sessionWord(count: number): string {
	return count === 1 ? tr("session", "会话") : tr("sessions", "会话");
}

function updateRunningSessionsUi(ctx: ExtensionCtx, opts: { notifyTree?: boolean } = {}): void {
	const ui = ctx.ui;
	if (!ui) return;
	const open = ctx.store.size;
	const status = open
		? tr(`omp-actual-terminal: ${open} ${sessionWord(open)} running`, `omp-actual-terminal：${open} 个会话正在运行`)
		: undefined;
	ui.setStatus(SESSION_UI_KEY, status);

	if (opts.notifyTree && open > 0) {
		ui.notify(
			tr(
				`omp-actual-terminal: ${open} ${sessionWord(open)} still running after /tree.`,
				`omp-actual-terminal：/tree 后仍有 ${open} 个会话在运行。`,
			),
			"warning",
		);
	}
}

function buildStreamUpdate(session: ExecSession, operation: ProcessOperation): AgentToolResult<ProcessUpdateDetails> {
	const snapshot = session.liveSnapshot();
	const text = snapshot ? sanitizeOutputText(snapshot.text) : "";
	return {
		content: [{ type: "text", text }],
		details: {
			operation,
			job_id: session.id,
			pid: session.pid,
			running: !session.hasExited,
			total_bytes: session.totalBytesSeen,
			command: session.displayCommand,
			cwd: session.cwd,
			shell: session.shell,
			log_path: session.logPath,
			output: text,
			...(snapshot ? { terminal: terminalViewDetails(snapshot.view, true) } : {}),
		},
	};
}

function startStreaming(
	session: ExecSession,
	operation: ProcessOperation,
	onUpdate: AgentToolUpdateCallback<ProcessUpdateDetails> | undefined,
	deadlineMs: number,
	externalAbort: AbortSignal | undefined,
): { stop: () => void } {
	if (!onUpdate) return { stop: () => {} };
	let stopped = false;
	let timer: NodeJS.Timeout | undefined;
	let sent: { readonly revision: number | undefined; readonly running: boolean; readonly bytes: number } | undefined;
	const tick = () => {
		if (stopped) return;
		const revision = session.screenRevision();
		const running = !session.hasExited;
		const bytes = session.totalBytesSeen;
		if (sent === undefined || sent.revision !== revision || sent.running !== running || sent.bytes !== bytes) {
			sent = { revision, running, bytes };
			try {
				onUpdate(buildStreamUpdate(session, operation));
			} catch {}
		}
		if (stopped) return;
		if (Date.now() >= deadlineMs) return;
		if (externalAbort?.aborted) return;
		timer = setTimeout(tick, OUTPUT_POLL_INTERVAL_MS);
	};
	timer = setTimeout(tick, OUTPUT_POLL_INTERVAL_MS);
	return {
		stop: () => {
			stopped = true;
			if (timer) clearTimeout(timer);
		},
	};
}

function finalResponseText(event: SessionStopEvent): string | undefined {
	const message = event.last_assistant_message;
	if (message === undefined || !("content" in message)) return undefined;
	let text = "";
	if (typeof message.content === "string") text = message.content;
	else for (const block of message.content) if (block.type === "text") text += block.text;
	return text.trim() ? text : undefined;
}

interface RuntimeOptions {
	readonly send: (message: NoticeMessage) => void;
	readonly gate: NoticeGate | undefined;
	readonly judge: ScreenJudge | undefined;
	readonly timers: NoticeTimers | undefined;
	readonly anchor: (ended: () => void) => RunAnchor | undefined;
	readonly onRunEnd: (ctx: ExtensionCtx) => void;
	readonly runOpen: () => boolean;
	readonly appearance: () => TerminalAppearance;
	readonly terminalHost: TerminalHost;
	readonly shellHost: ShellHost;
	readonly invalidateGithubCache: ((command: string) => void) | undefined;
	readonly pluginSettings: PluginSettingsReader | undefined;
}

function createRuntime(opts: RuntimeOptions): ExtensionCtx {
	const notices = new NoticeDispatcher({
		...opts.timers,
		send: opts.send,
		gate: () => opts.gate,
		onSendError: (err) => {
			ctx.ui?.notify(
				tr(
					`omp-actual-terminal: failed to deliver a terminal notice: ${err instanceof Error ? err.message : String(err)}`,
					`omp-actual-terminal：终端通知投递失败：${err instanceof Error ? err.message : String(err)}`,
				),
				"warning",
			);
		},
	});
	const store = new SessionStore();
	const ctx: ExtensionCtx = {
		store,
		coordinator: new CompletionCoordinator({ ...opts.timers, notices, judge: () => opts.judge }),
		notices,
		endings: new TerminalEndings(notices),
		steps: new StepRuns(),
		anchor: opts.anchor(() => opts.onRunEnd(ctx)),
		runOpen: opts.runOpen,
		ui: undefined,
		jobs: new Map(),
		shuttingDown: false,
		appearance: opts.appearance,
		terminalHost: opts.terminalHost,
		shellHost: opts.shellHost,
		invalidateGithubCache: opts.invalidateGithubCache,
		pluginSettings: opts.pluginSettings,
	};
	store.subscribe(() => {
		if (store.size === 0) ctx.anchor?.release();
		if (!ctx.shuttingDown) updateRunningSessionsUi(ctx);
	});
	return ctx;
}

type RuntimeEnd = Extract<RecordCause, { kind: "conversation_ended" | "run_ended" }>;

async function endRuntime(ctx: ExtensionCtx, cause: RuntimeEnd, report: "announce" | "quiet"): Promise<void> {
	ctx.shuttingDown = true;
	// Stop wake timers and listeners and pending notices
	// first: these kills create no notices, and no stale prompt may ever be
	// injected into a new or closed session.
	ctx.steps.shutdown();
	ctx.endings.stop();
	ctx.coordinator.shutdown();
	ctx.notices.stop();
	const closing = ctx.store.closing();
	const drained = ctx.store.values();
	for (const s of drained) {
		s.noteEnd(cause);
		ctx.jobs.get(s.id)?.cancel();
		s.kill("SIGTERM");
		if (!IS_WINDOWS) s.kill("SIGHUP");
	}
	await Promise.all(drained.map((s) => waitForExitOrDeadline({ exited: s.exited, durationMs: SHUTDOWN_TERM_GRACE_MS })));
	if (!IS_WINDOWS) {
		const survivors = drained.filter((s) => !s.hasExited);
		for (const s of survivors) s.kill("SIGKILL");
		await Promise.all(survivors.map((s) => waitForExitOrDeadline({ exited: s.exited, durationMs: SHUTDOWN_KILL_GRACE_MS })));
	}
	const logsClosed = new AbortController();
	const ending = [...closing, ...drained];
	await Promise.race([
		Promise.all(ending.filter((s) => s.hasExited).map((s) => s.outputClosed.closed())),
		sleep(SHUTDOWN_LOG_CLOSE_GRACE_MS, logsClosed.signal),
	]);
	logsClosed.abort();
	await Promise.all(ending.map((s) => s.releaseForShutdown()));
	ctx.anchor?.release();
	if (report === "quiet") return;
	updateRunningSessionsUi(ctx);
	if (drained.length && ctx.ui) {
		const leftover = drained.filter((s) => !s.hasExited).length;
		ctx.ui.notify(
			tr(
				`omp-actual-terminal: terminated ${drained.length - leftover} live session(s) on shutdown${leftover ? `; ${leftover} did not confirm exit` : ""}`,
				`omp-actual-terminal：关机时终止了 ${drained.length - leftover} 个活动会话${leftover ? `；${leftover} 个会话未确认退出` : ""}`,
			),
			leftover ? "warning" : "info",
		);
	}
}

function isDifferentSession(event: SessionSwitchEvent, eventCtx: ExtensionContext): boolean {
	if (event.reason !== "resume") return true;
	const prev = event.previousSessionFile;
	const curr = eventCtx.sessionManager?.getSessionFile?.();
	if (prev && curr && resolve(prev) === resolve(curr)) return false;
	return true;
}

async function killTerminal(
	ctx: ExtensionCtx,
	session: ExecSession,
	rawSignal: string | undefined,
	retry: string,
): Promise<KillResultDetails> {
	const initial = normalizeSignal(rawSignal);
	const startedAt = Date.now();
	const { escalated, collected, killed } = await terminateSession(ctx, session, initial, "model");
	const failure = killed
		? session.failureMessage
		: [
				`process still running after ${initial}${escalated ? " and SIGKILL escalation" : ""}; the terminal stays open — retry ${retry} or check permissions`,
				session.failureMessage,
			]
				.filter((value): value is string => Boolean(value))
				.join("; ");
	return finalizeKillResult({
		wallTimeSec: (Date.now() - startedAt) / 1000,
		collected,
		totalBytes: session.totalBytesSeen,
		terminalId: session.id,
		pid: session.pid,
		requestedSignal: initial,
		exitCode: session.exitCode,
		signal: session.signal,
		failure: failure || null,
		logPath: session.logPath,
		cwd: session.cwd,
		shell: session.shell,
		command: session.displayCommand,
		escalated,
		killed,
	});
}

function applyOnExit(
	ctx: ExtensionCtx,
	session: ExecSession,
	policy: OnExitPolicy,
): { readonly text: string; readonly details: SetOnExitDetails } {
	const status = ctx.coordinator.setOnExit(session.id, policy, session);
	const armed = ctx.coordinator.isArmed(session.id);
	return {
		text: `set_on_exit job_id=${session.id} on_exit=${policy} → ${status}${armed ? "; wake armed" : "; wake not armed"}`,
		details: {
			job_id: session.id,
			on_exit: policy,
			status,
			wake_armed: armed,
			command: session.displayCommand,
			log_path: session.logPath,
			tool_time_utc: nowUtcIso(),
		},
	};
}

function terminalOperations(runtime: ExtensionCtx, target: ExecSession): TerminalOperations {
	const { id } = target;
	const requireOpen = (): void => {
		if (runtime.store.get(id) !== target) throw closedTerminal(id);
	};
	return {
		writeStdin: async (content, toolCallId, signal) => {
			requireOpen();
			const data = content.endsWith("\n") || content.endsWith("\r") ? content : `${content}\r`;
			const callId = toolCallId ?? `write-term-${id}-${Date.now()}`;
			const shape = await writeToSession(runtime, target, encode(data), signal, callId);
			const isError = returnedAbnormally(shape);
			if (toolCallId === undefined) runtime.coordinator.handleToolExecutionEnd(callId, isError);
			return { text: renderProcessResultText(shape), isError };
		},
		kill: async (rawSignal) => {
			requireOpen();
			const details = await killTerminal(runtime, target, rawSignal, `write ${target.terminalUrl}/kill`);
			return { text: renderKillResultText(details), killed: details.killed };
		},
		setOnExit: (policy) => {
			requireOpen();
			return applyOnExit(runtime, target, policy).text;
		},
		cancelMonitor: () => {
			requireOpen();
			return JSON.stringify({ job_id: id, status: runtime.coordinator.cancelMonitor(id) ? "cancelled" : "not_monitored" });
		},
	};
}

function conversationRecords(eventCtx: ExtensionContext): RecordPlace {
	return recordPlace(eventCtx.sessionManager.getArtifactsDir(), eventCtx.localProtocolOptions?.getSessionId?.() ?? "");
}

export function activate(
	pi: ExtensionAPI,
	appearance: () => TerminalAppearance,
	terminalHost: TerminalHost,
	agentHost: AgentHost,
	{ invalidateGithubCache, timers, stopHost, pluginSettings, shellHost = noShellHost, nativeToolHost = pi }: ActivateOptions = {},
): ActivatedExtension {
	let binding: HostBindingState = { kind: "pending" };
	let hostCwd: string | undefined;
	let agentId: string | undefined;
	let activeSessionManager: ExtensionContext["sessionManager"] | undefined;
	let cachedStopConfig: StopConfig = DEFAULT_STOP_CONFIG;
	const reportedConfigProblems = new Set<string>();
	const warnOnce = (key: string, message: string): void => {
		if (reportedConfigProblems.has(key)) return;
		reportedConfigProblems.add(key);
		ctx.ui?.notify(message, "warning");
	};
	const refreshStopConfig = async (cwd: string | undefined): Promise<void> => {
		if (!stopHost || !pluginSettings) return;
		const load = await loadStopConfig(pluginSettings, cwd ?? "/");
		for (const problem of load.problems) {
			const reason = renderStopConfigReason(problem.reason, language());
			warnOnce(
				`${problem.path}\n${JSON.stringify(problem.reason)}`,
				tr(`omp-actual-terminal: ignoring ${problem.path}: ${reason}`, `omp-actual-terminal：忽略 ${problem.path}：${reason}`),
			);
		}
		cachedStopConfig = load.config;
	};
	const gate: NoticeGate | undefined = stopHost && {
		config: () => cachedStopConfig,
		detect: (config, input, signal) =>
			detectStop(
				{
					host: stopHost,
					session: () => (binding.kind === "bound" ? binding.session : undefined),
					readTodo: () => (agentId === undefined ? { kind: "no_reply" } : readTodos(pi.events, agentId)),
				},
				config,
				input,
				signal,
			),
		open: (terminalId) => ctx.store.get(terminalId) !== undefined,
		verdict: (verdict) => {
			switch (verdict.kind) {
				case "done":
					ctx.ui?.notify(
						tr(
							`omp-actual-terminal: the agent's work is done (${verdict.detector}); notices of closed terminals dropped`,
							`omp-actual-terminal：判定 agent 已完成（${verdict.detector}）；已丢弃已关闭终端的通知`,
						),
						"info",
					);
					return;
				case "not_done":
					return;
				case "undecided":
					if (verdict.cause === "failed") {
						const reason = renderStopReason(verdict.reason, language());
						ctx.ui?.notify(
							tr(`omp-actual-terminal: stop decision failed: ${reason}`, `omp-actual-terminal：完成判定失败：${reason}`),
							"warning",
						);
					}
					return;
			}
		},
	};
	const compactNoticeSender = createCompactNoticeSender({
		sendImmediate: (message) => {
			pi.sendMessage(
				{ customType: "omp-actual-terminal-notice", content: message.content, display: true, details: message.details },
				{ deliverAs: "aside" },
			);
		},
		sessionManager: () => activeSessionManager,
	});
	let subagentId: string | undefined;
	const runtimeOptions: RuntimeOptions = {
		send: (message) => compactNoticeSender.send(message),
		gate,
		judge: stopHost && screenJudge(stopHost, () => (binding.kind === "bound" ? binding.session : undefined)),
		timers,
		anchor: (ended) => {
			const jobs = jobsOf(binding);
			return jobs === undefined || subagentId === undefined ? undefined : new RunAnchor(jobs, subagentId, ended);
		},
		onRunEnd: (ended) => {
			if (ctx === ended) endRun({ kind: "run_ended" });
		},
		runOpen: () => subagentId === undefined || runOpen(agentHost, subagentId),
		appearance,
		terminalHost,
		shellHost,
		invalidateGithubCache,
		pluginSettings,
	};
	let ctx = createRuntime(runtimeOptions);
	const endings = new Set<Promise<void>>();
	const endRun = (cause: RuntimeEnd): void => {
		const previous = ctx;
		compactNoticeSender.clearQueued();
		ctx = createRuntime(runtimeOptions);
		ctx.ui = previous.ui;
		if (previous.shuttingDown) return;
		const ending = endRuntime(previous, cause, "quiet");
		endings.add(ending);
		void ending.finally(() => endings.delete(ending));
	};
	let unwatchRun: (() => void) | undefined;
	let withdrawOpener: (() => void) | undefined;
	registerActualTerminalCompactHandoff(pi, () => ctx.store.values());
	pi.registerMessageRenderer("omp-actual-terminal-notice", (message) => renderNoticeMessage(message.details));

	pi.on("tool_execution_end", async (event) => {
		const failed = event.isError === true && !deliveredReturn(event.result);
		ctx.coordinator.handleToolExecutionEnd(event.toolCallId, failed);
	});
	pi.on("agent_start", async () => {
		await refreshStopConfig(hostCwd);
		ctx.notices.agentStarted();
	});
	pi.on("agent_end", async (event) => {
		const willContinue = event.willContinue === true;
		const awaitingAsyncWork = event.awaitingAsyncWork === true;
		if (willContinue && !awaitingAsyncWork) return;
		await refreshStopConfig(hostCwd);
		ctx.coordinator.flushPending();
		ctx.notices.agentStopped(awaitingAsyncWork ? "awaiting" : "final");
	});

	pi.on("session_start", async (_event, eventCtx) => {
		hostCwd = eventCtx.cwd;
		activeSessionManager = eventCtx.sessionManager;
		agentId = bindingContext(eventCtx).agentId;
		subagentId = eventCtx.agent?.kind === "sub" ? eventCtx.agent.id : undefined;
		if (binding.kind === "pending") {
			binding = bindSession(terminalHost, bindingContext(eventCtx));
			if (binding.kind === "bound") registerBash(binding.session);
		}
		endRun({ kind: "conversation_ended" });
		ctx.ui = eventCtx.ui;
		withdrawOpener?.();
		withdrawOpener = provideOpener(eventCtx.agent.id, (callCtx) =>
			openerFor(ctx, jobsOf(binding), {
				cwd: callCtx.cwd,
				agentId: callCtx.agent.id,
				records: () => conversationRecords(callCtx),
				mainAgent: subagentId === undefined,
			}),
		);
		unwatchRun?.();
		unwatchRun =
			subagentId === undefined ? undefined : watchRun(agentHost, jobsOf(binding), subagentId, () => endRun({ kind: "run_ended" }));
		await refreshStopConfig(hostCwd);
		updateRunningSessionsUi(ctx);
		await Promise.all(endings);
	});

	const rebind = async (eventCtx: ExtensionContext, conversation: "same" | "other"): Promise<void> => {
		hostCwd = eventCtx.cwd;
		activeSessionManager = eventCtx.sessionManager;
		compactNoticeSender.clearQueued();
		binding = recheckBinding(binding, bindingContext(eventCtx));
		switch (conversation) {
			case "same":
				ctx.notices.forgetResponse();
				break;
			case "other":
				endRun({ kind: "conversation_ended" });
				ctx.ui = eventCtx.ui;
				updateRunningSessionsUi(ctx);
				break;
		}
		await refreshStopConfig(hostCwd);
		await Promise.all(endings);
	};
	pi.on("session_switch", async (event, eventCtx) => rebind(eventCtx, isDifferentSession(event, eventCtx) ? "other" : "same"));
	pi.on("session_branch", async (_event, eventCtx) => rebind(eventCtx, "other"));
	pi.on("session_stop", async (event) => {
		const text = finalResponseText(event);
		if (text !== undefined) ctx.notices.recordResponse(text);
	});

	pi.on("session_tree", async (_event, eventCtx) => {
		activeSessionManager = eventCtx.sessionManager;
		ctx.ui = eventCtx.ui;
		updateRunningSessionsUi(ctx, { notifyTree: true });
	});

	pi.on("session_shutdown", async () => {
		withdrawOpener?.();
		withdrawOpener = undefined;
		unwatchRun?.();
		unwatchRun = undefined;
		activeSessionManager = undefined;
		compactNoticeSender.clearQueued();
		await Promise.all([
			...endings,
			endRuntime(ctx, subagentId === undefined ? { kind: "conversation_ended" } : { kind: "run_ended" }, "announce"),
		]);
	});

	const ownTerminal = async (eventCtx: ExtensionContext, terminalId: string): Promise<ExecSession> => {
		const session = ctx.store.get(terminalId);
		if (session !== undefined) return session;
		throw await refusedTerminal(conversationRecords(eventCtx), terminalId, agentId);
	};

	const sessionSettings = (): Settings => (binding.kind === "bound" ? binding.session.settings : terminalHost.settings);
	const registerBash = (session: BoundSession): void => {
		const native = session.getToolByName("bash");
		if (native === undefined) return;
		nativeToolHost.registerTool(
			nativeToolIncrement<BashSchema>(session, "omp-actual-terminal", "bash", {
				...bashDocumentation(() => native.description),
				...bashToolHooks(() => native.label),
				loadMode: "essential",
				get parameters(): BashSchema {
					return bashParameters(terminalHost.servicesEnabled(sessionSettings()));
				},
				async execute(toolCallId, params, signal, onUpdate, eventCtx) {
					ctx.ui ??= eventCtx.ui;
					const call = parseBashCall(params);
					switch (call.kind) {
						case "native": {
							const invoke = eventCtx.invokeTool;
							if (invoke === undefined) {
								throw new Error(
									"omp-actual-terminal: omp passed the bash call no ctx.invokeTool; requalify src/index.ts for this omp version",
								);
							}
							return invoke(call.params);
						}
						case "terminal": {
							const bound = binding.kind === "bound" ? binding.session : undefined;
							const shape = await runTerminal(
								ctx,
								call.request,
								{
									cwd: eventCtx.cwd,
									sessionId: eventCtx.sessionManager.getSessionId(),
									sessionFile: eventCtx.sessionManager.getSessionFile(),
									settings: sessionSettings(),
									localProtocolOptions: eventCtx.localProtocolOptions,
									skills: bound?.skills,
									attachments: bound?.getImageAttachments() ?? [],
									agentId: agentId ?? "",
									records: () => conversationRecords(eventCtx),
									bash: native,
									jobs: jobsOf(binding),
									mainAgent: subagentId === undefined,
								},
								signal,
								onUpdate,
								toolCallId,
							);
							return processResult(shape);
						}
					}
				},
			}),
		);
	};

	pi.registerTool(
		omompTool({
			name: "terminal_steps",
			...terminalStepsDocumentation,
			label: tr("Terminal steps", "终端操作"),
			parameters: terminalStepsParameters,
			async execute(toolCallId, params, signal, onUpdate, eventCtx) {
				ctx.ui ??= eventCtx.ui;
				const steps = await readSteps(params, terminalHost, {
					cwd: eventCtx.cwd,
					settings: sessionSettings(),
					signal,
					sessionId: eventCtx.sessionManager.getSessionId(),
					sessionFile: eventCtx.sessionManager.getSessionFile(),
					localProtocolOptions: eventCtx.localProtocolOptions,
					skills: binding.kind === "bound" ? binding.session.skills : undefined,
				});
				return processResult(await runSteps(ctx, await ownTerminal(eventCtx, params.job_id), steps, signal, onUpdate, toolCallId));
			},
		} satisfies ToolDefinition<typeof terminalStepsParameters> & { docTopics(): Readonly<Record<string, string>> }),
	);

	pi.registerTool(
		omompTool({
			name: "set_on_exit",
			...setOnExitDocumentation,
			label: tr("Set exit wake", "设置退出唤醒"),
			parameters: setOnExitParameters,
			async execute(_toolCallId, params, _signal, _onUpdate, eventCtx) {
				ctx.ui ??= eventCtx.ui;
				const session = await ownTerminal(eventCtx, params.job_id);
				const { text, details } = applyOnExit(ctx, session, params.on_exit);
				return { content: [{ type: "text", text }], details };
			},
		} satisfies ToolDefinition<typeof setOnExitParameters, SetOnExitDetails> & { docTopics(): Readonly<Record<string, string>> }),
	);

	pi.registerTool(
		omompTool({
			name: "monitor",
			...monitorDocumentation,
			label: tr("Monitor", "监视"),
			parameters: monitorParameters,
			async execute(_toolCallId, params, signal, _onUpdate, eventCtx) {
				const { job_id } = params;
				let details: MonitorScriptResult;
				try {
					const session = await ownTerminal(eventCtx, job_id);
					if (params.action === "cancel") {
						details = { job_id, status: ctx.coordinator.cancelMonitor(job_id) ? "cancelled" : "not_monitored" };
					} else {
						const monitor = await ctx.coordinator.startMonitor(
							session,
							{
								condition: params.condition,
								judge: params.judge,
								judgeIntervalMs: params.judge_interval_ms,
								maxReturns: params.max_returns,
								remindAfterMs: params.remind_after_ms,
							},
							signal,
						);
						details = { job_id, status: "started", monitor };
					}
				} catch (error) {
					if (!(error instanceof MonitorError || error instanceof TerminalResourceError)) throw error;
					details = { job_id, status: "error", code: error.code, message: error.message };
				}
				return {
					content: [{ type: "text", text: JSON.stringify(details) }],
					details,
					...(details.status === "error" ? { isError: true } : {}),
				};
			},
		} satisfies ToolDefinition<typeof monitorParameters, MonitorScriptResult> & { docTopics(): Readonly<Record<string, string>> }),
	);

	pi.registerTool(
		omompTool({
			name: "kill_session",
			...killSessionDocumentation,
			label: tr("Terminate session", "结束会话"),
			parameters: killSessionParameters,
			async execute(_toolCallId, params, _signal, _onUpdate, eventCtx) {
				ctx.ui ??= eventCtx.ui;
				const session = await ownTerminal(eventCtx, params.job_id);
				const details = await killTerminal(ctx, session, params.signal, "kill_session");
				return {
					content: [{ type: "text", text: renderKillResultText(details) }],
					details,
				};
			},
		} satisfies ToolDefinition<typeof killSessionParameters, KillSessionDetails> & { docTopics(): Readonly<Record<string, string>> }),
	);

	pi.registerTool(
		omompTool({
			name: "list_sessions",
			...listSessionsDocumentation,
			label: tr("List sessions", "列出会话"),
			parameters: listSessionsParameters,
			async execute(_toolCallId, _params, _signal, _onUpdate, eventCtx) {
				ctx.ui ??= eventCtx.ui;
				const now = Date.now();
				const sessions = ctx.store
					.values()
					.sort((a, b) => a.startedAt - b.startedAt)
					.map(
						(s): ListedSession => ({
							job_id: s.id,
							title: s.title,
							command: s.displayCommand,
							cwd: s.cwd,
							shell: s.shell,
							pid: s.pid,
							started_at_ms: s.startedAt,
							elapsed_ms: now - s.startedAt,
							wake_armed: ctx.coordinator.isArmed(s.id),
							monitor: ctx.coordinator.monitorStatus(s.id),
							failure_message: s.failureMessage ?? undefined,
							output_bytes_total: s.totalBytesSeen,
							log_path: s.logPath,
							terminal_url: s.terminalUrl,
							protocol: s.protocolSummary(),
						}),
					);
				const toolTimeUtc = nowUtcIso();
				const lines = sessions.length
					? sessions.map((s) => {
							const wake = s.wake_armed ? " [wake]" : "";
							const monitor = s.monitor
								? ` [monitor ${s.monitor.returns}/${s.monitor.max_returns} ${watchLabel(s.monitor.watch)} remind_after=${formatElapsed(s.monitor.remind_after_ms)}]`
								: "";
							return `  ${s.job_id}  ${JSON.stringify(s.title)}  pid=${String(s.pid ?? "?").padStart(6)}  ${(`${(s.elapsed_ms / 1000).toFixed(1)}s`).padStart(8)}${wake}${monitor}  ${oneLine(sanitizeMeta(s.command), 60)}\n        shell: ${sanitizeMeta(s.shell)}${s.log_path === undefined ? "" : `\n        log: ${s.log_path}`}${s.terminal_url ? `\n        terminal_url: ${s.terminal_url}` : ""}${protocolSummaryLines(
								s.protocol,
							)
								.map((line) => `\n        ${line}`)
								.join("")}`;
						})
					: ["  (no terminals)"];
				const header = `omp-actual-terminal terminals (${sessions.length} open):`;
				return {
					content: [{ type: "text", text: `${header}\n${lines.join("\n")}\ntool_time_utc: ${toolTimeUtc}` }],
					details: { sessions, tool_time_utc: toolTimeUtc },
				};
			},
		} satisfies ToolDefinition<typeof listSessionsParameters, ListSessionsDetails> & { docTopics(): Readonly<Record<string, string>> }),
	);

	return {
		store: () => ctx.store,
		kill: async (id: string) => {
			const session = ctx.store.get(id);
			return session !== undefined && (await terminateSession(ctx, session, "SIGTERM", "human")).killed;
		},
	};
}

export default withHostPresentation(activate);
