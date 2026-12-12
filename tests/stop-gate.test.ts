import { strict as assert } from "node:assert";
import { describe, it } from "node:test";
import type { TodoReadCounts, TodoReadResult } from "../src/omomp-shared/todo-read.ts";
import { DEFAULT_STOP_CONFIG, fillTemplate, parseStopSection, type StopConfig } from "../src/stop-config.ts";
import { parseLlmAnswer, todoVerdict } from "../src/stop-gate.ts";
import {
	NoticeDispatcher,
	type NoticeGate,
	type NoticeMessage,
	type NoticeOutcome,
	type StopInput,
	type StopVerdict,
	type TerminalNotice,
} from "../src/terminal-notice.ts";

function notice(n: number, body: TerminalNotice["body"]): TerminalNotice {
	return { identity: { jobId: `bg_${n}`, title: `t${n}`, terminalUrl: undefined, logPath: undefined }, body };
}
const unread = (n: number) => notice(n, { kind: "unread", outcome: { kind: "normal" }, returnedAgoMs: 1_800_000 });
const match = (n: number) =>
	notice(n, {
		kind: "monitor_match",
		monitor: { watch: { kind: "regex", condition: "x" }, returns: 1, maxReturns: 10, remindAfterMs: 1_200_000 },
		lines: ["x"],
		omitted: 0,
		recentMatches: 1,
	});
const abnormal = (n: number) => notice(n, { kind: "abnormal_return", command: "sh -c 'exit 3'", reason: "exit code 3" });
const exitWake = (n: number) =>
	notice(n, { kind: "exit_wake", command: "sleep 1", cwd: "/tmp", elapsedMs: 1000, exitCode: 0, signal: null, failure: null });

function firstMessage(sent: readonly NoticeMessage[]): NoticeMessage {
	const [message] = sent;
	assert.ok(message, "expected a dispatched notice message");
	return message;
}

function harness(config: StopConfig = DEFAULT_STOP_CONFIG) {
	const sent: NoticeMessage[] = [];
	const inputs: StopInput[] = [];
	const tracked = new Set<string>();
	const returned = new Set<string>();
	let collects = 0;
	let resolve: ((verdict: StopVerdict) => void) | undefined;
	let now = 0;
	const gate: NoticeGate = {
		config: () => config,
		detect: (_config, input) => {
			inputs.push(input);
			const pending = Promise.withResolvers<StopVerdict>();
			resolve = pending.resolve;
			return pending.promise;
		},
		collect: async () => {
			collects++;
			for (const id of returned) tracked.delete(id);
		},
		tracked: (id) => tracked.has(id),
		verdict: () => {},
	};
	const notices = new NoticeDispatcher({
		send: (message) => {
			sent.push(message);
		},
		gate: () => gate,
		// Each step of a test happens in a millisecond of its own.
		nowFn: () => ++now,
		setTimeoutFn: () => 1,
		clearTimeoutFn: () => {},
	});
	return {
		notices,
		sent,
		inputs,
		tracked,
		returned,
		get collects() {
			return collects;
		},
		resolveDetect(verdict: StopVerdict) {
			assert.ok(resolve, "no decision in progress");
			resolve(verdict);
		},
	};
}

