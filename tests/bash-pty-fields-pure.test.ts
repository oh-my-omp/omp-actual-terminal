import { strict as assert } from "node:assert";
import { it } from "node:test";
import { createHarness, textOf } from "./harness.ts";

it("keeps the monitor tool's error result: status, code and the code-prefixed message", async () => {
	const h = await createHarness();
	await h.start();
	try {
		const r = await h.call("monitor", { job_id: "no-such-terminal", condition: "x" });
		assert.equal(r.isError, true);
		assert.deepEqual(r.details, {
			job_id: "no-such-terminal",
			status: "error",
			code: "unknown_job",
			message: "unknown_job: No such terminal: no-such-terminal",
		});
		assert.deepEqual(JSON.parse(textOf(r)), r.details);
	} finally {
		await h.shutdown();
	}
});
