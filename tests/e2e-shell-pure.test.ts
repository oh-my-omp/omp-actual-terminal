import { strict as assert } from "node:assert";
import { it } from "node:test";
import { IS_WINDOWS } from "../src/shell.ts";
import { createHarness } from "./harness.ts";

it("Windows: an invalid explicit shell is refused before launch without a fallback", { skip: !IS_WINDOWS }, async () => {
	const h = await createHarness();
	try {
		await h.start();
		await assert.rejects(
			() =>
				h.call("bash", {
					pty: true,
					title: "Unavailable shell",
					command: "echo fallback-must-not-run",
					shell: "definitely-not-a-real-shell-xyz",
				}),
			/not found on PATH/,
		);
		assert.equal((await h.call("list_sessions", {})).details.sessions.length, 0);
	} finally {
		await h.shutdown();
	}
});
