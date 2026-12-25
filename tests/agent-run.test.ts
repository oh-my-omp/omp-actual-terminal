import { strict as assert } from "node:assert";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it, type TestContext } from "node:test";
import type { ExtensionEvent } from "@oh-my-pi/pi-coding-agent";
import { InternalUrlRouter } from "@oh-my-pi/pi-coding-agent/internal-urls";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";

import { IS_WINDOWS } from "../src/shell.ts";
import { initializeTerminalUrls } from "../src/terminal-url.ts";
import { createHarness, type Harness, type HarnessOptions, MAIN_AGENT, OmpAgents, subagent, textOf, waitFor } from "./harness.ts";

interface Opened {
	readonly id: string;
	readonly pid: number;
}

async function started(t: TestContext, options: HarnessOptions = {}): Promise<Harness> {
	const harness = await createHarness({ endToolCalls: true, ...options });
	t.after(() => harness.shutdown());
	await harness.start();
	return harness;
}

async function kid(t: TestContext, id = "Kid", omp = new OmpAgents()): Promise<Harness> {
	omp.launch(id);
	return started(t, { omp, agent: subagent(id) });
}

async function open(harness: Harness, command = "sleep 600"): Promise<Opened> {
	const { details } = await harness.call("bash", { command, pty: true, yield_time_ms: 300 });
	assert.equal(details.running, true, details.output);
	const id = details.job_id;
	const session = (await harness.call("list_sessions", {})).details.sessions.find((entry) => entry.job_id === id);
	assert.ok(id !== undefined && session?.pid !== undefined);
	return { id, pid: session.pid };
}

function alive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
}

const gone = (pid: number): Promise<boolean> => waitFor(() => !alive(pid), 5000);

