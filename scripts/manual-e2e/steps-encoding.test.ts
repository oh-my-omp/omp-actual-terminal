import { strict as assert } from "node:assert";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { createHarness, waitFor } from "../../tests/harness.ts";

async function capture(steps: string): Promise<Buffer> {
	const cwd = mkdtempSync(join(tmpdir(), "omp-actual-terminal-steps-"));
	const h = await createHarness({ sessionManager: SessionManager.create(process.cwd(), join(cwd, "sessions")) });
	try {
		await h.start();
		const { details } = await h.call("bash", {
			pty: true,
			title: "Capture stdin bytes",
			cwd,
			command: "stty raw -echo && printf raw-ready && exec cat > stdin.bin",
			yield_time_ms: 300,
		});
		const { job_id, log_path } = details;
		assert.ok(job_id);
		assert.ok(log_path);
		assert.ok(await waitFor(() => readFileSync(log_path, "utf8").includes("raw-ready")), "raw mode was never set");
		await h.call("terminal_steps", { job_id, steps });
		await h.call("kill_session", { job_id });
		await delay(50);
		return readFileSync(join(cwd, "stdin.bin"));
	} finally {
		await h.shutdown();
		rmSync(cwd, { recursive: true, force: true });
	}
}

describe("terminal_steps input encoding", () => {
	const encoder = new TextEncoder();
	const cases: [string, string, number[]][] = [
		["line types its text then presses Enter", "line hello", [...encoder.encode("hello\r")]],
		["bare line presses Enter", "line", [0x0d]],
		["line keeps spaces and non-ASCII text", "line é x", [...encoder.encode("é x\r")]],
		["text sends its characters unchanged", "text hello", [...encoder.encode("hello")]],
		["text keeps a literal backslash sequence as typed", "text A\\x03B", [...encoder.encode("A\\x03B")]],
		["text keeps literal control characters", "text A\u001bB\u0003", [0x41, 0x1b, 0x42, 0x03]],
		["text sends non-ASCII text as UTF-8", "text é", [0xc3, 0xa9]],
		["key presses a control key", "key Ctrl+c", [0x03]],
		["key presses several keys in order", "key Enter Ctrl+d Up", [0x0d, 0x04, 0x1b, 0x5b, 0x41]],
		["hex sends the exact bytes", "hex 1b 03 41 0a c3 a9 ff", [0x1b, 0x03, 0x41, 0x0a, 0xc3, 0xa9, 0xff]],
	];
	for (const [name, steps, expected] of cases) {
		it(name, { timeout: 10_000 }, async () => {
			assert.deepEqual([...(await capture(steps))], expected);
		});
	}
});
