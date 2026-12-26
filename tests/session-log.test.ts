import { setDefaultTimeout } from "bun:test";
import { strict as assert } from "node:assert";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { ExecSession } from "../src/session.ts";
import { MAX_SESSION_LOG_BYTES, SESSION_LOG_TAIL_BYTES, SessionLog, type SessionLogOptions } from "../src/session-log.ts";
import { IS_WINDOWS } from "../src/shell.ts";

setDefaultTimeout(60_000);

const NOTICE_LINE = /^\[log truncated: earlier (\d+) bytes omitted\]$/;
const NUMBERED_LINE = /^line \d+ [x]+$/;

const encoder = new TextEncoder();

function inTempDir(name: string, body: (dir: string) => Promise<void>): void {
	it(name, async () => {
		const dir = await mkdtemp(join(tmpdir(), "session-log-"));
		try {
			await body(dir);
		} finally {
			await rm(dir, { recursive: true, force: true });
		}
	});
}

function numberedLine(index: number): string {
	return `line ${index} ${"x".repeat(40 + (index % 37))}\n`;
}

function logOptions(raw: boolean): SessionLogOptions {
	return { raw, visibleScreen: () => undefined };
}

async function drain(log: SessionLog): Promise<void> {
	while (log.backlogBytes > 0) {
		const turn = Promise.withResolvers<void>();
		setImmediate(turn.resolve);
		await turn.promise;
	}
}

interface CappedLog {
	readonly text: string;
	readonly size: number;
	readonly maxSampledSize: number;
	readonly totalBytes: number;
	readonly lastLine: string;
	readonly errors: readonly Error[];
}

async function writeCapped(
	path: string,
	raw: boolean,
	targetBytes: number,
	linesPerWrite: number,
	decorate: (line: string, index: number) => string,
): Promise<CappedLog> {
	const errors: Error[] = [];
	const log = SessionLog.open(path, (error) => errors.push(error), logOptions(raw));
	let totalBytes = 0;
	let sinceSample = 0;
	let maxSampledSize = 0;
	let index = 0;
	let lastLine = "";
	while (totalBytes < targetBytes) {
		let chunk = "";
		for (let count = 0; count < linesPerWrite; count++) {
			lastLine = decorate(numberedLine(index), index);
			chunk += lastLine;
			index++;
		}
		const bytes = encoder.encode(chunk);
		log.write(bytes);
		totalBytes += bytes.length;
		sinceSample += bytes.length;
		if (sinceSample >= 256 * 1024) {
			sinceSample = 0;
			await drain(log);
			maxSampledSize = Math.max(maxSampledSize, (await stat(path)).size);
		}
	}
	await log.end();
	const size = (await stat(path)).size;
	return { text: await readFile(path, "utf8"), size, maxSampledSize, totalBytes, lastLine, errors };
}

