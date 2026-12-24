import { strict as assert } from "node:assert";
import { afterEach, describe, it } from "node:test";
import { EmptyPollRemovedError } from "../../src/index.ts";
import { createHarness, type Harness, type HarnessOptions, projectionAt, textOf, waitFor } from "../../tests/harness.ts";

const live = new Set<Harness>();

async function started(options: HarnessOptions = {}): Promise<Harness> {
	const h = await createHarness(options);
	live.add(h);
	await h.start();
	return h;
}

afterEach(async () => {
	for (const h of live) await h.shutdown();
	live.clear();
});

describe("bash pty on_exit", () => {
	it("omitted or explicit 'none' preserves current behavior (no wake)", async () => {
		const h = await started();
		const r1 = await h.call("bash", { pty: true, title: "Test command", command: "sleep 0.3", yield_time_ms: 250 });
		const r2 = await h.call("bash", { pty: true, title: "Test command", command: "sleep 0.3", yield_time_ms: 250, on_exit: "none" });
		assert.ok(typeof r1.details.terminal_id === "string");
		assert.ok(typeof r2.details.terminal_id === "string");
		assert.equal(r2.details.completion_notification, undefined);
		await Bun.sleep(1200);
		assert.equal(h.sent.length, 0);
		await h.call("list_sessions", {});
	});

	it("wake process exiting inside the initial bash yield gives a direct result, no wake", async () => {
		const h = await started();
		const r = await h.call("bash", { pty: true, title: "Test command", command: "echo quick", yield_time_ms: 5000, on_exit: "wake" });
		assert.equal(r.details.exit_code, 0);
		assert.equal(r.details.running, false);
		assert.equal(r.details.completion_delivery, "direct");
		await Bun.sleep(600);
		assert.equal(h.sent.length, 0);
	});

	it("backgrounded wake session exiting while idle sends exactly one follow-up prompt", async () => {
		const h = await started();
		const r1 = await h.call("bash", {
			pty: true,
			title: "Test command",
			command: "sleep 0.4 && echo bye | tr a-z A-Z",
			yield_time_ms: 250,
			on_exit: "wake",
		});
		const sid = r1.details.terminal_id;
		assert.ok(typeof sid === "string", JSON.stringify(r1.details));
		assert.equal(r1.details.completion_notification, "armed");
		assert.equal(r1.details.on_exit, "wake");
		assert.ok(textOf(r1).includes("completion_notification: armed"));

		assert.ok(await waitFor(() => h.sent.length === 1), "expected one wake");
		assert.equal(h.activated.store().size, 0, "terminal is closed when the wake arrives");
		const first = h.sent[0];
		assert.ok(first);
		const { message, options } = first;
		assert.ok(typeof message.content === "string");
		assert.equal(message.customType, "omp-actual-terminal-notice");
		assert.deepEqual(
			h.notices().map((notice) => ({ terminal_id: notice.terminal_id, title: notice.title, kind: notice.body.kind })),
			[{ terminal_id: sid, title: "Test command", kind: "exit_wake" }],
		);
		assert.equal(message.display, true);
		assert.deepEqual(options, { deliverAs: "aside" });
		assert.match(message.content, new RegExp(`terminal_id=${sid}`));
		assert.match(message.content, /exit_code=0/);
		assert.ok(!message.content.includes("BYE"), "wake must not contain raw stdout");
		assert.ok(r1.details.terminal_url);
		assert.ok(message.content.includes(`read ${r1.details.terminal_url}`));
		assert.doesNotMatch(message.content, /write_stdin/);

		const projection = await projectionAt(r1.details.terminal_url);
		assert.ok(projection.screenLines.some((line) => line.includes("BYE")));
		await Bun.sleep(600);
		assert.equal(h.sent.length, 1);
	});

	it("exit during an input-bearing observer is delivered directly, no wake", async () => {
		const h = await started();
		const r1 = await h.call("bash", { pty: true, title: "Test command", command: "sleep 0.5", yield_time_ms: 250, on_exit: "wake" });
		const sid = r1.details.terminal_id;
		assert.ok(typeof sid === "string");
		const r2 = await h.call("write_stdin", { terminal_id: sid, chars: "x", yield_time_ms: 5000 }, { toolCallId: "observe" });
		assert.equal(r2.details.exit_code, 0);
		assert.equal(r2.details.completion_delivery, "direct");
		assert.equal(r2.details.on_exit_wake, "consumed");
		await h.emit({ type: "tool_execution_end", toolCallId: "observe", toolName: "write_stdin", result: r2, isError: false });
		await Bun.sleep(600);
		assert.equal(h.sent.length, 0);
	});

	it("input attachment window first, then exit: wake remains armed exactly once", async () => {
		const h = await started();
		const r1 = await h.call("bash", { pty: true, title: "Test command", command: "sleep 1.2", yield_time_ms: 250, on_exit: "wake" });
		const sid = r1.details.terminal_id;
		assert.ok(typeof sid === "string");
		const r2 = await h.call("write_stdin", { terminal_id: sid, chars: "x", yield_time_ms: 250 }, { toolCallId: "observe" });
		assert.equal(r2.details.terminal_id, sid);
		assert.equal(r2.details.completion_notification, "armed");
		await h.emit({ type: "tool_execution_end", toolCallId: "observe", toolName: "write_stdin", result: r2, isError: false });
		assert.ok(await waitFor(() => h.sent.length === 1), "wake after later exit");
		await Bun.sleep(600);
		assert.equal(h.sent.length, 1, "exactly one");
		const r3 = await h.call("list_sessions", {});
		assert.equal(
			r3.details.sessions.some((s) => s.terminal_id === sid),
			false,
		);
	});

	it("rejected zero-byte input keeps the wake armed; later exit sends exactly one wake", async () => {
		const h = await started();
		const r1 = await h.call("bash", { pty: true, title: "Test command", command: "sleep 1.2", yield_time_ms: 250, on_exit: "wake" });
		const sid = r1.details.terminal_id;
		assert.ok(typeof sid === "string");
		await assert.rejects(h.call("write_stdin", { terminal_id: sid }), EmptyPollRemovedError);
		assert.ok(await waitFor(() => h.sent.length === 1), "wake after later exit");
		await Bun.sleep(600);
		assert.equal(h.sent.length, 1);
		assert.equal(h.activated.store().size, 0, "terminal closed before the wake");
		await h.call("list_sessions", {});
	});

	it("a terminal result finalized as error keeps the completion wake-eligible", async () => {
		const h = await started();
		const r1 = await h.call("bash", { pty: true, title: "Test command", command: "sleep 0.4", yield_time_ms: 250, on_exit: "wake" });
		const sid = r1.details.terminal_id;
		assert.ok(typeof sid === "string");
		const r2 = await h.call("write_stdin", { terminal_id: sid, chars: "x", yield_time_ms: 10_000 }, { toolCallId: "observe" });
		assert.equal(r2.details.exit_code, 0);
		await h.emit({
			type: "tool_execution_end",
			toolCallId: "observe",
			toolName: "write_stdin",
			result: { content: [{ type: "text", text: "Failed to deliver terminal result" }] },
			isError: true,
		});
		assert.ok(await waitFor(() => h.sent.length === 1), "wake despite constructed result");
		assert.equal(h.activated.store().size, 0, "terminal is closed when the wake arrives");
		await Bun.sleep(400);
		assert.equal(h.sent.length, 1, "wake delivered exactly once");
	});

	it("set_on_exit none disarms the wake but an abnormal return still resumes the agent", async () => {
		const h = await started();
		const r1 = await h.call("bash", {
			pty: true,
			title: "Test command",
			command: "sleep 0.8; exit 1",
			yield_time_ms: 250,
			on_exit: "wake",
		});
		const sid = r1.details.terminal_id;
		assert.ok(typeof sid === "string");
		const r2 = await h.call("set_on_exit", { terminal_id: sid, on_exit: "none" });
		assert.equal(r2.details.terminal_id, sid);
		assert.equal(r2.details.status, "disarmed");
		assert.equal(r2.details.wake_armed, false);
		assert.ok(await waitFor(() => h.sent.length === 1), "abnormal return must notify independently of the wake policy");
		assert.equal(h.activated.store().size, 0, "terminal is closed when the abnormal-return notice arrives");
		await Bun.sleep(300);
		assert.equal(h.sent.length, 1, "abnormal return delivered exactly once");
		assert.deepEqual(
			h.notices().map((notice) => notice.body.kind),
			["abnormal_return"],
		);
	});

	it("set_on_exit wake arms a session started with on_exit none", async () => {
		const h = await started();
		const r1 = await h.call("bash", {
			pty: true,
			title: "Test command",
			command: "sleep 0.5; exit 0",
			yield_time_ms: 250,
			on_exit: "none",
		});
		const sid = r1.details.terminal_id;
		assert.ok(typeof sid === "string");
		const r2 = await h.call("set_on_exit", { terminal_id: sid, on_exit: "wake" });
		assert.equal(r2.details.terminal_id, sid);
		assert.equal(r2.details.status, "armed");
		assert.equal(r2.details.wake_armed, true);
		assert.ok(await waitFor(() => h.sent.length === 1), "armed session should wake");
		await h.call("list_sessions", {});
	});

	it("list_sessions reports wake_armed for live wake sessions", async () => {
		const h = await started();
		const r1 = await h.call("bash", { pty: true, title: "Test command", command: "sleep 30", yield_time_ms: 250, on_exit: "wake" });
		const sid = r1.details.terminal_id;
		assert.ok(typeof sid === "string");
		const l = await h.call("list_sessions", {});
		const entry = l.details.sessions.find((s) => s.terminal_id === sid);
		assert.ok(entry);
		assert.equal(entry.wake_armed, true);
		assert.match(textOf(l), /wake/);
		await h.call("kill_session", { terminal_id: sid });
	});

	it("explicit model kill suppresses the wake", async () => {
		const h = await started();
		const r1 = await h.call("bash", { pty: true, title: "Test command", command: "sleep 30", yield_time_ms: 250, on_exit: "wake" });
		const sid = r1.details.terminal_id;
		assert.ok(typeof sid === "string");
		await h.call("kill_session", { terminal_id: sid });
		assert.ok(!(await waitFor(() => h.sent.length > 0, 600)));
		assert.equal(h.sent.length, 0);
	});

	it("a person ending the terminal suppresses the wake", async () => {
		const h = await started();
		const r1 = await h.call("bash", { pty: true, title: "Test command", command: "sleep 30", yield_time_ms: 250, on_exit: "wake" });
		const sid = r1.details.terminal_id;
		assert.ok(typeof sid === "string");
		assert.equal(await h.activated.kill(sid), true);
		assert.ok(!(await waitFor(() => h.sent.length > 0, 600)));
		assert.equal(h.sent.length, 0);
	});

	it("session_shutdown cancels pending wakes (no stale prompt)", async () => {
		const h = await started();
		const r1 = await h.call("bash", { pty: true, title: "Test command", command: "sleep 0.3", yield_time_ms: 250, on_exit: "wake" });
		assert.ok(typeof r1.details.terminal_id === "string");
		await h.shutdown();
		live.delete(h);
		assert.ok(!(await waitFor(() => h.sent.length > 0, 800)));
		assert.equal(h.sent.length, 0);
	});

	it("several wake sessions finishing together produce one bounded batch", async () => {
		const h = await started();
		const marker = `${process.env.TMPDIR || "/tmp"}/omp-actual-terminal-batch-${Date.now()}-${Math.random().toString(36).slice(2)}`;
		const waitCmd = `while [ ! -f "${marker}" ]; do sleep 0.05; done`;
		const a = await h.call("bash", { pty: true, title: "Test command", command: waitCmd, yield_time_ms: 250, on_exit: "wake" });
		const b = await h.call("bash", { pty: true, title: "Test command", command: waitCmd, yield_time_ms: 250, on_exit: "wake" });
		const release = await h.call("bash", { pty: true, title: "Test command", command: `touch "${marker}"`, yield_time_ms: 5000 });
		assert.equal(release.details.exit_code, 0);
		assert.ok(typeof a.details.terminal_id === "string");
		assert.ok(typeof b.details.terminal_id === "string");
		assert.ok(await waitFor(() => h.sent.length >= 1), "batch wake expected");
		await Bun.sleep(800);
		assert.equal(h.sent.length, 1, "one prompt for both completions");
		assert.equal(h.activated.store().size, 0, "both terminals closed before the batch wake");
		const content = h.sent[0]?.message.content;
		assert.ok(typeof content === "string");
		assert.match(content, new RegExp(`terminal_id=${a.details.terminal_id}`));
		assert.match(content, new RegExp(`terminal_id=${b.details.terminal_id}`));
		await h.call("list_sessions", {});
	});

	it("a settled run flushes a wake whose send previously failed", async () => {
		let failures = 1;
		const h = await started({
			deliver(send) {
				if (failures > 0) {
					failures--;
					throw new Error("synthetic send failure");
				}
				send();
			},
		});
		const r1 = await h.call("bash", { pty: true, title: "Test command", command: "sleep 0.3", yield_time_ms: 250, on_exit: "wake" });
		assert.ok(typeof r1.details.terminal_id === "string");
		assert.ok(await waitFor(() => failures === 0), "first send attempt never happened");
		assert.equal(h.sent.length, 0);
		await h.emit({ type: "agent_start" });
		await h.emit({ type: "agent_end", messages: [] });
		assert.ok(await waitFor(() => h.sent.length === 1), "retry at the settled run");
		await h.call("list_sessions", {});
	});
});
