import { strict as assert } from "node:assert";
import { afterEach, describe, it } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { AsyncJobManager } from "@oh-my-pi/pi-coding-agent/async/job-manager";
import { activate } from "../src/index.ts";
import { IS_WINDOWS, resolveWindowsShell } from "../src/shell.ts";
import { TerminalJob } from "../src/terminal-job.ts";
import { STUB_SESSION, stubJobManager, stubShellHost, stubTerminalHost } from "./stub-shell.ts";

interface Details {
	job_id?: string;
	exit_code?: number;
	failure_message?: string;
	sessions?: Array<{ job_id: string; running: boolean }>;
}
interface ToolDef {
	execute: (id: string, params: object, signal: undefined, onUpdate: undefined, ctx: object) => Promise<{ details: Details; isError?: boolean }>;
}
type Handler = (event: object, ctx: object) => unknown;

interface Harness {
	readonly jobs: AsyncJobManager;
	call(name: string, params: object): Promise<Details>;
	result(name: string, params: object): Promise<{ details: Details; isError?: boolean }>;
	shutdown(): Promise<void>;
}

const SHELL = IS_WINDOWS ? resolveWindowsShell("bash") : "/bin/sh";

const live = new Set<Harness>();

async function makeHarness(jobs: AsyncJobManager = stubJobManager()): Promise<Harness> {
	const tools: Record<string, ToolDef> = {};
	const handlers: Record<string, Handler[]> = {};
	const ctx = { cwd: process.cwd(), ui: { notify() {}, setStatus() {}, setWidget() {} }, hasUI: false, ...STUB_SESSION };
	const pi = {
		registerTool: (def: ToolDef & { name: string }) => { tools[def.name] = def; },
		on: (event: string, handler: Handler) => { (handlers[event] ??= []).push(handler); },
		registerCommand() {}, registerShortcut() {}, registerFlag() {}, registerMessageRenderer() {},
		getFlag: () => false, getActiveTools: () => ["bash"], setActiveTools() {}, sendMessage() {},
	};
	activate(pi as unknown as Parameters<typeof activate>[0], undefined, stubTerminalHost({}, jobs), undefined, {}, undefined, undefined, undefined, stubShellHost);
	for (const h of handlers.session_start ?? []) await h({}, ctx);
	const harness: Harness = {
		jobs,
		async call(name, params) {
			return (await tools[name]!.execute("call", params, undefined, undefined, ctx)).details;
		},
		result(name, params) {
			return tools[name]!.execute("call", params, undefined, undefined, ctx);
		},
		async shutdown() {
			for (const h of handlers.session_shutdown ?? []) await h({}, ctx);
		},
	};
	live.add(harness);
	return harness;
}

afterEach(async () => {
	for (const h of live) await h.shutdown();
	live.clear();
});

async function statusOf(jobs: AsyncJobManager, id: string, want: string): Promise<string | undefined> {
	const deadline = Date.now() + 8000;
	while (Date.now() < deadline && jobs.getJob(id)?.status !== want) await delay(25);
	return jobs.getJob(id)?.status;
}

async function start(h: Harness, command: string): Promise<string> {
	const started = await h.call("bash", { pty: true, title: "job test", command, shell: SHELL, yield_time_ms: 250 });
	const id = started.job_id ?? "";
	assert.equal(h.jobs.getJob(id)?.id, id, JSON.stringify(started));
	return id;
}

async function progressWhen(h: Harness, id: string, ready: (text: string) => boolean): Promise<string> {
	const deadline = Date.now() + 8000;
	while (Date.now() < deadline && !ready(h.jobs.getJob(id)?.progressText ?? "")) await delay(25);
	return h.jobs.getJob(id)?.progressText ?? "";
}

