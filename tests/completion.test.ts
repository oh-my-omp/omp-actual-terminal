import { strict as assert } from "node:assert";
import { randomBytes } from "node:crypto";
import { describe, it } from "node:test";
import { createCompactNoticeSender } from "../src/compact-handoff-wiring.ts";
import { CompletionCoordinator, type CompletionSessionLike, sanitizeMeta } from "../src/completion.ts";
import { enterCompactionBarrier, releaseCompactionBarrier } from "../src/omomp-shared/compact-handoff.ts";
import { type EndingSession, TerminalEndings } from "../src/terminal-lifecycle.ts";
import {
	buildNoticeMessage,
	NoticeDispatcher,
	type NoticeMessage,
	parseTerminalTitle,
	type TerminalNotice,
} from "../src/terminal-notice.ts";

class FakeSession implements CompletionSessionLike {
	readonly id: string;
	title = "Background sleep";
	displayCommand = "sleep 99";
	cwd = "/tmp/project";
	startedAt = Date.now() - 1234;
	logPath: string | undefined = "/tmp/omp-actual-terminal-fake.log";
	get terminalUrl(): string {
		return `term://${this.id}-fake`;
	}
	hasExited = false;
	exitCode: number | null = null;
	signal: string | null = null;
	failureMessage: string | null = null;
	private listeners = new Set<(s: unknown) => void>();

	constructor(id: string) {
		this.id = id;
	}

	onExit(listener: (s: unknown) => void): () => void {
		this.listeners.add(listener);
		if (this.hasExited) queueMicrotask(() => listener(this));
		return () => this.listeners.delete(listener);
	}

	exit(code: number): void {
		this.hasExited = true;
		this.exitCode = code;
		for (const l of this.listeners) l(this);
	}

	fireExitAgain(): void {
		for (const l of this.listeners) l(this);
	}
}

type Timer = { readonly due: number; readonly run: () => void };

function makeClock() {
	let now = 1_000_000;
	const timers = new Set<Timer>();
	const setTimeoutFn = (run: () => void, ms: number): Timer => {
		const timer = { due: now + ms, run };
		timers.add(timer);
		return timer;
	};
	const clearTimeoutFn = (timer: unknown) => {
		timers.delete(timer as Timer);
	};
	const flushMicrotasks = () => {
		const { promise, resolve } = Promise.withResolvers<void>();
		setImmediate(resolve);
		return promise;
	};
	return {
		nowFn: () => now,
		setTimeoutFn,
		clearTimeoutFn,
		async advance(ms: number) {
			now += ms;
			for (const timer of [...timers]) {
				if (timer.due > now || !timers.has(timer)) continue;
				timers.delete(timer);
				timer.run();
				await flushMicrotasks();
			}
		},
		async settle() {
			await flushMicrotasks();
			while (timers.size > 0) {
				for (const timer of [...timers]) {
					if (!timers.has(timer)) continue;
					timers.delete(timer);
					timer.run();
				}
				await flushMicrotasks();
			}
		},
	};
}

let clock = makeClock();

function makeCoordinator(opts: { failSends?: number; inertDispatcherTimers?: boolean } = {}) {
	clock = makeClock();
	const sent: NoticeMessage[] = [];
	const errors: unknown[] = [];
	let remainingFailures = opts.failSends ?? 0;
	const notices = new NoticeDispatcher({
		send: (message) => {
			if (remainingFailures > 0) {
				remainingFailures--;
				throw new Error("send failed");
			}
			sent.push(message);
		},
		setTimeoutFn: opts.inertDispatcherTimers ? () => 1 : clock.setTimeoutFn,
		clearTimeoutFn: opts.inertDispatcherTimers ? () => {} : clock.clearTimeoutFn,
		onSendError: (error) => errors.push(error),
	});
	const coordinator = new CompletionCoordinator({
		notices,
		debounceMs: 5,
		setTimeoutFn: clock.setTimeoutFn,
		clearTimeoutFn: clock.clearTimeoutFn,
		nowFn: clock.nowFn,
	});
	return { coordinator, sent, errors };
}

const settle = () => clock.settle();

