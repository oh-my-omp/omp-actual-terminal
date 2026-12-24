import { strict as assert } from "node:assert";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it } from "node:test";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { IS_WINDOWS } from "../../src/shell.ts";
import { createHarness } from "../../tests/harness.ts";

it("switching to another conversation and session_branch end the terminals, while reloading the same session file keeps them", async () => {
	const cwd = process.cwd();
	const dir = mkdtempSync(join(tmpdir(), "omp-terminal-switch-"));
	try {
		const sessionManager = SessionManager.create(cwd, dir);
		await sessionManager.ensureOnDisk();
		const firstFile = sessionManager.getSessionFile();
		assert.ok(firstFile);
		await sessionManager.newSession();
		const h = await createHarness({ cwd, sessionManager });
		const list = async () => (await h.call("list_sessions", {})).details.sessions;
		const ids = async () => (await list()).map((session) => session.terminal_id);
		const openLive = async (title: string) => {
			const { details } = await h.call("bash", { pty: true, title, command: "sleep 15", yield_time_ms: 250, on_exit: "wake" });
			assert.equal(details.running, true);
			const id = details.terminal_id;
			assert.ok(id !== undefined, JSON.stringify(details));
			const pid = (await list()).find((session) => session.terminal_id === id)?.pid;
			assert.ok(typeof pid === "number");
			return { id, pid };
		};
		const alive = (pid: number): void => {
			if (!IS_WINDOWS) process.kill(pid, 0);
		};
		const gone = (pid: number): void => {
			if (!IS_WINDOWS) assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
		};
		try {
			await h.start();

			const reloaded = await openLive("KeptOnSameFileReload");
			await sessionManager.ensureOnDisk();
			const currentFile = sessionManager.getSessionFile();
			assert.ok(currentFile);
			const current = h.contextFor({ sessionManager });
			await h.emit({ type: "session_switch", reason: "resume", previousSessionFile: currentFile }, current);
			assert.deepEqual(await ids(), [reloaded.id]);
			alive(reloaded.pid);

			const beforeBranch = h.sent.length;
			await h.emit({ type: "session_branch", reason: "branch", previousSessionFile: currentFile }, current);
			assert.deepEqual(await ids(), []);
			gone(reloaded.pid);
			await h.emit({ type: "agent_end", messages: [], willContinue: false, awaitingAsyncWork: false }, current);
			await Bun.sleep(400);
			assert.deepEqual(h.sent.slice(beforeBranch), []);

			const branched = await openLive("EndedByNewSession");
			await sessionManager.newSession();
			const ctxNew = h.contextFor({ sessionManager });
			const beforeNew = h.sent.length;
			await h.emit({ type: "session_switch", reason: "new", previousSessionFile: currentFile }, ctxNew);
			assert.deepEqual(await ids(), []);
			gone(branched.pid);
			await h.emit({ type: "agent_end", messages: [], willContinue: false, awaitingAsyncWork: false }, ctxNew);
			await Bun.sleep(400);
			assert.deepEqual(h.sent.slice(beforeNew), []);

			const switched = await openLive("EndedByOtherFile");
			await sessionManager.ensureOnDisk();
			const otherFile = sessionManager.getSessionFile();
			assert.ok(otherFile);
			await sessionManager.setSessionFile(firstFile);
			const ctxFirst = h.contextFor({ sessionManager });
			const beforeOther = h.sent.length;
			await h.emit({ type: "session_switch", reason: "resume", previousSessionFile: otherFile }, ctxFirst);
			assert.deepEqual(await ids(), []);
			gone(switched.pid);
			await h.emit({ type: "agent_end", messages: [], willContinue: false, awaitingAsyncWork: false }, ctxFirst);
			await Bun.sleep(400);
			assert.deepEqual(h.sent.slice(beforeOther), []);

			const kept = await openLive("KeptOnOtherFileReload");
			await sessionManager.ensureOnDisk();
			await h.emit({ type: "session_switch", reason: "resume", previousSessionFile: firstFile }, ctxFirst);
			assert.deepEqual(await ids(), [kept.id]);
			alive(kept.pid);
			await h.call("kill_session", { terminal_id: kept.id });
			assert.deepEqual(await ids(), []);
		} finally {
			await h.shutdown();
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
