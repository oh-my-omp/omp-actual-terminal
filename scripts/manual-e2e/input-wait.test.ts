import { strict as assert } from "node:assert";
import { describe, it } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { CompletionCoordinator } from "../../src/completion.ts";
import { ExecSession } from "../../src/session.ts";
import { buildNoticeMessage, type NoticeAlert, NoticeDispatcher, type NoticeMessage } from "../../src/terminal-notice.ts";
import { memoryRecords } from "../../tests/harness.ts";

const encoder = new TextEncoder();

const PROMPTER = [
	"process.stdin.setRawMode(true);",
	"setTimeout(() => process.stdout.write('Proceed? [Y/n] '), 50);",
	"process.stdin.on('data', () => setTimeout(() => process.stdout.write('\\r\\nNext? [y/N] '), 50));",
].join("");

function prompter(alerts: NoticeAlert[]): ExecSession {
	return ExecSession.spawn({
		title: "Test terminal",
		agentId: "Main",
		records: memoryRecords,
		shell: "node",
		command: [process.execPath, "-e", PROMPTER],
		cwd: process.cwd(),
		env: { ...process.env },
		inputWait: { quietMs: 150, onAlert: (alert) => alerts.push(alert) },
	});
}

async function close(session: ExecSession): Promise<void> {
	session.kill("SIGKILL");
	await session.outputClosed.closed();
	await session.release();
}

describe("session input-wait alerts", () => {
	it("alerts once for an unseen prompt, again for a new prompt, and goes stale once a result shows it", async (t) => {
		const alerts: NoticeAlert[] = [];
		const session = prompter(alerts);
		t.after(() => close(session));
		await delay(600);
		assert.equal(alerts.length, 1, "one alert per prompt screen");
		assert.equal(session.hasExited, false, "alert arrives while the terminal is open");
		const [first] = alerts;
		assert.ok(first?.notice.body.kind === "input_wait");
		assert.equal(first.notice.body.prompt, "inline");
		assert.deepEqual(first.notice.body.lines, ["Proceed? [Y/n]"]);
		assert.match(buildNoticeMessage([first.notice]).content, /appears to be waiting for input/);
		assert.equal(first.notice.identity.terminalId, session.id);
		assert.equal(first.current(), true);

		session.write(encoder.encode("y"));
		await delay(600);
		assert.equal(alerts.length, 2);
		assert.equal(first.current(), false, "a newer screen replaces the old alert");
		const second = alerts[1];
		assert.ok(second?.notice.body.kind === "input_wait");
		assert.deepEqual(second.notice.body.lines.at(-1), "Next? [y/N]");

		await session.collect({ deadlineMs: Date.now() });
		assert.equal(second.current(), false, "a consuming observation showed the prompt");
	});

	it("stays silent when the attached tool result shows the prompt", async (t) => {
		const alerts: NoticeAlert[] = [];
		const session = prompter(alerts);
		t.after(() => close(session));
		const result = await session.collect({ deadlineMs: Date.now() + 500 });
		assert.ok(result.kind === "screen" && result.observation.kind === "rendered");
		assert.match(result.observation.text, /Proceed\? \[Y\/n\]/);
		await delay(500);
		assert.equal(alerts.length, 0);
	});

	it("leaves a prompt to the blocked status that announced it, and alerts again once the status is cleared", async (t) => {
		const inputAlerts: NoticeAlert[] = [];
		const protocolAlerts: NoticeAlert[] = [];
		const program = [
			"process.stdin.setRawMode(true);",
			"process.stdout.write('\\x1b]7501;state=blocked:kind=question:app=claude\\x07Continue? [Y/n] ');",
			"process.stdin.on('data', () => process.stdout.write('\\x1b]7501;state=clear\\x07\\r\\nOverwrite? [Y/n] '));",
		].join("");
		const session = ExecSession.spawn({
			title: "Test terminal",
			agentId: "Main",
			records: memoryRecords,
			shell: "node",
			command: [process.execPath, "-e", program],
			cwd: process.cwd(),
			env: { ...process.env },
			inputWait: { quietMs: 150, onAlert: (alert) => inputAlerts.push(alert) },
			onProtocolAlert: (alert) => protocolAlerts.push(alert),
		});
		t.after(() => close(session));
		await delay(800);
		assert.equal(inputAlerts.length, 0, "the blocked status owns the screen");
		assert.deepEqual(
			protocolAlerts.map(({ notice }) => notice.body.kind),
			["program_status"],
		);
		const [status] = protocolAlerts;
		assert.ok(status?.notice.body.kind === "program_status");
		assert.equal(status.notice.body.state, "blocked");
		assert.equal(status.notice.body.statusKind, "question");
		assert.equal(status.notice.body.app, "claude");
		assert.deepEqual(
			session.protocolSummary().statuses.map(({ app, state, statusKind }) => ({ app, state, statusKind })),
			[{ app: "claude", state: "blocked", statusKind: "question" }],
		);

		session.write(encoder.encode("y"));
		await delay(800);
		assert.deepEqual(session.protocolSummary().statuses, []);
		assert.equal(inputAlerts.length, 1, "once cleared, the heuristic alerts for the new prompt");
		const [input] = inputAlerts;
		assert.ok(input?.notice.body.kind === "input_wait");
		assert.deepEqual(input.notice.body.lines.at(-1), "Overwrite? [Y/n]");
		assert.equal(protocolAlerts.length, 1, "no second protocol alert for the same program");
	});

	it("alerts through the coordinator while a non-matching monitor watches the same session", async (t) => {
		const delivered: NoticeMessage[] = [];
		const coordinator = new CompletionCoordinator({
			notices: new NoticeDispatcher({
				send: (message) => {
					delivered.push(message);
				},
				debounceMs: 5,
			}),
		});
		const session = ExecSession.spawn({
			title: "Test terminal",
			agentId: "Main",
			records: memoryRecords,
			shell: "node",
			command: [process.execPath, "-e", PROMPTER],
			cwd: process.cwd(),
			env: { ...process.env },
			inputWait: { quietMs: 150, onAlert: (alert) => coordinator.alertNotice(alert) },
		});
		t.after(async () => {
			coordinator.shutdown();
			await close(session);
		});
		await coordinator.startMonitor(session, { condition: "NEVER_PRINTED" });
		await delay(600);
		assert.equal(session.hasExited, false, "alert arrives while the terminal is open");
		assert.deepEqual(
			delivered
				.flatMap((m) => m.details.notices)
				.map(({ body }) => {
					assert.ok(body.kind === "input_wait");
					return body.lines.at(-1);
				}),
			["Proceed? [Y/n]"],
		);
		assert.equal(coordinator.monitorStatus(session.id)?.returns, 0);
	});
});