describe("CompletionCoordinator", () => {
	it("unregistered sessions (on_exit omitted/none) never wake", async () => {
		const { coordinator, sent } = makeCoordinator();
		const s = new FakeSession("0f3c9a5d7b21");
		s.exit(0);
		coordinator.flushPending();
		await settle();
		assert.equal(sent.length, 0);
	});

	it("armed session exiting while idle sends exactly one wake", async () => {
		const { coordinator, sent } = makeCoordinator();
		const s = new FakeSession("0f3c9a5d7b21");
		coordinator.register(s);
		s.exit(0);
		await settle();
		assert.equal(sent.length, 1);
		assert.ok(sent[0]);
		assert.match(sent[0].content, /terminal_id=0f3c9a5d7b21/);
		assert.match(sent[0].content, /exit_code=0/);
		assert.equal(coordinator.recordCount, 0, "record resolved after send");
	});

	it("register handles the boundary race: session already exited when registered", async () => {
		const { coordinator, sent } = makeCoordinator();
		const s = new FakeSession("0f3c9a5d7b21");
		s.exit(3);
		coordinator.register(s);
		await settle();
		assert.equal(sent.length, 1, "completion must not be lost");
		assert.ok(sent[0]);
		assert.match(sent[0].content, /exit_code=3/);
	});

	it("exit while an observer is active is held; successful finalization suppresses the wake", async () => {
		const { coordinator, sent } = makeCoordinator();
		const s = new FakeSession("0f3c9a5d7b21");
		coordinator.register(s);
		coordinator.beginObservation("0f3c9a5d7b21", "call-1");
		s.exit(0);
		await settle();
		assert.equal(sent.length, 0, "exit held while observed");
		coordinator.markPendingTerminal("0f3c9a5d7b21", "call-1");
		coordinator.handleToolExecutionEnd("call-1", false);
		await settle();
		assert.equal(sent.length, 0, "direct delivery consumed the wake");
		assert.equal(coordinator.recordCount, 0);
	});

	it("terminal result finalized as error keeps the completion wake-eligible", async () => {
		const { coordinator, sent } = makeCoordinator();
		const s = new FakeSession("0f3c9a5d7b21");
		coordinator.register(s);
		coordinator.beginObservation("0f3c9a5d7b21", "call-1");
		s.exit(0);
		coordinator.markPendingTerminal("0f3c9a5d7b21", "call-1");
		coordinator.handleToolExecutionEnd("call-1", true);
		await settle();
		assert.equal(sent.length, 1, "wake must still fire");
	});

	it("observer released at deadline keeps the wake armed; later exit wakes once", async () => {
		const { coordinator, sent } = makeCoordinator();
		const s = new FakeSession("0f3c9a5d7b21");
		coordinator.register(s);
		coordinator.beginObservation("0f3c9a5d7b21", "call-1");
		coordinator.releaseObservation("0f3c9a5d7b21", "call-1");
		await settle();
		assert.equal(sent.length, 0);
		s.exit(0);
		await settle();
		assert.equal(sent.length, 1);
	});

	it("cancelled observation (lease cleaned via tool_execution_end) keeps the wake armed", async () => {
		const { coordinator, sent } = makeCoordinator();
		const s = new FakeSession("0f3c9a5d7b21");
		coordinator.register(s);
		coordinator.beginObservation("0f3c9a5d7b21", "call-1");
		coordinator.handleToolExecutionEnd("call-1", true);
		s.exit(0);
		await settle();
		assert.equal(sent.length, 1);
	});

	it("setOnExit none disarms an armed wake; natural exit does not notify", async () => {
		const { coordinator, sent } = makeCoordinator();
		const s = new FakeSession("0f3c9a5d7b21");
		coordinator.register(s);
		assert.equal(coordinator.setOnExit("0f3c9a5d7b21", "none", s), "disarmed");
		assert.equal(coordinator.isArmed("0f3c9a5d7b21"), false);
		s.exit(1);
		await settle();
		assert.equal(sent.length, 0);
		assert.equal(coordinator.setOnExit("0f3c9a5d7b21", "none", s), "already_none");
	});

	it("setOnExit wake arms a previously unarmed running session", async () => {
		const { coordinator, sent } = makeCoordinator();
		const s = new FakeSession("5e8d2b1c4a90");
		assert.equal(coordinator.setOnExit("5e8d2b1c4a90", "wake", s), "armed");
		assert.equal(coordinator.isArmed("5e8d2b1c4a90"), true);
		assert.equal(coordinator.setOnExit("5e8d2b1c4a90", "wake", s), "already_armed");
		s.exit(0);
		await settle();
		assert.equal(sent.length, 1);
	});

	it("setOnExit wake is too_late after the session has already exited unregistered", async () => {
		const { coordinator, sent } = makeCoordinator();
		const s = new FakeSession("e6b4c1d8a072");
		s.exit(0);
		assert.equal(coordinator.setOnExit("e6b4c1d8a072", "wake", s), "too_late");
		await settle();
		assert.equal(sent.length, 0);
	});

	it("setOnExit none after exit but before flush suppresses the wake", async () => {
		const { coordinator, sent } = makeCoordinator();
		const s = new FakeSession("a41c8e2f9d03");
		coordinator.register(s);
		s.exit(7);
		assert.equal(coordinator.setOnExit("a41c8e2f9d03", "none", s), "disarmed");
		await settle();
		assert.equal(sent.length, 0);
	});

	it("explicit kill suppresses the wake before the exit lands", async () => {
		const { coordinator, sent } = makeCoordinator();
		const s = new FakeSession("0f3c9a5d7b21");
		coordinator.register(s);
		coordinator.suppress("0f3c9a5d7b21");
		s.exit(143);
		coordinator.confirmKill("0f3c9a5d7b21");
		await settle();
		assert.equal(sent.length, 0);
		assert.equal(coordinator.recordCount, 0);
	});

	it("failed kill restores wake eligibility", async () => {
		const { coordinator, sent } = makeCoordinator();
		const s = new FakeSession("0f3c9a5d7b21");
		coordinator.register(s);
		coordinator.suppress("0f3c9a5d7b21");
		coordinator.restoreAfterFailedKill("0f3c9a5d7b21");
		s.exit(0);
		await settle();
		assert.equal(sent.length, 1);
	});

	it("shutdown cancels pending wakes and never injects stale prompts", async () => {
		const { coordinator, sent } = makeCoordinator();
		const s = new FakeSession("0f3c9a5d7b21");
		coordinator.register(s);
		s.exit(0);
		coordinator.shutdown();
		await settle();
		assert.equal(sent.length, 0);
		coordinator.reset();
		coordinator.flushPending();
		await settle();
		assert.equal(sent.length, 0);
	});

	it("simultaneous completions batch into one bounded prompt", async () => {
		const { coordinator, sent } = makeCoordinator();
		const a = new FakeSession("0f3c9a5d7b21");
		const b = new FakeSession("5e8d2b1c4a90");
		const c = new FakeSession("7b2e9d4f1a06");
		coordinator.register(a);
		coordinator.register(b);
		coordinator.register(c);
		a.exit(0);
		b.exit(1);
		c.exit(0);
		await settle();
		assert.equal(sent.length, 1, "one prompt for the batch");
		assert.ok(sent[0]);
		assert.match(sent[0].content, /terminal_id=0f3c9a5d7b21/);
		assert.match(sent[0].content, /terminal_id=5e8d2b1c4a90/);
		assert.match(sent[0].content, /terminal_id=7b2e9d4f1a06/);
	});

	it("duplicate exit callbacks and repeated flushes never duplicate wakes", async () => {
		const { coordinator, sent } = makeCoordinator();
		const s = new FakeSession("0f3c9a5d7b21");
		coordinator.register(s);
		s.exit(0);
		s.fireExitAgain();
		s.fireExitAgain();
		coordinator.flushPending();
		coordinator.flushPending();
		await settle();
		coordinator.flushPending();
		assert.equal(sent.length, 1);
	});

	it("after a wake is sent, later observations never cause another wake", async () => {
		const { coordinator, sent } = makeCoordinator();
		const s = new FakeSession("0f3c9a5d7b21");
		coordinator.register(s);
		s.exit(0);
		await settle();
		assert.equal(sent.length, 1);
		coordinator.beginObservation("0f3c9a5d7b21", "call-2");
		coordinator.markPendingTerminal("0f3c9a5d7b21", "call-2");
		coordinator.handleToolExecutionEnd("call-2", false);
		await settle();
		assert.equal(sent.length, 1);
	});

	it("a failed send is retried at the next flush and not before, still exactly once", async () => {
		const { coordinator, sent, errors } = makeCoordinator({ failSends: 1, inertDispatcherTimers: true });
		const s = new FakeSession("0f3c9a5d7b21");
		coordinator.register(s);
		s.exit(0);
		await settle();
		assert.equal(sent.length, 0);
		assert.equal(errors.length, 1);
		coordinator.flushPending();
		await settle();
		assert.equal(sent.length, 1);
		coordinator.flushPending();
		assert.equal(sent.length, 1);
	});

	it("with live dispatcher timers, a failed send is delivered exactly once by the debounce and never duplicated", async () => {
		const { coordinator, sent, errors } = makeCoordinator({ failSends: 1 });
		const s = new FakeSession("0f3c9a5d7b21");
		coordinator.register(s);
		s.exit(0);
		await settle();
		assert.equal(errors.length, 1);
		assert.equal(sent.length, 1);
		coordinator.flushPending();
		await settle();
		assert.equal(sent.length, 1, "an explicit flush after delivery must not duplicate it");
	});
	it("wake content is bounded metadata without raw output, with control chars stripped", async () => {
		const { coordinator, sent } = makeCoordinator();
		const s = new FakeSession("c9d1e6a4b82f");
		s.displayCommand = `echo \u001b[31mevil\u0007 && ${"x".repeat(500)}`;
		s.failureMessage = `bad\u001b]0;title\u0007thing ${"y".repeat(500)}`;
		coordinator.register(s);
		s.exit(2);
		await settle();
		assert.equal(sent.length, 1);
		assert.ok(sent[0]);
		const content = sent[0].content;
		assert.ok(!content.includes("\u001b"), "escape bytes stripped");
		assert.ok(!content.includes("\u0007"), "BEL stripped");
		assert.ok(content.length < 2000, `content should be bounded; got ${content.length}`);
		assert.match(content, /read term:\/\/c9d1e6a4b82f-fake/);
		assert.doesNotMatch(content, /write_stdin/);
	});
});

