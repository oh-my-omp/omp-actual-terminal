import type { NoticeDispatcher, TerminalIdentity, TerminalOutcome } from "./terminal-notice.ts";

export interface TerminalExit {
	readonly exitCode: number | null;
	readonly signal: string | null;
}

export interface EndingSession extends TerminalExit {
	readonly id: string;
	readonly title: string;
	readonly displayCommand: string;
	readonly terminalUrl: string | undefined;
	readonly logPath: string | undefined;
	readonly failureMessage: string | null;
	onExit(listener: () => void): () => void;
}

type Deadline = { readonly kind: "open" } | { readonly kind: "expired"; readonly seconds: number };

export interface Ending {
	readonly killed: boolean;
	readonly interrupted: boolean;
	readonly deadline: Deadline;
}

export const NATURAL_ENDING: Ending = { killed: false, interrupted: false, deadline: { kind: "open" } };

const INTERRUPT_BYTES: readonly number[] = [0x03, 0x1c];

export function carriesInterrupt(bytes: Uint8Array): boolean {
	return INTERRUPT_BYTES.some((byte) => bytes.includes(byte));
}

export function identityOf(session: EndingSession): TerminalIdentity {
	return { terminalId: session.id, title: session.title, terminalUrl: session.terminalUrl, logPath: session.logPath };
}

export function classifyReturn(exit: TerminalExit, failureMessage: string | null, ending: Ending): TerminalOutcome {
	if (ending.deadline.kind === "expired") return { kind: "abnormal", reason: `timeout=${ending.deadline.seconds}s` };
	if (ending.killed || ending.interrupted) return { kind: "normal" };
	if (failureMessage) return { kind: "abnormal", reason: `failure: ${failureMessage}` };
	if (exit.signal) return { kind: "abnormal", reason: `signal=${exit.signal}` };
	if (exit.exitCode === null) return { kind: "abnormal", reason: "exit status unknown" };
	if (exit.exitCode !== 0) return { kind: "abnormal", reason: `exit_code=${exit.exitCode}` };
	return { kind: "normal" };
}

interface Tracked {
	ending: Ending;
	readonly unsubscribe: () => void;
}

export class TerminalEndings {
	private readonly tracked = new Map<string, Tracked>();
	private stopped = false;

	constructor(private readonly notices: NoticeDispatcher) {}

	track(session: EndingSession): void {
		if (this.stopped || this.tracked.has(session.id)) return;
		this.tracked.set(session.id, { ending: NATURAL_ENDING, unsubscribe: session.onExit(() => this.ended(session)) });
	}

	private amend(terminalId: string, change: Partial<Ending>): void {
		const entry = this.tracked.get(terminalId);
		if (entry !== undefined) entry.ending = { ...entry.ending, ...change };
	}

	noteKill(terminalId: string): void {
		this.amend(terminalId, { killed: true });
	}

	killFailed(terminalId: string): void {
		this.amend(terminalId, { killed: false });
	}

	noteDeadline(terminalId: string, seconds: number): void {
		this.amend(terminalId, { deadline: { kind: "expired", seconds } });
	}

	noteInput(terminalId: string, bytes: Uint8Array): void {
		this.amend(terminalId, { interrupted: carriesInterrupt(bytes) });
	}

	private ended(session: EndingSession): void {
		const entry = this.tracked.get(session.id);
		if (entry === undefined) return;
		entry.unsubscribe();
		this.tracked.delete(session.id);
		const outcome = classifyReturn(session, session.failureMessage, entry.ending);
		if (outcome.kind === "normal") return;
		void this.notices.submit(
			{
				identity: identityOf(session),
				body: { kind: "abnormal_return", command: session.displayCommand, reason: outcome.reason },
			},
			() => !this.stopped,
		);
	}

	stop(): void {
		this.stopped = true;
		for (const { unsubscribe } of this.tracked.values()) unsubscribe();
		this.tracked.clear();
	}
}
