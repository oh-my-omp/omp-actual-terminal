import { setDefaultTimeout } from "bun:test";
import { strict as assert } from "node:assert";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it, type TestContext } from "node:test";
import { encodeKey, parseKey } from "../src/keys.ts";
import { IS_WINDOWS } from "../src/shell.ts";
import type { RenderedNotice } from "../src/terminal-notice.ts";
import { createHarness, type Harness, type HarnessOptions } from "./harness.ts";

setDefaultTimeout(60_000);

const ECHO = `stty -echoctl; echo ready; while IFS= read -r line; do echo "got:$line"; done`;

async function harness(t: TestContext, options: HarnessOptions = {}): Promise<Harness> {
	const h = await createHarness(options);
	t.after(() => h.shutdown());
	await h.start();
	return h;
}

async function open(h: Harness, command: string): Promise<string> {
	const { details } = await h.call("bash", { command, pty: true, notify: "ready" });
	assert.ok(details.job_id);
	return details.job_id;
}

async function until<T>(read: () => T | undefined): Promise<T> {
	const limit = Date.now() + 30_000;
	for (;;) {
		const value = read();
		if (value !== undefined) return value;
		if (Date.now() > limit) throw new Error("condition not met in time");
		await Bun.sleep(25);
	}
}

function stepsEnd(h: Harness): RenderedNotice | undefined {
	return h.notices().find((notice) => notice.body.kind === "steps_end");
}

describe("key names", () => {
	const bytes = (name: string, applicationCursorKeys = false): string => {
		const parsed = parseKey(name);
		if (parsed.kind === "error") throw new Error(parsed.reason);
		return encodeKey(parsed.key, applicationCursorKeys);
	};

	it("encodes the names tern send keys takes as Tern does", () => {
		const expected: ReadonlyArray<readonly [string, string]> = [
			["Enter", "\r"],
			["Ctrl+Enter", "\r"],
			["Alt+Enter", "\x1b\r"],
			["Shift+Tab", "\x1b[Z"],
			["Ctrl+Backspace", "\b"],
			["ctrl+c", "\x03"],
			["Ctrl+Shift+c", "\x1b[99;6u"],
			["Meta+k", "\x1b[107;9u"],
			["Alt+b", "\x1bb"],
			["Ctrl++", "+"],
			["A", "A"],
			["Up", "\x1b[A"],
			["Shift+Up", "\x1b[1;2A"],
			["PageDown", "\x1b[6~"],
			["F1", "\x1bOP"],
			["F3", "\x1bOR"],
			["Shift+F3", "\x1b[13;2~"],
			["F13", "\x1b[57376u"],
			["F35", "\x1b[57398u"],
			["Space", " "],
			["Ctrl+Space", "\0"],
		];
		for (const [name, encoded] of expected) assert.equal(bytes(name), encoded, name);
		assert.equal(bytes("Up", true), "\x1bOA");
		assert.equal(bytes("Ctrl+Up", true), "\x1b[1;5A");
	});

	it("rejects names Tern does not know", () => {
		for (const name of ["Nope", "Hyperdrive+x", "F36"]) assert.equal(parseKey(name).kind, "error", name);
	});
});

