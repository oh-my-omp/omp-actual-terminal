import { strict as assert } from "node:assert";
import { describe, it, type TestContext } from "node:test";

import {
	APP_MAX,
	MESSAGE_MAX,
	NOTIFICATION_BODY_MAX,
	NOTIFICATION_BURST,
	NOTIFICATION_REPEAT_MS,
	NOTIFICATION_WINDOW_MS,
	type ProtocolWakeBody,
	protocolSummaryLines,
	STATUS_ID_MAX,
	TerminalProtocolState,
	TITLE_MAX,
} from "../src/terminal-protocol-state.ts";
import { TerminalScreen } from "../src/terminal-screen.ts";

const encoder = new TextEncoder();
const base64 = (text: string) => Buffer.from(text).toString("base64");

interface Wake {
	readonly body: ProtocolWakeBody;
	readonly current: () => boolean;
}

interface Timer {
	readonly cb: () => void;
	readonly ms: number;
	cleared: boolean;
}

interface Harness {
	readonly state: TerminalProtocolState;
	readonly screen: TerminalScreen;
	readonly wakes: Wake[];
	readonly timers: Timer[];
	readonly clock: { now: number };
	readonly attachment: { attached: boolean };
	write(text: string): void;
	fire(): void;
}

function harness(t: TestContext): Harness {
	const wakes: Wake[] = [];
	const timers: Timer[] = [];
	const clock = { now: 1_000_000 };
	const attachment = { attached: false };
	const state = new TerminalProtocolState({
		onWake: (body, current) => wakes.push({ body, current }),
		attached: () => attachment.attached,
		now: () => clock.now,
		setTimeoutFn: (cb, ms) => {
			const timer: Timer = { cb, ms, cleared: false };
			timers.push(timer);
			return timer;
		},
		clearTimeoutFn: (handle) => {
			(handle as Timer).cleared = true;
		},
	});
	const screen = new TerminalScreen(80, 4, () => {});
	t.after(() => screen.release());
	screen.onProtocolEvent((event) => state.apply(event));
	return {
		state,
		screen,
		wakes,
		timers,
		clock,
		attachment,
		write: (text) => screen.write(encoder.encode(text)),
		fire: () => {
			const live = timers.filter((timer) => !timer.cleared);
			assert.equal(live.length, 1, "exactly one live timer");
			live[0]!.cleared = true;
			live[0]!.cb();
		},
	};
}

const blockedOsc = (id = "", title = "Run", msg = "Allow tool run?") =>
	`\x1b]7501;state=blocked:kind=permission:app=claude${id === "" ? "" : `:id=${id}`}:title=${base64(title)}:msg=${base64(msg)}\x1b\\`;

function programBodies(wakes: readonly Wake[]) {
	return wakes.map((wake) => {
		assert.equal(wake.body.kind, "program_status");
		if (wake.body.kind !== "program_status") throw new Error("expected program_status");
		return wake.body;
	});
}

function notificationBodies(wakes: readonly Wake[]) {
	return wakes.map((wake) => {
		assert.equal(wake.body.kind, "terminal_notification");
		if (wake.body.kind !== "terminal_notification") throw new Error("expected terminal_notification");
		return wake.body;
	});
}

