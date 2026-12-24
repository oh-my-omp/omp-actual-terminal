import { strict as assert } from "node:assert";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { createHarness, type Harness, textOf } from "../../tests/harness.ts";

describe("terminal result details", () => {
	let h: Harness;
	let sessions: string;
	beforeEach(async () => {
		sessions = mkdtempSync(join(tmpdir(), "oat-details-"));
		h = await createHarness({ sessionManager: SessionManager.create(process.cwd(), sessions) });
		await h.start();
	});
	afterEach(async () => {
		await h.shutdown();
		rmSync(sessions, { recursive: true, force: true });
	});

	async function startSleeper() {
		const { details } = await h.call("bash", { pty: true, title: "Test command", command: "sleep 10", yield_time_ms: 200 });
		assert.equal(details.status, "running");
		assert.ok(typeof details.terminal_id === "string");
		assert.ok(typeof details.log_path === "string" && details.log_path.length > 0);
		return { terminal_id: details.terminal_id, log_path: details.log_path };
	}

	it("external abort breaks the yield but leaves session alive", async () => {
		const signal = AbortSignal.timeout(100);
		const started = performance.now();
		const { details } = await h.call("bash", { pty: true, title: "Test command", command: "sleep 10", yield_time_ms: 30_000 }, { signal });
		const elapsed = performance.now() - started;
		assert.ok(signal.aborted);
		assert.ok(elapsed < 2000, `should have returned near abort time; elapsed=${elapsed}ms`);
		assert.ok(typeof details.terminal_id === "string");
		const list = await h.call("list_sessions", {});
		assert.ok(list.details.sessions.some((s) => s.terminal_id === details.terminal_id));
		await h.call("kill_session", { terminal_id: details.terminal_id });
	});

	it("response includes cwd, command, yield_time_ms in details and header", async () => {
		const result = await h.call("bash", { pty: true, title: "Test command", command: "echo ok", yield_time_ms: 2000 });
		assert.equal(result.details.exit_code, 0);
		assert.equal(result.details.cwd, process.cwd());
		assert.equal(result.details.command, "echo ok");
		assert.equal(result.details.yield_time_ms, 2000);
		const text = textOf(result);
		assert.ok(text.split("\n").includes(`cwd: ${process.cwd()}`), text);
	});

	it("short command includes a persistent log_path in details", async () => {
		const { details } = await h.call("bash", { pty: true, title: "Test command", command: "echo hello" });
		assert.equal(details.exit_code, 0);
		assert.ok(typeof details.log_path === "string" && details.log_path.length > 0);
		assert.match(readFileSync(details.log_path, "utf8"), /hello/);
	});

	it("list_sessions entries include log_path", async () => {
		const sleeper = await startSleeper();
		const { details } = await h.call("list_sessions", {});
		assert.equal(details.sessions.length, 1);
		const entry = details.sessions.find((s) => s.terminal_id === sleeper.terminal_id);
		assert.ok(entry);
		assert.equal(entry.log_path, sleeper.log_path);
		assert.ok(existsSync(sleeper.log_path));
		await h.call("kill_session", { terminal_id: sleeper.terminal_id });
	});

	it("kill_session details include log_path", async () => {
		const sleeper = await startSleeper();
		const { details } = await h.call("kill_session", { terminal_id: sleeper.terminal_id });
		assert.equal(details.killed, true);
		assert.equal(details.log_path, sleeper.log_path);
	});
});
