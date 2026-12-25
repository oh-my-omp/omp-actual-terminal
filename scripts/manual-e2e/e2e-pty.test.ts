import { strict as assert } from "node:assert";
import { spawnSync } from "node:child_process";
import { afterEach, beforeEach, describe, it } from "node:test";
import { IS_WINDOWS } from "../../src/shell.ts";
import { createHarness, type Harness, projectionAt, waitFor } from "../../tests/harness.ts";

function hasRealPython3(): boolean {
	const result = spawnSync("python3", ["--version"], { timeout: 5000, windowsHide: true });
	return result.status === 0;
}

async function assertOutput(output: string, url: string | undefined, expected: RegExp): Promise<void> {
	if (expected.test(output)) return;
	assert.ok(url?.startsWith("term://") && url, `missing terminal URL; output: ${output}`);
	let screen = output;
	await waitFor(async () => {
		screen = (await projectionAt(url)).screenLines.join("\n");
		return expected.test(screen);
	});
	assert.match(screen, expected);
}

describe("omp-actual-terminal PTY mode", () => {
	let h: Harness;
	beforeEach(async () => {
		h = await createHarness();
		await h.start();
	});
	afterEach(async () => {
		await h.shutdown();
	});

	it("runs a command with a PTY that announces the emulator's TERM", async () => {
		const hostTerm = process.env.TERM;
		try {
			process.env.TERM = "xterm-kitty";
			const r = await h.call("bash", {
				pty: true,
				title: "Check terminal type",
				command: 't=$(tty) && echo "tty=$t" && echo "seen=$TERM"',
				yield_time_ms: 1500,
			});
			assert.match(r.details.output, /^tty=\/dev\//m);
			if (!IS_WINDOWS) assert.match(r.details.output, /^seen=xterm-256color$/m);
		} finally {
			if (hostTerm === undefined) delete process.env.TERM;
			else process.env.TERM = hostTerm;
		}
	});

	it("terminal_steps drives a Python REPL over PTY", { skip: !hasRealPython3(), timeout: 15_000 }, async () => {
		const repl = await h.call("bash", { pty: true, title: "Python REPL", command: "python3 -q", yield_time_ms: 800 });
		const id = repl.details.job_id;
		assert.ok(typeof id === "string", `REPL did not stay alive: ${JSON.stringify(repl.details)}`);
		const result = await h.call("terminal_steps", { job_id: id, steps: "line print(2 + 40)\nexpect 42" });
		await assertOutput(result.details.output, repl.details.terminal_url, /^42$/m);
		await h.call("terminal_steps", { job_id: id, steps: "line exit()\nexit" });
	});

	it("terminal_steps round-trips input through a Node line-echo fixture", { timeout: 15_000 }, async () => {
		const fixture =
			'node -e \'let b="";process.stdin.on("data",d=>{b+=d.toString();let i;while((i=b.search(/[\\r\\n]/))>=0){const line=b.slice(0,i).trim();b=b.slice(i+1);if(line){process.stdout.write("GOT:"+line+"|\\n");if(line==="quit")process.exit(7);}}})\'';
		const echo = await h.call("bash", { pty: true, title: "Line echo", command: fixture, yield_time_ms: 1500 });
		const id = echo.details.job_id;
		assert.ok(typeof id === "string", `fixture did not stay alive: ${JSON.stringify(echo.details)}`);
		const result = await h.call("terminal_steps", { job_id: id, steps: "line hello\nexpect GOT:hello|" });
		await assertOutput(result.details.output, echo.details.terminal_url, /GOT:hello\|/);
		const quit = await h.call("terminal_steps", { job_id: id, steps: "line quit\nexit" });
		assert.deepEqual([quit.details.running, quit.details.exit_code], [false, 7], JSON.stringify(quit.details));
	});
});