describe("session log cap", () => {
	inTempDir("keeps the file within the cap while more than twice the cap is written, as a notice plus a line-aligned tail", async (dir) => {
		const path = join(dir, "capped.log");
		const result = await writeCapped(path, false, 2 * MAX_SESSION_LOG_BYTES + 1, 400, (line) => line);

		assert.deepEqual(result.errors, []);
		assert.ok(result.maxSampledSize > 0, "the file was sampled while writing");
		assert.ok(result.maxSampledSize <= MAX_SESSION_LOG_BYTES, `sampled size ${result.maxSampledSize}`);
		assert.ok(result.size <= MAX_SESSION_LOG_BYTES, `final size ${result.size}`);
		const firstNewline = result.text.indexOf("\n");
		const notice = NOTICE_LINE.exec(result.text.slice(0, firstNewline));
		assert.ok(notice, "first line is the truncation notice");
		const omitted = Number(notice[1]);
		assert.equal(omitted + (result.size - (firstNewline + 1)), result.totalBytes, "omitted + kept equals every byte handed to the writer");
		const lines = result.text.split("\n");
		assert.ok(lines[1] !== undefined, "a tail line follows the truncation notice");
		assert.match(lines[1], NUMBERED_LINE, "the tail starts at a line boundary");
		assert.equal(lines[lines.length - 1], "", "the file ends with a newline");
		assert.equal(`${lines[lines.length - 2]}\n`, result.lastLine, "the last written line is the last line");
	});

	inTempDir("reduces one write larger than the cap to a capped tail with the notice", async (dir) => {
		const path = join(dir, "oversize.log");
		const errors: Error[] = [];
		const log = SessionLog.open(path, (error) => errors.push(error), logOptions(false));
		let text = "";
		let index = 0;
		while (text.length < 12 * 1024 * 1024) text += numberedLine(index++);
		const bytes = encoder.encode(text);
		log.write(bytes);
		await log.end();

		assert.deepEqual(errors, []);
		const file = await readFile(path, "utf8");
		const size = (await stat(path)).size;
		assert.ok(size <= MAX_SESSION_LOG_BYTES, `size ${size}`);
		const firstNewline = file.indexOf("\n");
		const notice = NOTICE_LINE.exec(file.slice(0, firstNewline));
		assert.ok(notice, "first line is the truncation notice");
		assert.equal(Number(notice[1]) + (size - (firstNewline + 1)), bytes.length);
		const lines = file.split("\n");
		assert.ok(lines[1] !== undefined, "a tail line follows the truncation notice");
		assert.match(lines[1], NUMBERED_LINE);
		assert.equal(`${lines[lines.length - 2]}\n`, numberedLine(index - 1));
	});

	inTempDir("keeps a final line that fills the whole tail when it starts at a line boundary", async (dir) => {
		for (const raw of [false, true]) {
			const path = join(dir, `aligned-${raw}.log`);
			const errors: Error[] = [];
			const log = SessionLog.open(path, (error) => errors.push(error), logOptions(raw));
			let head = "";
			let index = 0;
			while (head.length < 5 * 1024 * 1024) head += numberedLine(index++);
			const finalLine = `${"z".repeat(SESSION_LOG_TAIL_BYTES - 1)}\n`;
			log.write(encoder.encode(head));
			log.write(encoder.encode(finalLine));
			await log.end();

			assert.deepEqual(errors, []);
			const file = await readFile(path, "utf8");
			const firstNewline = file.indexOf("\n");
			assert.match(file.slice(0, firstNewline), NOTICE_LINE, `raw=${raw}`);
			assert.equal(file.slice(firstNewline + 1), finalLine, `raw=${raw}: the whole final line is kept`);
		}
	});

	inTempDir("keeps the end of a finished final line longer than the tail", async (dir) => {
		for (const raw of [false, true]) {
			const path = join(dir, `long-final-${raw}.log`);
			const errors: Error[] = [];
			const log = SessionLog.open(path, (error) => errors.push(error), logOptions(raw));
			let head = "";
			let index = 0;
			while (head.length < 5 * 1024 * 1024) head += numberedLine(index++);
			const finalLine = `${"z".repeat(SESSION_LOG_TAIL_BYTES)}\n`;
			log.write(encoder.encode(head));
			log.write(encoder.encode(finalLine));
			await log.end();

			assert.deepEqual(errors, []);
			const file = await readFile(path, "utf8");
			const firstNewline = file.indexOf("\n");
			assert.match(file.slice(0, firstNewline), NOTICE_LINE, `raw=${raw}`);
			const kept = file.slice(firstNewline + 1);
			assert.equal(kept, finalLine.slice(-SESSION_LOG_TAIL_BYTES), `raw=${raw}: the newest tail bytes of the final line are kept`);
		}
	});

	inTempDir("starts a newline-free tail at a character boundary", async (dir) => {
		for (const raw of [false, true]) {
			const path = join(dir, `no-newline-${raw}.log`);
			const errors: Error[] = [];
			const log = SessionLog.open(path, (error) => errors.push(error), logOptions(raw));
			const block = encoder.encode("界".repeat(1024 * 1024));
			for (let count = 0; count < 3; count++) log.write(block);
			await log.end();

			assert.deepEqual(errors, []);
			const file = await readFile(path, "utf8");
			const kept = file.slice(file.indexOf("\n") + 1);
			assert.ok(kept.length > 0, `raw=${raw}`);
			assert.equal(kept.replaceAll(/[界\n]/g, ""), "", `raw=${raw}: only whole characters are kept`);
		}
	});

	inTempDir("keeps escape bytes in raw mode and still caps the file", async (dir) => {
		const path = join(dir, "raw.log");
		const result = await writeCapped(path, true, 9 * 1024 * 1024, 200, (line) => `\u001b[31m${line.slice(0, -1)}\u001b[0m\n`);

		assert.deepEqual(result.errors, []);
		assert.ok(result.maxSampledSize <= MAX_SESSION_LOG_BYTES, `sampled size ${result.maxSampledSize}`);
		assert.ok(result.size <= MAX_SESSION_LOG_BYTES, `final size ${result.size}`);
		const firstNewline = result.text.indexOf("\n");
		assert.match(result.text.slice(0, firstNewline), NOTICE_LINE);
		assert.ok(result.text.includes("\u001b[31m"), "escape bytes are kept");
		assert.ok(result.text.endsWith(result.lastLine), "the last written line is the last line");
	});
});