describe("terminal_steps", { skip: IS_WINDOWS }, () => {
	it("types, waits until the terminal is quiet and presses a key in one call", async (t) => {
		const h = await harness(t);
		const id = await open(h, ECHO);
		const { details } = await h.call("terminal_steps", { job_id: id, steps: "line ping\nidle 1s\nkey Ctrl+c\nexit" });
		assert.deepEqual(details.steps, { state: "done", total: 4 });
		assert.equal(details.status, "exited");
		assert.match(details.output, /got:ping/);
	});

	it("accepts a single line and returns the answer", async (t) => {
		const h = await harness(t);
		const id = await open(h, ECHO);
		const { details } = await h.call("terminal_steps", { job_id: id, steps: "line ping" });
		assert.equal(details.running, true);
		assert.match(details.output, /got:ping/);
	});

	it("reads the operations from a file and refuses both or neither", async (t) => {
		const cwd = await mkdtemp(join(tmpdir(), "terminal-steps-"));
		t.after(() => rm(cwd, { recursive: true, force: true }));
		await writeFile(join(cwd, "ping.txt"), "# comment\n\nline from-file\nidle 1s\n");
		const h = await harness(t, {
			cwd,
			host: {
				urlPath: (path) => (path.startsWith("local://") ? path : undefined),
				urlText: async () => "line from-url\nidle 1s",
			},
		});
		const id = await open(h, ECHO);
		const fromFile = await h.call("terminal_steps", { job_id: id, file: "ping.txt" });
		assert.match(fromFile.details.output, /got:from-file/);
		const fromUrl = await h.call("terminal_steps", { job_id: id, file: "local://ping.txt" });
		assert.match(fromUrl.details.output, /got:from-url/);
		await assert.rejects(h.call("terminal_steps", { job_id: id, steps: "line x", file: "ping.txt" }), /both given/);
		await assert.rejects(h.call("terminal_steps", { job_id: id }), /neither given/);
	});

	it("lists every wrong line and sends nothing", async (t) => {
		const h = await harness(t);
		const id = await open(h, ECHO);
		const steps = "line sent\npress Enter\nkey Nope\nexpect got:sent\nidle soon\nline x\nsleep 5s\npaste <<END\nnever closed";
		await assert.rejects(h.call("terminal_steps", { job_id: id, steps }), (error: unknown) => {
			assert.ok(error instanceof Error);
			for (const line of [2, 3, 4, 5, 7, 8]) assert.match(error.message, new RegExp(`^line ${line}: `, "m"));
			assert.match(error.message, /^line 4: unknown operation "expect"; use line, text, key, paste, hex, idle, exit$/m);
			assert.doesNotMatch(error.message, /^line [16]: /m);
			return true;
		});
		await assert.rejects(h.call("terminal_steps", { job_id: id, steps: "interrupt\nline sent" }), /line 1: unknown operation "interrupt"/);
		const { details } = await h.call("terminal_steps", { job_id: id, steps: "line after" });
		assert.match(details.output, /got:after/);
		assert.doesNotMatch(details.output, /got:sent/);
	});

	it("pastes several lines, marked when the program asked for it", async (t) => {
		const h = await harness(t);
		const plain = await open(h, ECHO);
		const { details } = await h.call("terminal_steps", { job_id: plain, steps: "paste <<END\none\ntwo\nEND\nkey Enter" });
		assert.match(details.output, /got:one\s+got:two/);
		const marked = await open(h, `printf '\\033[?2004h'; stty raw -echo; echo ready; head -c 17 | od -An -c`);
		const pasted = await h.call("terminal_steps", { job_id: marked, steps: "paste <<END\nab\ncd\nEND\nexit" });
		assert.match(pasted.details.output, /2\s+0\s+0\s+~\s+a\s+b\s+\\n\s+c\s+d/);
	});

	it("goes on in the background after 10 s, reports once and leaves the monitor alone", async (t) => {
		const h = await harness(t);
		const id = await open(h, `echo ready; read -r x; for i in $(seq 24); do printf .; sleep 0.5; done; echo; echo "slow:$x"; sleep 100`);
		await h.call("monitor", { job_id: id, condition: "^slow:" });
		const delays: (number | undefined)[] = [];
		const realSetTimeout = globalThis.setTimeout;
		const spy = t.mock.method(globalThis, "setTimeout", (run: () => void, ms?: number) => {
			delays.push(ms);
			return realSetTimeout(run, ms);
		});
		const started = Date.now();
		const { details } = await h.call("terminal_steps", { job_id: id, steps: "line go\nidle 3s\nkey Enter" });
		const elapsed = Date.now() - started;
		spy.mock.restore();
		assert.equal(delays.filter((ms) => ms === 10_000).length, 1, `one 10 s foreground timer in ${JSON.stringify(delays)}`);
		assert.ok(elapsed >= 9500, `returned after ${elapsed} ms`);
		assert.deepEqual(details.steps, { state: "background", total: 3, at: { line: 2, source: "idle 3s" } });

		await assert.rejects(h.call("terminal_steps", { job_id: id, steps: "line more" }), /steps_running: .*line 2: idle 3s/);

		const notice = await until(() => stepsEnd(h));
		assert.ok(notice.body.kind === "steps_end");
		assert.deepEqual(notice.body.report, { state: "done", total: 3 });
		assert.ok(notice.body.screenLines.some((line) => line.includes("slow:go")));
		await until(() => h.notices().find(({ body }) => body.kind === "monitor_match"));
		await Bun.sleep(500);
		assert.equal(h.notices().filter(({ body }) => body.kind === "steps_end").length, 1);
	});

	it("Ctrl+c reaches the program while operations wait in the background and leaves them waiting", async (t) => {
		const h = await harness(t);
		const command = `n=0; trap 'n=$((n+1)); echo "caught=$n"' INT; echo ready; while [ $n -lt 2 ]; do printf .; sleep 1.5; done; read -r x; echo "got:$x"; sleep 100`;
		const id = await open(h, command);
		await h.call("terminal_steps", { job_id: id, steps: "idle 6s\nline after" });
		for (const steps of ["line x", "key Enter Ctrl+c", "key Ctrl+c\nidle 1s"]) {
			await assert.rejects(h.call("terminal_steps", { job_id: id, steps }), /steps_running: .*line 1: idle 6s.*`key Ctrl\+c`/, steps);
		}
		const first = await h.call("terminal_steps", { job_id: id, steps: "key Ctrl+c" });
		assert.deepEqual(first.details.steps, { state: "done", total: 1 });
		assert.match(first.details.output, /caught=1/);
		assert.doesNotMatch(first.details.output, /caught=2/);
		assert.equal(stepsEnd(h), undefined);
		await h.call("terminal_steps", { job_id: id, steps: "key Ctrl+c" });
		const notice = await until(() => stepsEnd(h));
		assert.ok(notice.body.kind === "steps_end");
		assert.deepEqual(notice.body.report, { state: "done", total: 2 });
		assert.ok(notice.body.screenLines.some((line) => line.includes("got:after")));
	});

	it("stops at once when the terminal ends, in the foreground and in the background", async (t) => {
		const h = await harness(t);
		const id = await open(h, "echo ready; read -r x; exit 0");
		const { details } = await h.call("terminal_steps", { job_id: id, steps: "line bye\nidle 1m\nline a\nkey Enter" });
		assert.deepEqual(details.steps, {
			state: "stopped",
			total: 4,
			at: { line: 2, source: "idle 1m" },
			cause: "terminal_ended",
			notRun: [
				{ line: 3, source: "line a" },
				{ line: 4, source: "key Enter" },
			],
		});
		assert.equal(details.status, "exited");

		const late = await open(h, "echo ready; read -r x; echo last words");
		await h.call("terminal_steps", { job_id: late, steps: "idle 1m\nline a" });
		assert.equal(h.activated.store().get(late)?.write(new TextEncoder().encode("\r")), true);
		const notice = await until(() => stepsEnd(h));
		assert.ok(notice.body.kind === "steps_end" && notice.body.report.state === "stopped");
		assert.equal(notice.body.report.cause, "terminal_ended");
		assert.ok(notice.body.screenLines.includes("last words"));
	});

	it("a kill from the agent ends background operations without a notice", async (t) => {
		const h = await harness(t);
		const id = await open(h, ECHO);
		await h.call("terminal_steps", { job_id: id, steps: "idle 1m" });
		await h.call("kill_session", { job_id: id });
		await Bun.sleep(600);
		assert.equal(stepsEnd(h), undefined);
	});

	it("a second call waits for the one in the foreground", async (t) => {
		const h = await harness(t);
		const id = await open(h, ECHO);
		const [first, second] = await Promise.all([
			h.call("terminal_steps", { job_id: id, steps: "line one\nidle 1s" }),
			h.call("terminal_steps", { job_id: id, steps: "line two" }),
		]);
		assert.doesNotMatch(first.details.output, /two/);
		assert.match(second.details.output, /got:two/);
	});

	it("an observed exit consumes the wake and Ctrl+c makes a non-zero exit normal", async (t) => {
		const h = await harness(t);
		const { details } = await h.call("bash", { command: "echo ready; sleep 100", pty: true, on_exit: "wake", yield_time_ms: 500 });
		assert.ok(details.job_id);
		const ended = await h.call("terminal_steps", { job_id: details.job_id, steps: "key Ctrl+c\nexit" });
		assert.equal(ended.details.on_exit_wake, "consumed");
		await Bun.sleep(600);
		assert.deepEqual(h.notices(), []);
	});
});
