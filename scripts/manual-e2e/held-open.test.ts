import { strict as assert } from "node:assert";
import { tmpdir } from "node:os";
import { it } from "node:test";
import { ExecSession } from "../../src/session.ts";
import { IS_WINDOWS } from "../../src/shell.ts";
import { memoryRecords, waitFor } from "../../tests/harness.ts";

it("normal foreground process: shellExited stays false while it runs", { skip: IS_WINDOWS }, async () => {
	const session = ExecSession.spawn("bg_1000", {
		title: "Held-open shell",
		agentId: "Main",
		records: memoryRecords,
		shell: "bash",
		command: ["bash", "-c", "sleep 2"],
		cwd: tmpdir(),
		env: process.env,
	});
	try {
		assert.equal(session.failureMessage, null, "spawn must succeed");
		assert.equal(session.shellExited, false, "shell is alive while the command runs");
		assert.equal(session.hasExited, false);
		assert.equal(await waitFor(() => session.hasExited, 5000), true, "exits normally when done");
		assert.equal(session.shellExited, true);
	} finally {
		if (!session.hasExited) {
			session.kill("SIGKILL");
			assert.ok(await waitFor(() => session.hasExited, 5000), "session exits after cleanup");
		}
	}
});
