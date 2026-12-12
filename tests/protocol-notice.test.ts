import { strict as assert } from "node:assert";
import { describe, it } from "node:test";
import type { UiNode } from "@oh-my-pi/pi-tui";
import { LANGUAGE_ENV } from "../src/omomp-shared/i18n.ts";
import {
	buildNoticeMessage,
	isLifecycleNotice,
	isTerminalProblem,
	type NoticeBody,
	NoticeDispatcher,
	type NoticeMessage,
	type NoticeOutcome,
	type ProgramStatusBody,
	renderNoticeMessage,
	type TerminalNotice,
	type TerminalNotificationBody,
} from "../src/terminal-notice.ts";

const identity = { jobId: "bg_7", title: "claude session", terminalUrl: "term://bg_7", logPath: "/tmp/bg_7.log" };

function programStatus(state: ProgramStatusBody["state"], overrides: Partial<ProgramStatusBody> = {}): ProgramStatusBody {
	return {
		kind: "program_status",
		state,
		statusKind: state === "blocked" ? "permission" : null,
		statusId: "s1",
		app: "claude",
		title: "Run",
		message: "Allow?",
		progress: null,
		...overrides,
	};
}

function terminalNotification(overrides: Partial<TerminalNotificationBody> = {}): TerminalNotificationBody {
	return {
		kind: "terminal_notification",
		protocol: "osc777",
		title: "Build done",
		body: "all green",
		urgency: "critical",
		folded: 0,
		...overrides,
	};
}

const notice = (body: NoticeBody, id = identity): TerminalNotice => ({ identity: id, body });

function withLanguage<T>(lang: string, run: () => T): T {
	const previous = process.env[LANGUAGE_ENV];
	process.env[LANGUAGE_ENV] = lang;
	try {
		return run();
	} finally {
		if (previous === undefined) delete process.env[LANGUAGE_ENV];
		else process.env[LANGUAGE_ENV] = previous;
	}
}

function renderedReasons(): string[] {
	const message = buildNoticeMessage([notice(programStatus("blocked")), notice(terminalNotification())]);
	const root = renderNoticeMessage(JSON.parse(JSON.stringify(message.details))) as UiNode | undefined;
	assert.ok(root, "details render");
	const kv = root.children()[0] as UiNode<"kv">;
	return kv.props().items.map((item) => (item.v as readonly { readonly t: string }[]).map((part) => part.t).join(""));
}

describe("protocol notice rendering", () => {
	it("renders the program status and the terminal notification in English", () => {
		const [status, toast] = withLanguage("en", renderedReasons);
		assert.match(status!, /claude reports blocked \(permission\)/);
		assert.match(toast!, /sent a terminal notification \(osc777, critical\): Build done/);
	});

	it("renders the program status and the terminal notification in Chinese", () => {
		const [status, toast] = withLanguage("zh", renderedReasons);
		assert.match(status!, /claude 已阻塞（等待授权）/);
		assert.match(toast!, /发出了终端通知（osc777, critical）：Build done/);
	});
});

describe("protocol notice message", () => {
	it("tells the agent what the program reported and how to answer", () => {
		const message = withLanguage("en", () => buildNoticeMessage([notice(programStatus("blocked"))]));
		assert.match(message.content, /job_id=bg_7 title="claude session"/);
		assert.match(message.content, /claude reports blocked \(permission\)/);
		assert.match(message.content, /status_id: s1/);
		assert.match(message.content, /title: Run/);
		assert.match(message.content, /message: Allow\?/);
		assert.match(message.content, /Answer with write_stdin or read the terminal/);
		assert.match(message.content, /read term:\/\/bg_7/);
		assert.match(message.content, /log_path: \/tmp\/bg_7\.log/);
		const [detail] = message.details.notices;
		assert.equal(detail!.kind, "program_status");
		assert.deepEqual(detail!.body, programStatus("blocked"));
	});

	it("shows terminal notification fields and the folded count", () => {
		const message = withLanguage("en", () => buildNoticeMessage([notice(terminalNotification({ folded: 3 }))]));
		assert.match(message.content, /title: Build done/);
		assert.match(message.content, /body: all green/);
		assert.match(message.content, /urgency: critical/);
		assert.match(message.content, /3 more notifications from this terminal were folded by the rate limit\./);
		assert.equal(message.details.notices[0]!.kind, "terminal_notification");
		const plain = withLanguage("en", () => buildNoticeMessage([notice(terminalNotification())]));
		assert.doesNotMatch(plain.content, /folded/);
	});
});