const frameText = Array.from({ length: 40 }, (_, row) => String.fromCharCode(65 + (row % 26)).repeat(120)).join("\n");

function nextRandom(state: { value: number }): number {
	state.value = (state.value * 1664525 + 1013904223) >>> 0;
	return state.value;
}

function irregularChunks(bytes: Uint8Array, maxSize: number): Uint8Array[] {
	const state = { value: 12345 };
	const chunks: Uint8Array[] = [];
	let offset = 0;
	while (offset < bytes.length) {
		const size = 1 + (nextRandom(state) % maxSize);
		chunks.push(bytes.subarray(offset, offset + size));
		offset += size;
	}
	return chunks;
}

async function sanitizedOutput(
	path: string,
	writes: readonly Uint8Array[],
	visibleScreen: () => string | undefined = () => undefined,
): Promise<string> {
	const errors: Error[] = [];
	const log = SessionLog.open(path, (error) => errors.push(error), { raw: false, visibleScreen });
	for (const write of writes) log.write(write);
	await log.end();
	assert.deepEqual(errors, []);
	return readFile(path, "utf8");
}

async function eventually(check: () => Promise<boolean>, what: string): Promise<void> {
	const deadline = Date.now() + 30_000;
	while (Date.now() < deadline) {
		if (await check()) return;
		const turn = Promise.withResolvers<void>();
		setTimeout(turn.resolve, 20);
		await turn.promise;
	}
	assert.fail(`timed out waiting for ${what}`);
}

function sampleA(): Uint8Array {
	let text = "";
	for (let index = 0; index < 2000; index++) text += `\r\u001b[36m[spinner ${index}/2000]\u001b[0m downloading packages...`;
	text += "\r\nbuild done\r\n\u001b[?1049h";
	for (let frame = 0; frame < 150; frame++) {
		text += "\u001b[H";
		for (let row = 0; row < 40; row++) {
			text += `\u001b[38;5;${(row + frame) % 256}m${String.fromCharCode(65 + ((row + frame) % 26)).repeat(120)}\u001b[0m`;
			if (row < 39) text += "\r\n";
		}
	}
	text += "\u001b[?1049lall finished\r\n";
	return encoder.encode(text);
}

