import { strict as assert } from "node:assert";
import { afterEach, beforeEach, describe, it } from "node:test";
import { EmptyPollRemovedError } from "../../src/index.ts";
import { readTerminal } from "../../src/terminal-resource.ts";
import { createHarness, type Harness, textOf, waitFor } from "../../tests/harness.ts";

function monitorEnded(h: Harness): boolean {
	return h.sent.some(
		({ message }) =>
			message.customType === "omp-actual-terminal-notice" &&
			typeof message.content === "string" &&
			message.content.includes("monitor ended:"),
	);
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
		const { job_id: sid, terminal_url: url } = started.details;
		assert.ok(typeof sid === "string");
		assert.ok(typeof url === "string");
		assert.ok(await waitFor(() => readTerminal(url.slice(7)).screenLines.some((line) => line.includes("unobserved-marker"))));
		for (const input of [{}, { chars: "" }, { chars_b64: "" }, { chars_b64: " \n" }]) {
			await assert.rejects(h.call("write_stdin", { job_id: sid, ...input }), (error: unknown) => {
				assert.ok(error instanceof EmptyPollRemovedError);
				assert.equal(error.code, "empty_poll_removed");
				assert.ok(error.message.includes(`read ${url}`), error.message);
				assert.match(error.message, /monitor/);
				return true;
			});
		}
		const after = await h.call("write_stdin", { job_id: sid, chars: "after\n" });
		assert.equal(after.details.running, true);
		assert.match(after.details.output, /unobserved-marker/);
		assert.match(after.details.output, /after/);
		for (const input of [{}, { chars: "" }, { chars_b64: "" }]) {
			await assert.rejects(h.call("write_stdin", { job_id: "bg_0", ...input }), EmptyPollRemovedError);
		}
	});

	it("short-lived command returns exit_code and no job_id", async () => {
		const { details } = await h.call("bash", { pty: true, title: "Test command", command: "echo hello && echo world" });
		assert.equal(details.exit_code, 0);
		assert.equal(details.job_id, undefined);
		assert.ok(details.output.includes("hello"));
		assert.ok(details.output.includes("world"));
	});

	it("process that exits BETWEEN calls remains readable through its terminal", async () => {
		const { details } = await h.call("bash", {
			pty: true,
			title: "Test command",
			command: "for i in 1 2 3; do echo tock $i; sleep 0.2; done",
			yield_time_ms: 250,
		});
		assert.ok(typeof details.job_id === "string", `first yield should return job_id; got ${JSON.stringify(details)}`);
		assert.ok(typeof details.terminal_url === "string");
		await Bun.sleep(800);
		const projection = readTerminal(details.terminal_url.slice(7));
		assert.ok(projection.screenLines.some((line) => line.includes("tock 3")));
		const listed = await h.call("list_sessions", {});
		assert.equal(listed.details.sessions.find((s) => s.job_id === details.job_id)?.exit_code, 0);
	});

	it("list_sessions strips only control bytes from a command, keeping an escape sequence's printable rest", async () => {
		const { details } = await h.call("bash", { pty: true, title: "Escaped", command: "sleep 10 # \u001b[31mred", yield_time_ms: 200 });
		const listed = await h.call("list_sessions", {});
		const text = textOf(listed);
		assert.ok(
			text.split("\n").some((line) => line.endsWith("  sleep 10 # [31mred")),
			text,
		);
		assert.ok(typeof details.job_id === "string");
		await h.call("kill_session", { job_id: details.job_id });
	});

	it("long-running command yields a session and monitor awaits completion", async () => {
		const { details } = await h.call("bash", {
			pty: true,
			title: "Test command",
			command: "for i in 1 2 3 4 5; do echo tick $i; sleep 0.3; done",
			yield_time_ms: 600,
		});
		assert.equal(details.exit_code, undefined, "should still be running");
		assert.ok(typeof details.job_id === "string", `got job_id=${details.job_id}`);
		assert.ok(details.output.includes("tick 1"), `first out: ${details.output}`);
		const monitoring = await h.call("monitor", { job_id: details.job_id });
		assert.equal(monitoring.details.status, "started");
		assert.ok(await waitFor(() => monitorEnded(h)));
		assert.ok(typeof details.terminal_url === "string");
		const projection = readTerminal(details.terminal_url.slice(7));
		assert.ok(projection.screenLines.some((line) => line.includes("tick 5")));
		const listed = await h.call("list_sessions", {});
		assert.equal(listed.details.sessions.find((s) => s.job_id === details.job_id)?.exit_code, 0);
	});

	it("blank monitor fields count as omitted and a blank signal terminates with the default", async () => {
		const started = await h.call("bash", { pty: true, title: "Test command", command: "sleep 0.4; echo done", yield_time_ms: 300 });
		assert.ok(typeof started.details.job_id === "string");
		const blanked = await h.call("monitor", { job_id: started.details.job_id, condition: " ", judge: "" });
		assert.equal(blanked.details.status, "started", JSON.stringify(blanked.details));
		assert.deepEqual(blanked.details.monitor.watch, { kind: "end" });
		const target = await h.call("bash", { pty: true, title: "Kill target", command: "sleep 30", yield_time_ms: 300, async: true });
		assert.ok(typeof target.details.job_id === "string");
		const killed = await h.call("kill_session", { job_id: target.details.job_id, signal: " " });
		assert.ok(killed.details.found);
		assert.equal(killed.details.killed, true);
		assert.equal(killed.details.requested_signal, "SIGTERM");
		assert.ok(await waitFor(() => monitorEnded(h)));
	});

	it("write_stdin sends input and terminal EOF to cat", async () => {
		const started = await h.call("bash", { pty: true, title: "Test command", command: "stty -echo; exec cat", yield_time_ms: 300 });
		const sid = started.details.job_id;
		assert.ok(typeof sid === "string", `got ${JSON.stringify(started.details)}`);
		const echoed = await h.call("write_stdin", { job_id: sid, chars: "hello from stdin\n", yield_time_ms: 400 });
		assert.ok(echoed.details.output.includes("hello from stdin"), `got ${JSON.stringify(echoed.details)}`);
		assert.ok(typeof echoed.details.job_id === "string");
		const ended = await h.call("write_stdin", { job_id: sid, chars: "\x04", yield_time_ms: 5000 });
		assert.equal(ended.details.exit_code, 0);
		assert.equal(ended.details.job_id, undefined);
	});

	it("kill_session terminates a stuck process", async () => {
		const started = await h.call("bash", { pty: true, title: "Test command", command: "sleep 60", yield_time_ms: 300 });
		const sid = started.details.job_id;
		assert.ok(typeof sid === "string");
		const t0 = Date.now();
		const { details } = await h.call("kill_session", { job_id: sid });
		const dt = Date.now() - t0;
		assert.ok(dt < 2500, `kill_session took too long: ${dt}ms`);
		assert.equal(details.job_id, sid);
		assert.ok(details.found);
		assert.ok(details.signal === "SIGTERM" || details.exit_code != null, `details=${JSON.stringify(details)}`);
	});
});
