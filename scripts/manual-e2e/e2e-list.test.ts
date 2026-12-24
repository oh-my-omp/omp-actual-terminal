import { strict as assert } from "node:assert";
import { afterEach, beforeEach, describe, it } from "node:test";
import type { ListSessionsDetails } from "../../src/index.ts";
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
		assert.ok(typeof details.terminal_id === "string", JSON.stringify(details));
		return details.terminal_id;
	}

	it("list_sessions enumerates open terminals", async () => {
		const first = await startCommand("sleep 10", 300);
		const second = await startCommand("sleep 11", 300);
		assert.notEqual(first, second);
		const { sessions } = await list();
		assert.deepEqual(new Set(sessions.map((session) => session.terminal_id)), new Set([first, second]));
		await h.call("kill_session", { terminal_id: first });
		await h.call("kill_session", { terminal_id: second });
		assert.deepEqual((await list()).sessions, []);
	});

	it("list_sessions lists open terminals only and drops one that exited", async () => {
		const id = await startCommand("sleep 0.3", 250);
		assert.ok(await waitFor(async () => (await list()).sessions.length === 0), "the exited terminal left the list");
		assert.ok(!(await list()).sessions.some((session) => session.terminal_id === id));
	});
});
