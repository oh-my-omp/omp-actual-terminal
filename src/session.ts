import { type CollectResult, type FinalScreenOutput, NO_OUTPUT, type NoOutput } from "./collect.ts";
import { detectInputPrompt, inputWaitNotice } from "./input-wait.ts";
import { waitForExitOrDeadline } from "./long-wait.ts";
import type { MonitorListener, MonitorSourceHandle, MonitorStart } from "./monitor-subscription.ts";
import { Gate, Notify } from "./notify.ts";
import { DEFAULT_PTY_COLS, DEFAULT_PTY_ROWS, type ProcessExit, type SpawnedChild, spawnChild } from "./pty.ts";
import { SessionLog } from "./session-log.ts";
import type { NoticeAlert } from "./terminal-notice.ts";
import { type ProtocolSummary, TerminalProtocolState } from "./terminal-protocol-state.ts";
import {
	closeRecord,
	logPathOf,
	newTerminalId,
	openRecord,
	prepareRecords,
	type RecordCause,
	type RecordPlace,
	readRecord,
	type TerminalRecord,
} from "./terminal-record.ts";
import { dropOpen, holdOpen, openTerminal, type TerminalOperations } from "./terminal-resource.ts";
import {
	type StyledScreen,
	type TerminalAppearance,
	type TerminalProjection,
	TerminalScreen,
	type TerminalSnapshot,
} from "./terminal-screen.ts";

function errorText(err: unknown): string {
	return err instanceof Error ? err.message : String(err);
}

export interface SessionSpawnOptions {
	command: readonly string[];
	/** The shell the terminal runs, as results name it. */
	shell: string;
	cwd: string;
	env: NodeJS.ProcessEnv;
	cols?: number;
	rows?: number;
	displayCommand?: string; // human-readable command for list_sessions/UI
	title: string;
	agentId: string;
	records: () => RecordPlace;
	appearance?: () => TerminalAppearance;
	inputWait?: InputWaitOptions;
	onProtocolAlert?: (alert: NoticeAlert) => void;
	child?: SpawnedChild;
}

export interface InputWaitOptions {
	readonly quietMs: number;
	readonly onAlert: (alert: NoticeAlert) => void;
}

interface ScreenFeed {
	readonly chunk: Uint8Array;
	fed: number;
	readonly failures: unknown[];
}

export interface SessionState {
	hasExited: boolean;
	exitCode: number | null;
	signal: NodeJS.Signals | null;
	failureMessage: string | null;
	exitedAt: number | null;
}

export class ExecSession {
	readonly id: string;
	readonly terminalId = newTerminalId();
	readonly agentId: string;
	private readonly conversationRecords: () => RecordPlace;
	private records: RecordPlace;
	readonly command: readonly string[];
	readonly shell: string;
	readonly displayCommand: string;
	readonly title: string;
	readonly cwd: string;
	readonly startedAt: number;
	readonly pid: number | undefined;
	/** The size the call started the terminal with; a Console that resized it restores this size on leaving. */
	readonly size: { readonly cols: number; readonly rows: number };
	private log: SessionLog | undefined;
	private feeding: ScreenFeed | undefined;

	private screen: TerminalScreen | undefined;
	private record: TerminalRecord | undefined;
	private endCause: RecordCause = { kind: "exit" };
	private finalProjection: TerminalProjection | undefined;
	private recordClosed: Promise<void> | undefined;
	readonly outputNotify = new Notify();
	readonly outputClosed = new Gate();
	private readonly exitedAc = new AbortController();
	get exited(): AbortSignal {
		return this.exitedAc.signal;
	}

	private totalOutputBytes = 0;
	private lastOutputAtMs: number;
	private attachments = 0;

	private state: SessionState = {
		hasExited: false,
		exitCode: null,
		signal: null,
		failureMessage: null,
		exitedAt: null,
	};
	private readonly exitListeners = new Set<(session: ExecSession) => void>();
	private readonly readListeners = new Set<() => void>();
	private readonly protocol: TerminalProtocolState;
	private lastUsedAt: number;
	private child!: SpawnedChild;

