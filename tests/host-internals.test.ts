import { strict as assert } from "node:assert";
import { describe, it } from "node:test";
import { missingHostInternals } from "../src/host-internals.ts";

describe("host-internal references", () => {
	it("each module, instance and member the plugin reaches past the extension API still exists in the installed omp", async () => {
		assert.deepEqual(await missingHostInternals(), []);
	});
});
