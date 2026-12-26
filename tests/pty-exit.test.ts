import { setDefaultTimeout, spyOn } from "bun:test";
import { strict as assert } from "node:assert";
import { afterEach, describe, it } from "node:test";
import { type BunPtyRuntime, LEFTOVER_TERM_GRACE_MS, type SpawnedChild, spawnBunPty } from "../src/pty.ts";
import { sessionGroups } from "../src/session-processes.ts";
import { findOnPath, IS_WINDOWS } from "../src/shell.ts";
import { type PtyProbe, probePty } from "./pty-probe.ts";

setDefaultTimeout(60_000);

const REAP_LIMIT_MS = 30_000;

const strays = new Set<number>();
const children = new Set<SpawnedChild>();

function alive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
}

afterEach(() => {
	for (const child of children) child.kill("SIGKILL");
	children.clear();
	for (const pid of strays) if (alive(pid)) process.kill(pid, "SIGKILL");
	strays.clear();
});

function open(command: readonly string[]): PtyProbe {
	const probe = probePty({ command, cwd: process.cwd(), env: { ...process.env, HOME: "/nonexistent", ENV: "" } });
	children.add(probe.child);
	return probe;
}

async function printedPid(terminal: PtyProbe, name: string): Promise<number> {
	const pid = Number((await terminal.prints(new RegExp(`${name}=(\\d+)`)))[1]);
	strays.add(pid);
	assert.equal(alive(pid), true, `${name} runs`);
	return pid;
}

async function assertEnded(terminal: PtyProbe, pid: number): Promise<void> {
	assert.equal(sessionGroups(terminal.child.pid ?? 0).size, 0, "nothing of the terminal's session runs");
	const deadline = performance.now() + REAP_LIMIT_MS;
	while (alive(pid) && performance.now() < deadline) await Bun.sleep(5);
	assert.equal(alive(pid), false, `${pid} is gone`);
}

describe("the main process of a terminal exits", { skip: IS_WINDOWS }, () => {
	it("ends a background job that an interactive shell put in its own process group", async () => {
		const terminal = open(["bash", "--norc", "-i"]);
		terminal.send("nohup sleep 300 >/dev/null & echo JOB=$!");
		const job = await printedPid(terminal, "JOB");
		assert.ok(sessionGroups(terminal.child.pid ?? 0).size >= 2, "the job has a process group of its own");
		terminal.send("disown -a; exit 7");
		const exit = await terminal.exit;
		assert.deepEqual([exit.exitCode, exit.signal], [7, null]);
		await assertEnded(terminal, job);
	});

	it("ends a leftover that ignores SIGTERM and SIGHUP", async () => {
		const terminal = open(["bash", "-c", "set -m; (trap '' TERM HUP; sh -c 'echo JOB=$PPID'; while :; do sleep 1; done) & read"]);
		const job = await printedPid(terminal, "JOB");
		terminal.send("");
		await terminal.exit;
		await assertEnded(terminal, job);
	});

	it("ends a stopped background job", async () => {
		const terminal = open(["bash", "-c", "set -m; sleep 300 & kill -STOP $!; echo JOB=$!; read"]);
		const job = await printedPid(terminal, "JOB");
		terminal.send("");
		await terminal.exit;
		await assertEnded(terminal, job);
	});

	it("reports the exit after all output written before it", async () => {
		const terminal = open(["bash", "-c", "sleep 300 & seq 1 5000; echo LAST_LINE; exit 3"]);
		assert.equal((await terminal.exit).exitCode, 3);
		const lines = terminal.output().split("\r\n");
		assert.equal(lines.length, 5002);
		assert.deepEqual(lines.slice(-3), ["5000", "LAST_LINE", ""]);
	});

	it("does not wait for leftovers when nothing is left behind", async () => {
		const reportedAtOnce = Promise.withResolvers<boolean>();
		let reported = false;
		const runtime: BunPtyRuntime = {
			spawn: (command, options) =>
				Bun.spawn(command, {
					...options,
					onExit(subprocess, exitCode, signalCode, error) {
						subprocess.terminal?.close();
						options.onExit(subprocess, exitCode, signalCode, error);
						reportedAtOnce.resolve(reported);
					},
				}),
		};
		const child = spawnBunPty(runtime, { command: ["bash", "-c", "read"], cwd: process.cwd(), env: process.env });
		children.add(child);
		child.onExit(() => {
			reported = true;
		});
		child.write(new TextEncoder().encode("\r"));
		assert.equal(await reportedAtOnce.promise, true, "the exit of a closed terminal is reported without any wait");
	});

	it("waits less than the leftover grace for a terminal that is still open at the exit", async () => {
		const runtime: BunPtyRuntime = {
			spawn: (command, options) => Bun.spawn(command, { ...options, terminal: { ...options.terminal, exit() {} } }),
		};
		const child = spawnBunPty(runtime, { command: ["bash", "-c", "read"], cwd: process.cwd(), env: process.env });
		children.add(child);
		const exited = Promise.withResolvers<void>();
		child.onExit(() => exited.resolve());
		const realSleep = Bun.sleep;
		let requestedMs = 0;
		const sleeps = spyOn(Bun, "sleep").mockImplementation((ms) => {
			requestedMs += Number(ms);
			return realSleep(ms);
		});
		try {
			child.write(new TextEncoder().encode("\r"));
			await exited.promise;
		} finally {
			sleeps.mockRestore();
		}
		assert.ok(requestedMs > 0, "the terminal was still open at the exit");
		assert.ok(requestedMs < LEFTOVER_TERM_GRACE_MS, `the close asked for ${requestedMs} ms of waiting`);
	});

	it("closes although a process of another session still holds the terminal", { skip: findOnPath("perl") === undefined }, async () => {
		const script =
			'use POSIX; $| = 1; if (fork() == 0) { POSIX::setsid(); $SIG{HUP} = "IGNORE"; print "HOLDER=$$\\n"; sleep 300; exit } <STDIN>;';
		const terminal = open(["perl", "-e", script]);
		const holder = await printedPid(terminal, "HOLDER");
		terminal.send("");
		await terminal.exit;
		assert.equal(alive(holder), true, "a process that left the terminal's session is not touched");
	});
});

describe("kill", { skip: IS_WINDOWS }, () => {
	it("reaches the background jobs of an interactive shell", async () => {
		const terminal = open(["bash", "--norc", "-i"]);
		terminal.send("sleep 300 & echo JOB=$!");
		const job = await printedPid(terminal, "JOB");
		terminal.child.kill("SIGKILL");
		assert.equal((await terminal.exit).signal, "SIGKILL");
		await assertEnded(terminal, job);
	});
});
