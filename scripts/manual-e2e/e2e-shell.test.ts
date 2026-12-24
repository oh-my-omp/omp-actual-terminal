import { strict as assert } from "node:assert";
import { isAbsolute } from "node:path";
import { afterEach, describe, it } from "node:test";
import { IS_WINDOWS } from "../../src/shell.ts";
import type { OutputResultDetails } from "../../src/tool-result.ts";
import { createHarness, type Harness, type HarnessOptions, type ToolResult, textOf } from "../../tests/harness.ts";
import { processEnv } from "../../tests/stub-shell.ts";

const live = new Set<Harness>();

async function started(options: HarnessOptions = {}): Promise<Harness> {
	const h = await createHarness(options);
	live.add(h);
	await h.start();
	return h;
}

afterEach(async () => {
	for (const h of live) await h.shutdown();
	live.clear();
});

function assertReportedShell(result: ToolResult<Pick<OutputResultDetails, "shell">>, shell: string) {
	assert.equal(result.details.shell, shell);
	const text = textOf(result);
	assert.ok(text.split("\n").includes(`shell: ${shell}`), text);
}

describe("terminal shell choice", () => {
	it("Windows: shell=powershell executes a PowerShell command", { skip: !IS_WINDOWS, timeout: 45_000 }, async () => {
		const h = await started();

		const r1 = await h.call("bash", {
			pty: true,
			title: "Test command",
			command: "Write-Output ps-ok",
			shell: "powershell",
			yield_time_ms: 20000,
		});
		assert.equal(r1.details.exit_code, 0, `powershell details=${JSON.stringify(r1.details)}`);
		assert.ok(
			r1.details.output.includes("ps-ok"),
			`powershell output=${JSON.stringify(r1.details.output)} terminal_id=${r1.details.terminal_id}`,
		);
	});

	it("POSIX: an explicit shell names the resolved interpreter", { skip: IS_WINDOWS }, async () => {
		const h = await started();

		const result = await h.call("bash", {
			pty: true,
			title: "Test command",
			command: `printf "bash-version:%s\\n" "\${BASH_VERSION:?not running bash}"`,
			shell: "bash",
			yield_time_ms: 2000,
		});
		assert.equal(result.details.exit_code, 0, JSON.stringify(result.details));
		assert.match(result.details.output, /bash-version:\d/);
		const shell = result.details.shell;
		assert.ok(typeof shell === "string" && isAbsolute(shell), `unresolved shell: ${String(shell)}`);
		assertReportedShell(result, shell);
	});

	it("POSIX: without shell the terminal is the session's shell, with its exports, functions and aliases", {
		skip: IS_WINDOWS,
	}, async () => {
		const h = await started({
			host: {
				seed: async () => ({
					env: { ...processEnv(), UE_SEEDED: "from-session" },
					script: "shopt -s expand_aliases\ngreet() { printf 'hello-%s\\n' \"$1\"; }\nalias hi='printf alias-%s\\\\n'\n",
				}),
			},
		});

		for (const blank of [undefined, "", " \t\n "]) {
			const result = await h.call("bash", {
				pty: true,
				title: "Session shell",
				command: 'greet seed; hi ok; printf "env=%s\\n" "$UE_SEEDED"',
				...(blank === undefined ? {} : { shell: blank }),
				yield_time_ms: 2000,
			});
			assert.equal(result.details.exit_code, 0, JSON.stringify(result.details));
			assert.match(result.details.output, /hello-seed/);
			assert.match(result.details.output, /alias-ok/);
			assert.match(result.details.output, /env=from-session/);
			assertReportedShell(result, "pi-shell (session)");
		}
	});

	it("POSIX: an explicit shell keeps the session's exports but not its functions", { skip: IS_WINDOWS }, async () => {
		const h = await started({
			host: {
				seed: async () => ({ env: { ...processEnv(), UE_SEEDED: "from-session" }, script: "greet() { :; }\n" }),
			},
		});

		const result = await h.call("bash", {
			pty: true,
			title: "Explicit shell",
			command: 'printf "env=%s\\n" "$UE_SEEDED"; command -v greet || echo no-greet',
			shell: "/bin/sh",
			yield_time_ms: 2000,
		});
		assert.equal(result.details.exit_code, 0, JSON.stringify(result.details));
		assert.match(result.details.output, /env=from-session/);
		assert.match(result.details.output, /no-greet/);
		assertReportedShell(result, "/bin/sh");
	});

	it("POSIX: a terminal keeps its shell through write_stdin, list, kill and streams", { skip: IS_WINDOWS }, async () => {
		const h = await started();

		const initialUpdates: Array<string | undefined> = [];
		const initial = await h.call(
			"bash",
			{
				pty: true,
				title: "Test command",
				command: 'stty -echo; printf "interpreter:%s\\n" "$0"; while IFS= read -r line; do printf "reply:%s\\n" "$line"; done',
				shell: "/bin/sh",
				yield_time_ms: 1000,
			},
			{
				onUpdate: (partial) => {
					initialUpdates.push(partial.details?.shell);
				},
			},
		);
		const sid = initial.details.terminal_id;

		assert.ok(typeof sid === "string");
		assert.match(initial.details.output, /interpreter:\/bin\/sh/);
		assertReportedShell(initial, "/bin/sh");
		assert.ok(initialUpdates.length > 0, "expected a streaming update from the live readline loop");
		assert.ok(initialUpdates.every((shell) => shell === "/bin/sh"));

		const next = await h.call("bash", {
			pty: true,
			title: "Test command",
			command: `printf "new-bash-version:%s\\n" "\${BASH_VERSION:?not running bash}"`,
			yield_time_ms: 2000,
		});
		assert.equal(next.details.exit_code, 0, JSON.stringify(next.details));
		assert.match(next.details.output, /new-bash-version:\d/);
		assertReportedShell(next, "pi-shell (session)");

		const writeUpdates: Array<string | undefined> = [];
		const written = await h.call(
			"write_stdin",
			{ terminal_id: sid, chars: "still-original\n", yield_time_ms: 1000 },
			{
				onUpdate: (partial) => {
					writeUpdates.push(partial.details?.shell);
				},
			},
		);
		assert.equal(written.details.terminal_id, sid);
		assert.match(written.details.output, /reply:still-original/);
		assertReportedShell(written, "/bin/sh");
		assert.ok(writeUpdates.length > 0, "expected a streaming update while the old PTY remains live");
		assert.ok(writeUpdates.every((shell) => shell === "/bin/sh"));

		const listed = await h.call("list_sessions", {});
		assert.equal(listed.details.sessions.find((entry) => entry.terminal_id === sid)?.shell, "/bin/sh");
		assert.ok(textOf(listed).includes("shell: /bin/sh"));

		const killed = await h.call("kill_session", { terminal_id: sid });
		assert.equal(killed.details.terminal_id, sid);
		assert.equal(killed.details.killed, true, JSON.stringify(killed.details));
		assertReportedShell({ ...killed, details: killed.details }, "/bin/sh");
	});

	it("POSIX: an invalid explicit shell fails without running a fallback", { skip: IS_WINDOWS }, async () => {
		const h = await started();
		const missingShell = "definitely-not-a-real-shell-xyz";

		const args = { pty: true, title: "Unavailable shell", command: "echo fallback-must-not-run", shell: missingShell };

		const result = await h.call("bash", args);
		assert.equal(result.details.running, false, JSON.stringify(result.details));
		assert.match(String(result.details.failure_message), /ENOENT/);
		assert.notEqual(result.details.exit_code, 0);
		assert.doesNotMatch(result.details.output, /fallback-must-not-run/);
		assertReportedShell(result, missingShell);
		const listed = await h.call("list_sessions", {});
		assert.equal(listed.details.sessions.length, 0);
	});
});