describe("notice delivery around runs", () => {
	it("delivers notices into a run in progress, merged, without a stop decision", async () => {
		const h = harness();
		h.notices.agentStarted();
		h.notices.recordResponse("working");
		const first = h.notices.submit(match(1));
		const second = h.notices.submit(match(2));
		h.notices.flush();
		assert.deepEqual([await first, await second], ["delivered", "delivered"] satisfies NoticeOutcome[]);
		assert.equal(h.sent.length, 1);
		assert.equal(firstMessage(h.sent).details.notices.length, 2);
		assert.equal(h.inputs.length, 0, "stop decisions belong to stops");
		h.notices.agentStopped("final");
		assert.equal(h.inputs.length, 0, "nothing pending, nothing to decide");
	});

	it("tells the agent a batch needing no action needs neither action nor a reply", () => {
		const h = harness();
		void h.notices.submit(
			notice(1, { kind: "reclaim_due", outcome: { kind: "normal" }, lastReadAgoMs: 1_800_000, graceMs: 300_000, ttlMs: 1_800_000 }),
		);
		h.notices.flush();
		assert.match(firstMessage(h.sent).content, /No action is needed; continue the current task\. It needs no reply to the user\.$/);
	});

	it("never decides a stop that waits for background work", async () => {
		const h = harness();
		h.notices.agentStarted();
		h.notices.recordResponse("waiting for the subagent");
		void h.notices.submit(unread(1));
		h.notices.agentStopped("awaiting");
		assert.equal(h.inputs.length, 0, "no decision while awaiting background work");
		assert.equal(h.sent.length, 1);
	});

	it("a done verdict reclaims returned terminals, then only a terminal problem wakes the agent until its next run", async () => {
		const h = harness();
		h.tracked.add("bg_1").add("bg_2").add("bg_3");
		h.returned.add("bg_1");
		h.notices.agentStarted();
		h.notices.recordResponse("All done and pushed.");
		const dropped = h.notices.submit(unread(1));
		const quiet = h.notices.submit(match(2));
		h.notices.agentStopped("final");
		assert.equal(h.sent.length, 0, "nothing is sent before the decision");
		const [input] = h.inputs;
		assert.ok(input);
		assert.equal(input.lastResponse, "All done and pushed.");
		h.resolveDetect({ kind: "done", detector: "judge" });
		assert.equal(await dropped, "dropped" satisfies NoticeOutcome);
		assert.equal(await quiet, "withheld", "a running terminal's notice does not wake finished work");
		assert.equal(h.collects, 1);
		assert.equal(h.sent.length, 0);
		const wake = h.notices.submit(exitWake(2));
		h.notices.flush();
		assert.equal(await wake, "withheld");
		assert.equal(h.sent.length, 0);
		const reminder = h.notices.submit(match(2));
		const problem = h.notices.submit(abnormal(3));
		h.notices.flush();
		assert.deepEqual([await reminder, await problem], ["delivered", "delivered"]);
		assert.deepEqual(
			firstMessage(h.sent).details.notices.map((n) => n.kind),
			["monitor_match", "abnormal_return"],
		);
		assert.equal(h.inputs.length, 1);
		assert.equal(h.collects, 1);
		h.notices.agentStarted();
		const after = h.notices.submit(exitWake(2));
		h.notices.agentStopped("final");
		assert.equal(await after, "delivered");
	});

	it("a done verdict keeps the terminal problem that prompted it, though its terminal was collected", async () => {
		const h = harness();
		h.tracked.add("bg_1");
		h.returned.add("bg_1");
		h.notices.agentStarted();
		h.notices.recordResponse("All done.");
		h.notices.agentStopped("final");
		const problem = h.notices.submit(abnormal(1));
		h.notices.flush();
		h.resolveDetect({ kind: "done", detector: "judge" });
		assert.equal(await problem, "delivered");
		assert.equal(h.collects, 1);
		assert.deepEqual(
			firstMessage(h.sent).details.notices.map((n) => n.kind),
			["abnormal_return"],
		);
	});

	it("not_done and undecided deliver everything without reclaiming", async () => {
		for (const verdict of [
			{ kind: "not_done", detector: "llm" },
			{ kind: "undecided", cause: "failed", reason: { kind: "external_error", detail: "x" } },
		] as const) {
			const h = harness();
			h.tracked.add("bg_1");
			h.returned.add("bg_1");
			h.notices.agentStarted();
			h.notices.recordResponse("next I will run the tests");
			const delivered = h.notices.submit(unread(1));
			h.notices.agentStopped("final");
			h.resolveDetect(verdict);
			assert.equal(await delivered, "delivered");
			assert.equal(h.collects, 0);
			assert.equal(h.sent.length, 1);
		}
	});

	it("a run starting during the decision discards its verdict and takes the notices", async () => {
		const h = harness();
		h.tracked.add("bg_1");
		h.returned.add("bg_1");
		h.notices.agentStarted();
		h.notices.recordResponse("Done.");
		const delivered = h.notices.submit(unread(1));
		h.notices.agentStopped("final");
		h.notices.agentStarted();
		h.resolveDetect({ kind: "done", detector: "judge" });
		await Promise.resolve();
		h.notices.flush();
		assert.equal(await delivered, "delivered");
		assert.equal(h.inputs.length, 1);
		assert.equal(h.collects, 0, "the discarded done verdict reclaimed nothing");
	});

	it("stop: off drops lifecycle notices only and decides nothing", async () => {
		const h = harness({ ...DEFAULT_STOP_CONFIG, mode: "off" });
		h.notices.agentStarted();
		h.notices.recordResponse("Done.");
		const lifecycle = h.notices.submit(unread(1));
		void h.notices.submit(match(2));
		h.notices.agentStopped("final");
		assert.equal(await lifecycle, "dropped");
		assert.equal(h.inputs.length, 0);
		assert.deepEqual(
			firstMessage(h.sent).details.notices.map((n) => n.kind),
			["monitor_match"],
		);
	});

	it("the configured template shapes the injected text", () => {
		const h = harness({ ...DEFAULT_STOP_CONFIG, noticeTemplate: "{notice_count} for {terminal_count}: {instruction}" });
		void h.notices.submit(match(1));
		h.notices.flush();
		assert.match(firstMessage(h.sent).content, /^1 for 1: Handle it with tools where it bears on your work/);
	});

	it("a finished (adopted) agent is woken only by a terminal problem, which carries the rest of the batch", async () => {
		const sent: NoticeMessage[] = [];
		const notices = new NoticeDispatcher({
			send: (message) => {
				sent.push(message);
			},
			finished: () => true,
			setTimeoutFn: () => 1,
			clearTimeoutFn: () => {},
		});
		const quiet = [notices.submit(unread(1)), notices.submit(match(2)), notices.submit(exitWake(3))];
		notices.flush();
		assert.deepEqual(await Promise.all(quiet), ["withheld", "withheld", "withheld"] satisfies NoticeOutcome[]);
		assert.equal(sent.length, 0, "no turn without a terminal problem");
		const reminder = notices.submit(unread(4));
		const problem = notices.submit(abnormal(5));
		notices.flush();
		assert.deepEqual([await reminder, await problem], ["delivered", "delivered"]);
		assert.deepEqual(
			firstMessage(sent).details.notices.map((n) => n.kind),
			["unread", "abnormal_return"],
		);
	});
});

