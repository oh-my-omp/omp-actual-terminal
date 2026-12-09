import { strict as assert } from "node:assert";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import type { PluginSettingsReader } from "../../src/plugin-settings.ts";
import { findOnPath, IS_WINDOWS } from "../../src/shell.ts";
import { createHarness, type Harness } from "../../tests/harness.ts";

const POSIX_SHELLS = (IS_WINDOWS ? ["bash"] : ["bash", "zsh", "sh"]).filter((shell) => findOnPath(shell) !== undefined);
const terminal = { pty: true, title: "init test", yield_time_ms: 10_000 };
const live = new Set<Harness>();
let root: string;

async function started(pluginSettings: PluginSettingsReader): Promise<Harness> {
	const h = await createHarness({ cwd: root, pluginSettings });
	live.add(h);
	await h.start();
	return h;
}

beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), "ue-init-"));
});

afterEach(async () => {
	for (const h of live) await h.shutdown();
	live.clear();
	rmSync(root, { recursive: true, force: true });
});

describe("exec.initFile", () => {
	for (const shell of [undefined, ...POSIX_SHELLS]) {
		it(`brings the file's exports and aliases to commands under ${shell ?? "the session's shell"}`, async () => {
			mkdirSync(join(root, "sub"));
			writeFileSync(join(root, "init.sh"), "export UE_PRESET=preset-ok\nalias greet='echo greeted --flag'\n");
			const h = await started(async () => ({ "exec.initFile": "init.sh" }));
			const command = `greet one; printf 'env=%s\\n' "$UE_PRESET"; printf '%s\\n' "it's quoted"`;
			const { details } = await h.call("bash", { ...terminal, command, ...(shell === undefined ? {} : { shell }), cwd: "sub" });
			assert.equal(details.exit_code, 0, JSON.stringify(details));
			assert.match(details.output, /greeted --flag one/);
			assert.match(details.output, /env=preset-ok/);
			assert.match(details.output, /it's quoted/);
			assert.equal(details.command, command, "results name the command as given");
		});
	}

	it("leaves commands as they are when the setting is absent or blank", async () => {
		writeFileSync(join(root, "init.sh"), "alias greet='echo greeted'\n");
		for (const values of [{}, { "exec.initFile": "  " }]) {
			const h = await started(async () => values);
			const { details } = await h.call("bash", { ...terminal, command: "greet one", shell: "bash" });
			assert.equal(details.exit_code, 127, JSON.stringify(details));
			assert.doesNotMatch(details.output, /greeted/);
		}
	});

	it("stops before the command when the file fails", async () => {
		const marker = join(root, "ran");
		const cases = [
			{ body: "set -e\nfalse\nexport AFTER=1\n", expected: 1 },
			{ body: "return 3\n", expected: 3 },
		];
		for (const { body, expected } of cases) {
			const path = join(root, "init.sh");
			writeFileSync(path, body);
			const h = await started(async () => ({ "exec.initFile": path }));
			const { details } = await h.call("bash", { ...terminal, command: "touch ran", shell: "bash" });
			assert.equal(details.exit_code, expected, `${body}: ${JSON.stringify(details)}`);
			assert.equal(existsSync(marker), false, `${body}: the command must not run`);
		}
	});
});
