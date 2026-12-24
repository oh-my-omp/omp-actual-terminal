import { strict as assert } from "node:assert";
import { describe, it } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { CompletionCoordinator } from "../../src/completion.ts";
import type { ScreenJudge, ScreenVerdict } from "../../src/screen-judge.ts";
import { ExecSession } from "../../src/session.ts";
import { NoticeDispatcher, type NoticeMessage } from "../../src/terminal-notice.ts";
import { memoryRecords } from "../../tests/harness.ts";

const encoder = new TextEncoder();

async function terminalSession(): Promise<ExecSession> {
	const session = ExecSession.spawn({
		title: "Test terminal",
		agentId: "Main",
		records: memoryRecords,
		shell: "node",
		command: [
			process.execPath,
			"-e",
			"process.stdin.setRawMode(true); process.stdout.write('READY\\r\\n'); process.stdin.on('data', b => { if (b.toString().includes('EXIT')) process.stdout.write('LAST MATCH', () => process.exit(4)); else process.stdout.write(b.toString().replace(/\\n/g, '\\r\\n')); });",
		],
		cwd: process.cwd(),
		env: { ...process.env },
	});
	const ready = await session.collect({ deadlineMs: Date.now() + 3000 });
	assert.equal(ready.kind, "screen");
	if (ready.kind === "screen" && ready.observation.kind === "rendered") assert.match(ready.observation.text, /READY/);
	return session;
}

async function readySession(): Promise<ExecSession> {
	const session = ExecSession.spawn({
		title: "Test terminal",
		agentId: "Main",
		records: memoryRecords,
		shell: "node",
		command: [
			process.execPath,
			"-e",
			"process.stdin.setRawMode(true); process.stdout.write('READY\\r\\n'); process.stdin.on('data', b => process.stdout.write(b.toString().replace(/\\n/g, '\\r\\n')));",
		],
		cwd: process.cwd(),
		env: { ...process.env },
	});
	for (let attempt = 0; attempt < 150 && !session.liveSnapshot()?.text.includes("READY"); attempt++) await delay(20);
	assert.match(session.liveSnapshot()?.text ?? "", /READY/);
	return session;
}

async function close(session: ExecSession): Promise<void> {
	session.kill("SIGKILL");
	await session.outputClosed.closed();
	await session.release();
}

