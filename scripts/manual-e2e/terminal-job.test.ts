import { strict as assert } from "node:assert";
import { afterEach, describe, it } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { type AsyncJob, AsyncJobManager } from "@oh-my-pi/pi-coding-agent/async/job-manager";
import { IS_WINDOWS, resolveWindowsShell } from "../../src/shell.ts";
import { createHarness, type Harness, MAIN_AGENT, OmpAgents, waitFor } from "../../tests/harness.ts";

const SHELL = IS_WINDOWS ? resolveWindowsShell("bash") : "/bin/sh";
const live = new Set<Harness>();

async function started(omp = new OmpAgents()) {
	const h = await createHarness({ omp });
	live.add(h);
	await h.start();
	return { h, jobs: omp.jobs };
}

afterEach(async () => {
	for (const h of live) await h.shutdown();
	live.clear();
});

async function start(h: Harness, command: string, title = "job test"): Promise<{ id: string; row: AsyncJob }> {
	const { details } = await h.call("bash", { pty: true, title, command, shell: SHELL, yield_time_ms: 250 });
	const id = details.terminal_id;
	assert.ok(id, JSON.stringify(details));
	const row = h.omp.jobs.getAllJobs({ ownerId: MAIN_AGENT.id }).find((job) => job.process?.command === command);
	assert.ok(row, `no row for ${command}`);
	return { id, row };
}

async function expectStatus(jobs: AsyncJobManager, id: string, status: AsyncJob["status"]) {
	await waitFor(() => jobs.getJob(id)?.status === status);
	assert.equal(jobs.getJob(id)?.status, status);
}

async function expectProgress(jobs: AsyncJobManager, id: string, expected: string) {
	await waitFor(() => jobs.getJob(id)?.progressText === expected);
	assert.equal(jobs.getJob(id)?.progressText, expected);
}