const MIXED_PARTS: readonly (readonly [string, string])[] = [
	["start \u001b[1;31mred\u001b[0m end\r\n", "start red end\n"],
	["\u001b]0;window title\u0007title-bel\r\n", "title-bel\n"],
	["\u001b]8;;http://example.com\u001b\\link\u001b]8;;\u001b\\\r\n", "link\n"],
	["\u001bP1$rdcs body\u001b\\dcs\r\n", "dcs\n"],
	["\u001b_Gapc body\u001b\\apc\r\n", "apc\n"],
	["\u001b^pm body\u001b\\pm\r\n", "pm\n"],
	["\u001bXsos body\u001b\\sos\r\n", "sos\n"],
	["\u001b(Bcharset\u001b7saved\u001b8\r\n", "charsetsaved\n"],
	["bell\u0007back\u0008space\u0000nul\u000bvt\u000cff\u007fdel\r\n", "bellbackspacenulvtffdel\n"],
	["tab\there\r\n", "tab\there\n"],
	["overwrite old text\rnew\r\n", "new\n"],
	["\u00e9 \u20ac \u{1F600} \u{20000} end\r\n", "\u00e9 \u20ac \u{1F600} \u{20000} end\n"],
	["tail without newline", "tail without newline\n"],
];
const MIXED_STREAM = encoder.encode(MIXED_PARTS.map(([input]) => input).join(""));
const MIXED_EXPECTED = MIXED_PARTS.map(([, output]) => output).join("");

const LINE_END = encoder.encode("\r\n");

interface Chunking {
	readonly name: string;
	readonly chunks: readonly Uint8Array[];
}

async function assertMixedOutputs(path: string, chunkings: readonly Chunking[]): Promise<void> {
	const text = await sanitizedOutput(
		path,
		chunkings.flatMap(({ chunks }) => [...chunks, LINE_END]),
	);
	for (const [index, { name }] of chunkings.entries()) {
		const start = index * MIXED_EXPECTED.length;
		assert.equal(text.slice(start, start + MIXED_EXPECTED.length), MIXED_EXPECTED, name);
	}
	assert.equal(text.length, chunkings.length * MIXED_EXPECTED.length);
}