class ExitingTerminal implements CompletionSessionLike, EndingSession {
	readonly title = "Notice probe";
	readonly displayCommand = "sleep 1; exit 3";
	readonly cwd = "/tmp/project";
	readonly logPath = "/tmp/omp-actual-terminal-fake.log";
	readonly terminalUrl: string | undefined = undefined;
	readonly signal = null;
	readonly failureMessage = null;
	readonly startedAt: number;
	hasExited = false;
	exitCode: number | null = null;
	private readonly exitListeners = new Set<(session: unknown) => void>();

	constructor(
		readonly id: string,
		startedAt: number,
	) {
		this.startedAt = startedAt;
	}

	onExit(listener: (session: unknown) => void): () => void {
		this.exitListeners.add(listener);
		return () => this.exitListeners.delete(listener);
	}

	exit(code: number): void {
		this.hasExited = true;
		this.exitCode = code;
		for (const listener of this.exitListeners) listener(this);
	}
}

function exitNotices(sessionManager: object) {
	const clock = makeClock();
	const sent: Array<{ readonly at: number; readonly kinds: readonly string[] }> = [];
	const sender = createCompactNoticeSender({
		sendImmediate: (message) => {
			sent.push({ at: clock.nowFn(), kinds: message.details.notices.map((notice) => notice.kind) });
		},
		sessionManager: () => sessionManager,
		nowFn: clock.nowFn,
		setTimeoutFn: clock.setTimeoutFn,
	});
	const notices = new NoticeDispatcher({
		setTimeoutFn: clock.setTimeoutFn,
		clearTimeoutFn: clock.clearTimeoutFn,
		send: (message) => sender.send(message),
	});
	const coordinator = new CompletionCoordinator({
		nowFn: clock.nowFn,
		setTimeoutFn: clock.setTimeoutFn,
		clearTimeoutFn: clock.clearTimeoutFn,
		notices,
	});
	const endings = new TerminalEndings(notices);
	const terminal = new ExitingTerminal("0f3c9a5d7b21", clock.nowFn());
	endings.track(terminal);
	coordinator.register(terminal);
	notices.agentStarted();
	return {
		sent,
		terminal,
		advance: (ms: number) => clock.advance(ms),
		end() {
			endings.stop();
			coordinator.shutdown();
			notices.stop();
		},
	};
}

