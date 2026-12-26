import { setDefaultTimeout } from "bun:test";
import { strict as assert } from "node:assert";
import { mkdtempSync, rmSync } from "node:fs";
import { describe, it } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { CompletionCoordinator } from "../src/completion.ts";
import { MonitorError, type MonitorSession, MonitorSubscription } from "../src/monitor-subscription.ts";
import { ExecSession } from "../src/session.ts";
import { IS_WINDOWS } from "../src/shell.ts";
import { NoticeDispatcher, type NoticeOutcome } from "../src/terminal-notice.ts";
import { type TerminalLineSubscription, TerminalScreen } from "../src/terminal-screen.ts";

setDefaultTimeout(60_000);

const encoder = new TextEncoder();

async function renderedDelta(cols: number, rows: number, before: string, after: string | readonly string[]): Promise<string[]> {
	const screen = new TerminalScreen(cols, rows, () => {});
	let handle: TerminalLineSubscription | undefined;
	const lines: string[] = [];
	try {
		screen.write(encoder.encode(before));
		screen.project();
		assert.equal(
			screen.subscribeLines(
				() => true,
				(batch) => lines.push(...batch),
				(source) => {
					handle = source;
					return true;
				},
			),
			"accepted",
		);
		for (const chunk of typeof after === "string" ? [after] : after) screen.write(encoder.encode(chunk));
		assert.ok(handle);
		handle.finish();
		return lines;
	} finally {
		handle?.cancel();
		screen.release();
	}
}