	private constructor(id: string, opts: SessionSpawnOptions) {
		this.id = id;
		this.agentId = opts.agentId;
		this.conversationRecords = opts.records;
		this.records = opts.records();
		this.command = opts.command;
		this.shell = opts.shell;
		this.displayCommand = opts.displayCommand ?? opts.command.join(" ");
		this.title = opts.title;
		this.cwd = opts.cwd;
		this.startedAt = Date.now();
		this.lastUsedAt = this.startedAt;
		this.lastOutputAtMs = this.startedAt;
		this.pid = undefined; // set in `start`
		this.size = opts.child?.panel?.size ?? { cols: opts.cols ?? DEFAULT_PTY_COLS, rows: opts.rows ?? DEFAULT_PTY_ROWS };
		this.protocol = new TerminalProtocolState({
			attached: () => this.attachments > 0,
			onWake: (body, current) => {
				opts.onProtocolAlert?.({
					notice: {
						identity: { jobId: this.id, title: this.title, terminalUrl: this.terminalUrl, logPath: this.logPath },
						body,
					},
					current,
				});
			},
		});
	}

	static spawn(id: string, opts: SessionSpawnOptions): ExecSession {
		const self = new ExecSession(id, opts);

		try {
			prepareRecords(self.records);
			const { logPath } = self;
			self.log =
				logPath === undefined
					? undefined
					: SessionLog.open(
							logPath,
							(err) => {
								// The child is
								// still running: record the failure and stop mirroring writes, but
								// do NOT mark the session exited — that would make it unkillable
								// (kill() no-ops once hasExited) and orphan the process.
								self.recordFailure(`log stream error: ${err?.message ?? err}`);
								self.log = undefined;
							},
							{
								raw: process.env.OMP_ACTUAL_TERMINAL_RAW_LOG === "1",
								visibleScreen: (point) => {
									switch (point.kind) {
										case "leave":
											self.feedScreenTo(point.offset);
											break;
										case "exit":
											break;
									}
									const snapshot = self.screen?.snapshot();
									return snapshot?.view.screen === "alternate" ? snapshot.text : undefined;
								},
							},
						);
		} catch (err) {
			opts.child?.panel?.release();
			opts.child?.kill("SIGKILL");
			self.markFailure(`failed to open log file ${self.logPath}: ${errorText(err)}`);
			self.exitedAc.abort();
			self.outputClosed.close();
			return self;
		}

		const { cols, rows } = self.size;
		try {
			self.child =
				opts.child ??
				spawnChild({
					command: opts.command,
					cwd: opts.cwd,
					env: opts.env,
					cols,
					rows,
				});
		} catch (err) {
			self.markFailure(errorText(err));
			void self.log?.end();
			self.log = undefined;
			self.exitedAc.abort();
			self.outputClosed.close();
			return self;
		}

		Object.defineProperty(self, "pid", { value: self.child.pid, enumerable: true });

		// A real terminal answers queries (cursor position, device attributes);
		// a child that waits for the answer would otherwise stall.
		const { panel } = self.child;
		const screen = new TerminalScreen(cols, rows, panel ? () => {} : (reply) => void self.write(reply), opts.appearance);
		self.screen = screen;
		panel?.onResize((size) => self.screen?.resize(size.cols, size.rows));
		const record: TerminalRecord = {
			id: self.terminalId,
			agentId: self.agentId,
			title: self.title,
			command: self.displayCommand,
			cwd: self.cwd,
			shell: self.shell,
			ompPid: process.pid,
			startedAt: self.startedAt,
			state: { kind: "open" },
		};
		self.record = record;
		void openRecord(self.records, record).catch((error) => self.recordFailure(`failed to write the terminal record: ${errorText(error)}`));
		holdOpen({
			id: self.terminalId,
			project: () => screen.project(),
			onRead: () => {
				for (const listener of self.readListeners) listener();
			},
			operations: undefined,
		});
		screen.onProtocolEvent((event) => self.protocol.apply(event));
		void self.outputClosed.closed().then(() => self.closeRecord());
		if (opts.inputWait) self.watchInputWait(screen, opts.inputWait);

		self.child.onData((chunk) => {
			self.totalOutputBytes += chunk.length;
			self.lastOutputAtMs = Date.now();
			const feeding: ScreenFeed = { chunk, fed: 0, failures: [] };
			self.feeding = feeding;
			try {
				self.log?.write(chunk);
			} finally {
				self.feedScreenTo(chunk.length);
				self.feeding = undefined;
			}
			self.outputNotify.notifyAll();
			if (feeding.failures.length === 1) throw feeding.failures[0];
			if (feeding.failures.length > 1) throw new AggregateError(feeding.failures, "terminal screen listeners failed");
		});

		self.child.onExit((exitCode, signal, failureMessage) => {
			self.protocol.exited();
			self.state = {
				hasExited: true,
				exitCode,
				signal,
				failureMessage: self.state.failureMessage ?? failureMessage ?? null,
				exitedAt: Date.now(),
			};
			self.exitedAc.abort();
			self.notifyExitListeners();
			self.outputNotify.notifyAll();
			setImmediate(() => {
				self.outputNotify.notifyAll();
				const log = self.log;
				self.log = undefined;
				const finalize = () => {
					self.outputClosed.close();
					self.outputNotify.notifyAll();
				};
				if (log) void log.end().then(finalize);
				else finalize();
			});
		});

		return self;
	}

