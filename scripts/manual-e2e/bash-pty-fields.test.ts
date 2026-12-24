import { strict as assert } from "node:assert";
import { afterEach, beforeEach, describe, it } from "node:test";
import { IS_WINDOWS } from "../../src/shell.ts";
import { createHarness, type Harness, textOf, waitFor } from "../../tests/harness.ts";

function notices(h: Harness) {
	return h.sent.filter(({ message }) => message.customType === "omp-actual-terminal-notice").map(({ message }) => message.content);
}

describe("bash pty fields", { skip: IS_WINDOWS }, () => {
	let h: Harness;
	beforeEach(async () => {
		h = await createHarness();
		await h.start();
	});
	afterEach(async () => {
		await h.shutdown();
	});

	it("ends a terminal at its timeout and reports an abnormal return", async () => {
		const started = Date.now();
		const r = await h.call("bash", {
			command: "echo before-deadline; sleep 30",
			pty: true,
			title: "Deadline",
			timeout: 1,
			yield_time_ms: 6000,
		});
		assert.ok(Date.now() - started < 5000, "the deadline, not the yield, must end the call");
		assert.equal(r.details.running, false);
		assert.equal(typeof r.details.terminal_id, "string");
		assert.equal(r.details.status, "exited");
		assert.match(r.details.output, /before-deadline/);
		assert.match(r.details.failure_message ?? "", /timeout: ended after 1s/);
	});

	it("returns a detached terminal at once with async", async () => {
		const started = Date.now();
		const r = await h.call("bash", { command: "sleep 30", pty: true, title: "Detached", async: true });
		assert.ok(Date.now() - started < 1000, `async waited ${Date.now() - started}ms`);
		assert.equal(typeof r.details.terminal_id, "string");
		assert.equal(r.details.status, "running");
	});

	it("starts a monitor on the terminal with notify", async () => {
		const r = await h.call("bash", { command: "sleep 30", pty: true, title: "Notify", notify: "ready-line", yield_time_ms: 250 });
		assert.equal(typeof r.details.terminal_id, "string");
		assert.match(r.details.monitor ?? "", /^started /);
		assert.match(textOf(r), /monitor: started /);
		const listed = await h.call("list_sessions", {});
		assert.ok(listed.details.sessions.find((s) => s.terminal_id === r.details.terminal_id)?.monitor);
	});

	it("a command that ends within the call returns its final result, reports its monitor as started, and sends no notice afterwards", async () => {
		const r = await h.call("bash", { command: "sleep 0.2", pty: true, title: "Gone", notify: "never-printed", yield_time_ms: 5000 });
		assert.equal(r.details.running, false);
		assert.equal(r.details.exit_code, 0);
		assert.equal(typeof r.details.terminal_id, "string");
		assert.equal(r.details.monitor, 'started condition="never-printed"');
		assert.ok(textOf(r).split("\n").includes(`monitor: ${r.details.monitor}`), textOf(r));
		const before = notices(h).length;
		await Bun.sleep(800);
		assert.deepEqual(notices(h).slice(before), []);
	});

	it("names the code once when the call is cancelled before notify's monitor starts", async () => {
		const r = await h.call(
			"bash",
			{ command: "sleep 30", pty: true, title: "Cancelled", notify: "ready-line", yield_time_ms: 5000 },
			{ signal: AbortSignal.abort() },
		);
		assert.ok(typeof r.details.terminal_id === "string");
		assert.equal(r.details.monitor, "not started (monitor_cancelled): monitor establishment was cancelled");
		assert.ok(textOf(r).split("\n").includes(`monitor: ${r.details.monitor}`), textOf(r));
		await h.call("kill_session", { terminal_id: r.details.terminal_id });
	});

	it("returns at notify's first match inside the yield window and sends no notice for the line the result already shows", async () => {
		const started = Date.now();
		const r = await h.call("bash", {
			command: "sleep 0.5; echo first-ready-line; sleep 30",
			pty: true,
			title: "Ready",
			notify: "ready-line",
			yield_time_ms: 10000,
		});
		const waited = Date.now() - started;
		assert.ok(waited < 4000, `the call waited ${waited}ms after notify matched`);
		assert.equal(r.details.status, "running");
		assert.ok(typeof r.details.terminal_id === "string");
		assert.match(r.details.output, /first-ready-line/);
		assert.match(r.details.monitor ?? "", /^started /);
		await Bun.sleep(1000);
		assert.deepEqual(notices(h), []);
		const listed = await h.call("list_sessions", {});
		assert.equal(listed.details.sessions.find((s) => s.terminal_id === r.details.terminal_id)?.monitor?.returns, 0);
		await h.call("kill_session", { terminal_id: r.details.terminal_id });
	});

	it("delivers a notify match printed after the call went to the background, counting one return", async () => {
		const r = await h.call("bash", {
			command: "sleep 1.5; echo later-ready-line; sleep 30",
			pty: true,
			title: "Later",
			notify: "ready-line",
			yield_time_ms: 500,
		});
		assert.equal(r.details.status, "running");
		assert.ok(typeof r.details.terminal_id === "string");
		assert.doesNotMatch(r.details.output, /later-ready-line/);
		const match = () =>
			notices(h).find((content): content is string => typeof content === "string" && content.includes("later-ready-line"));
		assert.ok(await waitFor(() => match() !== undefined), JSON.stringify(notices(h)));
		assert.match(match() ?? "", /returns: 1\/10/);
		assert.ok(
			await waitFor(async () => {
				const listed = await h.call("list_sessions", {});
				return listed.details.sessions.find((s) => s.terminal_id === r.details.terminal_id)?.monitor?.returns === 1;
			}),
		);
		await h.call("kill_session", { terminal_id: r.details.terminal_id });
	});

	it("waits the whole yield window when notify does not match, and an exit inside it leaves no monitor notice", async () => {
		const started = Date.now();
		const running = await h.call("bash", {
			command: "echo other-line; sleep 30",
			pty: true,
			title: "Quiet",
			notify: "ready-line",
			yield_time_ms: 1200,
		});
		assert.ok(Date.now() - started >= 1100, `returned after ${Date.now() - started}ms`);
		assert.equal(running.details.status, "running");
		assert.ok(typeof running.details.terminal_id === "string");
		await h.call("kill_session", { terminal_id: running.details.terminal_id });
		const beforeExit = notices(h).length;
		const exited = await h.call("bash", {
			command: "sleep 0.3; echo done-line",
			pty: true,
			title: "Done",
			notify: "never-printed",
			yield_time_ms: 5000,
		});
		assert.equal(exited.details.exit_code, 0);
		assert.match(exited.details.output, /done-line/);
		await Bun.sleep(800);
		assert.deepEqual(notices(h).slice(beforeExit), []);
		const listed = await h.call("list_sessions", {});
		assert.equal(
			listed.details.sessions.some((s) => s.title === "Done"),
			false,
		);
	});

	it("clamps yield_time_ms: 0 to the 250ms lower bound instead of falling back to the 10s default", async () => {
		const started = Date.now();
		const r = await h.call("bash", { command: "sleep 3; echo y0-done", pty: true, title: "YieldZero", yield_time_ms: 0 });
		const elapsed = Date.now() - started;
		assert.ok(elapsed < 1500, `yield_time_ms: 0 waited ${elapsed}ms instead of clamping to 250ms`);
		assert.equal(r.details.status, "running");
		assert.equal(typeof r.details.terminal_id, "string");
		assert.equal(r.details.yield_time_ms, 250);
	});
});
