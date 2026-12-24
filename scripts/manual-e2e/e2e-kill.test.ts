import { strict as assert } from "node:assert";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { DEFAULT_MAX_BYTES } from "@oh-my-pi/pi-coding-agent/tools/streaming-output";
import { IS_WINDOWS } from "../../src/shell.ts";
import { createHarness, type Harness, textOf, waitFor } from "../../tests/harness.ts";

describe("kill_session", () => {
	let h: Harness;
	let sessions: string;
	beforeEach(async () => {
		sessions = mkdtempSync(join(tmpdir(), "oat-kill-"));
		h = await createHarness({ sessionManager: SessionManager.create(process.cwd(), sessions) });
		await h.start();
	});
	afterEach(async () => {
		await h.shutdown();
		rmSync(sessions, { recursive: true, force: true });
	});

	it("kill_session bounds delayed noisy output while the log retains the complete stream", async () => {
		const started = await h.call("bash", {
			pty: true,
			title: "Test command",
			command: 'sleep 0.8; for i in $(seq 1 4000); do echo "kill-line-$i-xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx"; done; sleep 60',
			yield_time_ms: 250,
		});
		const { terminal_id, log_path } = started.details;
		assert.ok(terminal_id);
		assert.ok(log_path);
		assert.ok(
			await waitFor(() => existsSync(log_path) && readFileSync(log_path, "utf8").includes("kill-line-4000-")),
			"noisy command did not finish its output burst",
		);

		const killed = await h.call("kill_session", { terminal_id });
		const { details } = killed;
		assert.equal(details.operation, "kill_session");
		assert.equal(details.terminal_id, terminal_id);
		assert.equal(details.status, "killed");
		assert.equal(details.running, false);
		assert.equal(details.killed, true);
		assert.equal(Object.hasOwn(details, "final_output"), false);
		assert.ok(Buffer.byteLength(details.output) <= DEFAULT_MAX_BYTES);
		assert.ok(details.terminal);
		assert.ok(details.output.split("\n").length <= details.terminal.rows);
		assert.match(details.output, /kill-line-4000-/);
		const text = textOf(killed);
		assert.match(text, /^\[killed\]/);
		assert.ok(Buffer.byteLength(text) < DEFAULT_MAX_BYTES + 4096);

		const fullLog = readFileSync(log_path, "utf8");
		const logged = Array.from(fullLog.matchAll(/kill-line-(\d+)-/g), (match) => Number(match[1]));
		assert.deepEqual(
			logged,
			Array.from({ length: 4000 }, (_, index) => index + 1),
		);
	});

	it("kill_session escalates to SIGKILL when SIGTERM is trapped", async () => {
		const started = await h.call("bash", {
			pty: true,
			title: "Test command",
			command: "trap '' TERM; sleep 60",
			shell: "bash",
			yield_time_ms: 300,
		});
		const { terminal_id } = started.details;
		assert.ok(terminal_id);
		const { details } = await h.call("kill_session", { terminal_id });
		assert.equal(details.terminal_id, terminal_id);
		assert.equal(details.escalated, !IS_WINDOWS);
		if (IS_WINDOWS) {
			const listed = await h.call("list_sessions", {});
			assert.ok(!listed.details.sessions.some((session) => session.terminal_id === terminal_id));
		} else {
			assert.equal(details.status, "killed");
		}
	});

	it("kill_session normalizes signal names (lowercase, no SIG prefix) and ends a terminal that exits on SIGTERM without the escalation grace", async () => {
		const started = await h.call("bash", { pty: true, title: "Test command", command: "sleep 60", yield_time_ms: 300 });
		const { terminal_id } = started.details;
		assert.ok(terminal_id);
		const killedAt = Date.now();
		const { details } = await h.call("kill_session", { terminal_id, signal: "term" });
		const elapsed = Date.now() - killedAt;
		assert.ok(elapsed < 1500, `kill_session took ${elapsed}ms for a terminal that exits on SIGTERM`);
		assert.equal(details.terminal_id, terminal_id);
		assert.equal(details.requested_signal, "SIGTERM");
		assert.ok(details.signal === "SIGTERM" || details.exit_code != null);
	});
});