describe("monitor source and delivery", () => {
	it("counts successful returns only and retries a failed batch without losing process output", async (t) => {
		const session = await terminalSession();
		const failed = Promise.withResolvers<void>();
		const delivered = Promise.withResolvers<NoticeMessage>();
		let attempts = 0;
		const coordinator = new CompletionCoordinator({
			notices: new NoticeDispatcher({
				send: (message) => {
					if (++attempts === 1) {
						failed.resolve();
						throw new Error("queue unavailable");
					}
					delivered.resolve(message);
				},
				debounceMs: 5,
				onSendError: () => {
					throw new Error("UI also unavailable");
				},
			}),
		});
		t.after(async () => {
			coordinator.shutdown();
			await close(session);
		});
		await coordinator.startMonitor(session, { condition: "MATCH", maxReturns: 1 });
		session.write(encoder.encode("MATCH one\n"));
		await failed.promise;
		assert.equal(coordinator.monitorStatus(session.id)?.returns, 0);
		coordinator.flushPending();
		const message = await delivered.promise;
		await delay(0);
		assert.equal(attempts, 2);
		const [notice] = message.details.notices;
		assert.ok(notice);
		const { body } = notice;
		assert.ok(body.kind === "monitor_match");
		assert.equal(body.monitor.returns, 0, "the payload describes returns before this delivery");
		assert.deepEqual(body.lines, ["MATCH one"]);
		assert.match(message.content, /limit reached/);
		assert.equal(coordinator.monitorStatus(session.id), undefined);
		const output = await session.collect({ deadlineMs: Date.now() });
		assert.ok(
			output.kind === "screen" && output.observation.kind === "rendered",
			`ordinary observation was consumed: ${JSON.stringify(output)}`,
		);
		assert.match(output.observation.text, /MATCH one/);
	});

	it("merges final partial terminal output with End and consumes exactly the matching ordinary wake", async (t) => {
		const session = await terminalSession();
		const delivered = Promise.withResolvers<NoticeMessage>();
		const messages: NoticeMessage[] = [];
		const coordinator = new CompletionCoordinator({
			notices: new NoticeDispatcher({
				send: (message) => {
					messages.push(message);
					delivered.resolve(message);
				},
				debounceMs: 5,
			}),
		});
		t.after(async () => {
			coordinator.shutdown();
			await close(session);
		});
		coordinator.register(session);
		await coordinator.startMonitor(session, { condition: "MATCH" });
		session.write(encoder.encode("EXIT\n"));
		const message = await delivered.promise;
		await delay(0);
		coordinator.flushPending();
		await delay(300);
		assert.equal(session.hasExited, true, "terminal closed before the End notice");
		assert.equal(messages.length, 1, "End notice delivered exactly once");
		const notices = messages.flatMap((item) => item.details.notices);
		assert.deepEqual(
			notices.map((notice) => notice.kind),
			["monitor_end"],
		);
		const [notice] = message.details.notices;
		assert.ok(notice);
		const { body } = notice;
		assert.ok(body.kind === "monitor_end");
		assert.equal(body.exitCode, 4);
		assert.equal(body.monitor.returns, 0);
		assert.deepEqual(body.lines, ["LAST MATCH"]);
		assert.match(message.content, /LAST MATCH/);
		assert.equal(coordinator.monitorStatus(session.id), undefined);
	});

	it("reminds once per silent period with the current screen, and a delivered match starts a new period", async (t) => {
		const session = await readySession();
		const messages: NoticeMessage[] = [];
		const coordinator = new CompletionCoordinator({
			notices: new NoticeDispatcher({
				send: (message) => {
					messages.push(message);
				},
				debounceMs: 5,
			}),
		});
		t.after(async () => {
			coordinator.shutdown();
			await close(session);
		});
		const started = Date.now();
		const status = await coordinator.startMonitor(session, { condition: "MATCH", remindAfterMs: 600 });
		assert.equal(status.remind_after_ms, 600);
		await delay(350);
		session.write(encoder.encode("MATCH early\n"));
		await delay(600);
		assert.deepEqual(
			messages.flatMap((m) => m.details.notices).map((n) => n.kind),
			["monitor_match"],
		);
		await delay(500);
		assert.deepEqual(
			messages.flatMap((m) => m.details.notices).map((n) => n.kind),
			["monitor_match", "monitor_silent"],
		);
		const reminder = messages[1];
		assert.ok(reminder);
		const [notice] = reminder.details.notices;
		assert.ok(notice);
		const { body } = notice;
		assert.ok(body.kind === "monitor_silent");
		assert.ok(body.silentMs >= 600 && Date.now() - started >= 1200);
		assert.equal(body.monitor.returns, 1, "a reminder is not a return");
		assert.match(reminder.content, /has not returned for/);
		assert.match(reminder.content, /MATCH early/, "the reminder quotes the current screen");
		await delay(900);
		assert.deepEqual(
			messages.flatMap((m) => m.details.notices).map((n) => n.kind),
			["monitor_match", "monitor_silent"],
			"one reminder per silent period",
		);
		assert.deepEqual(coordinator.monitorStatus(session.id), {
			watch: { kind: "regex", condition: "MATCH" },
			returns: 1,
			max_returns: 10,
			remind_after_ms: 600,
		});
	});

	it("rejects an invalid remind_after_ms without replacing the existing monitor", async (t) => {
		const session = await readySession();
		const coordinator = new CompletionCoordinator({ notices: new NoticeDispatcher({ send: () => {} }) });
		t.after(async () => {
			coordinator.shutdown();
			await close(session);
		});
		await coordinator.startMonitor(session, { condition: "KEEP" });
		for (const remindAfterMs of [0, 1.5, 2 ** 31]) {
			await assert.rejects(coordinator.startMonitor(session, { remindAfterMs }), /invalid_remind_after_ms/);
		}
		assert.deepEqual(coordinator.monitorStatus(session.id), {
			watch: { kind: "regex", condition: "KEEP" },
			returns: 0,
			max_returns: 10,
			remind_after_ms: 1_200_000,
		});
	});
});