describe("monitor source and delivery", () => {
	it("does not replay old screen survivors when a burst trims the first baseline row", async () => {
		const fresh = Array.from({ length: 481 }, (_, index) => `NEW${index}`);
		assert.deepEqual(await renderedDelta(500, 5, "OLD0\r\nOLD1\r\nOLD2\r\nOLD3\r\nOLD4", `\r\n${fresh.join("\r\n")}`), fresh);
	});

	it("joins changed wrapped rows and preserves distinct equal-text new lines", async () => {
		assert.deepEqual(await renderedDelta(5, 3, "", "1234KEYWORD"), ["1234KEYWORD"]);
		assert.deepEqual(await renderedDelta(20, 3, "", "same\r\nsame"), ["same", "same"]);
	});

	it("suppresses same-content erase/redraw but reports actual erased text", async () => {
		assert.deepEqual(await renderedDelta(20, 3, "STATIC\r\nNEXT", "\x1b[2J\x1b[HSTATIC\r\nNEXT"), []);
		assert.deepEqual(await renderedDelta(20, 3, "STATIC\r\nNEXT", "\x1b[2J"), ["", ""]);
		assert.deepEqual(await renderedDelta(20, 3, "", "\n"), [], "cursor-only movement is not a rendered text change");
		assert.deepEqual(await renderedDelta(20, 2, "", "\n\n"), [""], "a newly scrolled blank row has a new identity");
	});

	it("separates history erase, buffer reset and alternate-screen padding", async () => {
		const old = Array.from({ length: 20 }, (_, index) => `OLD${index}`).join("\r\n");
		assert.deepEqual(await renderedDelta(20, 3, old, "\x1b[3J"), []);
		assert.deepEqual(await renderedDelta(20, 3, old, "\x1bcRESET"), ["RESET"]);
		assert.deepEqual(await renderedDelta(20, 3, "OLD", "\x1b[?1049h\x1b[HALT"), ["ALT"]);
		assert.deepEqual(await renderedDelta(20, 3, "OLD\x1b[?1049h\x1b[HALT", "\x1b[?1049l\r\nNEW"), ["NEW"]);
	});

	it("reports alternate-screen rows overwritten after a bare CR or a cursor move, once, across write boundaries", async () => {
		const enter = "\x1b[?1049h\x1b[H";
		assert.deepEqual(await renderedDelta(40, 3, enter, "Setting up x ...\rAPT_EXIT=0\rprompt# "), [
			"Setting up x ...",
			"APT_EXIT=0 x ...",
			"prompt# =0 x ...",
		]);
		assert.deepEqual(await renderedDelta(40, 3, enter, ["MARK=1\r", "overwritten"]), ["MARK=1", "overwritten"]);
		assert.deepEqual(await renderedDelta(40, 3, enter, "SAME\rSAME\rSAME"), ["SAME"], "an unchanged row is not reported again");
		assert.deepEqual(await renderedDelta(40, 3, enter, "line\r\nnext"), ["line", "next"], "CR LF needs no sample");
		assert.deepEqual(await renderedDelta(40, 3, enter, "MARK=2\x1b[Hoverwritten"), ["MARK=2", "overwritten"]);
		assert.deepEqual(await renderedDelta(40, 3, enter, "\x1b[3;1HMARK=3\x1b[3;1H\n\x1b[Aoverwritten"), ["MARK=3", "", "overwritten"]);
	});

	it("rolls back an accepted source tap when its publication callback throws", async () => {
		const screen = new TerminalScreen(20, 3, () => {});
		let called = false;
		try {
			assert.throws(
				() =>
					screen.subscribeLines(
						() => true,
						() => {
							called = true;
						},
						() => {
							throw new Error("publication failed");
						},
					),
				/publication failed/,
			);
			screen.write(encoder.encode("MATCH"));
			await delay(80);
			assert.equal(called, false);
		} finally {
			screen.release();
		}
	});

	it("prefers pending matches over a due reminder and serializes End after an in-flight reminder", async () => {
		const fake: MonitorSession = {
			id: "0f3c9a5d7b21",
			title: "Pending monitor",
			hasExited: false,
			exitCode: null,
			signal: null,
			terminalUrl: "term://fake",
			logPath: "/tmp/fake.log",
			lastOutputAt: Date.now(),
			liveSnapshot: () => undefined,
			subscribeMonitor: async () => "accepted",
		};
		const sent: string[] = [];
		const reminderStarted = Promise.withResolvers<void>();
		const reminderDelivered = Promise.withResolvers<NoticeOutcome>();
		const matchStarted = Promise.withResolvers<void>();
		const ended = Promise.withResolvers<void>();
		const finished: boolean[] = [];
		const subscription = new MonitorSubscription(
			fake,
			{ kind: "regex", source: "M", regex: /M/ },
			10,
			40,
			() => undefined,
			(notice) => {
				sent.push(notice.body.kind);
				if (notice.body.kind === "monitor_silent") {
					reminderStarted.resolve();
					return reminderDelivered.promise;
				}
				matchStarted.resolve();
				return Promise.resolve("delivered");
			},
			(sub, completed) => {
				finished.push(completed);
				sub.cancel();
				ended.resolve();
			},
			() => true,
		);
		subscription.startReminder();
		subscription.lines(["M pending"]);
		await matchStarted.promise;
		assert.deepEqual(sent, ["monitor_match"], "the reminder fell due while a match was pending");
		await reminderStarted.promise;
		assert.deepEqual(sent, ["monitor_match", "monitor_silent"]);
		subscription.end();
		assert.deepEqual(finished, [], "End waits for the already submitted notice");
		reminderDelivered.resolve("delivered");
		await ended.promise;
		assert.deepEqual(sent, ["monitor_match", "monitor_silent", "monitor_end"]);
		assert.deepEqual(finished, [true]);
		subscription.cancel();
	});

	it("a withheld return ends the monitor and consumes its terminal's wake", async () => {
		const fake: MonitorSession = {
			id: "0f3c9a5d7b21",
			title: "Finished monitor",
			hasExited: false,
			exitCode: null,
			signal: null,
			terminalUrl: "term://fake",
			logPath: "/tmp/fake.log",
			lastOutputAt: Date.now(),
			liveSnapshot: () => undefined,
			subscribeMonitor: async () => "accepted",
		};
		const sent: string[] = [];
		const ended = Promise.withResolvers<boolean>();
		const subscription = new MonitorSubscription(
			fake,
			{ kind: "regex", source: "M", regex: /M/ },
			10,
			1_200_000,
			() => undefined,
			(notice) => {
				sent.push(notice.body.kind);
				return Promise.resolve("withheld");
			},
			(sub, completed) => {
				sub.cancel();
				ended.resolve(completed);
			},
			() => true,
		);
		subscription.lines(["M first"]);
		assert.equal(await ended.promise, true, "ended, consuming the ordinary wake");
		subscription.lines(["M second"]);
		await delay(400);
		assert.deepEqual(sent, ["monitor_match"], "nothing more is submitted after the monitor ended");
	});
});

describe("monitor start on a terminal that has already exited", { skip: IS_WINDOWS }, () => {
	it("is refused with job_not_running and leaves no monitor behind", async (t) => {
		const dir = mkdtempSync("/tmp/omp-monitor-");
		const session = ExecSession.spawn({
			title: "Exited probe",
			agentId: "Main",
			records: () => ({ kind: "directory", dir }),
			shell: "bash",
			command: [process.execPath, "-e", "process.exit(0)"],
			cwd: dir,
			env: process.env,
		});
		const exited = Promise.withResolvers<void>();
		session.onExit(() => exited.resolve());
		try {
			assert.equal(session.failureMessage, null, "spawn must succeed");
			await exited.promise;
			t.after(() => rmSync(dir, { recursive: true, force: true }));
			assert.equal(session.hasExited, true);
			const coordinator = new CompletionCoordinator({ notices: new NoticeDispatcher({ send: () => {} }) });
			const failure = await coordinator.startMonitor(session).then(
				() => undefined,
				(error: unknown) => error,
			);
			assert.ok(failure instanceof MonitorError);
			assert.equal(failure.code, "job_not_running");
			assert.equal(coordinator.monitorStatus(session.id), undefined);
		} finally {
			await session.release();
		}
	});
});
