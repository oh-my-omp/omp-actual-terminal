import { setDefaultTimeout } from "bun:test";
import { strict as assert } from "node:assert";
import { cpSync, existsSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it, type TestContext } from "node:test";
import { InternalUrlRouter } from "@oh-my-pi/pi-coding-agent/internal-urls";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { rasterizeSvg } from "@oh-my-pi/pi-natives";

import { ExecSession } from "../src/session.ts";
import { IS_WINDOWS } from "../src/shell.ts";
import { recordPlace } from "../src/terminal-record.ts";
import { initializeTerminalUrls } from "../src/terminal-url.ts";
import { createHarness, type Harness, subagent, waitFor } from "./harness.ts";
import type { ReadRequest } from "./terminal-reader.worker.ts";
import { type Reading, readIn } from "./terminal-reading.ts";

setDefaultTimeout(60_000);

if (!IS_WINDOWS) await rasterizeSvg(new TextEncoder().encode('<svg xmlns="http://www.w3.org/2000/svg" width="8" height="16"/>'), 8, 16);
const root = mkdtempSync(join(tmpdir(), "terminal-record-"));

function persisted(name: string): SessionManager {
	return SessionManager.create(process.cwd(), join(root, name));
}

function artifactsOf(sessionManager: SessionManager): string {
	const dir = sessionManager.getArtifactsDir();
	assert.ok(dir !== null);
	return dir;
}

async function started(t: TestContext, options: Parameters<typeof createHarness>[0]): Promise<Harness> {
	const harness = await createHarness(options);
	t.after(() => harness.shutdown());
	await harness.start();
	return harness;
}

interface Opened {
	readonly id: string;
	readonly url: string;
	readonly logPath: string | undefined;
}

async function opened(harness: Harness, command: string, running: boolean, yieldTimeMs: number): Promise<Opened> {
	const { details } = await harness.call("bash", { command, pty: true, title: "record", yield_time_ms: yieldTimeMs });
	assert.ok(details.job_id !== undefined && details.terminal_url !== undefined);
	assert.equal(details.running, running, details.output);
	return { id: details.job_id, url: details.terminal_url, logPath: details.log_path };
}

function openToEnd(harness: Harness, command: string): Promise<Opened> {
	return opened(harness, command, false, 30_000);
}

