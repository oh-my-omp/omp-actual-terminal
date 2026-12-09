import { strict as assert } from "node:assert";
import { it } from "node:test";
import { createHarness } from "./harness.ts";

it("set_on_exit unknown job_id returns found: false", async () => {
	const h = await createHarness();
	try {
		await h.start();
		const r = await h.call("set_on_exit", { job_id: "bg_99999", on_exit: "none" });
		assert.equal(r.details.found, false);
	} finally {
		await h.shutdown();
	}
});
