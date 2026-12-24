import { strict as assert } from "node:assert";
import { cpSync, existsSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it, type TestContext } from "node:test";
import { InternalUrlRouter } from "@oh-my-pi/pi-coding-agent/internal-urls";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";

import { IS_WINDOWS } from "../src/shell.ts";
import { initializeTerminalUrls } from "../src/terminal-url.ts";
import { createHarness, type Harness, MAIN_AGENT, waitFor } from "./harness.ts";

const root = mkdtempSync(join(tmpdir(), "terminal-record-"));

function persisted(name: string): SessionManager {
	return SessionManager.create(process.cwd(), join(root, name));
}

function artifactsOf(sessionManager: SessionManager): string {
	const dir = sessionManager.getArtifactsDir();
	assert.ok(dir !== null);
	return dir;
}

interface Reading {
	readonly content: string;
	readonly notes: readonly string[] | undefined;
}

async function readIn(artifactsDir: string | null, url: string): Promise<Reading> {
	const { content, notes } = await InternalUrlRouter.instance().resolve(url, {
		localProtocolOptions: { getArtifactsDir: () => artifactsDir, getSessionId: () => null },
	});
	assert.ok(typeof content === "string");
	return { content, notes };
}

async function started(t: TestContext, options: Parameters<typeof createHarness>[0]): Promise<Harness> {
	const harness = await createHarness(options);
	t.after(() => harness.shutdown());
	await harness.start();
	return harness;
}

async function open(harness: Harness, command: string): Promise<{ id: string; url: string; logPath: string | undefined }> {
	const { details } = await harness.call("bash", { command, pty: true, title: "record", yield_time_ms: 400 });
	assert.ok(details.terminal_id !== undefined && details.terminal_url !== undefined);
	return { id: details.terminal_id, url: details.terminal_url, logPath: details.log_path };
}

function noteWith(notes: readonly string[] | undefined, text: string): boolean {
	return notes?.some((note) => note.includes(text)) === true;
}