async function openShowing(harness: Harness, command: string, text: string): Promise<Opened> {
	const terminal = await opened(harness, command, true, 250);
	const screen = (): string => harness.activated.store().get(terminal.id)?.liveSnapshot()?.text ?? "";
	assert.ok(await waitFor(() => screen().includes(text)), screen());
	return terminal;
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
		const { url, logPath } = await openToEnd(harness, "for i in $(seq 1 200); do echo row-$i; done; exit 3");
		const dir = artifactsOf(sessionManager);
		assert.ok(logPath?.startsWith(dir), `log_path is in the artifacts directory: ${logPath}`);
		await harness.shutdown();

		const history = await readIn(dir, `${url}:raw`);
		assert.match(history.content, /^row-1\nrow-2\n/);
		assert.match(history.content, /row-200$/);
		assert.match(history.notes, /\[closed: exited exit_code=3\]/);
		assert.match(history.notes, /^command: for i in/m);
		assert.ok(history.notes.includes(`cwd: ${process.cwd()}`), history.notes);
		assert.match(history.notes, /^started: 2.*\nended: 2/m);
		assert.equal((await readIn(dir, `${url}:-2:raw`)).content, "row-199\nrow-200");
		const screen = await readIn(dir, `${url}/screen:raw`);
		assert.doesNotMatch(screen.content, /row-1\n/);
		assert.match(screen.content, /row-200$/);
		assert.match((await readIn(dir, `${url}/page/1:raw`)).content, /^row-1\n/);
		const image = await InternalUrlRouter.instance().locate(`${url}/screen.png`, {
			localProtocolOptions: { getArtifactsDir: () => dir, getSessionId: () => null },
		});
		assert.ok(typeof image === "string" && existsSync(image));
	});

	it("serve the history, screen, pages and image of an open terminal", async (t) => {
		const sessionManager = persisted("open");
		const harness = await started(t, { sessionManager });
		const { url } = await openShowing(harness, "for i in $(seq 1 200); do echo row-$i; done; printf 'prompt> '; sleep 600", "prompt>");
		const dir = artifactsOf(sessionManager);
		const history = await readIn(dir, `${url}:raw`);
		assert.match(history.content, /^row-1\n/);
		assert.match(history.content, /row-200\nprompt>/);
		assert.match(history.notes, /\[open\]\ncommand: for i in/);
		const screen = await readIn(dir, `${url}/screen:raw`);
		assert.doesNotMatch(screen.content, /row-1\n/);
		assert.match(screen.content, /row-200\nprompt>/);
		assert.match((await readIn(dir, `${url}/page/1:raw`)).content, /^row-1\n/);
		assert.match((await readIn(dir, `${url}/page/-1:raw`)).content, /prompt>/);
		const image = await InternalUrlRouter.instance().locate(`${url}/screen.png`, {
			localProtocolOptions: { getArtifactsDir: () => dir, getSessionId: () => null },
		});
		assert.ok(typeof image === "string" && existsSync(image));
	});

	it("save a full-screen program's screen from before the conversation's end reaches it", async (t) => {
		const sessionManager = persisted("full-screen");
		const harness = await started(t, { sessionManager });
		const { url } = await openShowing(
			harness,
			"trap 'printf \"\\033[?1049l\"; exit' TERM; printf '\\033[?1049hTUI-MARK'; while :; do sleep 0.2; done",
			"TUI-MARK",
		);
		await harness.shutdown();
		const reading = await readIn(artifactsOf(sessionManager), `${url}:raw`);
		assert.match(reading.content, /TUI-MARK/);
		assert.match(reading.notes, /closed with the conversation/);
	});

	it("save the screen a running terminal shows when its conversation ends", async (t) => {
		const sessionManager = persisted("running");
		const harness = await started(t, { sessionManager });
		const { url } = await openShowing(harness, "printf 'before-end'; sleep 600", "before-end");
		const dir = artifactsOf(sessionManager);
		assert.match((await readIn(dir, url)).notes, /\[open\]/);
		await harness.shutdown();
		const reading = await readIn(dir, `${url}:raw`);
		assert.equal(reading.content, "before-end");
		assert.match(reading.notes, /closed with the conversation/);
	});

	it("save the ending and final screen of a terminal that exits just before omp quits", async (t) => {
		const sessionManager = persisted("quit");
		const harness = await started(t, { sessionManager });
		const { id, url } = await openShowing(harness, "printf 'last words'; read x; exit 5", "last words");
		const session = harness.activated.store().get(id);
		assert.ok(session !== undefined);
		const exited = Promise.withResolvers<void>();
		session.onExit(() => exited.resolve());
		session.write(new TextEncoder().encode("\r"));
		await exited.promise;
		await harness.shutdown();
		const dir = artifactsOf(sessionManager);
		assert.equal(JSON.parse(readFileSync(join(dir, "terminal.d", `${id}.json`), "utf8")).state.kind, "closed");
		const reading = await readIn(dir, `${url}:raw`);
		assert.match(reading.content, /last words/);
		assert.match(reading.notes, /\[closed: exited exit_code=5\]/);
	});

	it("are read and listed by a subagent, which can neither write to nor end the main agent's terminal", async (t) => {
		const sessionManager = persisted("shared");
		const main = await started(t, { sessionManager });
		const child = await started(t, { sessionManager, agent: subagent("Kid") });
		const running = await openShowing(main, "echo main-text; exec cat", "main-text");
		const ended = await openToEnd(main, "echo ended-text");
		assert.match(await child.readUrl(running.url), /main-text/);
		assert.match(await child.readUrl(ended.url), /ended-text/);
		const list = await child.readUrl("term://");
		assert.match(list, /\(1 open, 1 closed\)/);
		assert.match(list, new RegExp(`${running.url} .*agent=Main \\[open\\]`));
		assert.match(list, new RegExp(`${ended.url} .*agent=Main \\[closed: `));

		const owned = /not_terminal_owner: .*agent Main/;
		await assert.rejects(child.writeUrl(running.url, "from-kid"), owned);
		await assert.rejects(child.writeUrl(`${running.url}/kill`, ""), owned);
		const { details } = await main.call("terminal_steps", { job_id: running.id, steps: "line from-main\nidle 1s" });
		assert.equal(details.running, true);
		assert.match(details.output, /from-main/);
		assert.doesNotMatch(await child.readUrl(running.url), /from-kid/);
	});

	it("give every opening its own id, also after closing and in a resumed conversation", async (t) => {
		const sessionManager = persisted("ids");
		const first = await started(t, { sessionManager });
		const ids = [(await openToEnd(first, "echo same")).id, (await openToEnd(first, "echo same")).id];
		await first.shutdown();
		const resumed = await started(t, { sessionManager });
		ids.push((await openToEnd(resumed, "echo same")).id);
		assert.equal(new Set(ids).size, 3);
	});

	it("travel with a copied conversation without touching the original", async (t) => {
		const sessionManager = persisted("original");
		const harness = await started(t, { sessionManager });
		const { url } = await openToEnd(harness, "echo copied-text");
		await harness.shutdown();
		const original = artifactsOf(sessionManager);
		const copyManager = persisted("copy");
		const copy = artifactsOf(copyManager);
		cpSync(original, copy, { recursive: true });
		const before = readdirSync(join(original, "terminal.d")).sort();
		const forked = await started(t, { sessionManager: copyManager });
		const added = await openToEnd(forked, "echo fork-only");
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
		const { url } = await openShowing(harness, "printf 'moved-text'; sleep 600", "moved-text");
		renameSync(from, to);
		current = to;
		await harness.shutdown();
		const reading = await readIn(to, `${url}:raw`);
		assert.equal(reading.content, "moved-text");
		assert.match(reading.notes, /closed with the conversation/);
		assert.equal(existsSync(from), false);
	});

	it("stay in memory without a session file", async (t) => {
		const harness = await started(t, {});
		const { url, logPath } = await openToEnd(harness, "echo memory-text");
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
		const { url, logPath } = await openShowing(harness, "echo logged-text; sleep 600", "logged-text");
		const cut = join(root, "cut-copy");
		assert.ok(logPath !== undefined && (await waitFor(() => readFileSync(logPath, "utf8").includes("logged-text"))));
		cpSync(artifactsOf(sessionManager), cut, { recursive: true });
		await harness.shutdown();
		const reading = await readIn(cut, url);
		assert.match(reading.content, /logged-text/);
		assert.match(reading.notes, /omp ended without recording how/);
	});

	it("tell an unknown id from a known one", async () => {
		await assert.rejects(readIn(join(root, "nowhere"), "term://0123456789abcdef"), /unknown_terminal: This conversation has no terminal/);
		await assert.rejects(readIn(join(root, "nowhere"), "term://sleep-1"), /unknown_terminal/);
	});
});