	private feedScreenTo(end: number): void {
		const feeding = this.feeding;
		const screen = this.screen;
		if (feeding === undefined || screen === undefined || end <= feeding.fed) return;
		const piece = feeding.chunk.subarray(feeding.fed, end);
		feeding.fed = end;
		try {
			screen.write(piece);
		} catch (error) {
			feeding.failures.push(error);
		}
	}

	private watchInputWait(screen: TerminalScreen, { quietMs, onAlert }: InputWaitOptions): void {
		let quiet: NodeJS.Timeout | undefined;
		let alerted: string | undefined;
		const evaluate = () => {
			quiet = undefined;
			if (this.hasExited || this.screen !== screen || this.attachments > 0 || this.protocol.blocked()) return;
			const probe = screen.inputProbe();
			if (!probe || probe.presented) return;
			const prompt = detectInputPrompt(probe);
			if (!prompt) return;
			const fingerprint = JSON.stringify([probe.kind, probe.cursorRow, probe.cursorCol, probe.rows]);
			if (fingerprint === alerted) return;
			alerted = fingerprint;
			onAlert({
				notice: inputWaitNotice({
					jobId: this.id,
					title: this.title,
					command: this.displayCommand,
					prompt,
					screen: probe.kind,
					quietMs,
					terminalUrl: this.terminalUrl,
					logPath: this.logPath,
				}),
				current: () => !this.hasExited && this.screen === screen && screen.unseen(probe.revision),
			});
		};
		let changedAt = 0;
		const settle = () => {
			const silent = performance.now() - changedAt;
			if (silent < quietMs) quiet = setTimeout(settle, quietMs - silent);
			else evaluate();
		};
		const unsubscribe = screen.onChange(() => {
			changedAt = performance.now();
			quiet ??= setTimeout(settle, quietMs);
		});
		this.onExit(() => {
			clearTimeout(quiet);
			unsubscribe();
		});
	}

	/** The call's `timeout` ran out; the caller ends the process. */
	recordDeadline(seconds: number): void {
		this.noteEnd({ kind: "timeout", seconds });
		this.recordFailure(`timeout: ended after ${seconds}s`);
	}

	get logPath(): string | undefined {
		return logPathOf(this.records, this.terminalId);
	}

	noteEnd(cause: RecordCause): void {
		if (this.endCause.kind !== "exit" || this.hasExited) return;
		this.endCause = cause;
		if (cause.kind === "conversation_ended") this.finalProjection = this.screen?.project();
	}

	operatedBy(operations: TerminalOperations): void {
		const held = openTerminal(this.terminalId);
		if (held !== undefined) held.operations = operations;
	}

