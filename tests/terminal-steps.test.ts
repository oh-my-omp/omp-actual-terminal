import { strict as assert } from "node:assert";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it, type TestContext } from "node:test";
import { encodeKey, parseKey } from "../src/keys.ts";
import { IS_WINDOWS } from "../src/shell.ts";
import type { RenderedNotice } from "../src/terminal-notice.ts";
import { createHarness, type Harness, type HarnessOptions } from "./harness.ts";

const ECHO = `stty -echoctl; echo ready; while IFS= read -r line; do echo "got:$line"; done`;
const FULL_SCREEN = `printf '\\033[?1049h\\033[Hold text'; while IFS= read -r line; do printf '\\033[2J\\033[Hnew:%s' "$line"; done`;

async function harness(t: TestContext, options: HarnessOptions = {}): Promise<Harness> {
	const h = await createHarness(options);
	t.after(() => h.shutdown());
	await h.start();
	return h;
}

async function open(h: Harness, command: string): Promise<string> {
	const { details } = await h.call("bash", { command, pty: true, notify: "ready|old text" });
	assert.ok(details.job_id);
	return details.job_id;
}

async function until<T>(read: () => T | undefined, ms = 5000): Promise<T> {
	const limit = Date.now() + ms;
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
	it("types, waits for the answer and presses a key in one call", { timeout: 20_000 }, async (t) => {
		const h = await harness(t);
		const id = await open(h, ECHO);
		const { details } = await h.call("terminal_steps", { job_id: id, steps: "line ping\nexpect got:ping\nkey Ctrl+c\nexit" });
		assert.deepEqual(details.steps, { state: "done", total: 4 });
		assert.equal(details.status, "exited");
		assert.match(details.output, /got:ping/);
	});

	it("accepts a single line and returns the answer", { timeout: 20_000 }, async (t) => {
		const h = await harness(t);
		const id = await open(h, ECHO);
		const { details } = await h.call("terminal_steps", { job_id: id, steps: "line ping" });
		assert.equal(details.running, true);
		assert.match(details.output, /got:ping/);
	});

	it("reads the operations from a file and refuses both or neither", { timeout: 20_000 }, async (t) => {
		const cwd = await mkdtemp(join(tmpdir(), "terminal-steps-"));
		t.after(() => rm(cwd, { recursive: true, force: true }));
		await writeFile(join(cwd, "ping.txt"), "# comment\n\nline from-file\nexpect got:from-file\n");
		const h = await harness(t, {
			cwd,
			host: {
				urlPath: (path) => (path.startsWith("local://") ? path : undefined),
				urlText: async () => "line from-url\nexpect got:from-url",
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

	it("lists every wrong line and sends nothing", { timeout: 20_000 }, async (t) => {
		const h = await harness(t);
		const id = await open(h, ECHO);
		const steps = "line sent\npress Enter\nkey Nope\nexpect /(/\nidle soon\nline x\nsleep 5s\npaste <<END\nnever closed";
		await assert.rejects(h.call("terminal_steps", { job_id: id, steps }), (error: unknown) => {
			assert.ok(error instanceof Error);
			for (const line of [2, 3, 4, 5, 7, 8]) assert.match(error.message, new RegExp(`^line ${line}: `, "m"));
			assert.doesNotMatch(error.message, /^line [16]: /m);
			return true;
		});
		await assert.rejects(h.call("terminal_steps", { job_id: id, steps: "interrupt\nline sent" }), /line 1: unknown operation "interrupt"/);
		const { details } = await h.call("terminal_steps", { job_id: id, steps: "line after\nexpect got:after" });
		assert.doesNotMatch(details.output, /got:sent/);
	});

	it("pastes several lines, marked when the program asked for it", { timeout: 20_000 }, async (t) => {
		const h = await harness(t);
		const plain = await open(h, ECHO);
		const { details } = await h.call("terminal_steps", { job_id: plain, steps: "paste <<END\none\ntwo\nEND\nkey Enter\nexpect got:two" });
		assert.match(details.output, /got:one/);
		const marked = await open(h, `printf '\\033[?2004h'; stty raw -echo; echo ready; head -c 17 | od -An -c`);
		const pasted = await h.call("terminal_steps", { job_id: marked, steps: "paste <<END\nab\ncd\nEND\nexit" });
		assert.match(pasted.details.output, /2\s+0\s+0\s+~\s+a\s+b\s+\\n\s+c\s+d/);
	});

	it("does not accept old screen text", { timeout: 40_000 }, async (t) => {
		const h = await harness(t);
		const full = await open(h, FULL_SCREEN);
		const stale = await h.call("terminal_steps", { job_id: full, steps: "expect old text" });
		assert.equal(stale.details.steps?.state, "background");
		const other = await open(h, FULL_SCREEN);
		const redrawn = await h.call("terminal_steps", { job_id: other, steps: "line next\nexpect new:next" });
		assert.deepEqual(redrawn.details.steps, { state: "done", total: 2 });
	});

	it("refuses an expect that the typed text would satisfy, whichever operations type it", { timeout: 20_000 }, async (t) => {
		const h = await harness(t);
		const id = await open(h, ECHO);
		const typed: ReadonlyArray<readonly [string, string, number, number]> = [
			["line sleep 3; echo token", "token", 2, 1],
			["line sleep 3; echo token", "/tok.n$/", 2, 1],
			["line sleep 3; echo token ", "/token$/", 2, 1],
			["line echo token\nline sleep 3\nidle 1s", "token", 4, 1],
			["text to\ntext ken\nkey Enter", "token", 4, 2],
			["text to\ntext ken\nkey Enter\nline sleep 3", "token", 5, 2],
			["text to\nline ken\nline to", "/to$/", 4, 3],
			["paste <<END\none\ntoken\nEND", "token", 5, 1],
			["key h i Enter", "hi", 2, 1],
			["hex 68 69 0d", "hi", 2, 1],
			["line hi\nexpect got:hi", "hi", 3, 1],
		];
		for (const [input, matcher, line, own] of typed) {
			await assert.rejects(
				h.call("terminal_steps", { job_id: id, steps: `${input}\nexpect ${matcher}` }),
				new RegExp(`invalid_steps: nothing was sent\\.\\nline ${line}: this would match the text line ${own} types`),
				input,
			);
		}
		const { details } = await h.call("terminal_steps", { job_id: id, steps: "line after\nexpect got:after\nkey Up\nexpect /./" });
		assert.doesNotMatch(details.output, /token|got:hi/);
	});

	it("waits for a whole line the program prints although a busy shell shows the typed line again", { timeout: 30_000 }, async (t) => {
		const h = await harness(t);
		const shell = await open(h, "PROMPT_COMMAND='sleep 0.1' PS1='ready \\w$ ' bash --norc --noprofile -i");
		const started = Date.now();
		const { details } = await h.call("terminal_steps", {
			job_id: shell,
			steps: "line cd /tmp\nline sleep 1\nline sleep 3; echo token\nexpect /^token$/",
		});
		assert.ok(Date.now() - started >= 3800, "the typed command must not satisfy expect");
		assert.deepEqual(details.steps, { state: "done", total: 4 });
		assert.match(details.output, /^token$/m);
	});

	it("accepts program output that repeats the typed text", { timeout: 30_000 }, async (t) => {
		const h = await harness(t);
		const cases: ReadonlyArray<readonly [string, string]> = [
			[`echo ready; printf 'Name: '; read -r x; sleep 1; echo "Name: $x"; sleep 100`, "line bob\nexpect Name: bob"],
			["PS1='ready$ ' bash --norc --noprofile -i", "line echo hi\nexpect /^hi$/\nidle 500ms\nkey Up\nexpect echo hi"],
			[`stty -echo; echo ready; read -r x; sleep 1; echo "$x accepted"; sleep 100`, "line bob\nexpect bob accepted"],
			[`echo ready; printf 'Branch: '; read -r x; sleep 1; echo "push main -> $x"; sleep 100`, "line main\nexpect -> main"],
		];
		await Promise.all(
			cases.map(async ([command, steps]) => {
				const id = await open(h, command);
				const { details } = await h.call("terminal_steps", { job_id: id, steps });
				assert.equal(details.steps?.state, "done", `${steps}\n${details.output}`);
			}),
		);
	});

	it("finds a prompt by the space it ends with", { timeout: 20_000 }, async (t) => {
		const h = await harness(t);
		const id = await open(h, `echo ready; read -r x; printf 'next> '; sleep 100`);
		const { details } = await h.call("terminal_steps", { job_id: id, steps: "line go\nexpect next> \nexpect /> $/" });
		assert.deepEqual(details.steps, { state: "done", total: 3 });
	});

	it("accepts output that starts with the typed text", { timeout: 20_000 }, async (t) => {
		const h = await harness(t);
		const silent = await open(h, `stty raw -echo; printf 'ready\\r\\n'; head -c 1 >/dev/null; printf 'yes, really\\r\\n'; sleep 100`);
		const answered = await h.call("terminal_steps", { job_id: silent, steps: "key y\nexpect yes, really" });
		assert.deepEqual(answered.details.steps, { state: "done", total: 2 });
	});

	it("reads the flags after a regex and keeps a path as text", { timeout: 30_000 }, async (t) => {
		const h = await harness(t);
		const id = await open(h, `echo ready; read -r x; echo "artifact id: 7"; read -r x; echo "in /usr/bin now"; sleep 100`);
		const flagged = await h.call("terminal_steps", {
			job_id: id,
			steps: "line go\nexpect /ARTIFACT/i\nexpect /^ARTIFACT ID/gi\nexpect /id: \\d$/",
		});
		assert.deepEqual(flagged.details.steps, { state: "done", total: 4 });
		const path = await h.call("terminal_steps", { job_id: id, steps: "line on\nexpect /usr/bin" });
		assert.deepEqual(path.details.steps, { state: "done", total: 2 });
		await assert.rejects(h.call("terminal_steps", { job_id: id, steps: "line sent\nexpect /a/ii\nexpect /(/i" }), (error: unknown) => {
			assert.ok(error instanceof Error);
			for (const line of [2, 3]) assert.match(error.message, new RegExp(`^line ${line}: invalid regex`, "m"));
			return true;
		});
		await assert.rejects(
			h.call("terminal_steps", { job_id: id, steps: "line Token\nexpect /token/i" }),
			/line 2: this would match the text line 1 types/,
		);
	});

	it("a leading expect sees what appeared since the last result", { timeout: 20_000 }, async (t) => {
		const h = await harness(t);
		const id = await open(h, "echo ready; sleep 1; echo later; sleep 100");
		await Bun.sleep(1500);
		const started = Date.now();
		const { details } = await h.call("terminal_steps", { job_id: id, steps: "expect later" });
		assert.deepEqual(details.steps, { state: "done", total: 1 });
		assert.ok(Date.now() - started < 1000);
	});

	it("consecutive expects look at the same output in any order", { timeout: 20_000 }, async (t) => {
		const h = await harness(t);
		const id = await open(h, `echo ready; read -r x; echo first; echo second; sleep 100`);
		const { details } = await h.call("terminal_steps", { job_id: id, steps: "line go\nexpect second\nexpect /^first$/" });
		assert.deepEqual(details.steps, { state: "done", total: 3 });
	});

	it("goes on in the background after 10 s, reports once and leaves the monitor alone", { timeout: 40_000 }, async (t) => {
		const h = await harness(t);
		const id = await open(h, `echo ready; read -r x; sleep 12; echo "slow:$x"; sleep 100`);
		await h.call("monitor", { job_id: id, condition: "^slow:" });
		const started = Date.now();
		const { details } = await h.call("terminal_steps", { job_id: id, steps: "line go\nexpect slow:go\nkey Enter" });
		const elapsed = Date.now() - started;
		assert.ok(elapsed >= 9500 && elapsed < 11_500, `returned after ${elapsed} ms`);
		assert.deepEqual(details.steps, { state: "background", total: 3, at: { line: 2, source: "expect slow:go" } });

		await assert.rejects(h.call("terminal_steps", { job_id: id, steps: "line more" }), /steps_running: .*line 2: expect slow:go/);

		const notice = await until(() => stepsEnd(h));
		assert.ok(notice.body.kind === "steps_end");
		assert.deepEqual(notice.body.report, { state: "done", total: 3 });
		assert.ok(notice.body.screenLines.some((line) => line.includes("slow:go")));
		await until(() => h.notices().find(({ body }) => body.kind === "monitor_match"));
		await Bun.sleep(500);
		assert.equal(h.notices().filter(({ body }) => body.kind === "steps_end").length, 1);
	});

	it("Ctrl+c reaches the program while operations wait in the background and leaves them waiting", { timeout: 40_000 }, async (t) => {
		const h = await harness(t);
		const command = `n=0; trap 'n=$((n+1)); echo "caught=$n"' INT; echo ready; while [ $n -lt 2 ]; do sleep 0.1; done; read -r x; echo "got:$x"; sleep 100`;
		const id = await open(h, command);
		await h.call("terminal_steps", { job_id: id, steps: "expect caught=2\nline after" });
		for (const steps of ["line x", "key Enter Ctrl+c", "key Ctrl+c\nexpect caught"]) {
			await assert.rejects(
				h.call("terminal_steps", { job_id: id, steps }),
				/steps_running: .*line 1: expect caught=2.*`key Ctrl\+c`/,
				steps,
			);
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

	it("stops at once when the terminal ends, in the foreground and in the background", { timeout: 40_000 }, async (t) => {
		const h = await harness(t);
		const id = await open(h, "echo ready; read -r x; exit 0");
		const { details } = await h.call("terminal_steps", { job_id: id, steps: "line bye\nexpect never\nline a\nkey Enter" });
		assert.deepEqual(details.steps, {
			state: "stopped",
			total: 4,
			at: { line: 2, source: "expect never" },
			cause: "terminal_ended",
			notRun: [
				{ line: 3, source: "line a" },
				{ line: 4, source: "key Enter" },
			],
		});
		assert.equal(details.status, "exited");

		const late = await open(h, "echo ready; sleep 12; echo last words");
		await h.call("terminal_steps", { job_id: late, steps: "expect never\nline a" });
		const notice = await until(() => stepsEnd(h));
		assert.ok(notice.body.kind === "steps_end" && notice.body.report.state === "stopped");
		assert.equal(notice.body.report.cause, "terminal_ended");
		assert.ok(notice.body.screenLines.includes("last words"));
	});

	it("a kill from the agent ends background operations without a notice", { timeout: 30_000 }, async (t) => {
		const h = await harness(t);
		const id = await open(h, ECHO);
		await h.call("terminal_steps", { job_id: id, steps: "expect never" });
		await h.call("kill_session", { job_id: id });
		await Bun.sleep(600);
		assert.equal(stepsEnd(h), undefined);
	});

	it("a second call waits for the one in the foreground", { timeout: 20_000 }, async (t) => {
		const h = await harness(t);
		const id = await open(h, ECHO);
		const [first, second] = await Promise.all([
			h.call("terminal_steps", { job_id: id, steps: "line one\nexpect got:one\nidle 500ms" }),
			h.call("terminal_steps", { job_id: id, steps: "line two\nexpect got:two" }),
		]);
		assert.doesNotMatch(first.details.output, /two/);
		assert.match(second.details.output, /got:two/);
	});

	it("an observed exit consumes the wake and Ctrl+c makes a non-zero exit normal", { timeout: 20_000 }, async (t) => {
		const h = await harness(t);
		const { details } = await h.call("bash", { command: "echo ready; sleep 100", pty: true, on_exit: "wake", yield_time_ms: 500 });
		assert.ok(details.job_id);
		const ended = await h.call("terminal_steps", { job_id: details.job_id, steps: "key Ctrl+c\nexit" });
		assert.equal(ended.details.on_exit_wake, "consumed");
		await Bun.sleep(600);
		assert.deepEqual(h.notices(), []);
	});
});