describe("session log sanitizing", () => {
	inTempDir("folds a spinner and a full-screen redraw into a small readable log", async (dir) => {
		const path = join(dir, "sample-a.log");
		const text = await sanitizedOutput(path, irregularChunks(sampleA(), 700), () => frameText);

		const bytes = await readFile(path);
		assert.ok(bytes.length < 16384, `size ${bytes.length}`);
		for (const byte of bytes) assert.ok(byte === 0x0a || byte === 0x09 || (byte >= 0x20 && byte !== 0x7f), `control byte ${byte}`);
		const lines = text.split("\n");
		assert.ok(lines.includes("[spinner 1999/2000] downloading packages..."));
		assert.ok(!text.includes("[spinner 1998/2000]"));
		const order = ["build done", "[alternate screen entered]", "[alternate screen left]", "all finished"].map((line) =>
			lines.indexOf(line),
		);
		assert.ok(
			order.every((position) => position >= 0),
			`lines present: ${order}`,
		);
		assert.deepEqual(
			order,
			[...order].sort((a, b) => a - b),
		);
		const [firstRow] = frameText.split("\n");
		assert.ok(firstRow, "the sample frame has a nonempty first row");
		assert.ok(lines.includes(firstRow), "the final screen snapshot is kept");
	});

	inTempDir("produces one exact output for every two-way split and for byte-by-byte writes", async (dir) => {
		assert.equal(await sanitizedOutput(join(dir, "whole.log"), [MIXED_STREAM]), MIXED_EXPECTED);
		const splits = Array.from({ length: MIXED_STREAM.length - 1 }, (_, index) => index + 1);
		await assertMixedOutputs(
			join(dir, "splits.log"),
			splits.map((split) => ({ name: `split at ${split}`, chunks: [MIXED_STREAM.subarray(0, split), MIXED_STREAM.subarray(split)] })),
		);
		const singles = Array.from(MIXED_STREAM, (_, index) => MIXED_STREAM.subarray(index, index + 1));
		assert.equal(await sanitizedOutput(join(dir, "singles.log"), singles), MIXED_EXPECTED);
	});

	inTempDir("produces the same output for irregular multi-way splits", async (dir) => {
		const chunkings: Chunking[] = [];
		for (let maxSize = 2; maxSize < 40; maxSize += 3) {
			chunkings.push({ name: `max chunk ${maxSize}`, chunks: irregularChunks(MIXED_STREAM, maxSize) });
		}
		await assertMixedOutputs(join(dir, "irregular.log"), chunkings);
	});

	inTempDir("detects the alternate screen modes alone and mixed with other parameters within one chunk", async (dir) => {
		const forms: readonly (readonly [string, string])[] = [
			["?1049h", "?1049l"],
			["?25;1049h", "?1049;25l"],
			["?1047h", "?1047l"],
			["?47h", "?47l"],
		];
		for (const [index, [enter, leave]] of forms.entries()) {
			let calls = 0;
			const input = encoder.encode(`before\r\n\u001b[${enter}\u001b[Hframe\u001b[${leave}after\r\n`);
			const text = await sanitizedOutput(join(dir, `alt-${index}.log`), [input], () => {
				calls++;
				return "frame text   \n\n";
			});
			assert.equal(text, "before\n[alternate screen entered]\nframe text\n[alternate screen left]\nafter\n", enter);
			assert.equal(calls, 1, enter);
		}
	});

	inTempDir("writes no snapshot when the visible screen is unavailable or blank", async (dir) => {
		const input = encoder.encode("before\r\n\u001b[?1049h\u001b[Hframe\u001b[?1049lafter\r\n");
		const expected = "before\n[alternate screen entered]\n[alternate screen left]\nafter\n";
		assert.equal(await sanitizedOutput(join(dir, "none.log"), [input], () => undefined), expected);
		assert.equal(await sanitizedOutput(join(dir, "blank.log"), [input], () => "  \n \n\n"), expected);
	});

	inTempDir("closes a pending line before entering the alternate screen", async (dir) => {
		const input = encoder.encode("prompt$ \u001b[?1049hdropped\r\ntext\u001b[?1049l");
		assert.equal(
			await sanitizedOutput(join(dir, "pending-enter.log"), [input]),
			"prompt$ \n[alternate screen entered]\n[alternate screen left]\n",
		);
	});

	inTempDir("writes the snapshot and a left-at-exit line when the log ends inside the alternate screen", async (dir) => {
		let calls = 0;
		const text = await sanitizedOutput(join(dir, "exit-inside.log"), [encoder.encode("before\r\n\u001b[?1049h\u001b[Hscreen\r\n")], () => {
			calls++;
			return "last frame  \n\n";
		});
		assert.equal(text, "before\n[alternate screen entered]\nlast frame\n[alternate screen left at exit]\n");
		assert.equal(calls, 1);
	});

	inTempDir("flushes an unterminated line after the idle delay and closes it when a carriage return overwrites it", async (dir) => {
		const path = join(dir, "idle.log");
		const log = SessionLog.open(path, () => undefined, logOptions(false));
		log.write(encoder.encode("raw-ready"));
		await eventually(async () => (await readFile(path, "utf8")) === "raw-ready", "the idle flush");
		log.write(encoder.encode("\rdone\r\n"));
		await log.end();
		assert.equal(await readFile(path, "utf8"), "raw-ready\ndone\n");
	});

	inTempDir("appends only the new suffix after an idle flush and ends the partial line with a newline", async (dir) => {
		const path = join(dir, "idle-suffix.log");
		const log = SessionLog.open(path, () => undefined, logOptions(false));
		log.write(encoder.encode("abc"));
		await eventually(async () => (await readFile(path, "utf8")) === "abc", "the idle flush");
		log.write(encoder.encode("def"));
		await log.end();
		assert.equal(await readFile(path, "utf8"), "abcdef\n");
	});

	inTempDir("does not idle-flush a carriage-return overwritten pending line", async (dir) => {
		const path = join(dir, "overwritten.log");
		const log = SessionLog.open(path, () => undefined, logOptions(false));
		log.write(encoder.encode("old\rnew"));
		const turn = Promise.withResolvers<void>();
		setTimeout(turn.resolve, 400);
		await turn.promise;
		assert.equal(await readFile(path, "utf8"), "");
		await log.end();
		assert.equal(await readFile(path, "utf8"), "new\n");
	});

	inTempDir("flushes an oversized pending line in bounded pieces without splitting a character", async (dir) => {
		const path = join(dir, "long-line.log");
		const log = SessionLog.open(path, () => undefined, logOptions(false));
		const line = "\u00e9".repeat(70000);
		log.write(encoder.encode(line));
		await drain(log);
		const early = await readFile(path);
		assert.ok(early.length >= 64 * 1024, `size after write ${early.length}`);
		const earlyText = early.toString("utf8");
		assert.ok(!earlyText.includes("\ufffd"), "the early flush ends on a character boundary");
		assert.equal(earlyText, "\u00e9".repeat(early.length / 2));
		await log.end();
		assert.equal(await readFile(path, "utf8"), `${line}\n`);
	});

	inTempDir("executes a control byte inside an escape sequence without leaving the sequence", async (dir) => {
		const input = encoder.encode("a\u001b\n(Bb\r\none\u001b[\r\n31mtwo\r\np\u001b[1\t;2mq\r\n");
		assert.equal(await sanitizedOutput(join(dir, "c0-in-escape.log"), [input]), "a\nb\none\ntwo\np\tq\n");
		const singles = Array.from(input, (_, index) => input.subarray(index, index + 1));
		assert.equal(await sanitizedOutput(join(dir, "c0-in-escape-singles.log"), singles), "a\nb\none\ntwo\np\tq\n");
	});

	inTempDir("leaves the alternate screen on a full reset but not on an escape with an intermediate", async (dir) => {
		let calls = 0;
		const input = encoder.encode("a\r\n\u001b[?1049h\u001b(chidden\u001bcvisible\r\nx\u001bcy\r\n");
		const text = await sanitizedOutput(join(dir, "ris.log"), [input], () => {
			calls++;
			return "snap\n";
		});
		assert.equal(text, "a\n[alternate screen entered]\nsnap\n[alternate screen left]\nvisible\nxy\n");
		assert.equal(calls, 1);
	});

	inTempDir("keeps escape and alternate-screen bytes verbatim in raw mode and never reads the visible screen", async (dir) => {
		const path = join(dir, "raw-bytes.log");
		let calls = 0;
		const log = SessionLog.open(path, () => undefined, {
			raw: true,
			visibleScreen: () => {
				calls++;
				return "frame";
			},
		});
		const input = "a\u001b[31mred\u001b[0m\r\u001b[?1049hframe\u001b[?1049l\u0007";
		log.write(encoder.encode(input));
		await log.end();
		assert.equal(await readFile(path, "utf8"), input);
		assert.equal(calls, 0);
	});
});

