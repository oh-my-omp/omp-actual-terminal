import { strict as assert } from "node:assert";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, it } from "node:test";
import { createHarness, type Harness, type HarnessOptions } from "./harness.ts";

const live = new Set<Harness>();
const UNKNOWN_TERMINAL = "0123456789abcdef";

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

async function runningCount(h: Harness): Promise<number> {
	return (await h.call("list_sessions", {})).details.sessions.length;
}

async function openTerminal(h: Harness, params: { command?: string; title?: string; yield_time_ms?: number }): Promise<string> {
	const { details } = await h.call("bash", { pty: true, yield_time_ms: 300, ...params });
	assert.ok(details.running && details.terminal_id !== undefined, details.output);
	return details.terminal_id;
}

describe("bash refusals that spawn nothing", () => {
	it("a session shell that cannot report its state starts nothing", async () => {
		const h = await started({
			host: {
				seed: async () => {
					throw new Error("seed refused");
				},
			},
		});
		const result = await h.call("bash", { pty: true, title: "No seed", command: "echo must-not-run" });
		assert.equal(result.details.terminal_id, undefined, JSON.stringify(result.details));
		assert.match(String(result.details.failure_message), /could not read the session shell's state: seed refused/);
		assert.doesNotMatch(result.details.output, /must-not-run/);
		assert.equal(await runningCount(h), 0);
	});

	it("a URL working directory needs the session's shell and an existing directory", async () => {
		const h = await started({
			host: {
				urlPath: (path) => (path.startsWith("local://") ? path : undefined),
				urlDirectory: async (url) => (url === "local://dir" ? { kind: "directory" } : { kind: "missing" }),
			},
		});
		const explicit = await h.call("bash", {
			pty: true,
			title: "URL cwd",
			command: "echo must-not-run",
			shell: "/bin/sh",
			cwd: "local://dir",
		});
		assert.match(String(explicit.details.failure_message), /only the session's shell can enter/, JSON.stringify(explicit.details));
		const missing = await h.call("bash", { pty: true, title: "URL cwd", command: "echo must-not-run", cwd: "local://gone" });
		assert.equal(missing.details.failure_message, "Working directory does not exist: local://gone", JSON.stringify(missing.details));
		assert.equal(missing.details.cwd, "local://gone");
	});

	it("an explicit cmd is refused before anything spawns", async () => {
		const h = await started();
		const r = await h.call("bash", { pty: true, title: "Refused shell", command: "echo must-not-run", shell: "cmd.exe" });
		assert.equal(r.details.terminal_id, undefined, JSON.stringify(r.details));
		assert.equal(r.details.shell, "cmd.exe");
		assert.match(String(r.details.failure_message), /never launches cmd/, JSON.stringify(r.details));
		assert.doesNotMatch(r.details.output, /must-not-run/);
		assert.equal(h.notifications.length, 1, JSON.stringify(h.notifications));
		assert.match(h.notifications[0]?.message ?? "", /session's shell/);
		assert.equal(await runningCount(h), 0);
	});

	it("an unusable relative workdir never spawns", async () => {
		const root = mkdtempSync(join(tmpdir(), "omp-actual-terminal-workdir-"));
		try {
			mkdirSync(join(root, "sub"));
			writeFileSync(join(root, "f"), "");
			const h = await started({ cwd: root });
			for (const [workdir, message] of [
				["nope", `Working directory does not exist: ${join(root, "nope")}`],
				["f", `Working directory is not a directory: ${join(root, "f")}`],
			] as const) {
				const marker = join(root, `ran-${workdir}`);
				const r = await h.call("bash", { pty: true, title: "Test command", command: `echo > "${marker}"`, cwd: workdir });
				assert.equal(r.details.terminal_id, undefined, JSON.stringify(r.details));
				assert.equal(r.details.failure_message, message, JSON.stringify(r.details));
				assert.equal(existsSync(marker), false, "nothing may run for an unusable workdir");
			}
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	it("a terminal is refused after session_shutdown", async () => {
		const h = await started();
		await h.shutdown();
		await assert.rejects(
			() => h.call("bash", { pty: true, title: "Test command", command: "echo nope" }),
			/this agent's run has ended; no terminal opened/,
		);
	});

	it("requires notify to be a valid JavaScript regex", async () => {
		const h = await started();
		await assert.rejects(
			h.call("bash", { command: "echo x", pty: true, title: "t", notify: "(" }),
			/`notify` is not a valid JavaScript regex/,
		);
		assert.equal(await runningCount(h), 0);
	});
});

describe("a terminal's label and command", () => {
	it("a title that is absent or blank counts as absent, and the command is the label", async () => {
		const h = await started();
		const bare = await openTerminal(h, { command: "sleep 600" });
		const blank = await openTerminal(h, { command: "sleep 601", title: " \n\t" });
		const titles = new Map((await h.call("list_sessions", {})).details.sessions.map((s) => [s.terminal_id, s.title]));
		assert.equal(titles.get(bare), "sleep 600");
		assert.equal(titles.get(blank), "sleep 601");
	});

	it("without a command, pty: true opens an interactive shell labelled as one", async () => {
		const h = await started();
		const id = await openTerminal(h, { yield_time_ms: 800 });
		const listed = (await h.call("list_sessions", {})).details.sessions.find((s) => s.terminal_id === id);
		assert.equal(listed?.command, "interactive shell");
		assert.equal(listed?.title, "interactive shell");
	});

	it("without pty: true a missing command is an error that names command", async () => {
		const h = await started({ invokeTool: async () => assert.fail("a refused call must not reach omp's bash") });
		await assert.rejects(h.call("bash", {}), /`command` is required without `pty: true`/);
	});
});

describe("bash without a terminal", () => {
	it("refuses terminal fields on a call that opens no terminal", async () => {
		const h = await started({ invokeTool: async () => assert.fail("a refused call must not reach omp's bash") });
		await assert.rejects(
			h.call("bash", { command: "echo x", title: "t", yield_time_ms: 10 }),
			/`title`, `yield_time_ms` only apply with `pty: true`/,
		);
		await assert.rejects(h.call("bash", { command: "echo x", title: "t" }), /`title` only applies with `pty: true`; drop it,/);
		await assert.rejects(h.call("bash", { command: "x", pty: true, name: "svc", shell: "/bin/sh" }), /`shell` only applies to a terminal/);
		await assert.rejects(
			h.call("bash", { command: "pwd", cwd: "/tmp" }),
			/`cwd` only applies with `pty: true`; drop it, or set `pty: true` to open a terminal\. To run in another directory, start the command with `cd <path> && …`\./,
		);
		await assert.rejects(h.call("bash", { command: "pwd", pty: false, cwd: "sub", timeout: 5 }), /`cwd` only applies with `pty: true`/);
		await assert.rejects(
			h.call("bash", { command: "x", name: "svc", cwd: "/tmp" }),
			/`cwd` only applies to a terminal \(`pty: true` without `name`\); a named service takes none of these fields\. To run in another directory, start the command with `cd <path> && …`\./,
		);
		await assert.rejects(h.callUnchecked("bash", { command: "echo x", pty: true, title: "t", on_exit: "always" }), /on_exit/);
		await assert.rejects(
			h.call("bash", { command: "echo x", pty: true, title: "t", ready: { port: 1 } }),
			/`ready` only applies to a named service/,
		);
	});

	it("names the missing host seam when omp passes no invokeTool", async () => {
		const h = await started();
		await assert.rejects(h.callUnchecked("bash", { command: "echo x" }), /no ctx\.invokeTool; requalify/);
	});
});

describe("calls on a terminal that does not exist", () => {
	it("write_stdin on an unknown terminal_id throws unknown_terminal", async () => {
		const h = await started();
		await assert.rejects(() => h.call("write_stdin", { terminal_id: UNKNOWN_TERMINAL, chars: "hi\n" }), /unknown_terminal/);
	});

	it("write_stdin refuses both chars and chars_b64 before looking the terminal up", async () => {
		const h = await started();
		await assert.rejects(
			() => h.call("write_stdin", { terminal_id: UNKNOWN_TERMINAL, chars: "hi", chars_b64: "aGk=" }),
			/either `chars` or `chars_b64`/,
		);
	});

	it("write_stdin refuses malformed base64 before looking the terminal up", async () => {
		const h = await started();
		await assert.rejects(() => h.call("write_stdin", { terminal_id: UNKNOWN_TERMINAL, chars_b64: "not@valid!" }), /not valid base64/);
	});

	it("kill_session on an unknown terminal_id throws unknown_terminal", async () => {
		const h = await started();
		await assert.rejects(() => h.call("kill_session", { terminal_id: UNKNOWN_TERMINAL }), /unknown_terminal/);
	});

	it("kill_session rejects unknown signal names instead of silently no-opping", async () => {
		const h = await started();
		const id = await openTerminal(h, { command: "sleep 600" });
		await assert.rejects(() => h.call("kill_session", { terminal_id: id, signal: "BOGUS" }), /unknown signal/);
		assert.equal(await runningCount(h), 1);
	});
});
