import { strict as assert } from "node:assert";
import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, it } from "node:test";
import { resolveInitPath, shellScript } from "../src/exec-init.ts";
import type { PluginSettingsReader } from "../src/plugin-settings.ts";
import { createHarness, type Harness } from "./harness.ts";

const live = new Set<Harness>();
const roots: string[] = [];

function tempRoot(): string {
	const root = mkdtempSync(join(tmpdir(), "ue-init-"));
	roots.push(root);
	return root;
}

afterEach(async () => {
	for (const h of live) await h.shutdown();
	live.clear();
	for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe("exec.initFile", () => {
	it("refuses the call before spawning when the setting cannot be used", async () => {
		const root = tempRoot();
		mkdirSync(join(root, "dir"));
		const failing: Array<[PluginSettingsReader, string]> = [
			[async () => ({ "exec.initFile": "missing.sh" }), `exec.initFile does not exist: ${join(root, "missing.sh")}`],
			[async () => ({ "exec.initFile": "dir" }), `exec.initFile is not a regular file: ${join(root, "dir")}`],
			[async () => ({ "exec.initFile": 42 }), "plugin setting exec.initFile must be a string path"],
			[
				async () => {
					throw new Error("lockfile corrupt");
				},
				"could not read plugin settings for exec.initFile: lockfile corrupt",
			],
		];
		for (const [pluginSettings, message] of failing) {
			const h = await createHarness({ cwd: root, pluginSettings });
			live.add(h);
			await h.start();
			const { details: r } = await h.call("bash", { pty: true, title: "init test", command: "touch ran", shell: "bash" });
			assert.equal(r.failure_message, message, JSON.stringify(r));
			assert.equal(r.job_id, undefined);
			assert.deepEqual((await h.call("list_sessions", {})).details.sessions, []);
			assert.equal(existsSync(join(root, "ran")), false, "nothing may run");
		}
	});

	it("refuses non-POSIX shells while a file is configured", () => {
		const file = { kind: "file", path: "/tmp/init.sh" } as const;
		for (const shell of ["/usr/bin/fish", "pwsh", "powershell.exe"]) {
			assert.equal(shellScript(file, { kind: "explicit", shell }, "echo hi").kind, "unusable", shell);
		}
		for (const shell of ["/bin/bash", "/bin/zsh", "/bin/sh", "dash", "C:\\Git\\bin\\bash.exe"]) {
			assert.equal(shellScript(file, { kind: "explicit", shell }, "echo hi").kind, "ready", shell);
		}
	});

	it("sources the file and expands aliases in the session's shell too", () => {
		const file = { kind: "file", path: "/tmp/init.sh" } as const;
		const script = shellScript(file, { kind: "session" }, "greet one");
		assert.equal(script.kind, "ready");
		assert.match(script.cmd, /shopt -s expand_aliases/);
	});

	it("resolves ~ to the home directory and other relative paths against the session cwd", () => {
		const home = homedir();
		const cwd = tempRoot();
		assert.equal(resolveInitPath("~", cwd, home), home);
		assert.equal(resolveInitPath("~/omp/init.sh", cwd, home), join(home, "omp", "init.sh"));
		assert.equal(resolveInitPath("tools/init.sh", cwd, home), join(cwd, "tools", "init.sh"));
		assert.equal(resolveInitPath("~user/init.sh", cwd, home), join(cwd, "~user", "init.sh"));
	});
});