const SAMPLE_CHILD_SCRIPT = [
	'let text = "";',
	'for (let index = 0; index < 2000; index++) text += "\\r\\x1b[36m[spinner " + index + "/2000]\\x1b[0m downloading packages...";',
	'text += "\\nbuild done\\n\\x1b[?1049h";',
	"for (let frame = 0; frame < 150; frame++) {",
	'\ttext += "\\x1b[H";',
	"\tfor (let row = 0; row < 40; row++) {",
	'\t\ttext += "\\x1b[38;5;" + ((row + frame) % 256) + "m" + String.fromCharCode(65 + ((row + frame) % 26)).repeat(120) + "\\x1b[0m";',
	'\t\tif (row < 39) text += "\\r\\n";',
	"\t}",
	"}",
	'text += "\\x1b[?1049lall finished\\n";',
	"process.stdout.write(text);",
].join("\n");

async function runSampleChild(dir: string, rawLog: boolean, script = SAMPLE_CHILD_SCRIPT): Promise<Buffer> {
	const previous = process.env.OMP_ACTUAL_TERMINAL_RAW_LOG;
	if (rawLog) process.env.OMP_ACTUAL_TERMINAL_RAW_LOG = "1";
	else delete process.env.OMP_ACTUAL_TERMINAL_RAW_LOG;
	let session: ExecSession;
	try {
		session = ExecSession.spawn({
			title: "Sample log child",
			agentId: "Main",
			records: () => ({ kind: "directory", dir }),
			shell: "bash",
			command: [process.execPath, "-e", script],
			cwd: dir,
			env: process.env,
		});
	} finally {
		if (previous === undefined) delete process.env.OMP_ACTUAL_TERMINAL_RAW_LOG;
		else process.env.OMP_ACTUAL_TERMINAL_RAW_LOG = previous;
	}
	const { logPath } = session;
	assert.ok(logPath !== undefined);
	try {
		assert.equal(session.failureMessage, null, "spawn must succeed");
		const timeout = Promise.withResolvers<"timeout">();
		const timer = setTimeout(() => timeout.resolve("timeout"), 30000);
		const outcome = await Promise.race([session.outputClosed.closed().then(() => "closed" as const), timeout.promise]);
		clearTimeout(timer);
		assert.equal(outcome, "closed");
		return await readFile(logPath);
	} finally {
		session.kill("SIGKILL");
		await session.release();
	}
}