describe("judge monitor", () => {
	interface Judged {
		readonly intent: string;
		readonly screen: string;
		readonly signal: AbortSignal;
	}
	function stubJudge(verdict: (judged: Judged) => Promise<ScreenVerdict> | ScreenVerdict, available = true) {
		const judged: Judged[] = [];
		const judge: ScreenJudge = {
			available: () => available,
			judge: async (intent, screen, signal) => {
				const call = { intent, screen, signal };
				judged.push(call);
				return verdict(call);
			},
		};
		return { judge, judged };
	}
	const kinds = (messages: readonly NoticeMessage[]) => messages.flatMap((m) => m.details.notices).map((n) => n.kind);

	it("validates judge parameters and needs a judge model", async (t) => {
		const session = await readySession();
		const { judge } = stubJudge(() => ({ kind: "not_met" }));
		const coordinator = new CompletionCoordinator({ notices: new NoticeDispatcher({ send: () => {} }), judge: () => judge });
		const unavailable = new CompletionCoordinator({
			notices: new NoticeDispatcher({ send: () => {} }),
			judge: () => stubJudge(() => ({ kind: "met" }), false).judge,
		});
		t.after(async () => {
			coordinator.shutdown();
			unavailable.shutdown();
			await close(session);
		});
		await assert.rejects(coordinator.startMonitor(session, { judge: "ready", condition: "R" }), /invalid_judge:/);
		await assert.rejects(coordinator.startMonitor(session, { judge: "  " }), /invalid_judge:/);
		await assert.rejects(coordinator.startMonitor(session, { judgeIntervalMs: 1000 }), /invalid_judge_interval_ms/);
		for (const judgeIntervalMs of [0, 1.5, 2 ** 31]) {
			await assert.rejects(coordinator.startMonitor(session, { judge: "ready", judgeIntervalMs }), /invalid_judge_interval_ms/);
		}
		await assert.rejects(unavailable.startMonitor(session, { judge: "ready" }), /judge_unavailable/);
		await assert.rejects(
			new CompletionCoordinator({ notices: new NoticeDispatcher({ send: () => {} }) }).startMonitor(session, { judge: "ready" }),
			/judge_unavailable/,
		);
		const status = await coordinator.startMonitor(session, { judge: " the server is ready " });
		assert.deepEqual(status.watch, { kind: "judge", intent: "the server is ready", interval_ms: 60_000 });
	});

	it("judges only new screens, stays silent while not met and returns each met screen", async (t) => {
		const session = await readySession();
		const messages: NoticeMessage[] = [];
		const { judge, judged } = stubJudge(({ screen }) => ({ kind: screen.includes("listening") ? "met" : "not_met" }));
		const coordinator = new CompletionCoordinator({
			notices: new NoticeDispatcher({
				send: (message) => {
					messages.push(message);
				},
				debounceMs: 5,
			}),
			judge: () => judge,
		});
		t.after(async () => {
			coordinator.shutdown();
			await close(session);
		});
		await coordinator.startMonitor(session, { judge: "the server accepts requests", judgeIntervalMs: 100, maxReturns: 2 });
		await delay(350);
		assert.equal(judged.length, 0, "the screen shown when the monitor started is not judged");
		session.write(encoder.encode("starting workers\n"));
		await delay(350);
		assert.equal(judged.length, 1, "an unchanged screen is judged once");
		const [firstJudgment] = judged;
		assert.ok(firstJudgment);
		assert.equal(firstJudgment.intent, "the server accepts requests");
		assert.match(firstJudgment.screen, /READY\nstarting workers/);
		assert.deepEqual(kinds(messages), [], "not met is silent");
		session.write(encoder.encode("listening on :8080\n"));
		await delay(350);
		assert.deepEqual(kinds(messages), ["monitor_judge_match"]);
		const [firstMatch] = messages;
		assert.ok(firstMatch);
		const [notice] = firstMatch.details.notices;
		assert.ok(notice);
		const { body } = notice;
		assert.ok(body.kind === "monitor_judge_match");
		assert.deepEqual(body.screenLines, ["READY", "starting workers", "listening on :8080"]);
		assert.match(firstMatch.content, /meets intent "the server accepts requests"/);
		assert.equal(coordinator.monitorStatus(session.id)?.returns, 1);
		session.write(encoder.encode("GET /health 200\n"));
		await delay(350);
		assert.deepEqual(kinds(messages), ["monitor_judge_match", "monitor_judge_match"], "a changed screen still met returns again");
		const lastMatch = messages[1];
		assert.ok(lastMatch);
		assert.match(lastMatch.content, /limit reached/);
		assert.equal(coordinator.monitorStatus(session.id), undefined);
	});

	it("ends the monitor with a failure notice when a judgment fails", async (t) => {
		const session = await readySession();
		const messages: NoticeMessage[] = [];
		const { judge, judged } = stubJudge(() => ({ kind: "failed", detail: "quota exhausted" }));
		const coordinator = new CompletionCoordinator({
			notices: new NoticeDispatcher({
				send: (message) => {
					messages.push(message);
				},
				debounceMs: 5,
			}),
			judge: () => judge,
		});
		t.after(async () => {
			coordinator.shutdown();
			await close(session);
		});
		await coordinator.startMonitor(session, { judge: "the build passed", judgeIntervalMs: 100 });
		session.write(encoder.encode("compiling\n"));
		await delay(400);
		assert.deepEqual(kinds(messages), ["monitor_judge_failed"]);
		const [failure] = messages;
		assert.ok(failure);
		assert.match(failure.content, /monitor judge failed, monitor ended: quota exhausted/);
		assert.equal(coordinator.monitorStatus(session.id), undefined);
		session.write(encoder.encode("more output\n"));
		await delay(300);
		assert.equal(judged.length, 1, "an ended monitor judges no more");
	});

	it("aborts an in-flight judgment at End and delivers only End", async (t) => {
		const session = await terminalSession();
		const messages: NoticeMessage[] = [];
		const answer = Promise.withResolvers<ScreenVerdict>();
		const { judge, judged } = stubJudge(() => answer.promise);
		const coordinator = new CompletionCoordinator({
			notices: new NoticeDispatcher({
				send: (message) => {
					messages.push(message);
				},
				debounceMs: 5,
			}),
			judge: () => judge,
		});
		t.after(async () => {
			coordinator.shutdown();
			await close(session);
		});
		await coordinator.startMonitor(session, { judge: "the job finished", judgeIntervalMs: 100 });
		session.write(encoder.encode("working\n"));
		for (let attempt = 0; attempt < 50 && judged.length === 0; attempt++) await delay(20);
		assert.equal(judged.length, 1);
		session.write(encoder.encode("EXIT\n"));
		for (let attempt = 0; attempt < 100 && messages.length === 0; attempt++) await delay(20);
		const [inFlight] = judged;
		assert.ok(inFlight);
		assert.equal(inFlight.signal.aborted, true);
		answer.resolve({ kind: "met" });
		await delay(200);
		assert.equal(session.hasExited, true, "terminal closed before the End notice");
		assert.equal(messages.length, 1, "End notice delivered exactly once");
		assert.deepEqual(kinds(messages), ["monitor_end"]);
	});
});