describe("protocol notice classification", () => {
	it("is never a lifecycle notice", () => {
		assert.equal(isLifecycleNotice("program_status"), false);
		assert.equal(isLifecycleNotice("terminal_notification"), false);
	});

	it("is a terminal problem only for a program error or an abnormal return", () => {
		assert.equal(isTerminalProblem(programStatus("error")), true);
		assert.equal(isTerminalProblem(programStatus("blocked")), false);
		assert.equal(isTerminalProblem(programStatus("done")), false);
		assert.equal(isTerminalProblem(terminalNotification()), false);
		assert.equal(isTerminalProblem({ kind: "abnormal_return", command: "sh", reason: "exit code 3" }), true);
	});
});

describe("protocol notice merging", () => {
	function runningDispatcher() {
		const sent: NoticeMessage[] = [];
		const timers: Array<() => void> = [];
		let now = 0;
		const dispatcher = new NoticeDispatcher({
			send: (message) => {
				sent.push(message);
			},
			nowFn: () => now,
			setTimeoutFn: (cb, ms) =>
				timers.push(() => {
					now += ms;
					cb();
				}),
			clearTimeoutFn: () => {},
		});
		dispatcher.agentStarted();
		return { sent, timers, dispatcher };
	}

	it("delivers only the latest state of one (job, status id) inside the debounce window", async () => {
		const { sent, timers, dispatcher } = runningDispatcher();
		const first = dispatcher.submit(notice(programStatus("blocked")));
		const second = dispatcher.submit(notice(programStatus("error", { title: "Crashed" })));
		assert.equal(timers.length, 1, "one flush timer");
		timers[0]!();
		assert.deepEqual([await first, await second], ["delivered", "delivered"] satisfies NoticeOutcome[]);
		assert.equal(sent.length, 1);
		assert.equal(sent[0]!.details.notices.length, 1);
		const body = sent[0]!.details.notices[0]!.body;
		assert.ok(body.kind === "program_status");
		assert.equal(body.state, "error");
		assert.equal(body.title, "Crashed");
	});

	it("drops a program status identical to the last one submitted for the same (job, status id)", async () => {
		const { sent, timers, dispatcher } = runningDispatcher();
		const first = dispatcher.submit(notice(programStatus("blocked")));
		timers[0]!();
		assert.equal(await first, "delivered");
		const repeat = dispatcher.submit(notice(programStatus("blocked")));
		assert.equal(await repeat, "dropped");
		const done = dispatcher.submit(notice(programStatus("done")));
		const doneAgain = dispatcher.submit(notice(programStatus("done")));
		const otherJob = dispatcher.submit(notice(programStatus("done"), { ...identity, jobId: "bg_8" }));
		timers[1]!();
		assert.deepEqual([await done, await doneAgain, await otherJob], ["delivered", "dropped", "delivered"] satisfies NoticeOutcome[]);
		assert.deepEqual(
			sent.map((message) => message.details.notices.map((n) => [n.job_id, n.body.kind === "program_status" ? n.body.state : undefined])),
			[
				[["bg_7", "blocked"]],
				[
					["bg_7", "done"],
					["bg_8", "done"],
				],
			],
		);
	});

	it("delivers a changed payload and, after the job is forgotten, the identical one again", async () => {
		const { sent, timers, dispatcher } = runningDispatcher();
		await Promise.all([dispatcher.submit(notice(programStatus("blocked"))), timers[0]!()]);
		const changed = dispatcher.submit(notice(programStatus("blocked", { message: "Allow once more?" })));
		timers[1]!();
		assert.equal(await changed, "delivered");
		dispatcher.forgetJob("bg_7");
		const again = dispatcher.submit(notice(programStatus("blocked", { message: "Allow once more?" })));
		timers[2]!();
		assert.equal(await again, "delivered");
		assert.equal(sent.length, 3);
	});

	it("delivers both when the status ids differ", async () => {
		const { sent, timers, dispatcher } = runningDispatcher();
		const a = dispatcher.submit(notice(programStatus("blocked", { statusId: "a" })));
		const b = dispatcher.submit(notice(programStatus("blocked", { statusId: "b" })));
		timers[0]!();
		assert.deepEqual([await a, await b], ["delivered", "delivered"] satisfies NoticeOutcome[]);
		assert.deepEqual(
			sent[0]!.details.notices.map((n) => (n.body.kind === "program_status" ? n.body.statusId : undefined)),
			["a", "b"],
		);
	});
});