describe("TerminalProtocolState program status wakes", () => {
	it("wakes for a blocked status with its sanitized fields", (t) => {
		const h = harness(t);
		h.write(blockedOsc("job-1"));
		assert.equal(h.wakes.length, 1);
		assert.deepEqual(h.wakes[0]!.body, {
			kind: "program_status",
			state: "blocked",
			statusKind: "permission",
			statusId: "job-1",
			app: "claude",
			title: "Run",
			message: "Allow tool run?",
			progress: null,
		});
	});

	it("records a status reported while attached without waking", (t) => {
		const h = harness(t);
		h.attachment.attached = true;
		h.write(blockedOsc("job-1"));
		assert.deepEqual(h.wakes, []);
		assert.equal(h.state.blocked(), true);
		assert.deepEqual(
			h.state.summary().statuses.map((entry) => [entry.statusId, entry.state]),
			[["job-1", "blocked"]],
		);
	});

	it("keeps a blocked wake current when the program reports the identical status again", (t) => {
		const h = harness(t);
		h.write(blockedOsc("job-1"));
		h.write(blockedOsc("job-1"));
		assert.deepEqual(
			h.wakes.map((wake) => wake.current()),
			[true, true],
		);
	});

	it("wakes for a changed payload of the same status id", (t) => {
		const h = harness(t);
		h.write(blockedOsc("x", "Run", "Allow?"));
		h.write(blockedOsc("x", "Run", "Allow once more?"));
		assert.deepEqual(
			programBodies(h.wakes).map((body) => body.message),
			["Allow?", "Allow once more?"],
		);
	});

	it("wakes for blocked and for done with the same id and for error with another id", (t) => {
		const h = harness(t);
		h.write(blockedOsc("job"));
		h.write("\x1b]7501;state=done:id=job:app=claude\x07");
		h.write("\x1b]7501;state=error:id=other:app=claude\x07");
		assert.deepEqual(
			programBodies(h.wakes).map((body) => [body.statusId, body.state]),
			[
				["job", "blocked"],
				["job", "done"],
				["other", "error"],
			],
		);
	});

	it("never wakes for working, idle, progress, prompts, titles, directories or a bare BEL and reports them passively", (t) => {
		const h = harness(t);
		h.write("\x1b]7501;state=working:id=sub:app=claude:progress=40\x07");
		h.write("\x1b]7501;state=idle:id=sub2\x07");
		for (const code of [0, 1, 2, 3, 4]) h.write(`\x1b]9;4;${code};10\x07`);
		h.write("\x1b]133;A\x07\x1b]133;B\x07\x1b]133;C\x07\x1b]133;D;0\x07");
		h.write("\x1b]0;first title\x07\x1b]2;window title\x07");
		h.write("\x1b]7;file:///tmp/work\x07");
		h.write("\x07");
		assert.deepEqual(h.wakes, []);
		assert.deepEqual(h.timers, []);
	});

	it("shows working status, progress and the decoded cwd in the summary lines", (t) => {
		const h = harness(t);
		h.write("\x1b]7501;state=working:id=sub:app=claude:progress=40\x07");
		h.write("\x1b]9;4;1;42\x07");
		h.write("\x1b]2;window title\x07");
		h.write("\x1b]7;file:///tmp/work%20dir\x07");
		const summary = h.state.summary();
		assert.equal(summary.windowTitle, "window title");
		assert.equal(summary.pwd, "/tmp/work dir");
		assert.equal(summary.progress?.state, "set");
		assert.deepEqual(protocolSummaryLines(summary), ["status: claude working 40% [id=sub]", "progress: 42%", "cwd: /tmp/work dir"]);
		h.write("\x1b]7;file:///tmp/work\x07");
		assert.equal(protocolSummaryLines(h.state.summary()).at(-1), "cwd: /tmp/work");
	});

	it("renders every OSC 9;4 progress state in the summary lines and removes it on state 0", (t) => {
		const h = harness(t);
		const lines = () => protocolSummaryLines(h.state.summary());
		h.write("\x1b]9;4;1;42\x07");
		assert.deepEqual(lines(), ["progress: 42%"]);
		h.write("\x1b]9;4;2;7\x07");
		assert.deepEqual(lines(), ["progress: error 7%"]);
		h.write("\x1b]9;4;2\x07");
		assert.deepEqual(lines(), ["progress: error"]);
		h.write("\x1b]9;4;3\x07");
		assert.deepEqual(lines(), ["progress: indeterminate"]);
		h.write("\x1b]9;4;4\x07");
		assert.deepEqual(lines(), ["progress: paused"]);
		h.write("\x1b]9;4;4;30\x07");
		assert.deepEqual(lines(), ["progress: paused 30%"]);
		h.write("\x1b]9;4;0\x07");
		assert.deepEqual(lines(), []);
		assert.equal(h.state.summary().progress, null);
	});

	it("renders status lines with kind, text and id and falls back to the program name", (t) => {
		const h = harness(t);
		h.write(blockedOsc("id-1"));
		h.write("\x1b]7501;state=error\x07");
		assert.deepEqual(protocolSummaryLines(h.state.summary()), [
			"status: claude blocked (permission): Run — Allow tool run? [id=id-1]",
			"status: program error",
		]);
	});

	it("reports an empty summary when nothing was seen", (t) => {
		const h = harness(t);
		assert.deepEqual(protocolSummaryLines(h.state.summary()), []);
		assert.equal(h.state.blocked(), false);
	});
});

