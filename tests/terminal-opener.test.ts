import { setDefaultTimeout } from "bun:test";
import { strict as assert } from "node:assert";
import { describe, it, type TestContext } from "node:test";
import { IS_WINDOWS } from "../src/shell.ts";
import { type LaunchedTerminal, type TerminalLaunch, type TerminalOpener, terminalOpener } from "../src/terminal-opener.ts";
import { initializeTerminalUrls } from "../src/terminal-url.ts";
import { createHarness, type Harness, type HarnessOptions, subagent, textOf, waitFor } from "./harness.ts";

setDefaultTimeout(60_000);

const ECHO = `echo ready; while IFS= read -r line; do echo "got:$line"; done`;

async function harness(t: TestContext, options: HarnessOptions = {}): Promise<Harness> {
	const h = await createHarness(options);
	t.after(() => h.shutdown());
	await h.start();
	return h;
}

function openerOf(h: Harness): TerminalOpener {
	const opener = terminalOpener(h.context);
	assert.ok(opener !== undefined, "the plugin provides an opener for its agent");
	return opener;
}

function launch(script: string, overrides: Partial<TerminalLaunch> = {}): TerminalLaunch {
	return {
		command: ["/bin/sh", "-c", script],
		displayCommand: "remote shell",
		title: "Remote",
		shell: "sh",
		cwd: process.cwd(),
		env: process.env,
		...overrides,
	};
}

function observe(terminal: LaunchedTerminal, input?: string, yieldTimeMs = 500) {
	return terminal.observe({ input, yieldTimeMs, signal: undefined, onUpdate: undefined });
}

describe("a terminal another plugin opens", { skip: IS_WINDOWS }, () => {
	it("is operated by the terminal tools like one bash opened", async (t) => {
		const h = await harness(t);
		const terminal = await openerOf(h).open(launch(ECHO, { cols: 100, rows: 20 }), undefined);
		const opened = await observe(terminal, "first\n");
		const { id } = terminal;
		assert.equal(opened.details?.job_id, id);
		assert.equal(opened.details?.running, true);
		let seen = textOf(opened);
		const answered = await waitFor(async () => {
			if (!seen.includes("got:first")) seen += textOf(await observe(terminal));
			return seen.includes("got:first");
		});
		assert.ok(answered, seen);
		assert.deepEqual([opened.details?.terminal?.cols, opened.details?.terminal?.rows], [100, 20]);
		assert.deepEqual(
			h.jobs.getRunningJobs().map(({ label }) => label),
			["Remote"],
		);

		const listed = await h.call("list_sessions", {});
		assert.deepEqual(
			listed.details.sessions.map(({ job_id, title, command }) => [job_id, title, command]),
			[[id, "Remote", "remote shell"]],
		);
		const monitor = await h.call("monitor", { job_id: id, condition: "^got:second$", max_returns: 1 });
		assert.equal(monitor.details.status, "started");
		const typed = await h.call("terminal_steps", { job_id: id, steps: "line second" });
		assert.match(typed.details.output, /got:second/);
		assert.ok(await waitFor(() => h.notices().some(({ job_id, body }) => job_id === id && body.kind === "monitor_match")));
		assert.equal((await h.call("set_on_exit", { job_id: id, on_exit: "wake" })).details.status, "armed");
		assert.equal((await h.call("kill_session", { job_id: id })).details.killed, true);
		await initializeTerminalUrls();
		assert.match(await h.readUrl(`term://${id}`), /got:second/);
	});

	it("returns an exit it sees directly, without a running job", async (t) => {
		const h = await harness(t);
		const failed = await observe(await openerOf(h).open(launch("echo gone; exit 3"), undefined), undefined, 30_000);
		assert.equal(failed.isError, true);
		assert.equal(failed.details?.exit_code, 3);
		assert.match(textOf(failed), /gone/);
		assert.deepEqual(h.jobs.getRunningJobs(), []);
	});

	it("follows the backend setting, and says why no Tern panel opened", async (t) => {
		const socket = process.env.TERN_PANE_SOCKET;
		delete process.env.TERN_PANE_SOCKET;
		t.after(() => {
			if (socket !== undefined) process.env.TERN_PANE_SOCKET = socket;
		});
		const h = await harness(t, { pluginSettings: async () => ({ backend: "tern" }) });
		const opened = await observe(await openerOf(h).open(launch(ECHO), undefined));
		assert.equal(opened.details?.backend, "ghostty (no Tern panel: omp is not running in a Tern pane)");
	});

	it("is refused when the command does not start", async (t) => {
		const h = await harness(t);
		await assert.rejects(
			openerOf(h).open(launch("", { command: ["/nonexistent/client"] }), undefined),
			/omp-actual-terminal: .*nonexistent/,
		);
		assert.equal((await h.call("list_sessions", {})).details.sessions.length, 0);
	});
});

describe("an opener", { skip: IS_WINDOWS }, () => {
	it("taken before the conversation was switched opens nothing afterwards", async (t) => {
		const h = await harness(t);
		const before = openerOf(h);
		await h.emit({ type: "session_switch", reason: "new", previousSessionFile: undefined });
		await assert.rejects(before.open(launch("sleep 100"), undefined), /conversation has ended; no terminal opened/);
		assert.deepEqual(h.jobs.getRunningJobs(), []);
		assert.ok((await openerOf(h).open(launch("sleep 100"), undefined)).id);
	});

	it("opens nothing for a cancelled call, and a later cancel leaves the terminal running", async (t) => {
		const h = await harness(t);
		const call = new AbortController();
		const terminal = await openerOf(h).open(launch(ECHO), call.signal);
		await observe(terminal);
		call.abort();
		await assert.rejects(openerOf(h).open(launch("sleep 100"), call.signal), /the call was cancelled; no terminal opened/);
		assert.deepEqual(
			(await h.call("list_sessions", {})).details.sessions.map(({ job_id }) => job_id),
			[terminal.id],
		);
		assert.match((await h.call("terminal_steps", { job_id: terminal.id, steps: "line still" })).details.output, /got:still/);
	});

	it("is not provided to a subagent", async (t) => {
		openerOf(await harness(t));
		const child = await harness(t, { agent: subagent("Kid") });
		assert.equal(terminalOpener(child.context), undefined);
	});

	it("is withdrawn when the plugin shuts down", async () => {
		const h = await createHarness();
		assert.equal(terminalOpener(h.context), undefined);
		await h.start();
		openerOf(h);
		await h.shutdown();
		assert.equal(terminalOpener(h.context), undefined);
	});
});
