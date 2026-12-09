import { strict as assert } from "node:assert";
import { spawnSync } from "node:child_process";
import { afterEach, beforeEach, describe, it } from "node:test";
import { IS_WINDOWS } from "../../src/shell.ts";
import { readTerminal } from "../../src/terminal-resource.ts";
import { createHarness, type Harness, waitFor } from "../../tests/harness.ts";

function hasRealPython3(): boolean {
	const result = spawnSync("python3", ["--version"], { timeout: 5000, windowsHide: true });
	return result.status === 0;
}

async function assertOutput(output: string, url: string | undefined, expected: RegExp): Promise<void> {
	if (expected.test(output)) return;
	assert.ok(url?.startsWith("term://") && url, `missing terminal URL; output: ${output}`);
	const key = url.slice("term://".length);
	let screen = output;
	await waitFor(() => {
		screen = readTerminal(key).screenLines.join("\n");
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

	it("write_stdin drives a Python REPL over PTY", { skip: !hasRealPython3(), timeout: 15_000 }, async () => {
		const repl = await h.call("bash", { pty: true, title: "Python REPL", command: "python3 -q", yield_time_ms: 800 });
		const id = repl.details.job_id;
		assert.ok(typeof id === "string", `REPL did not stay alive: ${JSON.stringify(repl.details)}`);
		const result = await h.call("write_stdin", { job_id: id, chars: "print(2 + 40)\r", yield_time_ms: 2000 });
		await assertOutput(result.details.output, repl.details.terminal_url, /^42$/m);
		await h.call("write_stdin", { job_id: id, chars: "exit()\r", yield_time_ms: 1500 });
	});

	it("write_stdin round-trips input through a Node line-echo fixture", { timeout: 15_000 }, async () => {
		const fixture =
			'node -e \'let b="";process.stdin.on("data",d=>{b+=d.toString();let i;while((i=b.search(/[\\r\\n]/))>=0){const line=b.slice(0,i).trim();b=b.slice(i+1);if(line){process.stdout.write("GOT:"+line+"|\\n");if(line==="quit")process.exit(7);}}})\'';
		const echo = await h.call("bash", { pty: true, title: "Line echo", command: fixture, yield_time_ms: 1500 });
		const id = echo.details.job_id;
		assert.ok(typeof id === "string", `fixture did not stay alive: ${JSON.stringify(echo.details)}`);
		const result = await h.call("write_stdin", { job_id: id, chars: "hello\r", yield_time_ms: 2000 });
		await assertOutput(result.details.output, echo.details.terminal_url, /GOT:hello\|/);
		const quit = await h.call("write_stdin", { job_id: id, chars: "quit\r", yield_time_ms: 3000 });
		let exitCode: number | null | undefined = quit.details.exit_code;
		if (exitCode === undefined) {
			await waitFor(async () => {
				const list = await h.call("list_sessions", {});
				exitCode = list.details.sessions.find((session) => session.job_id === id)?.exit_code;
				return exitCode !== undefined;
			});
		}
		assert.equal(exitCode, 7, `fixture did not exit on quit: ${JSON.stringify(quit.details)}`);
	});

	it("Ctrl-C (\\x03) interrupts a PTY loop", async () => {
		const loop = await h.call("bash", {
			pty: true,
			title: "Interrupt loop",
			command: "while true; do echo alive; sleep 0.2; done",
			yield_time_ms: 400,
		});
		const id = loop.details.job_id;
		assert.ok(typeof id === "string", JSON.stringify(loop.details));
		const interrupted = await h.call("write_stdin", { job_id: id, chars: "\x03", yield_time_ms: 1000 });
		assert.equal(interrupted.details.status, "exited", JSON.stringify(interrupted.details));
	});
});