describe("TerminalProtocolState transient clearing", () => {
	function populated(t: TestContext) {
		const h = harness(t);
		h.write(blockedOsc("b"));
		h.write("\x1b]7501;state=working:id=w:app=claude\x07");
		h.write("\x1b]7501;state=done:id=d:app=claude\x07");
		h.write("\x1b]7501;state=error:id=e:app=claude\x07");
		h.write("\x1b]9;4;1;42\x07");
		return h;
	}
	const ids = (h: Harness) => h.state.summary().statuses.map((entry) => `${entry.statusId}:${entry.state}`);

	it("keeps every record and the progress before anything clears", (t) => {
		const h = populated(t);
		assert.deepEqual(ids(h), ["b:blocked", "w:working", "d:done", "e:error"]);
		assert.deepEqual(h.state.summary().progress, { state: "set", progress: 42 });
	});

	it("removes working and blocked records and the progress on prompt_start but keeps done and error", (t) => {
		const h = populated(t);
		h.write("\x1b]133;A\x07");
		assert.deepEqual(ids(h), ["d:done", "e:error"]);
		assert.equal(h.state.summary().progress, null);
		assert.equal(h.state.summary().phase, "prompt_start");
		assert.equal(h.state.blocked(), false);
	});

	it("does not remove transient records on the other prompt marks", (t) => {
		const h = populated(t);
		h.write("\x1b]133;B\x07\x1b]133;C\x07\x1b]133;D;0\x07");
		assert.deepEqual(ids(h), ["b:blocked", "w:working", "d:done", "e:error"]);
		assert.deepEqual(h.state.summary().progress, { state: "set", progress: 42 });
	});

	it("removes working and blocked records and the progress on exit but keeps done and error", (t) => {
		const h = populated(t);
		h.state.exited();
		assert.deepEqual(ids(h), ["d:done", "e:error"]);
		assert.equal(h.state.summary().progress, null);
		assert.equal(h.state.blocked(), false);
	});

	it("removes working and blocked records and the progress on RIS", (t) => {
		const h = harness(t);
		h.write(blockedOsc("b"));
		h.write("\x1b]7501;state=working:id=w\x07");
		h.write("\x1b]9;4;3\x07");
		h.write("\x1bc");
		assert.deepEqual(ids(h), []);
		assert.equal(h.state.summary().progress, null);
		assert.equal(h.state.blocked(), false);
	});

	it("removes every record on a clear without id and only the named record on a clear with an id", (t) => {
		const h = populated(t);
		h.write("\x1b]7501;state=clear:id=w\x07");
		assert.deepEqual(ids(h), ["b:blocked", "d:done", "e:error"]);
		h.write("\x1b]7501;state=clear\x07");
		assert.deepEqual(ids(h), []);
		assert.equal(h.state.blocked(), false);
	});

	it("turns the current() of a blocked wake false once the block is cleared, ended by a prompt or by exit", (t) => {
		for (const clear of ["\x1b]7501;state=clear\x07", "\x1b]7501;state=clear:id=b\x07", "\x1b]133;A\x07", "\x1bc"]) {
			const h = harness(t);
			h.write(blockedOsc("b"));
			assert.equal(h.wakes[0]!.current(), true);
			h.write(clear);
			assert.equal(h.wakes[0]!.current(), false, JSON.stringify(clear));
		}
		const h = harness(t);
		h.write(blockedOsc("b"));
		h.state.exited();
		assert.equal(h.wakes[0]!.current(), false);
	});

	it("turns the current() of a blocked wake false once the status is superseded", (t) => {
		const h = harness(t);
		h.write(blockedOsc("b", "Run", "first"));
		h.write(blockedOsc("b", "Run", "second"));
		assert.equal(h.wakes[0]!.current(), false);
		assert.equal(h.wakes[1]!.current(), true);
		h.write("\x1b]7501;state=working:id=b\x07");
		assert.equal(h.wakes[1]!.current(), false);
	});

	it("keeps the current() of a done wake true after the status is cleared, superseded or the terminal exited", (t) => {
		const h = harness(t);
		h.write("\x1b]7501;state=done:id=d:app=claude\x07");
		const wake = h.wakes[0]!;
		assert.equal(wake.current(), true);
		h.write("\x1b]7501;state=working:id=d\x07");
		h.write("\x1b]133;A\x07");
		h.write("\x1b]7501;state=clear\x07");
		h.state.exited();
		assert.equal(wake.current(), true);
	});
});

