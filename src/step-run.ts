import { DEFAULT_REMIND_AFTER_MS, type MonitorSourceHandle, type MonitorStart } from "./monitor-subscription.ts";
import { type InputModes, keyBytes, type Matcher, matches, pasteBytes, type Step } from "./steps.ts";

export const STEP_FOREGROUND_MS = 10_000;
const SETTLE_QUIET_MS = 1000;
const ECHO_START_MS = 200;
const ECHO_LIMIT_MS = 400;
const ESCAPE_GAP_MS = 50;
const MAX_WATCHED_LINES = 5000;

const encoder = new TextEncoder();

const MAX_REMEMBERED = 32;
const SHELL_PROMPT = /[$#%>❯➜] $/;

export class TypingMemory {
	private readonly prompts: string[] = [];
	private readonly texts: string[] = [];

	remember({ before, typed }: Echo): void {
		if (before !== "") this.keep(this.prompts, before);
		this.keep(this.texts, typed);
	}

	private keep(list: string[], value: string): void {
		const at = list.indexOf(value);
		if (at >= 0) list.splice(at, 1);
		list.push(value);
		if (list.length > MAX_REMEMBERED) list.shift();
	}

	redisplayLength(line: string): number {
		let longest = 0;
		for (const typed of this.texts) {
			for (const before of this.prompts) longest = Math.max(longest, echoLength({ before, typed }, line));
			const at = line.lastIndexOf(typed);
			if (at > 0 && SHELL_PROMPT.test(line.slice(0, at))) longest = Math.max(longest, at + typed.length);
		}
		return longest;
	}
}

export interface StepTerminal {
	readonly id: string;
	readonly typing: TypingMemory;
	readonly hasExited: boolean;
	readonly exited: AbortSignal;
	readonly outputClosed: { closed(): Promise<void> };
	readonly lastOutputAt: number;
	readonly totalBytesSeen: number;
	inputModes(): InputModes;
	unseenLines(): readonly string[];
	lineBeforeCursor(): string;
	write(bytes: Uint8Array): boolean;
	subscribeMonitor(
		listener: { readonly watchesLines: boolean; lines(lines: readonly string[]): void; end(): void },
		accept: (handle: MonitorSourceHandle) => boolean,
	): Promise<MonitorStart>;
}

export type StopCause = "terminal_ended" | "interrupted" | "cancelled";

export type StepOutcome =
	| { readonly kind: "done" }
	| { readonly kind: "stopped"; readonly cause: StopCause; readonly at: Step; readonly notRun: readonly Step[] };

function isInput(step: Step | undefined): boolean {
	switch (step?.action.kind) {
		case "line":
		case "text":
		case "key":
		case "paste":
		case "hex":
			return true;
		default:
			return false;
	}
}

interface Echo {
	readonly before: string;
	readonly typed: string;
}

interface SeenLine {
	readonly text: string;
	readonly echoLength: number;
}

function echoesOf(before: string, input: string): Echo[] {
	// biome-ignore lint/suspicious/noControlCharactersInRegex: typed text ends at the first control character other than a line end.
	const typed = /^[^\x00-\x09\x0b\x0c\x0e-\x1f\x7f]*/.exec(input)![0];
	return typed
		.split(/\r\n|\r|\n/)
		.map((text, index) => ({ before: index === 0 ? before : "", typed: text }))
		.filter((echo) => echo.typed !== "");
}

function echoLength({ before, typed }: Echo, line: string): number {
	if (!line.startsWith(before)) return 0;
	let length = 0;
	while (length < typed.length && line[before.length + length] === typed[length]) length++;
	return length === 0 ? 0 : before.length + length;
}

function answers(matcher: Matcher, { text, echoLength }: SeenLine): boolean {
	if (echoLength === 0) return matches(matcher, text);
	return matches(matcher, text.slice(echoLength)) || (matches(matcher, text) && !matches(matcher, text.slice(0, echoLength)));
}

class OutputWatch {
	private readonly seen: SeenLine[] = [];
	private readonly echoes: Echo[];
	private handle: MonitorSourceHandle | undefined;
	private wake: (() => void) | undefined;
	private ended = false;

	constructor(
		private readonly terminal: StepTerminal,
		initial: readonly string[],
		echoes: readonly Echo[],
	) {
		this.echoes = [...echoes];
		this.add(initial);
		void terminal
			.subscribeMonitor({ watchesLines: true, lines: (lines) => this.add(lines), end: () => this.end() }, (handle) => {
				this.handle = handle;
				return true;
			})
			.then((start) => {
				if (start !== "accepted") this.end();
			});
	}

	private add(lines: readonly string[]): void {
		const atCursor = this.terminal.lineBeforeCursor();
		for (const line of lines) {
			const text = atCursor.trimEnd() === line ? atCursor : line;
			this.seen.push({ text, echoLength: Math.max(this.takeEcho(text), this.terminal.typing.redisplayLength(text)) });
		}
		if (this.seen.length > MAX_WATCHED_LINES) this.seen.splice(0, this.seen.length - MAX_WATCHED_LINES);
		this.wake?.();
	}

	private takeEcho(line: string): number {
		for (const [index, { before, typed }] of this.echoes.entries()) {
			for (const prefix of [before, ""]) {
				const length = echoLength({ before: prefix, typed }, line);
				if (length === 0) continue;
				if (length >= `${prefix}${typed}`.trimEnd().length) this.echoes.splice(index, 1);
				return length;
			}
		}
		return 0;
	}

	private end(): void {
		this.ended = true;
		this.wake?.();
	}

	async find(matcher: Matcher, halted: AbortSignal): Promise<boolean> {
		for (;;) {
			if (this.seen.some((line) => answers(matcher, line))) return true;
			if (this.ended || halted.aborted) return false;
			const { promise, resolve } = Promise.withResolvers<void>();
			this.wake = resolve;
			halted.addEventListener("abort", () => resolve(), { once: true });
			await promise;
			this.wake = undefined;
		}
	}

	close(): void {
		this.handle?.cancel();
	}
}

export class StepRun {
	readonly finished: Promise<StepOutcome>;
	readonly startedAt = Date.now();
	private index = 0;
	private executed = false;
	private settled: StepOutcome | undefined;
	private advanced: (() => void) | undefined;
	private readonly halt = new AbortController();
	private haltCause: StopCause = "cancelled";
	private watch: OutputWatch | undefined;
	private escapedAt = 0;
	private inputAt = 0;
	private unechoed: { readonly echoes: readonly Echo[]; readonly bytes: number } | undefined;

	constructor(
		private readonly terminal: StepTerminal,
		readonly steps: readonly Step[],
		private readonly onInput: (bytes: Uint8Array) => void,
	) {
		this.finished = this.execute().then((outcome) => {
			this.watch?.close();
			this.settled = outcome;
			return outcome;
		});
	}

	get outcome(): StepOutcome | undefined {
		return this.settled;
	}

	onAdvance(listener: () => void): void {
		this.advanced = listener;
	}

	get current(): Step {
		return this.steps[this.index]!;
	}

	get allExecuted(): boolean {
		return this.executed;
	}

	async stop(cause: StopCause): Promise<StepOutcome> {
		if (!this.halt.signal.aborted) {
			this.haltCause = cause;
			this.halt.abort();
		}
		return this.finished;
	}

	private async execute(): Promise<StepOutcome> {
		for (; this.index < this.steps.length; this.index++) {
			if (this.index > 0) this.advanced?.();
			if (this.halt.signal.aborted || !(await this.perform(this.current))) return this.stopped();
		}
		this.index = this.steps.length - 1;
		this.executed = true;
		if (isInput(this.steps.at(-1))) await this.quiet(SETTLE_QUIET_MS, this.inputAt + STEP_FOREGROUND_MS);
		return { kind: "done" };
	}

	private stopped(): StepOutcome {
		return {
			kind: "stopped",
			cause: this.halt.signal.aborted ? this.haltCause : "terminal_ended",
			at: this.current,
			notRun: this.steps.slice(this.index + 1),
		};
	}

	private async perform({ action }: Step): Promise<boolean> {
		if (action.kind === "exit") return this.awaitExit();
		if (action.kind === "expect") return this.expect(action.matcher);
		if (this.terminal.hasExited) return false;
		switch (action.kind) {
			case "line":
				if (action.text !== "" && !(await this.type(action.text, [action.text]))) return false;
				return this.type("\r", ["\r"]);
			case "text":
				return this.type(action.text, [action.text]);
			case "key": {
				const presses = action.keys.map((key) => keyBytes([key], this.terminal.inputModes()));
				return this.type(presses.join(""), presses);
			}
			case "paste":
				return this.type(action.text, [pasteBytes(action.text, this.terminal.inputModes())]);
			case "hex":
				return this.type(new TextDecoder().decode(action.bytes), [action.bytes]);
			case "idle":
				return this.quiet(action.ms, Number.POSITIVE_INFINITY);
			case "sleep":
				return this.pause(action.ms);
			case "interrupt":
				return true;
		}
	}

	private async type(typed: string, writes: ReadonlyArray<string | Uint8Array>): Promise<boolean> {
		const late = await this.lateEchoes();
		const echoes = echoesOf(this.terminal.lineBeforeCursor(), typed);
		for (const echo of echoes) this.terminal.typing.remember(echo);
		this.watchFrom([...late, ...echoes]);
		const bytes = this.terminal.totalBytesSeen;
		for (const write of writes) if (!(await this.send(write))) return false;
		this.unechoed = echoes.length === 0 || /[\r\n]$/.test(typed) ? undefined : { echoes, bytes };
		return true;
	}

	private watchFrom(echoes: readonly Echo[]): void {
		this.watch?.close();
		this.watch = undefined;
		for (const step of this.steps.slice(this.index + 1)) {
			if (isInput(step)) return;
			if (step.action.kind !== "expect") continue;
			this.watch = new OutputWatch(this.terminal, [], echoes);
			return;
		}
	}

	private async send(input: string | Uint8Array): Promise<boolean> {
		const gap = this.escapedAt + ESCAPE_GAP_MS - Date.now();
		if (gap > 0 && !(await this.pause(gap))) return false;
		const bytes = typeof input === "string" ? encoder.encode(input) : input;
		if (!this.terminal.write(bytes)) return false;
		this.inputAt = Date.now();
		if (bytes.length === 1 && bytes[0] === 0x1b) this.escapedAt = this.inputAt;
		this.onInput(bytes);
		return true;
	}

	private async lateEchoes(): Promise<readonly Echo[]> {
		const { terminal, unechoed } = this;
		if (unechoed === undefined) return [];
		this.unechoed = undefined;
		const typed = unechoed.echoes.at(-1)!.typed;
		while (!terminal.lineBeforeCursor().endsWith(typed)) {
			const waited = Date.now() - this.inputAt;
			const limit = terminal.totalBytesSeen === unechoed.bytes ? ECHO_START_MS : ECHO_LIMIT_MS;
			if (waited >= limit || !(await this.pause(10))) return unechoed.echoes;
		}
		return [];
	}

	private async expect(matcher: Matcher): Promise<boolean> {
		if (this.watch === undefined) {
			if (this.terminal.hasExited) await this.terminal.outputClosed.closed();
			this.watch = new OutputWatch(this.terminal, this.terminal.unseenLines(), []);
		}
		return this.watch.find(matcher, this.halt.signal);
	}

	private async awaitExit(): Promise<boolean> {
		await this.untilExitOrHalt();
		if (!this.terminal.hasExited) return false;
		await this.terminal.outputClosed.closed();
		return true;
	}

	private untilExitOrHalt(): Promise<void> {
		const signal = AbortSignal.any([this.terminal.exited, this.halt.signal]);
		if (signal.aborted) return Promise.resolve();
		return new Promise((resolve) => signal.addEventListener("abort", () => resolve(), { once: true }));
	}

	private async quiet(ms: number, limit: number): Promise<boolean> {
		const started = Date.now();
		for (;;) {
			const now = Date.now();
			const remaining = Math.min(Math.max(this.terminal.lastOutputAt, started) + ms, limit) - now;
			if (remaining <= 0) return true;
			if (!(await this.pause(remaining))) return false;
		}
	}

	private async pause(ms: number): Promise<boolean> {
		const signal = AbortSignal.any([this.terminal.exited, this.halt.signal]);
		if (signal.aborted) return false;
		const { promise, resolve } = Promise.withResolvers<boolean>();
		const timer = setTimeout(() => resolve(true), ms);
		const abort = () => resolve(false);
		signal.addEventListener("abort", abort, { once: true });
		const elapsed = await promise;
		clearTimeout(timer);
		signal.removeEventListener("abort", abort);
		return elapsed;
	}
}

export interface BackgroundReports {
	finished(outcome: StepOutcome): void;
	silent(at: Step, silentMs: number, current: () => boolean): void;
}

interface Slot {
	readonly run: StepRun;
	phase: "foreground" | "background";
	readonly released: PromiseWithResolvers<void>;
	reminder: NodeJS.Timeout | undefined;
	muted: boolean;
}

export class StepsBusyError extends Error {
	readonly code = "steps_running";

	constructor(terminalId: string, at: Step) {
		super(
			`steps_running: terminal ${terminalId} still runs earlier operations in the background, now at line ${at.line}: ${at.source}. Nothing was sent. Wait for their notice, or start the new operations with a line \`interrupt\` to stop them first.`,
		);
		this.name = "StepsBusyError";
	}
}

export class StepRuns {
	private readonly slots = new Map<string, Slot>();

	async start(
		terminalId: string,
		interrupts: boolean,
		open: () => StepRun,
	): Promise<{ readonly run: StepRun; readonly interrupted: Step | undefined }> {
		let interrupted: Step | undefined;
		for (let slot = this.slots.get(terminalId); slot !== undefined; slot = this.slots.get(terminalId)) {
			if (slot.phase === "foreground") {
				await slot.released.promise;
				continue;
			}
			if (!interrupts) throw new StepsBusyError(terminalId, slot.run.current);
			interrupted = slot.run.current;
			await this.drop(terminalId, "interrupted");
		}
		const run = open();
		this.slots.set(terminalId, { run, phase: "foreground", released: Promise.withResolvers(), reminder: undefined, muted: false });
		return { run, interrupted };
	}

	release(terminalId: string, run: StepRun): void {
		const slot = this.slots.get(terminalId);
		if (slot?.run !== run) return;
		clearTimeout(slot.reminder);
		this.slots.delete(terminalId);
		slot.released.resolve();
	}

	background(terminalId: string, run: StepRun, reports: BackgroundReports): void {
		const slot = this.slots.get(terminalId);
		if (slot?.run !== run) return;
		slot.phase = "background";
		slot.released.resolve();
		this.remind(slot, reports);
		run.onAdvance(() => this.remind(slot, reports));
		void run.finished.then((outcome) => {
			this.release(terminalId, run);
			if (!slot.muted) reports.finished(outcome);
		});
	}

	private remind(slot: Slot, reports: BackgroundReports): void {
		clearTimeout(slot.reminder);
		const at = slot.run.current;
		slot.reminder = setTimeout(
			() => reports.silent(at, DEFAULT_REMIND_AFTER_MS, () => slot.run.outcome === undefined && slot.run.current === at),
			DEFAULT_REMIND_AFTER_MS,
		);
		slot.reminder.unref?.();
	}

	async drop(terminalId: string, cause: StopCause): Promise<void> {
		const slot = this.slots.get(terminalId);
		if (slot === undefined) return;
		slot.muted = true;
		await slot.run.stop(cause);
		this.release(terminalId, slot.run);
	}

	shutdown(): void {
		for (const terminalId of [...this.slots.keys()]) void this.drop(terminalId, "cancelled");
	}
}