describe("a terminal the main thread holds", { skip: IS_WINDOWS }, () => {
	for (const [name, artifactsDir] of [
		["with a session file", mkdtempSync(join(tmpdir(), "terminal-thread-"))],
		["without a session file", null],
	] as const) {
		it(`is read from another thread, open and closed, ${name}`, async () => {
			const worker = new Worker(new URL("./terminal-reader.worker.ts", import.meta.url).href);
			const read = (url: string): Promise<Reading> => {
				const answered = Promise.withResolvers<Reading>();
				worker.onmessage = (event: MessageEvent<Reading>) => answered.resolve(event.data);
				worker.onerror = (event) => answered.reject(new Error(event.message));
				worker.postMessage({ artifactsDir, url } satisfies ReadRequest);
				return answered.promise;
			};
			const session = ExecSession.spawn({
				command: ["/bin/sh", "-c", "printf 'held here'; sleep 600"],
				shell: "/bin/sh",
				displayCommand: "holder",
				title: "holder",
				cwd: "/",
				env: process.env,
				agentId: "Main",
				records: () => recordPlace(artifactsDir, ""),
			});
			const url = session.terminalUrl;
			try {
				assert.ok(await waitFor(() => session.liveSnapshot()?.text.includes("held here") === true));
				const live = await read(`${url}:raw`);
				assert.equal(live.content, "held here");
				assert.match(live.notes, /of agent Main \[open\]/);
				assert.match((await read("term://")).content, new RegExp(`${url} .*agent=Main \\[open\\]`));
				session.kill();
				await session.release();
				const closed = await read(`${url}:raw`);
				assert.equal(closed.content, "held here");
				assert.match(closed.notes, /of agent Main \[closed: /);
			} finally {
				session.kill("SIGKILL");
				worker.terminate();
				if (artifactsDir !== null) rmSync(artifactsDir, { recursive: true, force: true });
			}
		});
	}
});