describe("session log through a real terminal", { skip: IS_WINDOWS }, () => {
	inTempDir("stores a readable folded log for a spinner and a full-screen redraw", async (dir) => {
		const bytes = await runSampleChild(dir, false);
		assert.ok(bytes.length < 16384, `size ${bytes.length}`);
		assert.ok(!bytes.includes(0x1b), "no escape byte");
		const lines = bytes
			.toString("utf8")
			.split("\n")
			.map((line) => line.replace(/\r$/, ""));
		assert.ok(lines.includes("[spinner 1999/2000] downloading packages..."));
		const order = ["build done", "[alternate screen entered]", "[alternate screen left]", "all finished"].map((line) =>
			lines.indexOf(line),
		);
		assert.ok(
			order.every((position) => position >= 0),
			`lines present: ${order}`,
		);
		assert.deepEqual(
			order,
			[...order].sort((a, b) => a - b),
		);
		const finalFrame = Array.from({ length: 40 }, (_, row) => String.fromCharCode(65 + ((row + 149) % 26)).repeat(120));
		assert.deepEqual(lines.slice(order[1]! + 1, order[2]), finalFrame, "the snapshot is the last frame drawn before leaving");
	});

	inTempDir("stores each alternate screen as it was just before its leave, also for two within one write", async (dir) => {
		const bytes = await runSampleChild(
			dir,
			false,
			'process.stdout.write("\\x1b[?1049h\\x1b[HFIRST\\x1b[?1049l\\x1b[?1049h\\x1b[2J\\x1b[HSECOND\\x1b[?1049lend\\n");',
		);
		const lines = bytes
			.toString("utf8")
			.split("\n")
			.map((line) => line.replace(/\r$/, ""));
		assert.deepEqual(
			lines.filter((line) => line !== ""),
			[
				"[alternate screen entered]",
				"FIRST",
				"[alternate screen left]",
				"[alternate screen entered]",
				"SECOND",
				"[alternate screen left]",
				"end",
			],
		);
	});

	inTempDir("stores the raw byte stream when OMP_ACTUAL_TERMINAL_RAW_LOG is 1", async (dir) => {
		const bytes = await runSampleChild(dir, true);
		const text = bytes.toString("utf8");
		assert.ok(text.includes("\u001b[?1049h"), "alternate screen switch kept");
		assert.ok(text.includes("\u001b[36m[spinner 1999/2000]"), "SGR bytes kept");
		assert.ok(text.includes("all finished"));
	});
});