describe("stop configuration", () => {
	it("rejects unknown keys, modes and placeholders", () => {
		assert.equal(parseStopSection({ stop: "always" }).kind, "error");
		assert.equal(parseStopSection({ mode: "auto" }).kind, "error");
		assert.equal(parseStopSection({ judgePrompt: "{last_respons}" }).kind, "error");
		assert.equal(parseStopSection({ noticeTemplate: "{last_response}" }).kind, "error");
		const ok = parseStopSection({ stop: "todo", judgePrompt: 'Reply: {last_response} as { "done": true }' });
		assert.deepEqual(ok, {
			kind: "ok",
			config: { ...DEFAULT_STOP_CONFIG, mode: "todo", judgePrompt: 'Reply: {last_response} as { "done": true }' },
		});
	});

	it("substitutes in one pass, so an inserted value is never expanded", () => {
		assert.equal(fillTemplate("{a}/{b}", { a: "{b}", b: "x" }), "{b}/x");
	});
});

describe("stop detectors", () => {
	const read = (counts: TodoReadCounts): TodoReadResult => ({ kind: "ok", goal: null, openItems: [], counts });
	const zero = { pending: 0, in_progress: 0, completed: 0, abandoned: 0 };

	it("todo: done only when every item is completed or abandoned", () => {
		assert.deepEqual(todoVerdict(read({ ...zero, completed: 2, abandoned: 1 })), { kind: "done", detector: "todo" });
		assert.deepEqual(todoVerdict(read({ ...zero, completed: 2, pending: 1 })), { kind: "not_done", detector: "todo" });
		assert.deepEqual(todoVerdict(read({ ...zero, completed: 2, in_progress: 1 })), { kind: "not_done", detector: "todo" });
		assert.equal(todoVerdict(read(zero)).kind, "undecided");
		assert.equal(todoVerdict({ kind: "malformed", reason: "counts" }).kind, "undecided", "a reply without counts is malformed");
		assert.equal(todoVerdict({ kind: "no_reply" }).kind, "undecided");
	});

	it("llm: reads DONE / NOT_DONE from the first line only", () => {
		assert.equal(parseLlmAnswer("**DONE**\nall pushed"), "done");
		assert.equal(parseLlmAnswer("NOT_DONE\nDONE"), "not_done");
		assert.equal(parseLlmAnswer("It is done."), undefined);
	});
});

