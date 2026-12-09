import { strict as assert } from "node:assert";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it } from "node:test";
import { createHarness } from "../../tests/harness.ts";

it("a relative workdir resolves against the session cwd", async () => {
	const root = mkdtempSync(join(tmpdir(), "omp-actual-terminal-workdir-"));
	try {
		const sub = join(root, "sub");
		mkdirSync(sub);
		const h = await createHarness({ cwd: root });
		try {
			await h.start();
			const { details } = await h.call("bash", { pty: true, title: "Print working directory", command: "pwd -P", cwd: "sub" });
			assert.equal(details.cwd, sub);
			assert.equal(details.exit_code, 0);
			assert.equal(details.output.trim(), realpathSync(sub));
		} finally {
			await h.shutdown();
		}
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});