describe("terminals as omp jobs", () => {
	it("registers each terminal as an acknowledged extension row of Main, labelled by its title or else its command", async () => {
		const { h, jobs } = await started();
		const titled = await start(h, "sleep 30", "job test");
		const untitled = await start(h, "sleep 31", "   ");
		assert.equal(jobs.getAllJobs({ ownerId: MAIN_AGENT.id }).length, 2);
		for (const { row } of [titled, untitled]) {
			assert.equal(row.type, "extension");
			assert.equal(row.ownerId, MAIN_AGENT.id);
			assert.equal(row.status, "running");
			assert.equal(jobs.isDeliverySuppressed(row.id), true);
		}
		assert.equal(titled.row.label, "job test");
		assert.equal(untitled.row.label, "sleep 31");
	});

	it("shows cancelled after kill_session, with a normal return rather than a failure", async () => {
		const { h, jobs } = await started();
		const { id, row } = await start(h, "sleep 30");
		await h.call("kill_session", { terminal_id: id });
		await expectStatus(jobs, row.id, "cancelled");
		await jobs.getJob(row.id)?.promise;
		assert.equal(jobs.getJob(row.id)?.errorText, undefined);
		assert.equal(jobs.getJob(row.id)?.resultText, "returned normally");
	});

	it("ends the terminal when a person cancels its row", async () => {
		const { h, jobs } = await started();
		const { row } = await start(h, "sleep 30");
		assert.ok(jobs.cancel(row.id, { ownerId: MAIN_AGENT.id }));
		assert.ok(await waitFor(async () => (await h.call("list_sessions", {})).details.sessions.length === 0), "the terminal ended");
		assert.equal(jobs.getJob(row.id)?.status, "cancelled");
		await jobs.getJob(row.id)?.promise;
		assert.equal(jobs.getJob(row.id)?.errorText, undefined, "a cancelled terminal is not reported as failing");
	});

	it("shows the terminal's current screen as the row's progress while it runs", async () => {
		const { h, jobs } = await started();
		const { id, row } = await start(h, "printf 'first screen line\\n'; read line; printf 'got %s\\n' \"$line\"; sleep 30");
		await expectProgress(jobs, row.id, "first screen line");
		await h.call("write_stdin", { terminal_id: id, chars: "typed\n" });
		await expectProgress(jobs, row.id, "first screen line\ntyped\ngot typed");
	});

	it("settles with the last screen followed by how the terminal returned, in the tray's progress too", async () => {
		const { h, jobs } = await started();
		const ok = await start(h, "sleep 0.4; printf 'done here\\n'; exit 0");
		const bad = await start(h, "printf 'started\\n'; sleep 0.8; printf 'broke here\\n'; exit 3");
		await expectStatus(jobs, ok.row.id, "completed");
		await expectStatus(jobs, bad.row.id, "failed");
		assert.equal(jobs.getJob(ok.row.id)?.resultText, "done here\n\nreturned normally");
		assert.equal(jobs.getJob(ok.row.id)?.progressText, "done here\n\nreturned normally");
		assert.match(jobs.getJob(bad.row.id)?.errorText ?? "", /^started\nbroke here\n\nreturned abnormally \(/);
		assert.equal(jobs.getJob(bad.row.id)?.progressText, jobs.getJob(bad.row.id)?.errorText);
	});

	it("shows the protocol status, progress and cwd ahead of the screen, and a prompt start drops the transient ones", async () => {
		const { h, jobs } = await started();
		const { id, row } = await start(
			h,
			"stty -echo; printf 'screen line\\n'; read a; printf '\\033]7501;state=working:id=build:app=make\\007\\033]9;4;1;42\\007\\033]7;file:///tmp/work\\007'; read b; printf '\\033]133;A\\007'; sleep 30",
		);
		await expectProgress(jobs, row.id, "screen line");
		await h.call("write_stdin", { terminal_id: id, chars: "a\n" });
		await expectProgress(jobs, row.id, "status: make working [id=build]\nprogress: 42%\ncwd: /tmp/work\n\nscreen line");
		await h.call("write_stdin", { terminal_id: id, chars: "b\n" });
		await expectProgress(jobs, row.id, "cwd: /tmp/work\n\nscreen line");
	});

	it("refreshes the progress when only the protocol state changes", async () => {
		const { h, jobs } = await started();
		const { id, row } = await start(
			h,
			"stty -echo; printf 'screen line\\n'; read a; printf '\\033]7501;state=working:id=build:app=make\\007'; read b; printf '\\033]9;4;1;42\\007'; sleep 30",
		);
		await expectProgress(jobs, row.id, "screen line");
		await h.call("write_stdin", { terminal_id: id, chars: "a\n" });
		await expectProgress(jobs, row.id, "status: make working [id=build]\n\nscreen line");
		await h.call("write_stdin", { terminal_id: id, chars: "b\n" });
		await expectProgress(jobs, row.id, "status: make working [id=build]\nprogress: 42%\n\nscreen line");
	});

	it("settles with the program's final status ahead of the screen and how it returned", async () => {
		const { h, jobs } = await started();
		const { row } = await start(h, "sleep 0.4; printf 'finished\\n'; printf '\\033]7501;state=done:app=claude\\007'; exit 0");
		await expectStatus(jobs, row.id, "completed");
		assert.equal(jobs.getJob(row.id)?.resultText, "status: claude done\n\nfinished\n\nreturned normally");
		assert.equal(jobs.getJob(row.id)?.progressText, jobs.getJob(row.id)?.resultText);
	});

	it("gives the write card the same failed or done as the terminal's row for one return", async () => {
		const { h, jobs } = await started();
		for (const [code, status] of [
			[4, "failed"],
			[0, "completed"],
		] as const) {
			const { id, row } = await start(h, `read line; exit ${code}`);
			const typed = await h.call("write_stdin", { terminal_id: id, chars: "x\n", yield_time_ms: 5000 });
			assert.equal(typed.details.exit_code, code);
			await expectStatus(jobs, row.id, status);
			assert.equal(typed.isError === true, status === "failed");
		}
	});

	it("leaves no job row and no eviction record for a call that returned the terminal's exit inline", async () => {
		const omp = new OmpAgents();
		const jobs = new AsyncJobManager({ maxRunningJobs: 100, retentionMs: 100 });
		Object.defineProperty(omp, "jobs", { value: jobs });
		const registered: string[] = [];
		const register = jobs.register.bind(jobs);
		jobs.register = (...args) => {
			const id = register(...args);
			registered.push(id);
			return id;
		};
		const h = await createHarness({ omp });
		live.add(h);
		await h.start();
		const quick = await h.call("bash", { pty: true, title: "quick", command: "printf hello-from-pty", shell: SHELL, yield_time_ms: 5000 });
		const slowPromise = h.call("bash", {
			pty: true,
			title: "slow",
			command: "sleep 0.6; printf late; exit 3",
			shell: SHELL,
			yield_time_ms: 5000,
		});
		await waitFor(() => registered.length >= 2, 2000);
		const slowId = registered[1];
		assert.ok(slowId);
		assert.equal(jobs.getJob(slowId)?.foreground, true);
		assert.deepEqual(jobs.getRunningJobs({ ownerId: MAIN_AGENT.id }), []);
		assert.deepEqual(jobs.getAllJobs(), []);
		const slow = await slowPromise;
		assert.equal(quick.details.running, false);
		assert.ok(quick.details.terminal_id);
		assert.equal(quick.details.exit_code, 0);
		assert.equal(quick.isError === true, false);
		assert.equal(slow.details.running, false);
		assert.ok(slow.details.terminal_id);
		assert.equal(slow.details.exit_code, 3);
		assert.equal(slow.isError, true);
		assert.equal(jobs.getJob(slowId), undefined);
		assert.deepEqual(jobs.getAllJobs(), []);
		await delay(600);
		assert.deepEqual(jobs.getAllJobs(), []);
		assert.deepEqual(jobs.getEvictedJobs({ ownerId: MAIN_AGENT.id }), []);
	});

	it("lists a terminal whose call returned its terminal_id, detached or after the yield, while it runs and after it returns", async () => {
		const { h, jobs } = await started();
		const first = await start(h, "sleep 0.8; exit 0");
		const { details } = await h.call("bash", { pty: true, title: "detached", command: "sleep 30", shell: SHELL, async: true });
		assert.equal(details.running, true);
		assert.ok(details.terminal_id);
		const rows = jobs.getRunningJobs({ ownerId: MAIN_AGENT.id });
		assert.equal(rows.length, 2);
		assert.ok(rows.some((row) => row.id === first.row.id));
		const detachedRow = rows.find((row) => row.label === "detached");
		assert.ok(detachedRow);
		assert.equal(jobs.isDeliverySuppressed(first.row.id), true);
		assert.equal(jobs.isDeliverySuppressed(detachedRow.id), true);
		await expectStatus(jobs, first.row.id, "completed");
		assert.ok(jobs.getRecentJobs(10, { ownerId: MAIN_AGENT.id }).some((job) => job.id === first.row.id));
	});

	it("returns omp's limit error verbatim and starts nothing at capacity", async () => {
		const { h } = await started(new OmpAgents(1));
		await start(h, "sleep 30");
		const { details } = await h.call("bash", { pty: true, title: "over", command: "echo never-started", shell: SHELL, yield_time_ms: 250 });
		assert.equal(details.terminal_id, undefined);
		assert.match(details.failure_message ?? "", /^Background job limit reached \(1\)\./);
		assert.equal((await h.call("list_sessions", {})).details.sessions.length, 1);
	});
});