describe("TerminalProtocolState blocked()", () => {
	it("is true only while a blocked record exists", (t) => {
		const h = harness(t);
		assert.equal(h.state.blocked(), false);
		h.write("\x1b]7501;state=working:id=a\x07");
		assert.equal(h.state.blocked(), false);
		h.write(blockedOsc("b"));
		assert.equal(h.state.blocked(), true);
		h.write("\x1b]7501;state=done:id=b\x07");
		assert.equal(h.state.blocked(), false);
		h.write(blockedOsc("c"));
		assert.equal(h.state.blocked(), true);
		h.write("\x1b]7501;state=clear:id=c\x07");
		assert.equal(h.state.blocked(), false);
		h.write(blockedOsc("d"));
		h.write("\x1b]133;A\x07");
		assert.equal(h.state.blocked(), false);
		h.write(blockedOsc("e"));
		h.state.exited();
		assert.equal(h.state.blocked(), false);
	});
});

describe("TerminalProtocolState sanitizing", () => {
	it("strips escape and C1 sequences and line breaks from every program status text field", (t) => {
		const h = harness(t);
		h.state.apply({
			kind: "program_status",
			state: "blocked",
			statusKind: "question",
			progress: undefined,
			id: "i\x1b[31md\x9b1m\x01",
			app: "cl\x1b]0;evil\x07au\x7fde",
			title: "\x1b[31mRed\x1b[0m\x9b1m title",
			message: "line one\nline\ttwo\x1b[2Jdone\x07\x85",
		});
		const body = programBodies(h.wakes)[0]!;
		assert.equal(body.statusId, "id");
		assert.equal(body.app, "claude");
		assert.equal(body.title, "Red title");
		assert.equal(body.message, "line one line twodone");
		for (const text of [body.statusId, body.app, body.title, body.message]) assert.doesNotMatch(text, /\p{Control}/u);
	});

	it("strips escape and C1 sequences from notification title and body", (t) => {
		const h = harness(t);
		h.state.apply({
			kind: "desktop_notification",
			protocol: "osc777",
			title: "\x1b[31mT\x1b[0m\x9b1mi",
			body: "a\x1b]0;x\x07b\nc\x01",
			urgency: undefined,
		});
		const body = notificationBodies(h.wakes)[0]!;
		assert.equal(body.title, "Ti");
		assert.equal(body.body, "ab c");
	});

	it("caps status id and app to their exported maximum", (t) => {
		const h = harness(t);
		h.state.apply({
			kind: "program_status",
			state: "done",
			statusKind: undefined,
			progress: undefined,
			id: "i".repeat(STATUS_ID_MAX * 3),
			app: "a".repeat(APP_MAX * 3),
			title: "",
			message: "",
		});
		const body = programBodies(h.wakes)[0]!;
		assert.equal(body.statusId.length, STATUS_ID_MAX);
		assert.equal(body.app.length, APP_MAX);
		assert.ok(body.app.endsWith("…"));
	});

	it("caps over-long title and message of a status read from the terminal", (t) => {
		const h = harness(t);
		h.write(`\x1b]7501;state=blocked:title=${base64("t".repeat(TITLE_MAX + 60))}:msg=${base64("m".repeat(MESSAGE_MAX * 3))}\x1b\\`);
		const body = programBodies(h.wakes)[0]!;
		assert.equal(body.title.length, TITLE_MAX);
		assert.equal(body.message.length, MESSAGE_MAX);
		assert.ok(body.title.endsWith("…"));
		assert.ok(body.message.endsWith("…"));
	});

	it("caps over-long notification title and body read from the terminal", (t) => {
		const h = harness(t);
		h.write(`\x1b]777;notify;${"t".repeat(TITLE_MAX * 2)};${"b".repeat(NOTIFICATION_BODY_MAX * 2)}\x07`);
		const body = notificationBodies(h.wakes)[0]!;
		assert.equal(body.title.length, TITLE_MAX);
		assert.equal(body.body.length, NOTIFICATION_BODY_MAX);
	});
});