	closeRecord(): Promise<void> {
		this.recordClosed ??= this.writeEnding();
		return this.recordClosed;
	}

	private async writeEnding(): Promise<void> {
		const { record } = this;
		if (record === undefined) return;
		this.finalProjection ??= this.screen?.project();
		try {
			if ((await readRecord(this.records, this.terminalId)) === undefined) {
				const moved = this.conversationRecords();
				if ((await readRecord(moved, this.terminalId)) !== undefined) this.records = moved;
			}
			await closeRecord(
				this.records,
				record,
				{
					endedAt: this.exitedAt ?? Date.now(),
					cause: this.endCause,
					exitCode: this.exitCode,
					signal: this.signal,
					failure: this.failureMessage,
				},
				this.finalProjection,
			);
		} catch (error) {
			this.recordFailure(`failed to write the terminal record: ${errorText(error)}`);
		}
	}

	private recordFailure(message: string): void {
		this.state = {
			...this.state,
			failureMessage: this.state.failureMessage ?? message,
		};
	}

	private markFailure(message: string): void {
		this.state = {
			hasExited: true,
			exitCode: this.state.exitCode,
			signal: this.state.signal,
			failureMessage: message,
			exitedAt: Date.now(),
		};
		this.notifyExitListeners();
	}

	private notifyExitListeners(): void {
		for (const listener of this.exitListeners) {
			try {
				listener(this);
			} catch {}
		}
	}

	onExit(listener: (session: ExecSession) => void): () => void {
		this.exitListeners.add(listener);
		if (this.hasExited) {
			queueMicrotask(() => {
				if (this.exitListeners.has(listener)) listener(this);
			});
		}
		return () => this.exitListeners.delete(listener);
	}

	onTerminalRead(listener: () => void): () => void {
		this.readListeners.add(listener);
		return () => this.readListeners.delete(listener);
	}

	onShellExit(listener: (exit: ProcessExit) => void): () => void {
		return this.child?.onProcessExit(listener) ?? (() => {});
	}

	liveSnapshot(): TerminalSnapshot | undefined {
		return this.screen?.snapshot();
	}

	styledScreen(): StyledScreen | undefined {
		return this.screen?.styledScreen();
	}

	applicationCursorKeys(): boolean {
		return this.screen?.applicationCursorKeys() ?? false;
	}

	screenRevision(): number | undefined {
		return this.screen?.parsedRevision();
	}

	protocolSummary(): ProtocolSummary {
		return this.protocol.summary();
	}

	onScreenChange(listener: () => void): () => void {
		return this.screen?.onChange(listener) ?? (() => {});
	}

	async subscribeMonitor(
		listener: MonitorListener,
		accept: (handle: MonitorSourceHandle) => boolean,
		signal?: AbortSignal,
	): Promise<MonitorStart> {
		if (signal?.aborted) return "cancelled";
		const screen = this.screen;
		if (this.hasExited || !screen) return "not_running";
		if (listener.watchesLines) {
			return screen.subscribeLines(
				() => !this.hasExited,
				(lines) => listener.lines(lines),
				(handle) => {
					const unsubscribeClose = this.outputClosed.subscribe(() => {
						if (handle.finish()) listener.end();
					});
					const source: MonitorSourceHandle = {
						cancel: () => {
							unsubscribeClose();
							handle.cancel();
						},
						drain: () => handle.drain(),
					};
					try {
						if (!accept(source)) {
							source.cancel();
							return false;
						}
						return true;
					} catch (error) {
						source.cancel();
						throw error;
					}
				},
				signal,
			);
		}
		let active = true;
		const handle: MonitorSourceHandle = {
			cancel: () => {
				active = false;
				unsubscribeClose();
			},
			drain: () => {},
		};
		const unsubscribeClose = this.outputClosed.subscribe(async () => {
			await this.closeRecord();
			if (!active) return;
			handle.cancel();
			listener.end();
		});
		try {
			if (!accept(handle)) {
				handle.cancel();
				return "cancelled";
			}
		} catch (error) {
			handle.cancel();
			throw error;
		}
		return "accepted";
	}