describe("terminals as omp jobs", () => {
	it("registers each terminal as an acknowledged job of the root agent under its title", async () => {
		const h = await makeHarness();
		const id = await start(h, "sleep 30");
		const job = h.jobs.getJob(id);
		assert.equal(job?.status, "running");
		assert.equal(job?.label, "job test");
		assert.equal(job?.ownerId, STUB_SESSION.agent.id);
		assert.equal(h.jobs.isDeliverySuppressed(id), true);
	});

	it("completes on exit 0 and fails on a non-zero exit", async () => {
		const h = await makeHarness();
		const ok = await start(h, "sleep 0.4; exit 0");
		const bad = await start(h, "sleep 0.4; exit 3");
		assert.equal(await statusOf(h.jobs, ok, "completed"), "completed");
		assert.equal(await statusOf(h.jobs, bad, "failed"), "failed");
	});

	it("shows cancelled after kill_session, with a normal return rather than a failure", async () => {
		const h = await makeHarness();
		const id = await start(h, "sleep 30");
		await h.call("kill_session", { job_id: id });
		assert.equal(await statusOf(h.jobs, id, "cancelled"), "cancelled");
		await h.jobs.getJob(id)?.promise;
		assert.equal(h.jobs.getJob(id)?.errorText, undefined);
		assert.equal(h.jobs.getJob(id)?.resultText, "returned normally");
	});

	it("ends the terminal when omp cancels its job", async () => {
		const h = await makeHarness();
		const id = await start(h, "sleep 30");
		h.jobs.cancel(id);
		const deadline = Date.now() + 8000;
		let entry: { running: boolean } | undefined;
		while (Date.now() < deadline) {
			entry = (await h.call("list_sessions", {})).sessions?.find((s) => s.job_id === id);
			if (entry?.running === false) break;
			await delay(50);
		}
		assert.equal(entry?.running, false, "the terminal ended and stays listed");
		assert.equal(h.jobs.getJob(id)?.status, "cancelled");
		await h.jobs.getJob(id)?.promise;
		assert.equal(h.jobs.getJob(id)?.errorText, undefined, "a cancelled terminal is not reported as failing");
	});

	it("keeps the job running while a terminal survives the plugin's end, and cancels it once it returns", async () => {
		const jobs = stubJobManager();
		let reentered = 0;
		const job = TerminalJob.open(
			{ manager: jobs, ownerId: STUB_SESSION.agent.id },
			{
				label: "survivor",
				command: "sleep 30",
				cwd: process.cwd(),
				pids: () => [],
				cancelled: () => { reentered++; },
				screen: () => undefined,
				status: () => [],
			},
		);
		job.cancel();
		job.killFailed();
		assert.equal(jobs.getJob(job.id)?.status, "running");
		job.cancel();
		job.returned({ exitCode: null, signal: "SIGTERM" }, null);
		assert.equal(await statusOf(jobs, job.id, "cancelled"), "cancelled");
		assert.equal(reentered, 0, "the plugin's own end never comes back through the job's abort");
	});

	it("shows the terminal's current screen as the job's progress while it runs", async () => {
		const h = await makeHarness();
		const id = await start(h, "printf 'first screen line\\n'; read line; printf 'got %s\\n' \"$line\"; sleep 30");
		const deadline = Date.now() + 8000;
		while (Date.now() < deadline && !h.jobs.getJob(id)?.progressText?.includes("first screen line")) await delay(25);
		assert.equal(h.jobs.getJob(id)?.progressText, "first screen line");
		await h.call("write_stdin", { job_id: id, chars: "typed\n" });
		while (Date.now() < deadline && !h.jobs.getJob(id)?.progressText?.includes("got typed")) await delay(25);
		assert.equal(h.jobs.getJob(id)?.progressText, "first screen line\ntyped\ngot typed");
	});

	it("settles with the last screen followed by how the terminal returned, in the tray's progress too", async () => {
		const h = await makeHarness();
		const ok = await start(h, "sleep 0.4; printf 'done here\\n'; exit 0");
		// The first line reaches the progress before the second is printed, so a stale progress would show it alone.
		const bad = await start(h, "printf 'started\\n'; sleep 0.8; printf 'broke here\\n'; exit 3");
		assert.equal(await statusOf(h.jobs, ok, "completed"), "completed");
		assert.equal(await statusOf(h.jobs, bad, "failed"), "failed");
		assert.equal(h.jobs.getJob(ok)?.resultText, "done here\n\nreturned normally");
		assert.equal(h.jobs.getJob(ok)?.progressText, "done here\n\nreturned normally");
		assert.match(h.jobs.getJob(bad)?.errorText ?? "", /^started\nbroke here\n\nreturned abnormally \(/);
		assert.equal(h.jobs.getJob(bad)?.progressText, h.jobs.getJob(bad)?.errorText);
	});

	it("shows the protocol status, progress and cwd ahead of the screen, and a prompt start drops the transient ones", async () => {
		const h = await makeHarness();
		const id = await start(
			h,
			"stty -echo; printf 'screen line\\n'; read a; printf '\\033]7501;state=working:id=build:app=make\\007\\033]9;4;1;42\\007\\033]7;file:///tmp/work\\007'; read b; printf '\\033]133;A\\007'; sleep 30",
		);
		assert.equal(await progressWhen(h, id, (text) => text === "screen line"), "screen line");
		await h.call("write_stdin", { job_id: id, chars: "a\n" });
		assert.equal(
			await progressWhen(h, id, (text) => text.includes("cwd: /tmp/work")),
			"status: make working [id=build]\nprogress: 42%\ncwd: /tmp/work\n\nscreen line",
		);
		await h.call("write_stdin", { job_id: id, chars: "b\n" });
		assert.equal(await progressWhen(h, id, (text) => !text.includes("status:")), "cwd: /tmp/work\n\nscreen line");
	});

	it("refreshes the progress when only the protocol state changes", async () => {
		const h = await makeHarness();
		const id = await start(
			h,
			"stty -echo; printf 'screen line\\n'; read a; printf '\\033]7501;state=working:id=build:app=make\\007'; read b; printf '\\033]9;4;1;42\\007'; sleep 30",
		);
		assert.equal(await progressWhen(h, id, (text) => text === "screen line"), "screen line");
		await h.call("write_stdin", { job_id: id, chars: "a\n" });
		const withStatus = await progressWhen(h, id, (text) => text !== "screen line");
		assert.equal(withStatus, "status: make working [id=build]\n\nscreen line");
		await h.call("write_stdin", { job_id: id, chars: "b\n" });
		assert.equal(await progressWhen(h, id, (text) => text !== withStatus), "status: make working [id=build]\nprogress: 42%\n\nscreen line");
	});

	it("settles with the program's final status ahead of the screen and how it returned", async () => {
		const h = await makeHarness();
		const id = await start(h, "sleep 0.4; printf 'finished\\n'; printf '\\033]7501;state=done:app=claude\\007'; exit 0");
		assert.equal(await statusOf(h.jobs, id, "completed"), "completed");
		assert.equal(h.jobs.getJob(id)?.resultText, "status: claude done\n\nfinished\n\nreturned normally");
		assert.equal(h.jobs.getJob(id)?.progressText, h.jobs.getJob(id)?.resultText);
	});

	it("gives the write card the same failed or done as the terminal's job for one return", async () => {
		const h = await makeHarness();
		for (const [code, status] of [[4, "failed"], [0, "completed"]] as const) {
			const waiting = await h.call("bash", { pty: true, title: `typed ${code}`, command: `read line; exit ${code}`, shell: SHELL, yield_time_ms: 250 });
			const id = waiting.job_id;
			assert.ok(id !== undefined, JSON.stringify(waiting));
			const typed = await h.result("write_stdin", { job_id: id, chars: "x\n", yield_time_ms: 5000 });
			assert.equal(typed.details.exit_code, code);
			assert.equal(await statusOf(h.jobs, id, status), status);
			assert.equal(typed.isError === true, status === "failed");
		}
	});

	it("leaves no job row and no eviction record for a call that returned the terminal's exit inline", async () => {
		const jobs = new AsyncJobManager({ maxRunningJobs: 100, retentionMs: 100 });
		const registered: string[] = [];
		const origRegister = jobs.register.bind(jobs);
		jobs.register = ((...args: Parameters<AsyncJobManager["register"]>) => {
			const id = origRegister(...args);
			registered.push(id);
			return id;
		}) as AsyncJobManager["register"];
		const h = await makeHarness(jobs);
		const quick = await h.result("bash", { pty: true, title: "quick", command: "printf hello-from-pty", shell: SHELL, yield_time_ms: 5000 });
		const slowPromise = h.result("bash", { pty: true, title: "slow", command: "sleep 0.6; printf late; exit 3", shell: SHELL, yield_time_ms: 5000 });
		const deadline = Date.now() + 2000;
		while (Date.now() < deadline && registered.length < 2) await delay(15);
		const slowId = registered[1] ?? "";
		assert.ok(slowId !== "");
		assert.equal(jobs.getJob(slowId)?.foreground, true);
		assert.deepEqual(jobs.getRunningJobs({ ownerId: STUB_SESSION.agent.id }).map((job) => job.label), []);
		assert.deepEqual(jobs.getAllJobs().map((job) => job.label), []);
		const slow = await slowPromise;
		assert.equal(quick.details.job_id, undefined, JSON.stringify(quick.details));
		assert.equal(quick.details.exit_code, 0);
		assert.equal(quick.isError === true, false);
		assert.equal(slow.details.job_id, undefined, JSON.stringify(slow.details));
		assert.equal(slow.details.exit_code, 3);
		assert.equal(slow.isError, true);
		assert.equal(jobs.getJob(slowId), undefined);
		assert.deepEqual(jobs.getAllJobs().map((job) => job.label), []);
		await delay(600);
		assert.deepEqual(jobs.getAllJobs().map((job) => job.label), []);
		assert.deepEqual(jobs.getEvictedJobs({ ownerId: STUB_SESSION.agent.id }).map((job) => job.label), []);
	});

	it("suppresses job delivery when promoting a held-open terminal whose shell exited during the yield window", async () => {
		const jobs = new AsyncJobManager({ maxRunningJobs: 100 });
		const delivered: string[] = [];
		const unregister = jobs.registerDeliverySink(STUB_SESSION.agent.id, (jobId) => {
			delivered.push(jobId);
		});
		try {
			const job = TerminalJob.open(
				{ manager: jobs, ownerId: STUB_SESSION.agent.id },
				{
					label: "held-open",
					command: "sleep 30",
					cwd: process.cwd(),
					pids: () => [],
					cancelled: () => {},
					screen: () => undefined,
					status: () => [],
				},
			);
			job.returned({ exitCode: 0, signal: null }, null);
			assert.equal(await statusOf(jobs, job.id, "completed"), "completed");
			job.background();
			await jobs.drainDeliveries({ timeoutMs: 200 });
			assert.equal(jobs.isDeliverySuppressed(job.id), true);
			assert.deepEqual(delivered, []);
		} finally {
			unregister();
		}
	});

	it("lists a terminal whose call returned its job_id, detached or after the yield, while it runs and after it returns", async () => {
		const h = await makeHarness();
		const id = await start(h, "sleep 0.8; exit 0");
		const detached = (await h.call("bash", { pty: true, title: "detached", command: "sleep 30", shell: SHELL, async: true })).job_id ?? "";
		const running = h.jobs.getRunningJobs({ ownerId: STUB_SESSION.agent.id }).map((job) => job.id);
		assert.ok(running.includes(id) && running.includes(detached), JSON.stringify(running));
		assert.equal(h.jobs.isDeliverySuppressed(id), true);
		assert.equal(h.jobs.isDeliverySuppressed(detached), true);
		assert.equal(await statusOf(h.jobs, id, "completed"), "completed");
		assert.ok(h.jobs.getRecentJobs(10, { ownerId: STUB_SESSION.agent.id }).some((job) => job.id === id));
	});

	it("returns omp's limit error verbatim and starts nothing at capacity", async () => {
		const h = await makeHarness(stubJobManager(1));
		await start(h, "sleep 30");
		const refused = await h.call("bash", { pty: true, title: "over", command: "echo never-started", shell: SHELL, yield_time_ms: 250 });
		assert.equal(refused.job_id, undefined);
		assert.match(refused.failure_message ?? "", /^Background job limit reached \(1\)\./);
		assert.equal((await h.call("list_sessions", {})).sessions?.length, 1);
	});
});
