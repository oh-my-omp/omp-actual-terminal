import { strict as assert } from "node:assert";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it } from "node:test";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { IS_WINDOWS } from "../../src/shell.ts";
import { createHarness, waitFor } from "../../tests/harness.ts";

it("session_switch to a new or different session clears running and returned terminals and suppresses old notices, while session_branch and same-session reload keep them", async () => {
	const cwd = process.cwd();
	const dir = mkdtempSync(join(tmpdir(), "omp-terminal-switch-"));
	try {
		const sessionManager = SessionManager.create(cwd, dir);
		await sessionManager.ensureOnDisk();
		const fileC = sessionManager.getSessionFile();
		assert.ok(fileC);
		await sessionManager.newSession();
		const h = await createHarness({ cwd, sessionManager });
		const list = async () => (await h.call("list_sessions", {})).details;
		try {
			await h.start();
			const exited = await h.call("bash", {
				pty: true,
				title: "PrevExited",
				command: "sleep 0.4; exit 3",
				yield_time_ms: 250,
				on_exit: "wake",
			});
			assert.equal(exited.details.status, "running");
			assert.ok(
				await waitFor(async () => {
					const sessions = await list();
					return sessions.running_count === 0 && sessions.returned_count === 1;
				}),
			);
			const live = await h.call("bash", { pty: true, title: "PrevLive", command: "sleep 15", yield_time_ms: 250, on_exit: "wake" });
			assert.equal(live.details.status, "running");
			const livePid = (await list()).sessions.find((s) => s.job_id === live.details.job_id)?.pid;
			const kept = new Set([live.details.job_id, exited.details.job_id]);
			await sessionManager.ensureOnDisk();
			const previousSessionFile = sessionManager.getSessionFile();
			assert.ok(previousSessionFile);
			const current = h.contextFor({ sessionManager });
			await h.emit({ type: "session_branch", reason: "branch", previousSessionFile }, current);
			assert.deepEqual(new Set((await list()).sessions.map((s) => s.job_id)), kept);
			await sessionManager.setSessionFile(previousSessionFile);
			await h.emit({ type: "session_switch", reason: "resume", previousSessionFile }, current);
			assert.deepEqual(new Set((await list()).sessions.map((s) => s.job_id)), kept);

			const beforeSwitch = h.sent.length;
			await sessionManager.newSession();
			const ctxB = h.contextFor({ sessionManager });
			await h.emit({ type: "session_switch", reason: "new", previousSessionFile }, ctxB);
			assert.deepEqual((await list()).sessions, []);
			if (!IS_WINDOWS) {
				assert.ok(typeof livePid === "number");
				assert.throws(() => process.kill(livePid, 0), { code: "ESRCH" });
			}
			await h.emit({ type: "agent_end", messages: [], willContinue: false, awaitingAsyncWork: false }, ctxB);
			await Bun.sleep(300);
			assert.deepEqual(h.sent.slice(beforeSwitch), []);

			const liveB = await h.call("bash", { pty: true, title: "SessBLive", command: "sleep 15", yield_time_ms: 250 });
			assert.equal(liveB.details.status, "running");
			const fileB = sessionManager.getSessionFile();
			await sessionManager.setSessionFile(fileC);
			const ctxC = h.contextFor({ sessionManager });
			await h.emit({ type: "session_switch", reason: "resume", previousSessionFile: fileB }, ctxC);
			assert.deepEqual((await list()).sessions, []);
			await h.emit({ type: "agent_end", messages: [], willContinue: false, awaitingAsyncWork: false }, ctxC);
			assert.deepEqual(h.sent.slice(beforeSwitch), []);
		} finally {
			await h.shutdown();
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
