import { strict as assert } from "node:assert";
import { afterEach, beforeEach, describe, it } from "node:test";
import { createHarness, type Harness, waitFor } from "../../tests/harness.ts";

const statusKey = "omp-actual-terminal.sessions";
const oneRunning = "omp-actual-terminal: 1 session running";

async function startSleep(h: Harness, seconds: number, yieldMs = 250): Promise<string> {
	const { details } = await h.call("bash", { pty: true, title: "Test command", command: `sleep ${seconds}`, yield_time_ms: yieldMs });
	assert.ok(typeof details.job_id === "string", JSON.stringify(details));
	return details.job_id;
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

	it("session_tree reports running sessions through the status line and a notice, never a widget", async () => {
		const sid = await startSleep(h, 10, 300);
		await switchLeaf(h);
		assert.equal(h.statuses.get(statusKey), oneRunning);
		assert.ok(
			h.notifications.some((n) => n.type === "warning" && n.message.includes("still running after /tree")),
			JSON.stringify(h.notifications),
		);
		assert.deepEqual(h.notices(), []);
		assert.deepEqual(h.widgets, []);

		await h.call("kill_session", { job_id: sid });
		assert.equal(h.statuses.get(statusKey), undefined);
		assert.deepEqual(h.widgets, []);
	});

	it("running-session footer clears automatically when a background process exits", async () => {
		const sid = await startSleep(h, 0.4);
		assert.equal(h.statuses.get(statusKey), oneRunning);
		assert.ok(await waitFor(() => h.statuses.get(statusKey) === undefined), `status did not clear: ${h.statuses.get(statusKey)}`);

		const { details } = await h.call("list_sessions", {});
		assert.equal(details.sessions.find((session) => session.job_id === sid)?.exit_code, 0);
	});

	it("running-session UI decrements when one of multiple sessions exits", async () => {
		const short = await startSleep(h, 1.2);
		const long = await startSleep(h, 10);
		await switchLeaf(h);
		assert.equal(h.statuses.get(statusKey), "omp-actual-terminal: 2 sessions running");
		assert.ok(await waitFor(() => h.statuses.get(statusKey) === oneRunning), `status did not decrement: ${h.statuses.get(statusKey)}`);
		assert.deepEqual(h.widgets, []);

		const { details } = await h.call("list_sessions", {});
		assert.equal(details.sessions.find((session) => session.job_id === short)?.exit_code, 0);
		assert.equal(details.sessions.find((session) => session.job_id === long)?.running, true);
		await h.call("kill_session", { job_id: long });
	});
});
