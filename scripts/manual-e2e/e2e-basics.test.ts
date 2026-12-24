import { strict as assert } from "node:assert";
import { afterEach, beforeEach, describe, it } from "node:test";
import { EmptyPollRemovedError } from "../../src/index.ts";
import { createHarness, type Harness, projectionAt, textOf, waitFor } from "../../tests/harness.ts";

function monitorEndText(h: Harness): string | undefined {
	const content = h.sent.find(
		({ message }) =>
			message.customType === "omp-actual-terminal-notice" &&
			typeof message.content === "string" &&
			message.content.includes("monitor ended:"),
	)?.message.content;
	return typeof content === "string" ? content : undefined;
}

describe("terminal basics", () => {
	let h: Harness;
	beforeEach(async () => {
		h = await createHarness();
		await h.start();
	});
	afterEach(async () => {
		await h.shutdown();
	});

	it("rejects zero-byte input before observation and preserves later input", async () => {
		const started = await h.call("bash", {
			pty: true,
			title: "Test command",
			command: "sleep 0.5; echo unobserved-marker; exec cat",
			yield_time_ms: 250,
		});
		const { terminal_id: sid, terminal_url: url } = started.details;
		assert.ok(typeof sid === "string");
		assert.ok(typeof url === "string");
		assert.ok(await waitFor(async () => (await projectionAt(url)).screenLines.some((line) => line.includes("unobserved-marker"))));
		for (const input of [{}, { chars: "" }, { chars_b64: "" }, { chars_b64: " \n" }]) {
			await assert.rejects(h.call("write_stdin", { terminal_id: sid, ...input }), (error: unknown) => {
				assert.ok(error instanceof EmptyPollRemovedError);
				assert.equal(error.code, "empty_poll_removed");
				assert.ok(error.message.includes(`read ${url}`), error.message);
				assert.match(error.message, /monitor/);
				return true;
			});
		}
		const after = await h.call("write_stdin", { terminal_id: sid, chars: "after\n" });
		assert.equal(after.details.running, true);
		assert.match(after.details.output, /unobserved-marker/);
		assert.match(after.details.output, /after/);
		await assert.rejects(h.call("write_stdin", { terminal_id: "0f3c9a5d7b21", chars: "x" }), /unknown_terminal/);
	});

	it("short-lived command returns exit_code, running false and its terminal_id", async () => {
		const { details } = await h.call("bash", { pty: true, title: "Test command", command: "echo hello && echo world" });
		assert.equal(details.exit_code, 0);
		assert.equal(details.running, false);
		assert.equal(typeof details.terminal_id, "string");
		assert.ok(details.output.includes("hello"));
		assert.ok(details.output.includes("world"));
	});

	it("list_sessions strips only control bytes from a command, keeping an escape sequence's printable rest", async () => {
		const { details } = await h.call("bash", { pty: true, title: "Escaped", command: "sleep 10 # \u001b[31mred", yield_time_ms: 200 });
		const listed = await h.call("list_sessions", {});
		const text = textOf(listed);
		assert.ok(
			text.split("\n").some((line) => line.endsWith("  sleep 10 # [31mred")),
			text,
		);
		assert.ok(typeof details.terminal_id === "string");
		await h.call("kill_session", { terminal_id: details.terminal_id });
	});

	it("long-running command yields a session and monitor awaits completion", async () => {
		const { details } = await h.call("bash", {
			pty: true,
			title: "Test command",
			command: "for i in 1 2 3 4 5; do echo tick $i; sleep 0.3; done",
			yield_time_ms: 600,
		});
		assert.equal(details.exit_code, undefined, "should still be running");
		assert.ok(typeof details.terminal_id === "string", `got terminal_id=${details.terminal_id}`);
		assert.ok(details.output.includes("tick 1"), `first out: ${details.output}`);
		const monitoring = await h.call("monitor", { terminal_id: details.terminal_id });
		assert.equal(monitoring.details.status, "started");
		assert.ok(await waitFor(() => monitorEndText(h) !== undefined));
		assert.ok(typeof details.terminal_url === "string");
		const projection = await projectionAt(details.terminal_url);
		assert.ok(projection.screenLines.some((line) => line.includes("tick 5")));
		const listed = await h.call("list_sessions", {});
		assert.match(monitorEndText(h) ?? "", /exit_code=0/);
		assert.equal(
			listed.details.sessions.some((s) => s.terminal_id === details.terminal_id),
			false,
		);
	});

	it("blank monitor fields count as omitted and a blank signal terminates with the default", async () => {
		const started = await h.call("bash", { pty: true, title: "Test command", command: "sleep 0.4; echo done", yield_time_ms: 300 });
		assert.ok(typeof started.details.terminal_id === "string");
		const blanked = await h.call("monitor", { terminal_id: started.details.terminal_id, condition: " ", judge: "" });
		assert.equal(blanked.details.status, "started", JSON.stringify(blanked.details));
		assert.deepEqual(blanked.details.monitor.watch, { kind: "end" });
		const target = await h.call("bash", { pty: true, title: "Kill target", command: "sleep 30", yield_time_ms: 300, async: true });
		assert.ok(typeof target.details.terminal_id === "string");
		const killed = await h.call("kill_session", { terminal_id: target.details.terminal_id, signal: " " });
		assert.equal(killed.details.terminal_id, target.details.terminal_id);
		assert.equal(killed.details.killed, true);
		assert.equal(killed.details.requested_signal, "SIGTERM");
		assert.ok(await waitFor(() => monitorEndText(h) !== undefined));
	});

	it("write_stdin sends input and terminal EOF to cat", async () => {
		const started = await h.call("bash", { pty: true, title: "Test command", command: "stty -echo; exec cat", yield_time_ms: 300 });
		const sid = started.details.terminal_id;
		assert.ok(typeof sid === "string", `got ${JSON.stringify(started.details)}`);
		const echoed = await h.call("write_stdin", { terminal_id: sid, chars: "hello from stdin\n", yield_time_ms: 400 });
		assert.ok(echoed.details.output.includes("hello from stdin"), `got ${JSON.stringify(echoed.details)}`);
		assert.ok(typeof echoed.details.terminal_id === "string");
		const ended = await h.call("write_stdin", { terminal_id: sid, chars: "\x04", yield_time_ms: 5000 });
		assert.equal(ended.details.exit_code, 0);
		assert.equal(ended.details.running, false);
		assert.equal(ended.details.terminal_id, sid);
	});
});
