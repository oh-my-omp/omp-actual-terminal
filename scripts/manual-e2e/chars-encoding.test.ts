import { strict as assert } from "node:assert";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import type { WriteStdinParams } from "../../src/index.ts";
import { createHarness, waitFor } from "../../tests/harness.ts";

async function capture(input: Pick<WriteStdinParams, "chars" | "chars_b64">): Promise<Buffer> {
	const cwd = mkdtempSync(join(tmpdir(), "omp-actual-terminal-chars-"));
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
		const { terminal_id, log_path } = details;
		assert.ok(terminal_id);
		assert.ok(log_path);
		assert.ok(await waitFor(() => readFileSync(log_path, "utf8").includes("raw-ready")), "raw mode was never set");
		await h.call("write_stdin", { terminal_id, ...input, yield_time_ms: 250 });
		await h.call("kill_session", { terminal_id });
		await delay(50);
		return readFileSync(join(cwd, "stdin.bin"));
	} finally {
		await h.shutdown();
		rmSync(cwd, { recursive: true, force: true });
	}
}

describe("write_stdin chars encoding", () => {
	const cases: [string, string, number[]][] = [
		["literal LF", "A\nB", [0x41, 0x0a, 0x42]],
		["literal ESC", "A\x1bB", [0x41, 0x1b, 0x42]],
		["literal Ctrl-C", "\x03", [0x03]],
		["escaped LF", "A\\nB", [0x41, 0x0a, 0x42]],
		["hex-escaped ESC", "A\\x1bB", [0x41, 0x1b, 0x42]],
		["Unicode-escaped ESC", "A\\u001bB", [0x41, 0x1b, 0x42]],
		["hex-escaped Ctrl-C", "\\x03", [0x03]],
		["escaped backslash", "\\\\", [0x5c]],
		["Vim escape sequence", "\\x1b:wq\\n", [0x1b, 0x3a, 0x77, 0x71, 0x0a]],
		["whitespace-only input", " \t\n", [0x20, 0x09, 0x0a]],
		["multibyte UTF-8", "é", [0xc3, 0xa9]],
	];
	for (const [name, chars, expected] of cases) {
		it(name, async () => {
			assert.deepEqual([...(await capture({ chars }))], expected);
		});
	}

	it("chars_b64 delivers the exact decoded bytes", async () => {
		const bytes = Buffer.from([0x1b, 0x03, 0x41, 0x0a, 0xc3, 0xa9, 0xff]);
		assert.deepEqual(await capture({ chars_b64: bytes.toString("base64") }), bytes);
	});
});
