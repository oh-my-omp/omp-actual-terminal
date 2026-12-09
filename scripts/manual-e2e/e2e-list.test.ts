import { strict as assert } from "node:assert";
import { afterEach, beforeEach, describe, it } from "node:test";
import type { ListedSession, ListSessionsDetails } from "../../src/index.ts";
import { createHarness, type Harness, waitFor } from "../../tests/harness.ts";

describe("list_sessions", () => {
	let h: Harness;
	beforeEach(async () => {
		h = await createHarness();
		await h.start();
	});
	afterEach(async () => {
		await h.shutdown();
	});

	async function list(): Promise<ListSessionsDetails> {
		return (await h.call("list_sessions", {})).details;
	}

	async function startCommand(command: string, yieldMs: number): Promise<string> {
		const { details } = await h.call("bash", { pty: true, title: "Test command", command, yield_time_ms: yieldMs });
		assert.ok(typeof details.job_id === "string", JSON.stringify(details));
		return details.job_id;
	}

	it("list_sessions enumerates live sessions", async () => {
		const first = await startCommand("sleep 10", 300);
		const second = await startCommand("sleep 11", 300);
		assert.notEqual(first, second);
		const { sessions, running_count } = await list();
		assert.equal(running_count, 2);
		assert.deepEqual(new Set(sessions.filter((s) => s.running).map((s) => s.job_id)), new Set([first, second]));
		await h.call("kill_session", { job_id: first });
		await h.call("kill_session", { job_id: second });
	});

	it("list_sessions retains returned sessions with exit info until lifecycle reclamation", async () => {
		const id = await startCommand("sleep 0.3", 250);
		assert.ok(await waitFor(() => h.statuses.get("omp-actual-terminal.sessions") === undefined), "exit was not observed");
		const { sessions, running_count, returned_count } = await list();
		assert.equal(running_count, 0);
		assert.equal(returned_count, 1);
		const entry: ListedSession | undefined = sessions.find((s) => s.job_id === id);
		assert.ok(entry, `returned session ${id} should remain listed`);
		assert.equal(entry.running, false);
		assert.equal(entry.exit_code, 0);
		assert.equal(entry.title, "Test command");
		assert.equal(entry.lifecycle?.returned, "normally");

		const again = await list();
		assert.equal(again.sessions.length, 1);
		const [retained] = again.sessions;
		assert.ok(retained);
		assert.equal(retained.job_id, id);
		assert.equal(retained.running, false);
	});
});