describe("terminal records", { skip: IS_WINDOWS }, () => {
	before(async () => {
		InternalUrlRouter.resetForTests();
		await initializeTerminalUrls();
	});
	after(() => {
		InternalUrlRouter.resetForTests();
		rmSync(root, { recursive: true, force: true });
	});

	it("keep the screen, history and ending of a finished terminal in the conversation's artifacts", async (t) => {
		const sessionManager = persisted("finished");
		const harness = await started(t, { sessionManager });
		const { url, logPath } = await open(harness, "for i in $(seq 1 200); do echo row-$i; done; exit 3");
		const dir = artifactsOf(sessionManager);
		assert.ok(logPath?.startsWith(dir), `log_path is in the artifacts directory: ${logPath}`);
		await harness.shutdown();

		const history = await readIn(dir, url);
		assert.match(history.content, /^row-1\nrow-2\n/);
		assert.match(history.content, /row-200$/);
		assert.ok(noteWith(history.notes, "closed: exited exit_code=3"), JSON.stringify(history.notes));
		assert.ok(noteWith(history.notes, "command: for i in"));
		assert.ok(noteWith(history.notes, `cwd: ${process.cwd()}`));
		assert.ok(noteWith(history.notes, "started: ") && noteWith(history.notes, "ended: "));
		const screen = await readIn(dir, `${url}/screen`);
		assert.doesNotMatch(screen.content, /row-1\n/);
		assert.match(screen.content, /row-200$/);
		assert.match((await readIn(dir, `${url}/page/1`)).content, /^row-1\n/);
		const image = await InternalUrlRouter.instance().locate(`${url}/screen.png`, {
			localProtocolOptions: { getArtifactsDir: () => dir, getSessionId: () => null },
		});
		assert.ok(typeof image === "string" && existsSync(image));
	});

	it("save the screen a running terminal shows when its conversation ends", async (t) => {
		const sessionManager = persisted("running");
		const harness = await started(t, { sessionManager });
		const { url } = await open(harness, "printf 'before-end'; sleep 600");
		const dir = artifactsOf(sessionManager);
		assert.ok(noteWith((await readIn(dir, url)).notes, "[open]"));
		await harness.shutdown();
		const reading = await readIn(dir, url);
		assert.equal(reading.content, "before-end");
		assert.ok(noteWith(reading.notes, "closed with the conversation"), JSON.stringify(reading.notes));
	});

	it("let one agent read another agent's terminal and list both with their owners", async (t) => {
		const sessionManager = persisted("shared");
		const parent = await started(t, { sessionManager });
		const child = await started(t, { sessionManager, agent: { ...MAIN_AGENT, kind: "sub", id: "Kid", name: "kid", depth: 1 } });
		const own = await open(parent, "echo parent-text; sleep 600");
		const kid = await open(child, "echo kid-text; sleep 600");
		const dir = artifactsOf(sessionManager);
		assert.match((await readIn(dir, kid.url)).content, /kid-text/);
		await child.shutdown();
		const list = (await readIn(dir, "term://")).content;
		assert.match(list, /\(1 open, 1 closed\)/);
		assert.match(list, new RegExp(`term://${own.id} .*agent=Main \\[open\\]`));
		assert.match(list, new RegExp(`term://${kid.id} .*agent=Kid \\[closed: `));
	});

	it("give every opening its own id, also after closing and in a resumed conversation", async (t) => {
		const sessionManager = persisted("ids");
		const first = await started(t, { sessionManager });
		const ids = [(await open(first, "echo same")).id, (await open(first, "echo same")).id];
		await first.shutdown();
		const resumed = await started(t, { sessionManager });
		ids.push((await open(resumed, "echo same")).id);
		assert.equal(new Set(ids).size, 3);
	});

	it("travel with a copied conversation without touching the original", async (t) => {
		const sessionManager = persisted("original");
		const harness = await started(t, { sessionManager });
		const { url } = await open(harness, "echo copied-text");
		await harness.shutdown();
		const original = artifactsOf(sessionManager);
		const copyManager = persisted("copy");
		const copy = artifactsOf(copyManager);
		cpSync(original, copy, { recursive: true });
		const before = readdirSync(join(original, "terminal.d")).sort();
		const forked = await started(t, { sessionManager: copyManager });
		const added = await open(forked, "echo fork-only");
		await forked.shutdown();
		assert.match((await readIn(copy, url)).content, /copied-text/);
		assert.deepEqual(readdirSync(join(original, "terminal.d")).sort(), before);
		await assert.rejects(readIn(original, added.url), /unknown_terminal/);
	});

	it("follow a conversation that moves while a terminal is open", async (t) => {
		const sessionManager = persisted("moving");
		const from = artifactsOf(sessionManager);
		const to = join(root, "moved-artifacts");
		let current = from;
		t.mock.method(sessionManager, "getArtifactsDir", () => current);
		const harness = await started(t, { sessionManager });
		const { url } = await open(harness, "printf 'moved-text'; sleep 600");
		renameSync(from, to);
		current = to;
		await harness.shutdown();
		const reading = await readIn(to, url);
		assert.equal(reading.content, "moved-text");
		assert.ok(noteWith(reading.notes, "closed with the conversation"));
		assert.equal(existsSync(from), false);
	});

	it("stay in memory without a session file", async (t) => {
		const harness = await started(t, {});
		const { url, logPath } = await open(harness, "echo memory-text");
		assert.equal(logPath, undefined);
		assert.match((await readIn(null, url)).content, /memory-text/);
		assert.deepEqual(
			readdirSync(tmpdir()).filter((name) => name.startsWith(`omp-actual-terminal-${process.pid}`)),
			[],
		);
	});

	it("fall back to the log when omp ended before saving the ending", async (t) => {
		const sessionManager = persisted("cut-off");
		const harness = await started(t, { sessionManager });
		const { url, logPath } = await open(harness, "echo logged-text; sleep 600");
		const cut = join(root, "cut-copy");
		assert.ok(logPath !== undefined && (await waitFor(() => readFileSync(logPath, "utf8").includes("logged-text"))));
		cpSync(artifactsOf(sessionManager), cut, { recursive: true });
		await harness.shutdown();
		const reading = await readIn(cut, url);
		assert.match(reading.content, /logged-text/);
		assert.ok(noteWith(reading.notes, "omp ended without recording how"), JSON.stringify(reading.notes));
	});

	it("tell an unknown id from a known one", async () => {
		await assert.rejects(readIn(join(root, "nowhere"), "term://0123456789abcdef"), /unknown_terminal: This conversation has no terminal/);
		await assert.rejects(readIn(join(root, "nowhere"), "term://sleep-1"), /unknown_terminal/);
	});
});

describe("a terminal held by another thread", { skip: IS_WINDOWS }, () => {
	it("is read live from the thread that holds it", async () => {
		const dir = mkdtempSync(join(tmpdir(), "terminal-thread-"));
		const worker = new Worker(new URL("./terminal-holder.worker.ts", import.meta.url).href);
		try {
			const ready = Promise.withResolvers<string>();
			worker.onmessage = (event: MessageEvent<string>) => ready.resolve(event.data);
			worker.onerror = (event) => ready.reject(new Error(event.message));
			worker.postMessage(dir);
			const url = await ready.promise;
			InternalUrlRouter.resetForTests();
			await initializeTerminalUrls();
			const reading = await readIn(dir, url);
			assert.equal(reading.content, "held elsewhere");
			assert.ok(noteWith(reading.notes, "[open]"));
			assert.match((await readIn(dir, "term://")).content, /\(1 open, 0 closed\)/);
		} finally {
			worker.terminate();
			InternalUrlRouter.resetForTests();
			rmSync(dir, { recursive: true, force: true });
		}
	});
});
