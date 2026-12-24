import { strict as assert } from "node:assert";
import { afterEach, beforeEach, describe, it } from "node:test";
import type { AgentToolResult, AgentToolUpdateCallback } from "@oh-my-pi/pi-coding-agent";
import type { ProcessUpdateDetails } from "../../src/index.ts";
import { createHarness, type Harness } from "../../tests/harness.ts";

function recordUpdates() {
	const updates: AgentToolResult<ProcessUpdateDetails>[] = [];
	const onUpdate: AgentToolUpdateCallback<ProcessUpdateDetails> = (partial) => {
		updates.push(partial);
	};
	return { updates, onUpdate };
}

describe("PTY output updates", () => {
	let h: Harness;
	beforeEach(async () => {
		h = await createHarness();
		await h.start();
	});
	afterEach(async () => {
		await h.shutdown();
	});

	it("onUpdate streams growing partial output while running", async () => {
		const { updates, onUpdate } = recordUpdates();
		const result = await h.call(
			"bash",
			{ pty: true, title: "Test command", command: "for i in 1 2 3 4; do echo beat-$i; sleep 0.25; done", yield_time_ms: 1500 },
			{ onUpdate },
		);
		assert.ok(updates.length >= 2, `expected >=2 partial updates; got ${updates.length}`);
		const first = updates[0]?.details?.output;
		const last = updates.at(-1)?.details?.output;
		assert.ok(typeof first === "string" && typeof last === "string");
		assert.ok(
			(last.match(/beat-\d/g) ?? []).length > (first.match(/beat-\d/g) ?? []).length,
			`later updates carry beats the first one did not: ${JSON.stringify({ first, last })}`,
		);
		assert.ok(last.includes("beat-1"), last);
		assert.ok(
			updates.every((u) => typeof u.details?.terminal_id === "string"),
			"partial updates should carry terminal_id",
		);
		if (result.details.running && result.details.terminal_id !== undefined)
			await h.call("kill_session", { terminal_id: result.details.terminal_id });
	});

	it("onUpdate sends no repeat while the screen, exit state and byte count stay unchanged", async () => {
		const { updates, onUpdate } = recordUpdates();
		const result = await h.call(
			"bash",
			{ pty: true, title: "Test command", command: "echo quiet-start; sleep 30", yield_time_ms: 2000 },
			{ onUpdate },
		);
		assert.ok(updates.length >= 1, "the first tick still streams the screen");
		const output = updates.at(-1)?.details?.output;
		assert.ok(typeof output === "string");
		assert.ok(output.includes("quiet-start"), output);
		for (let i = 1; i < updates.length; i++) {
			assert.notDeepEqual(updates[i], updates[i - 1], `update ${i} repeats update ${i - 1}`);
		}
		assert.ok(updates.length <= 3, `silence streams no repeats; got ${updates.length} updates`);
		assert.ok(result.details.terminal_id);
		await h.call("kill_session", { terminal_id: result.details.terminal_id });
	});
});
