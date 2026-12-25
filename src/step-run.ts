import { DEFAULT_REMIND_AFTER_MS } from "./monitor-subscription.ts";
import { type InputModes, keyBytes, pasteBytes, pressesOnlyCtrlC, type Step } from "./steps.ts";

export const STEP_FOREGROUND_MS = 10_000;
const SETTLE_QUIET_MS = 1000;
const ESCAPE_GAP_MS = 50;

const encoder = new TextEncoder();

export interface StepTerminal {
	readonly id: string;
	readonly hasExited: boolean;
	readonly exited: AbortSignal;
	readonly outputClosed: { closed(): Promise<void> };
	readonly lastOutputAt: number;
	inputModes(): InputModes;
	write(bytes: Uint8Array): boolean;
}

export type StopCause = "terminal_ended" | "cancelled";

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

export class StepRun {
	readonly finished: Promise<StepOutcome>;
	readonly startedAt = Date.now();
	private index = 0;
	private executed = false;
	private settled: StepOutcome | undefined;
	private advanced: (() => void) | undefined;
	private readonly halt = new AbortController();
	private escapedAt = 0;
	private inputAt = 0;

	constructor(
		private readonly terminal: StepTerminal,
		readonly steps: readonly Step[],
		private readonly onInput: (bytes: Uint8Array) => void,
	) {
		this.finished = this.execute().then((outcome) => {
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

	async cancel(): Promise<StepOutcome> {
		this.halt.abort();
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
			cause: this.halt.signal.aborted ? "cancelled" : "terminal_ended",
			at: this.current,
			notRun: this.steps.slice(this.index + 1),
		};
	}

	private async perform({ action }: Step): Promise<boolean> {
		if (action.kind === "exit") return this.awaitExit();
		if (this.terminal.hasExited) return false;
		switch (action.kind) {
			case "line":
				return this.type([`${action.text}\r`]);
			case "text":
				return this.type([action.text]);
			case "key":
				return this.type(action.keys.map((key) => keyBytes([key], this.terminal.inputModes())));
			case "paste":
				return this.type([pasteBytes(action.text, this.terminal.inputModes())]);
			case "hex":
				return this.type([action.bytes]);
			case "idle":
				return this.quiet(action.ms, Number.POSITIVE_INFINITY);
		}
	}

	private async type(writes: ReadonlyArray<string | Uint8Array>): Promise<boolean> {
		for (const write of writes) if (!(await this.send(write))) return false;
		return true;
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
			`steps_running: terminal ${terminalId} still runs earlier operations in the background, now at line ${at.line}: ${at.source}. Nothing was sent. Wait for their notice; until then this terminal takes only \`key Ctrl+c\`.`,
		);
		this.name = "StepsBusyError";
	}
}

export class StepRuns {
	private readonly slots = new Map<string, Slot>();

	async start(terminalId: string, steps: readonly Step[], open: () => StepRun): Promise<StepRun> {
		for (let slot = this.slots.get(terminalId); slot !== undefined; slot = this.slots.get(terminalId)) {
			if (slot.phase === "foreground") {
				await slot.released.promise;
				continue;
			}
			if (!pressesOnlyCtrlC(steps)) throw new StepsBusyError(terminalId, slot.run.current);
			return open();
		}
		const run = open();
		this.slots.set(terminalId, { run, phase: "foreground", released: Promise.withResolvers(), reminder: undefined, muted: false });
		return run;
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

	async drop(terminalId: string): Promise<void> {
		const slot = this.slots.get(terminalId);
		if (slot === undefined) return;
		slot.muted = true;
		await slot.run.cancel();
		this.release(terminalId, slot.run);
	}

	shutdown(): void {
		for (const terminalId of [...this.slots.keys()]) void this.drop(terminalId);
	}
}