describe("a subagent's terminals", { skip: IS_WINDOWS }, () => {
	before(async () => {
		InternalUrlRouter.resetForTests();
		await initializeTerminalUrls();
	});
	after(() => InternalUrlRouter.resetForTests());

	it("end when the host accepts the agent's result, and leave the main agent's terminals alone", async (t) => {
		const omp = new OmpAgents();
		const main = await started(t, { omp });
		const child = await kid(t, "Kid", omp);
		const own = await open(main);
		const { id, pid } = await open(child);
		assert.equal(omp.jobs.getRunningJobs({ ownerId: MAIN_AGENT.id }).length, 2);
		assert.deepEqual(omp.jobs.getAllJobs({ ownerId: "Kid" }), []);
		omp.accept("Kid");
		assert.ok(await gone(pid));
		let record = "";
		const closed = await waitFor(async () => {
			record = await main.readUrl(`term://${id}`);
			return /closed at the end of its agent's run/.test(record);
		});
		assert.ok(closed, record);
		assert.equal(omp.jobs.getRunningJobs({ ownerId: MAIN_AGENT.id }).length, 1);
		assert.ok(alive(own.pid));
		omp.idle("Kid");
		await assert.rejects(child.call("bash", { command: "true", pty: true }), /run has ended/);
	});

	it("open in a turn that starts after a hand-over while the agent's run stays open, and end with the next hand-over", async (t) => {
		const child = await kid(t);
		const { omp } = child;
		await omp.finishFirstRun("Kid");
		omp.resume("Kid");
		const first = await open(child);
		omp.accept("Kid");
		assert.equal(omp.ref("Kid").status, "running");
		assert.ok(await gone(first.pid));

		const second = await open(child);
		omp.registry.setHistory("Kid", {});
		assert.equal(child.activated.store().size, 1, "only a new hand-over ends the terminal");
		assert.ok(alive(second.pid));
		omp.accept("Kid");
		assert.ok(await gone(second.pid));
	});

	it("survive a pause before the host's reminder", async (t) => {
		const child = await kid(t);
		const { id, pid } = await open(child, "cat");
		child.omp.idle("Kid");
		child.omp.resume("Kid");
		const { details } = await child.call("terminal_steps", { job_id: id, steps: "line still here" });
		assert.match(details.output, /still here/);
		assert.ok(alive(pid));
	});

	it("end with a run that hands over no result", async (t) => {
		const child = await kid(t);
		const { pid } = await open(child);
		await child.omp.finishFirstRun("Kid");
		assert.equal(alive(pid), false, "the reap of the agent's jobs waits for the terminal");
	});

	it("end when the agent is killed", async (t) => {
		const child = await kid(t);
		const { pid } = await open(child);
		child.omp.kill("Kid");
		assert.ok(await gone(pid));
	});

	it("end when the agent is removed from the registry", async (t) => {
		const child = await kid(t);
		const { pid } = await open(child);
		child.omp.registry.unregister("Kid");
		assert.ok(await gone(pid));
	});

	it("end with the agent's own session", async (t) => {
		const child = await kid(t);
		const { id, pid } = await open(child);
		await child.shutdown();
		assert.equal(alive(pid), false);
		assert.match(await child.readUrl(`term://${id}`), /closed at the end of its agent's run/);
	});

	it("open in the new plugin instance of a revived agent and end with its runs, when it only answers and when it yields", async (t) => {
		const first = await kid(t);
		const { omp } = first;
		const instance = Promise.withResolvers<Harness>();
		await omp.finishFirstRun("Kid", {
			shutdown: () => first.shutdown(),
			revive: async () => instance.resolve(await started(t, { omp, agent: subagent("Kid") })),
		});
		await omp.lifecycle.park("Kid");
		assert.equal(omp.ref("Kid").status, "parked");
		await omp.lifecycle.ensureLive("Kid");
		const revived = await instance.promise;

		omp.resume("Kid");
		const answering = await open(revived);
		omp.idle("Kid");
		assert.ok(await gone(answering.pid), "the instance's first run is a later run of its agent");

		omp.resume("Kid");
		const yielding = await open(revived);
		omp.accept("Kid");
		assert.ok(await gone(yielding.pid));
	});

	it("open again in a later run and end with it, when it yields and when it only answers", async (t) => {
		const child = await kid(t);
		const { omp } = child;
		const first = await open(child);
		omp.accept("Kid");
		await omp.finishFirstRun("Kid");
		assert.ok(await gone(first.pid));

		omp.resume("Kid");
		const second = await open(child);
		omp.accept("Kid");
		assert.ok(await gone(second.pid));
		omp.idle("Kid");

		omp.resume("Kid");
		const wake = omp.wakeRow("Kid");
		const third = await open(child);
		omp.idle("Kid");
		assert.equal(child.activated.store().size, 1, "the wake's own job still runs");
		wake.settle();
		assert.ok(await gone(third.pid));
	});

	it("stay open while a woken agent's job reports progress after the agent went idle", async (t) => {
		const child = await kid(t);
		const { omp } = child;
		await omp.finishFirstRun("Kid");
		omp.resume("Kid");
		const wake = omp.wakeRow("Kid");
		const { pid } = await open(child);
		omp.idle("Kid");
		const { jobs } = omp;
		const listRunning = jobs.getRunningJobs.bind(jobs);
		let listed = 0;
		t.mock.method(jobs, "getRunningJobs", (...args: Parameters<typeof listRunning>) => {
			if (++listed > 50) throw new Error("the progress of one job never stops being checked");
			return listRunning(...args);
		});
		await wake.progress("finalizing");
		await wake.progress("reporting");
		assert.ok(listed <= 2, `two reports were checked ${listed} times`);
		assert.equal(child.activated.store().size, 1);
		assert.ok(alive(pid));
		wake.settle();
		assert.ok(await gone(pid));
	});

	it("end when the woken agent's job settles after its row was read and before it is watched", async (t) => {
		const child = await kid(t);
		const { omp } = child;
		await omp.finishFirstRun("Kid");
		omp.resume("Kid");
		const wake = omp.wakeRow("Kid");
		const { pid } = await open(child);
		const { jobs } = omp;
		const listRunning = jobs.getRunningJobs.bind(jobs);
		const subscribe = jobs.onJobsChanged.bind(jobs);
		const rowRuns = (): boolean => listRunning().some((job) => job.agentId === "Kid" && job.type === "task");
		const steps: string[] = [];
		const whileRunning = listRunning();
		assert.ok(rowRuns());
		wake.settle();
		assert.ok(await waitFor(() => !rowRuns(), 5000));
		t.mock.method(jobs, "getRunningJobs", (...args: Parameters<typeof listRunning>) => {
			steps.push("read");
			return steps.length === 1 ? whileRunning : listRunning(...args);
		});
		t.mock.method(jobs, "onJobsChanged", (...args: Parameters<typeof subscribe>) => {
			steps.push("watch");
			return subscribe(...args);
		});
		omp.idle("Kid");
		assert.deepEqual(steps.slice(0, 2), ["read", "watch"]);
		assert.ok(await gone(pid));
	});

	it("do not outlive a call that was still preparing one when the run ended", async (t) => {
		const omp = new OmpAgents();
		omp.launch("Kid");
		const seeding = Promise.withResolvers<void>();
		const seeded = Promise.withResolvers<{ env: Record<string, string>; script: string }>();
		const child = await started(t, {
			omp,
			agent: subagent("Kid"),
			host: {
				seed: () => {
					seeding.resolve();
					return seeded.promise;
				},
			},
		});
		const call = child.call("bash", { command: "sleep 600", pty: true });
		const refused = assert.rejects(call, /run has ended/);
		await seeding.promise;
		omp.accept("Kid");
		omp.resume("Kid");
		seeded.resolve({ env: { PATH: process.env.PATH ?? "" }, script: "" });
		await refused;
		assert.equal(child.activated.store().size, 0);
	});

	it("are operated only by their own agent and read by every agent", async (t) => {
		const omp = new OmpAgents();
		const main = await started(t, { omp });
		const child = await kid(t, "Kid", omp);
		const { id, pid } = await open(child, "echo kid-text; cat");
		const owned = /not_terminal_owner: .*agent Kid/;
		await assert.rejects(main.call("terminal_steps", { job_id: id, steps: "text x" }), owned);
		await assert.rejects(main.call("kill_session", { job_id: id }), owned);
		await assert.rejects(main.call("set_on_exit", { job_id: id, on_exit: "wake" }), owned);
		assert.match(textOf(await main.call("monitor", { job_id: id })), owned);
		await assert.rejects(main.writeUrl(`term://${id}`, "x"), owned);
		assert.match(await main.readUrl(`term://${id}`), /kid-text/);
		assert.match(textOf(await child.writeUrl(`term://${id}`, "typed")), /typed/);
		await assert.rejects(main.call("terminal_steps", { job_id: "sleep-1", steps: "text x" }), /unknown_terminal/);
		await child.call("kill_session", { job_id: id });
		assert.ok(await gone(pid));
		const closed = new RegExp(`terminal_closed: .*term://${id}`);
		await assert.rejects(child.call("terminal_steps", { job_id: id, steps: "text x" }), closed);
		await assert.rejects(main.writeUrl(`term://${id}`, "x"), closed);
		await assert.rejects(main.writeUrl("term://0123456789abcdef", "x"), /unknown_terminal/);
	});
});

describe("the main agent's terminals", { skip: IS_WINDOWS }, () => {
	const ends: readonly ExtensionEvent[] = [
		{ type: "session_switch", reason: "new", previousSessionFile: undefined },
		{ type: "session_switch", reason: "fork", previousSessionFile: undefined },
		{ type: "session_branch", reason: "branch", previousSessionFile: undefined },
		{ type: "session_shutdown" },
	];
	for (const event of ends) {
		it(`end on ${event.type}${"reason" in event ? ` (${event.reason})` : ""}`, async (t) => {
			const main = await started(t);
			const { pid } = await open(main);
			await main.emit(event);
			assert.equal(alive(pid), false);
		});
	}

	it("survive a resume of the same session file and end on a resume of another", async (t) => {
		const dir = mkdtempSync(join(tmpdir(), "terminal-resume-"));
		t.after(() => rmSync(dir, { recursive: true, force: true }));
		const sessionManager = SessionManager.create(process.cwd(), dir);
		await sessionManager.ensureOnDisk();
		const previousSessionFile = sessionManager.getSessionFile();
		assert.ok(previousSessionFile !== undefined);
		const main = await started(t, { sessionManager });
		const { id, pid } = await open(main, "cat");
		const resume: ExtensionEvent = { type: "session_switch", reason: "resume", previousSessionFile };

		await main.emit(resume);
		const { details } = await main.call("terminal_steps", { job_id: id, steps: "line still here" });
		assert.match(details.output, /still here/);

		await sessionManager.newSession();
		assert.notEqual(sessionManager.getSessionFile(), previousSessionFile);
		await main.emit(resume);
		assert.equal(alive(pid), false);
		assert.deepEqual((await main.call("list_sessions", {})).details.sessions, []);
	});
});
