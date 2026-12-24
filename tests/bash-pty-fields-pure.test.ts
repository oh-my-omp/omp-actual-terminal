import { strict as assert } from "node:assert";
import { it } from "node:test";
import { createHarness, textOf } from "./harness.ts";

const UNKNOWN_TERMINAL = "0123456789abcdef";

it("keeps the monitor tool's error result: status, code and the code-prefixed message", async () => {
	const h = await createHarness();
	await h.start();
	try {
		const r = await h.call("monitor", { terminal_id: UNKNOWN_TERMINAL, condition: "x" });
		assert.equal(r.isError, true);
		assert.deepEqual(r.details, {
			terminal_id: UNKNOWN_TERMINAL,
			status: "error",
			code: "unknown_terminal",
			message: `unknown_terminal: This conversation has no terminal ${UNKNOWN_TERMINAL}; read term:// lists its terminals.`,
		});
		assert.deepEqual(JSON.parse(textOf(r)), r.details);
	} finally {
		await h.shutdown();
	}
});