	attach(): () => void {
		this.attachments++;
		return () => {
			this.attachments--;
			this.protocol.detached();
		};
	}

	async collect(opts: { deadlineMs: number; externalAbort?: AbortSignal; beforeObserve?: () => void }): Promise<CollectResult> {
		const detach = this.attach();
		try {
			await waitForExitOrDeadline({
				exited: this.exited,
				externalAbort: opts.externalAbort,
				durationMs: opts.deadlineMs - Date.now(),
			});
			if (this.hasExited) return this.finalScreenOutput();
			const screen = this.screen;
			if (!screen) return NO_OUTPUT;
			opts.beforeObserve?.();
			return { kind: "screen", observation: screen.observe(), terminalId: this.terminalId, terminalUrl: this.terminalUrl };
		} finally {
			detach();
		}
	}

	private async finalScreenOutput(): Promise<FinalScreenOutput | NoOutput> {
		if (this.record === undefined) return NO_OUTPUT;
		await this.outputClosed.closed();
		await this.closeRecord();
		const projection = this.finalProjection;
		if (projection === undefined) return NO_OUTPUT;
		return { kind: "final-screen", projection, terminalId: this.terminalId, terminalUrl: `term://${this.terminalId}` };
	}

	get terminalUrl(): string | undefined {
		return this.record === undefined ? undefined : `term://${this.terminalId}`;
	}

	releasePanel(): void {
		this.child?.panel?.release();
	}

	onPanelClosed(listener: () => void): void {
		this.child?.panel?.onClosed(listener);
	}

	async release(): Promise<void> {
		this.releasePanel();
		this.readListeners.clear();
		if (this.record !== undefined) {
			await this.outputClosed.closed();
			await this.closeRecord();
		}
		dropOpen(this.terminalId);
		this.detachScreen()?.release();
	}

	async releaseForShutdown(): Promise<void> {
		this.releasePanel();
		this.readListeners.clear();
		await this.closeRecord();
		dropOpen(this.terminalId);
		this.detachScreen()?.release();
	}

	private detachScreen(): TerminalScreen | undefined {
		const screen = this.screen;
		this.screen = undefined;
		return screen;
	}

	write(data: Uint8Array): boolean {
		if (this.state.hasExited) return false;
		return this.child.write(data);
	}

	/** Gives the child and the screen model `cols`×`rows`; false once the terminal is gone. */
	resize(cols: number, rows: number): boolean {
		if (this.state.hasExited || !this.child.resize(cols, rows)) return false;
		this.screen?.resize(cols, rows);
		return true;
	}

	kill(signal: NodeJS.Signals = "SIGTERM"): void {
		if (this.state.hasExited) return;
		this.child.kill(signal);
	}

	get hasExited(): boolean {
		return this.state.hasExited;
	}

	get shellExited(): boolean {
		return this.child.processExited;
	}

	signalProcessGroup(signal: NodeJS.Signals | 0): boolean {
		return this.child?.signalGroup(signal) ?? false;
	}

	processesRemain(): boolean {
		return !this.hasExited || this.signalProcessGroup(0);
	}

	get shellExit(): ProcessExit | undefined {
		return this.child?.processExit;
	}

	get exitCode(): number | null {
		return this.state.exitCode;
	}

	get signal(): NodeJS.Signals | null {
		return this.state.signal;
	}

	get failureMessage(): string | null {
		return this.state.failureMessage;
	}

	get exitedAt(): number | null {
		return this.state.exitedAt;
	}

	get totalBytesSeen(): number {
		return this.totalOutputBytes;
	}

	get lastOutputAt(): number {
		return this.lastOutputAtMs;
	}

	get lastUsed(): number {
		return this.lastUsedAt;
	}

	touch(): void {
		this.lastUsedAt = Date.now();
	}

	terminate(signal: NodeJS.Signals = "SIGTERM"): void {
		this.kill(signal);
	}
}
