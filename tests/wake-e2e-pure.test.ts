import { strict as assert } from "node:assert";
import { it } from "node:test";
import { createHarness } from "./harness.ts";

it("set_on_exit on an unknown terminal_id throws unknown_terminal", async () => {
	const h = await createHarness();
	try {
		await h.start();
		await assert.rejects(() => h.call("set_on_exit", { terminal_id: "0123456789abcdef", on_exit: "none" }), /unknown_terminal/);
	} finally {
		await h.shutdown();
	}
});