describe("TerminalProtocolState notifications", () => {
	it("wakes with the protocol, title, body and urgency of OSC 9 and OSC 777 notifications", (t) => {
		const h = harness(t);
		h.write("\x1b]9;text\x07");
		h.write("\x1b]777;notify;T;B\x07");
		assert.deepEqual(
			h.wakes.map((wake) => wake.body),
			[
				{ kind: "terminal_notification", protocol: "osc9", title: "", body: "text", urgency: null, folded: 0 },
				{ kind: "terminal_notification", protocol: "osc777", title: "T", body: "B", urgency: null, folded: 0 },
			],
		);
		assert.ok(h.wakes.every((wake) => wake.current()));
	});

	it("wakes the burst size at once and folds the rest into one wake when the window timer fires", (t) => {
		const h = harness(t);
		for (let index = 0; index < 12; index++) h.write(`\x1b]9;note ${index}\x07`);
		assert.equal(h.wakes.length, NOTIFICATION_BURST);
		assert.deepEqual(
			notificationBodies(h.wakes).map((body) => body.body),
			Array.from({ length: NOTIFICATION_BURST }, (_, index) => `note ${index}`),
		);
		assert.ok(notificationBodies(h.wakes).every((body) => body.folded === 0));
		assert.equal(h.timers.length, 1);
		assert.equal(h.timers[0]!.ms, NOTIFICATION_WINDOW_MS);
		h.fire();
		assert.equal(h.wakes.length, NOTIFICATION_BURST + 1);
		const last = notificationBodies(h.wakes).at(-1)!;
		assert.equal(last.folded, 12 - NOTIFICATION_BURST - 1);
		assert.equal(last.folded, 6);
		assert.equal(last.body, "note 11");
		assert.equal(last.protocol, "osc9");
		assert.equal(h.wakes.at(-1)!.current(), true);
	});

	it("arms the folded timer for the rest of the window and opens a fresh burst after it", (t) => {
		const h = harness(t);
		for (let index = 0; index < NOTIFICATION_BURST; index++) h.write(`\x1b]9;a${index}\x07`);
		h.clock.now += 20_000;
		h.write("\x1b]9;late\x07");
		assert.equal(h.wakes.length, NOTIFICATION_BURST);
		assert.equal(h.timers[0]!.ms, NOTIFICATION_WINDOW_MS - 20_000);
		h.clock.now += NOTIFICATION_WINDOW_MS - 20_000;
		h.fire();
		assert.deepEqual(notificationBodies(h.wakes).at(-1), {
			kind: "terminal_notification",
			protocol: "osc9",
			title: "",
			body: "late",
			urgency: null,
			folded: 0,
		});
		for (let index = 0; index < NOTIFICATION_BURST; index++) h.write(`\x1b]9;b${index}\x07`);
		assert.equal(h.wakes.length, NOTIFICATION_BURST + 1 + NOTIFICATION_BURST);
	});

	it("starts a new window without a timer when a notification arrives after the previous window closed", (t) => {
		const h = harness(t);
		for (let index = 0; index < NOTIFICATION_BURST; index++) h.write(`\x1b]9;a${index}\x07`);
		h.clock.now += NOTIFICATION_WINDOW_MS;
		h.write("\x1b]9;fresh\x07");
		assert.equal(h.wakes.length, NOTIFICATION_BURST + 1);
		assert.equal(notificationBodies(h.wakes).at(-1)!.folded, 0);
		assert.deepEqual(h.timers, []);
	});

	it("ignores an identical notification inside the repeat interval and accepts it after", (t) => {
		const h = harness(t);
		h.write("\x1b]777;notify;T;B\x07");
		h.clock.now += NOTIFICATION_REPEAT_MS - 1;
		h.write("\x1b]777;notify;T;B\x07");
		assert.equal(h.wakes.length, 1);
		h.write("\x1b]777;notify;T;other\x07");
		assert.equal(h.wakes.length, 2);
		h.clock.now += 1;
		h.write("\x1b]777;notify;T;B\x07");
		assert.equal(h.wakes.length, 3);
		assert.equal(notificationBodies(h.wakes)[2]!.body, "B");
	});

	it("does not count an ignored identical notification toward the burst", (t) => {
		const h = harness(t);
		for (let index = 0; index < 50; index++) h.write("\x1b]9;same\x07");
		assert.equal(h.wakes.length, 1);
		assert.deepEqual(h.timers, []);
	});

	it("drops notifications that arrive while attached without using the repeat interval, the burst or the fold", (t) => {
		const h = harness(t);
		h.attachment.attached = true;
		for (let index = 0; index < NOTIFICATION_BURST + 2; index++) h.write(`\x1b]9;note ${index}\x07`);
		assert.deepEqual(h.wakes, []);
		assert.deepEqual(h.timers, []);
		h.attachment.attached = false;
		for (let index = 0; index < NOTIFICATION_BURST; index++) h.write(`\x1b]9;note ${index}\x07`);
		assert.deepEqual(
			notificationBodies(h.wakes).map((body) => [body.body, body.folded]),
			Array.from({ length: NOTIFICATION_BURST }, (_, index) => [`note ${index}`, 0]),
		);
		assert.deepEqual(h.timers, []);
		h.state.exited();
		assert.equal(h.wakes.length, NOTIFICATION_BURST);
	});

	it("holds a fold whose window closes while attached and delivers it once the call detaches", (t) => {
		const h = harness(t);
		for (let index = 0; index < NOTIFICATION_BURST + 2; index++) h.write(`\x1b]9;note ${index}\x07`);
		assert.equal(h.wakes.length, NOTIFICATION_BURST);
		h.attachment.attached = true;
		h.fire();
		h.state.detached();
		assert.equal(h.wakes.length, NOTIFICATION_BURST);
		h.attachment.attached = false;
		h.state.detached();
		assert.equal(h.wakes.length, NOTIFICATION_BURST + 1);
		assert.deepEqual(
			[notificationBodies(h.wakes).at(-1)!.body, notificationBodies(h.wakes).at(-1)!.folded],
			[`note ${NOTIFICATION_BURST + 1}`, 1],
		);
		h.state.detached();
		h.state.exited();
		assert.equal(h.wakes.length, NOTIFICATION_BURST + 1);
	});

	it("holds a fold flushed by an exit during a call and delivers it once the call detaches", (t) => {
		const h = harness(t);
		for (let index = 0; index < NOTIFICATION_BURST + 3; index++) h.write(`\x1b]9;note ${index}\x07`);
		h.attachment.attached = true;
		h.state.exited();
		assert.equal(h.wakes.length, NOTIFICATION_BURST);
		assert.ok(h.timers.every((timer) => timer.cleared));
		h.attachment.attached = false;
		h.state.detached();
		const last = notificationBodies(h.wakes).at(-1)!;
		assert.equal(h.wakes.length, NOTIFICATION_BURST + 1);
		assert.deepEqual([last.body, last.folded], [`note ${NOTIFICATION_BURST + 2}`, 2]);
	});

	it("ignores an empty notification", (t) => {
		const h = harness(t);
		h.write("\x1b]9;\x07");
		h.write("\x1b]777;notify;;\x07");
		h.write("\x1b]9;\x01\x07");
		assert.deepEqual(h.wakes, []);
	});

	it("flushes a pending folded notification at once on exit and clears its timer", (t) => {
		const h = harness(t);
		for (let index = 0; index < NOTIFICATION_BURST + 3; index++) h.write(`\x1b]9;note ${index}\x07`);
		assert.equal(h.wakes.length, NOTIFICATION_BURST);
		h.state.exited();
		assert.equal(h.wakes.length, NOTIFICATION_BURST + 1);
		const last = notificationBodies(h.wakes).at(-1)!;
		assert.equal(last.folded, 2);
		assert.equal(last.body, `note ${NOTIFICATION_BURST + 2}`);
		assert.ok(h.timers.every((timer) => timer.cleared));
		h.state.exited();
		assert.equal(h.wakes.length, NOTIFICATION_BURST + 1);
	});
});