describe("one terminal's exit notices", () => {
	it("reach omp in different milliseconds when the abnormal return and the wake come due in one", async () => {
		const run = exitNotices({});
		run.terminal.exit(3);
		await run.advance(250);
		await run.advance(1);

		assert.deepEqual(run.sent, [
			{ at: 1_000_250, kinds: ["abnormal_return"] },
			{ at: 1_000_251, kinds: ["exit_wake"] },
		]);
		run.end();
	});

	it("reach omp as one message when compaction held them", async () => {
		const sessionManager = {};
		const run = exitNotices(sessionManager);
		enterCompactionBarrier(sessionManager);
		run.terminal.exit(3);
		await run.advance(250);
		await run.advance(1);
		assert.deepEqual(run.sent, []);

		releaseCompactionBarrier(sessionManager);
		assert.deepEqual(run.sent, [{ at: 1_000_251, kinds: ["abnormal_return", "exit_wake"] }]);
		run.end();
	});
});

describe("buildNoticeMessage", () => {
	it("includes every terminal and groups multiple reasons under one heading", () => {
		const ids = Array.from({ length: 40 }, () => randomBytes(6).toString("hex"));
		const notices: TerminalNotice[] = ids.map((terminalId, i) => ({
			identity: { terminalId, title: `Job ${i + 1}`, logPath: `/tmp/log-${i + 1}.log`, terminalUrl: `term://${terminalId}-fake` },
			body: { kind: "exit_wake", command: `job ${i + 1}`, cwd: "/tmp", elapsedMs: 1000, exitCode: 0, signal: null, failure: null },
		}));
		const job40 = notices[39];
		assert.ok(job40);
		notices.push({ identity: job40.identity, body: { kind: "abnormal_return", command: "job 40", reason: "failed" } });
		const msg = buildNoticeMessage(notices);
		assert.equal(msg.details.notices.length, 41);
		assert.deepEqual(
			msg.details.notices.slice(39).map(({ terminal_id, title, kind }) => ({ terminal_id, title, kind })),
			[
				{ terminal_id: ids[39], title: "Job 40", kind: "exit_wake" },
				{ terminal_id: ids[39], title: "Job 40", kind: "abnormal_return" },
			],
		);
		assert.equal(msg.content.split(`- terminal_id=${ids[39]} title="Job 40"`).length, 2, "one terminal heading for both notices");
		assert.match(msg.content, /on_exit wake/);
		assert.match(msg.content, /returned abnormally: failed/);
	});

	it("collapses a title's whitespace over the whole title before clamping it", () => {
		const title = `${" ".repeat(640)}x`;
		assert.equal(parseTerminalTitle(title), "x");
		const msg = buildNoticeMessage([
			{
				identity: { terminalId: "7b2e9d4f1a06", title, logPath: undefined, terminalUrl: undefined },
				body: { kind: "abnormal_return", command: "false", reason: "exit_code=1" },
			},
		]);
		assert.ok(msg.content.includes('- terminal_id=7b2e9d4f1a06 title="x"'), msg.content);
		assert.equal(msg.details.notices[0]?.title, "x");
	});
});

describe("sanitizeMeta", () => {
	it("strips C0/C1 control characters but keeps plain text", () => {
		assert.equal(sanitizeMeta("a\u0000b\u001bc\u0007d\u009fe"), "abcde");
		assert.equal(sanitizeMeta("plain text"), "plain text");
	});
});
