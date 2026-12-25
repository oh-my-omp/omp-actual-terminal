import { strict as assert } from "node:assert";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it, type TestContext } from "node:test";
import type { AsyncJob } from "@oh-my-pi/pi-coding-agent/async/job-manager";
import { InternalUrlRouter } from "@oh-my-pi/pi-coding-agent/internal-urls";
import { LocalProtocolHandler } from "@oh-my-pi/pi-coding-agent/internal-urls/local-protocol";

import { ExecSession } from "../src/session.ts";
import { sessionGroups } from "../src/session-processes.ts";
import { IS_WINDOWS } from "../src/shell.ts";
import { loadTerminalHost, type TerminalHost } from "../src/terminal-host.ts";
import { initializeTerminalUrls } from "../src/terminal-url.ts";
import { createHarness, type Harness, type HarnessOptions, MAIN_AGENT, memoryRecords, OmpAgents, textOf, waitFor } from "./harness.ts";

const realHost = await loadTerminalHost();

function realShellHost(extra: Partial<TerminalHost> = {}): Partial<TerminalHost> {
	return {
		shellProcess: realHost.shellProcess,
		mounts: realHost.mounts,
		urlPath: realHost.urlPath,
		urlDirectory: realHost.urlDirectory,
		terminalEnv: realHost.terminalEnv,
		...extra,
	};
}

async function started(t: TestContext, options: HarnessOptions = {}): Promise<Harness> {
	const harness = await createHarness({ endToolCalls: true, ...options });
	t.after(() => harness.shutdown());
	await harness.start();
	return harness;
}

const SHELL = "bash --norc -i";
const RUN_END_GRACE_MS = 1000;

async function openId(harness: Harness, params: { command: string; title?: string; yield_time_ms?: number }): Promise<string> {
	const { details } = await harness.call("bash", { pty: true, yield_time_ms: 300, ...params });
	assert.ok(details.running && details.job_id !== undefined, details.output);
	return details.job_id;
}

function alive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
}

function terminalRows(harness: Harness): AsyncJob[] {
	return harness.omp.jobs.getAllJobs({ ownerId: MAIN_AGENT.id });
}

async function screenOf(harness: Harness, id: string, until: RegExp): Promise<string> {
	const screen = (): string => harness.activated.store().get(id)?.liveSnapshot()?.text ?? "";
	assert.ok(await waitFor(() => until.test(screen())), screen());
	return screen();
}