const programStatus = (n: number, state: "blocked" | "done" | "error", statusId = "s1") =>
	notice(n, {
		kind: "program_status",
		state,
		statusKind: state === "blocked" ? "permission" : null,
		statusId,
		app: "claude",
		title: "Run",
		message: "Allow?",
		progress: null,
	});
const terminalNotification = (n: number) =>
	notice(n, {
		kind: "terminal_notification",
		protocol: "osc9",
		title: "Build done",
		body: "",
		urgency: null,
		folded: 0,
	});

describe("protocol notices around runs", () => {
	it("stop: off still delivers program status and terminal notifications while dropping lifecycle notices", async () => {
		const h = harness({ ...DEFAULT_STOP_CONFIG, mode: "off" });
		h.notices.agentStarted();
		h.notices.recordResponse("Done.");
		const lifecycle = h.notices.submit(unread(1));
		const status = h.notices.submit(programStatus(2, "done"));
		const toast = h.notices.submit(terminalNotification(3));
		h.notices.agentStopped("final");
		assert.equal(await lifecycle, "dropped" satisfies NoticeOutcome);
		assert.deepEqual([await status, await toast], ["delivered", "delivered"] satisfies NoticeOutcome[]);
		assert.equal(h.inputs.length, 0);
		assert.deepEqual(
			firstMessage(h.sent).details.notices.map((n) => n.kind),
			["program_status", "terminal_notification"],
		);
	});

	it("after a done verdict only a program error wakes the agent, and it carries the rest of the batch", async () => {
		const h = harness();
		h.tracked.add("bg_1").add("bg_2").add("bg_3").add("bg_4");
		h.notices.agentStarted();
		h.notices.recordResponse("All done and pushed.");
		const blocked = h.notices.submit(programStatus(2, "blocked"));
		h.notices.agentStopped("final");
		assert.equal(h.sent.length, 0, "nothing is sent before the decision");
		h.resolveDetect({ kind: "done", detector: "judge" });
		assert.equal(await blocked, "withheld" satisfies NoticeOutcome);
		const done = h.notices.submit(programStatus(1, "done"));
		const toast = h.notices.submit(terminalNotification(3));
		h.notices.flush();
		assert.deepEqual([await done, await toast], ["withheld", "withheld"] satisfies NoticeOutcome[]);
		assert.equal(h.sent.length, 0, "no turn without a terminal problem");
		const reminder = h.notices.submit(terminalNotification(3));
		const problem = h.notices.submit(programStatus(4, "error"));
		h.notices.flush();
		assert.deepEqual([await reminder, await problem], ["delivered", "delivered"] satisfies NoticeOutcome[]);
		assert.deepEqual(
			firstMessage(h.sent).details.notices.map((n) => n.kind),
			["terminal_notification", "program_status"],
		);
	});

	it("a finished (adopted) agent is woken by a program error and not by program done or a terminal notification", async () => {
		const sent: NoticeMessage[] = [];
		const notices = new NoticeDispatcher({
			send: (message) => {
				sent.push(message);
			},
			finished: () => true,
			setTimeoutFn: () => 1,
			clearTimeoutFn: () => {},
		});
		const quiet = [
			notices.submit(programStatus(1, "done")),
			notices.submit(terminalNotification(2)),
			notices.submit(programStatus(3, "blocked")),
		];
		notices.flush();
		assert.deepEqual(await Promise.all(quiet), ["withheld", "withheld", "withheld"] satisfies NoticeOutcome[]);
		assert.equal(sent.length, 0);
		const toast = notices.submit(terminalNotification(4));
		const problem = notices.submit(programStatus(5, "error"));
		notices.flush();
		assert.deepEqual([await toast, await problem], ["delivered", "delivered"]);
		assert.deepEqual(
			firstMessage(sent).details.notices.map((n) => n.kind),
			["terminal_notification", "program_status"],
		);
		const body = firstMessage(sent).details.notices[1]?.body;
		assert.ok(body?.kind === "program_status");
		assert.equal(body.state, "error");
	});
});
