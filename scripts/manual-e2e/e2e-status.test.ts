import { strict as assert } from "node:assert";
import { afterEach, beforeEach, describe, it } from "node:test";
import { createHarness, type Harness, waitFor } from "../../tests/harness.ts";

const statusKey = "omp-actual-terminal.sessions";
const oneRunning = "omp-actual-terminal: 1 session running";

async function startSleep(h: Harness, seconds: number, yieldMs = 250): Promise<string> {
	const { details } = await h.call("bash", { pty: true, title: "Test command", command: `sleep ${seconds}`, yield_time_ms: yieldMs });
	assert.ok(typeof details.terminal_id === "string", JSON.stringify(details));
	return details.terminal_id;
}

function switchLeaf(h: Harness) {
	return h.emit({ type: "session_tree", oldLeafId: "old", newLeafId: "new" });
}

describe("running-session status", () => {
	let h: Harness;
	beforeEach(async () => {
		h = await createHarness();
		await h.start();
	});
	afterEach(async () => {
		await h.shutdown();
	});

	it("session_tree reports open terminals through the status line and a notice, never a widget", async () => {
		const sid = await startSleep(h, 10, 300);
		await switchLeaf(h);
		assert.equal(h.statuses.get(statusKey), oneRunning);
		assert.ok(
			h.notifications.some((n) => n.type === "warning" && n.message.includes("still running after /tree")),
			JSON.stringify(h.notifications),
		);
		assert.deepEqual(h.notices(), []);
		assert.deepEqual(h.widgets, []);

		await h.call("kill_session", { terminal_id: sid });
		assert.equal(h.statuses.get(statusKey), undefined);
		assert.deepEqual(h.widgets, []);
	});

	it("running-session footer clears automatically when a terminal exits", async () => {
		const sid = await startSleep(h, 0.4);
		assert.equal(h.statuses.get(statusKey), oneRunning);
		assert.ok(await waitFor(() => h.statuses.get(statusKey) === undefined), `status did not clear: ${h.statuses.get(statusKey)}`);

		const { details } = await h.call("list_sessions", {});
		assert.ok(!details.sessions.some((session) => session.terminal_id === sid));
	});

	it("running-session UI decrements when one of multiple terminals exits", async () => {
		const short = await startSleep(h, 1.2);
		const long = await startSleep(h, 10);
		await switchLeaf(h);
		assert.equal(h.statuses.get(statusKey), "omp-actual-terminal: 2 sessions running");
		assert.ok(await waitFor(() => h.statuses.get(statusKey) === oneRunning), `status did not decrement: ${h.statuses.get(statusKey)}`);
		assert.deepEqual(h.widgets, []);

		const { details } = await h.call("list_sessions", {});
		assert.ok(!details.sessions.some((session) => session.terminal_id === short));
		assert.ok(details.sessions.some((session) => session.terminal_id === long));
		await h.call("kill_session", { terminal_id: long });
		assert.deepEqual(h.widgets, []);
	});
});