describe("a terminal session", { skip: IS_WINDOWS }, () => {
	before(async () => {
		InternalUrlRouter.resetForTests();
		await initializeTerminalUrls();
	});
	after(() => InternalUrlRouter.resetForTests());
	it("has a random id of its own, and input reaches only the terminal it names", { timeout: 20_000 }, async (t) => {
		const h = await started(t);
		const ids = [await openId(h, { command: "cat" }), await openId(h, { command: "cat" }), await openId(h, { command: "cat" })];
		assert.equal(new Set(ids).size, 3);
		for (const [index, id] of ids.entries()) await h.call("terminal_steps", { job_id: id, steps: `line only-${index}` });
		for (const [index, id] of ids.entries()) {
			const text = await screenOf(h, id, new RegExp(`only-${index}`));
			assert.deepEqual([...new Set(text.match(/only-\d/g))], [`only-${index}`]);
		}
		for (const row of terminalRows(h)) {
			for (const address of [row.id, "cat"]) {
				await assert.rejects(h.call("terminal_steps", { job_id: address, steps: "line x" }), /unknown_terminal/);
				await assert.rejects(h.call("kill_session", { job_id: address }), /unknown_terminal/);
			}
		}
		assert.equal((await h.call("list_sessions", {})).details.sessions.length, 3);
	});

	it("takes its command as label without a title", { timeout: 10_000 }, async (t) => {
		const h = await started(t);
		const id = await openId(h, { command: "sleep 0.6; exit 4", title: "  " });
		const [listed] = (await h.call("list_sessions", {})).details.sessions;
		assert.equal(listed?.title, "sleep 0.6; exit 4");
		assert.equal(terminalRows(h)[0]?.label, "sleep 0.6; exit 4");
		assert.ok(await waitFor(() => h.notices().length > 0));
		assert.deepEqual(
			h.notices().map((notice) => [notice.job_id, notice.title, notice.body.kind]),
			[[id, "sleep 0.6; exit 4", "abnormal_return"]],
		);
	});

	it("closes at its main process's exit and takes its background processes along", { timeout: 20_000 }, async (t) => {
		const h = await started(t);
		const id = await openId(h, { command: SHELL, yield_time_ms: 800 });
		const [listed] = (await h.call("list_sessions", {})).details.sessions;
		const shell = listed?.pid;
		assert.ok(shell !== undefined);
		await h.call("terminal_steps", {
			job_id: id,
			steps: "line (trap '' HUP TERM; sh -c 'echo bg=$PPID.'; while :; do sleep 1; done) & echo ready.",
		});
		const screen = await screenOf(h, id, /bg=\d+\./);
		const pid = Number(/bg=(\d+)\./.exec(screen)?.[1]);
		assert.ok(await waitFor(() => alive(pid) && sessionGroups(shell).has(pid), 2000), "the job runs in a process group of its own");
		const { details } = await h.call("terminal_steps", { job_id: id, steps: "line exit 0\nexit" });
		assert.deepEqual([details.job_id, details.running, details.exit_code], [id, false, 0]);
		assert.ok(await waitFor(() => !alive(pid), 3000), "the job ignores SIGHUP and SIGTERM and ends with the terminal");
		assert.deepEqual((await h.call("list_sessions", {})).details.sessions, []);
		await assert.rejects(h.call("terminal_steps", { job_id: id, steps: "text x" }), /terminal_closed/);
		await Bun.sleep(350);
		const removedKinds = ["unread", "reclaim_due", "reclaimed"];
		assert.deepEqual(
			h.notices().filter((notice) => removedKinds.includes(notice.body.kind)),
			[],
		);
		assert.deepEqual(h.notices(), []);
		const sent = JSON.stringify(h.sent);
		for (const kind of removedKinds) assert.ok(!sent.includes(kind), `no ${kind} notice follows the exit`);
		assert.equal(h.sent.length, 0, "no notice at all follows the exit");
	});

	it("reports an input-wait notice while the terminal is open", { timeout: 30_000 }, async (t) => {
		const h = await started(t);
		const { details } = await h.call("bash", {
			command: "sleep 0.5; printf 'Password: '; read x",
			pty: true,
			yield_time_ms: 300,
		});
		const id = details.job_id;
		assert.ok(details.running && id !== undefined, details.output);
		assert.ok(await waitFor(() => h.notices().some((notice) => notice.body.kind === "input_wait"), 9000));
		const [notice] = h.notices();
		assert.equal(notice?.job_id, id);
		assert.equal(notice?.title, "sleep 0.5; printf 'Password: '; read x");
		assert.equal(notice?.body.kind, "input_wait");
		if (notice?.body.kind === "input_wait") {
			assert.equal(notice.body.prompt, "inline");
			assert.equal(notice.body.screen, "normal");
			assert.match(notice.body.lines.join("\n"), /Password:/);
		}
		assert.equal(h.activated.store().get(id)?.hasExited, false);
		assert.deepEqual(
			(await h.call("list_sessions", {})).details.sessions.map((session) => session.job_id),
			[id],
		);
		const answered = await h.call("terminal_steps", { job_id: id, steps: "line secret\nexit" });
		assert.equal(answered.details.running, false);
		assert.equal(answered.details.exit_code, 0);
	});

	it("ends the terminal and its background jobs at timeout, and reports an abnormal return", { timeout: 20_000 }, async (t) => {
		const h = await started(t);
		const { details } = await h.call("bash", {
			command: "set -m; (trap '' HUP TERM; sh -c 'echo bg=$PPID.'; while :; do sleep 1; done) & wait",
			title: "timeout job",
			pty: true,
			timeout: 1,
			yield_time_ms: 300,
		});
		const id = details.job_id;
		assert.ok(details.running && id !== undefined, details.output);
		const [listed] = (await h.call("list_sessions", {})).details.sessions;
		const main = listed?.pid;
		assert.ok(main !== undefined);
		const screen = await screenOf(h, id, /bg=\d+\./);
		const bg = Number(/bg=(\d+)\./.exec(screen)?.[1]);
		assert.ok(alive(main) && alive(bg));
		assert.ok(await waitFor(() => h.notices().length > 0, 7000));
		assert.deepEqual(
			h
				.notices()
				.map((notice) => [
					notice.job_id,
					notice.title,
					notice.body.kind,
					notice.body.kind === "abnormal_return" ? notice.body.reason : undefined,
				]),
			[[id, "timeout job", "abnormal_return", "timeout=1s"]],
		);
		assert.ok(await waitFor(() => !alive(main) && !alive(bg), 3000));
		assert.deepEqual((await h.call("list_sessions", {})).details.sessions, []);
		await assert.rejects(h.call("terminal_steps", { job_id: id, steps: "text x" }), /terminal_closed/);
	});

	it("ends interactive shells with the run before the SIGKILL grace is over, and keeps their screens", { timeout: 20_000 }, async (t) => {
		const h = await started(t);
		const ids = [await openId(h, { command: SHELL }), await openId(h, { command: SHELL })];
		for (const [index, id] of ids.entries()) {
			await h.call("terminal_steps", { job_id: id, steps: `line echo kept-$((40 + ${index}))` });
			await screenOf(h, id, new RegExp(`kept-4${index}`));
		}
		const start = performance.now();
		await h.shutdown();
		const elapsed = performance.now() - start;
		assert.ok(elapsed < RUN_END_GRACE_MS, `the run's end took ${Math.round(elapsed)} ms`);
		for (const [index, id] of ids.entries()) {
			const record = await h.readUrl(`term://${id}`);
			assert.match(record, new RegExp(`kept-4${index}`));
			assert.match(record, /closed with the conversation/);
		}
	});

	it("answers a terminal_steps call while the terminal is closing with the final result", { timeout: 20_000 }, async (t) => {
		const h = await started(t);
		const command = "set -m; (trap '' HUP TERM; sh -c 'echo job=$PPID.'; while :; do sleep 1; done) & echo main=$$.; sleep 0.5; exit 7";
		const { details } = await h.call("bash", { command, pty: true, yield_time_ms: 250 });
		const id = details.job_id;
		assert.ok(details.running && id !== undefined, details.output);
		const screen = await screenOf(h, id, /job=\d+\./);
		const job = Number(/job=(\d+)\./.exec(screen)?.[1]);
		const [listed] = (await h.call("list_sessions", {})).details.sessions;
		const main = listed?.pid;
		assert.ok(main !== undefined);
		assert.ok(await waitFor(() => !alive(main), 3000), "the main process has exited");
		assert.ok(alive(job), "the leftover holds the closing terminal");
		assert.ok(h.activated.store().get(id) !== undefined, "the terminal is still open while closing");
		const written = await h.call("terminal_steps", { job_id: id, steps: "exit" });
		assert.ok(await waitFor(() => !alive(job), 2000));
		assert.deepEqual([written.details.job_id, written.details.running, written.details.exit_code], [id, false, 7]);
		assert.equal(written.details.status, "exited");
		assert.doesNotMatch(written.details.failure_message ?? "", /PTY write failed/);
	});

	it("answers terminal_steps after the terminal closed with terminal_closed", { timeout: 15_000 }, async (t) => {
		const h = await started(t);
		const { details } = await h.call("bash", { command: "sleep 0.2; exit 3", pty: true, yield_time_ms: 10_000 });
		const id = details.job_id;
		assert.ok(id !== undefined && !details.running, details.output);
		assert.equal(details.exit_code, 3);
		assert.ok(await waitFor(() => h.activated.store().get(id) === undefined));
		assert.ok(
			await waitFor(async () => {
				try {
					return /closed: exited exit_code=3/.test(await h.readUrl(`term://${id}`));
				} catch {
					return false;
				}
			}, 3000),
		);
		await assert.rejects(h.call("terminal_steps", { job_id: id, steps: "text x" }), new RegExp(`terminal_closed: .*term://${id}`));
	});

	it("does not call the agent's own open terminal of another plugin closed", { timeout: 15_000 }, async (t) => {
		const h = await started(t);
		const other = ExecSession.spawn({
			command: ["sh", "-c", "cat"],
			shell: "sh",
			title: "container",
			cwd: tmpdir(),
			env: process.env,
			agentId: MAIN_AGENT.id,
			records: memoryRecords,
		});
		t.after(() => other.kill("SIGKILL"));
		assert.match(await h.readUrl(`term://${other.id}`), /agent Main \[open/);
		const calls = [
			["terminal_steps", { job_id: other.id, steps: "line x" }],
			["set_on_exit", { job_id: other.id, on_exit: "none" }],
			["monitor", { job_id: other.id }],
			["kill_session", { job_id: other.id }],
		] as const;
		for (const [tool, params] of calls) {
			await assert.rejects(h.call(tool, params), new RegExp(`Terminal ${other.id} is open, .*write to term://${other.id} instead`), tool);
		}
		assert.equal(other.hasExited, false);
	});

	it("still reports an exit wake and a monitor's end after it closed", { timeout: 15_000 }, async (t) => {
		const h = await started(t);
		const { details } = await h.call("bash", { command: "read x; echo bye", pty: true, on_exit: "wake", yield_time_ms: 300 });
		const id = details.job_id;
		assert.ok(id !== undefined);
		const watched = await openId(h, { command: "read x; echo watched" });
		const monitor = await h.call("monitor", { job_id: watched });
		assert.equal(monitor.details.status, "started");
		h.activated.store().get(id)?.write(new TextEncoder().encode("\r"));
		h.activated.store().get(watched)?.write(new TextEncoder().encode("\r"));
		assert.ok(await waitFor(() => h.notices().length === 2));
		assert.deepEqual(
			h
				.notices()
				.map((notice) => `${notice.job_id} ${notice.body.kind}`)
				.sort(),
			[`${id} exit_wake`, `${watched} monitor_end`].sort(),
		);
		assert.equal(h.activated.store().size, 0);
	});

	it("reports a monitor condition match while the terminal stays listed", { timeout: 20_000 }, async (t) => {
		const h = await started(t);
		const id = await openId(h, { command: SHELL, yield_time_ms: 800 });
		const monitor = await h.call("monitor", { job_id: id, condition: "READY_OK" });
		assert.equal(monitor.details.status, "started");
		await h.call("terminal_steps", { job_id: id, steps: "line printf 'READY_%s\\n' OK" });
		assert.ok(await waitFor(() => h.notices().some((notice) => notice.body.kind === "monitor_match"), 3000));
		const notice = h.notices().find((entry) => entry.body.kind === "monitor_match");
		assert.ok(notice !== undefined);
		assert.equal(notice.job_id, id);
		if (notice.body.kind === "monitor_match") {
			assert.equal(notice.body.monitor.watch.kind, "regex");
			assert.equal(notice.body.monitor.watch.condition, "READY_OK");
			assert.ok(notice.body.lines.some((line) => line.includes("READY_OK")));
		}
		assert.equal(h.activated.store().get(id)?.hasExited, false);
		assert.deepEqual(
			(await h.call("list_sessions", {})).details.sessions.map((session) => session.job_id),
			[id],
		);
	});

	it("ends when a person cancels its row on the jobs page", { timeout: 15_000 }, async (t) => {
		const h = await started(t);
		await openId(h, { command: "sleep 600" });
		const [row] = terminalRows(h);
		assert.ok(row !== undefined);
		assert.ok(h.omp.jobs.cancel(row.id, { ownerId: MAIN_AGENT.id }));
		assert.ok(await waitFor(() => h.activated.store().size === 0));
		assert.equal(h.omp.jobs.getJob(row.id)?.status, "cancelled");
		await Bun.sleep(400);
		assert.deepEqual(h.notices(), []);
		assert.equal(h.sent.length, 0);
	});

	it("ends a terminal on kill_session without an abnormal-return notice", { timeout: 15_000 }, async (t) => {
		const h = await started(t);
		const id = await openId(h, { command: "sleep 600" });
		const { details } = await h.call("kill_session", { job_id: id });
		assert.deepEqual([details.job_id, details.killed, details.status], [id, true, "killed"]);
		assert.equal(h.activated.store().size, 0);
		await Bun.sleep(400);
		assert.deepEqual(h.notices(), []);
		assert.equal(h.sent.length, 0);
	});

	it("reads internal URL paths in a terminal opened with a command through the real host", { timeout: 15_000 }, async (t) => {
		const root = mkdtempSync(join(tmpdir(), "terminal-session-local-"));
		t.after(() => rmSync(root, { recursive: true, force: true }));
		mkdirSync(join(root, "local"));
		writeFileSync(join(root, "local", "note.txt"), "LOCAL_NOTE\n");
		LocalProtocolHandler.setOverride({ getArtifactsDir: () => root, getSessionId: () => "local-session" });
		t.after(() => LocalProtocolHandler.resetOverrideForTests());
		const h = await started(t, { host: realShellHost() });
		const { details } = await h.call("bash", {
			command: "cat local://note.txt",
			pty: true,
			yield_time_ms: 5000,
		});
		assert.ok(details.job_id !== undefined, details.output);
		assert.deepEqual([details.running, details.exit_code], [false, 0], details.output);
		assert.match(details.output, /LOCAL_NOTE/);
	});

	it("is refused beyond the limit, and no open one is closed for it", { timeout: 30_000 }, async (t) => {
		const h = await started(t, { omp: new OmpAgents(200) });
		const opened = await Promise.all(Array.from({ length: 64 }, () => h.call("bash", { command: "read x", pty: true, async: true })));
		assert.ok(opened.every(({ details }) => details.running));
		const refused = await h.call("bash", { command: "read x", pty: true });
		assert.match(textOf(refused), /terminal limit reached: this agent has 64 open terminals/);
		assert.equal(refused.isError, true);
		assert.equal((await h.call("list_sessions", {})).details.sessions.length, 64);
	});
});
