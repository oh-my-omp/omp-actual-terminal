import { strict as assert } from "node:assert";
import { randomUUID } from "node:crypto";
import { afterEach, describe, it } from "node:test";
import type { AssistantMessage } from "@oh-my-pi/pi-ai";
import type { ShellProcessSpec } from "@oh-my-pi/pi-coding-agent/exec/shell-process-protocol";
import { InternalUrlRouter } from "@oh-my-pi/pi-coding-agent/internal-urls";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { isTodoReadRequest, TODO_READ_EVENT } from "../src/omomp-shared/todo-read.ts";
import { loadStopHost } from "../src/stop-gate.ts";
import type { LifecycleClock } from "../src/terminal-lifecycle.ts";
import { initializeTerminalUrls } from "../src/terminal-url.ts";
import { createHarness, type Harness, type HarnessOptions, waitFor } from "./harness.ts";
import { stubTerminalHost } from "./stub-shell.ts";

const live = new Set<Harness>();
const strays = new Set<number>();
const markers = new Set<string>();

async function started(options: HarnessOptions = {}): Promise<Harness> {
	const h = await createHarness({ endToolCalls: true, ...options });
	live.add(h);
	await h.start();
	return h;
}

afterEach(async () => {
	const activeMarkers = [...markers];
	markers.clear();
	const pids = new Set(strays);
	strays.clear();
	for (const marker of activeMarkers) {
		for (const pid of markedProcesses(marker)) pids.add(pid);
	}
	for (const pid of pids) {
		try {
			process.kill(pid, "SIGKILL");
		} catch {}
	}
	const harnesses = [...live];
	live.clear();
	for (const h of harnesses) await h.shutdown();
});

function markedProcesses(marker: string): number[] {
	const listing = Bun.spawnSync(["ps", "-A", "-o", "pid=,command="]).stdout.toString();
	return listing
		.split("\n")
		.filter((line) => line.includes(marker))
		.map((line) => Number.parseInt(line.trim(), 10))
		.filter((pid) => Number.isInteger(pid) && pid !== process.pid);
}

async function orphansAfterEnd(marker: string): Promise<number[]> {
	await waitFor(() => markedProcesses(marker).length === 0, 2000);
	const remaining = markedProcesses(marker);
	for (const pid of remaining) strays.add(pid);
	return remaining;
}

function holdersOf(marker: string): string {
	const holder = `perl -e 'sleep 30' ${marker}`;
	return `${holder} & ${holder} & echo holders-started; wait`;
}

function termImmuneHoldersOf(marker: string): string {
	return `trap '' TERM HUP; ${holdersOf(marker)}`;
}

const DETACH =
	"my $pid = fork(); if ($pid == 0) { POSIX::setsid(); open STDIN, '<', '/dev/null'; open STDOUT, '>', '/dev/null'; open STDERR, '>', '/dev/null'; exec { $ARGV[0] } @ARGV or exit 127; } waitpid($pid, 0); exit($? >> 8);";

function detachingShell(spec: ShellProcessSpec): readonly string[] {
	return ["perl", "-MPOSIX", "-e", DETACH, ...stubTerminalHost().shellProcess(spec)];
}

async function startHolders(h: Harness, marker: string, command: (marker: string) => string = holdersOf): Promise<string> {
	markers.add(marker);
	const started = await h.call("bash", { pty: true, title: "Holders", command: command(marker), yield_time_ms: 250 });
	const jobId = started.details.job_id;
	assert.ok(jobId !== undefined, JSON.stringify(started.details));
	assert.ok(await waitFor(() => markedProcesses(marker).length >= 2), "the terminal's children started");
	return jobId;
}

function exitWakes(h: Harness, jobId: string): number {
	return h.notices().filter((notice) => notice.job_id === jobId && notice.body.kind === "exit_wake").length;
}

function assertSingleWake(h: Harness, jobId: string): void {
	const count = exitWakes(h, jobId);
	if (count !== 1) throw new Error(`terminal ${jobId} woke the agent ${count} times; exactly one wake is the invariant`);
}

const WITHHELD = "a done verdict withholds a normal return's wake";
const HELD = "compaction holds every wake until it ends";

function assertNoWake(h: Harness, jobId: string, rule: string): void {
	const count = exitWakes(h, jobId);
	if (count !== 0) throw new Error(`terminal ${jobId} woke the agent ${count} times; ${rule}`);
}

function assertProblemDelivered(h: Harness, jobId: string): void {
	if (!h.notices().some((notice) => notice.job_id === jobId && notice.body.kind === "abnormal_return")) {
		throw new Error(`terminal ${jobId}'s abnormal return never reached the agent; a done verdict still delivers it`);
	}
}

const SCROLLED_PAYLOAD =
	'sleep 0.6; echo payload-1; for i in 1 2 3 4 5 6 7 8; do echo "filler-$i"; done; IFS= read -r line; echo "line=$line"; sleep 0.8';

function assertObservationKept(output: string): void {
	if (!output.includes("payload-1")) {
		throw new Error("the next observation lost output that scrolled past the screen before a term:// read; reads consume nothing");
	}
}

async function readThroughTerm(h: Harness, jobId: string): Promise<void> {
	const router = InternalUrlRouter.instance();
	const session = h.activated.store().get(jobId);
	assert.ok(session !== undefined);
	assert.ok(
		await waitFor(async () => {
			const shown = String((await router.resolve(`term://${session.terminalId}`)).content);
			return shown.includes("payload-1") && shown.includes("filler-8");
		}),
		"term:// shows the output that scrolled past the screen",
	);
}

async function backgroundWake(h: Harness, command: string, geometry: { readonly rows?: number } = {}): Promise<string> {
	const started = await h.call("bash", { pty: true, title: "Wake", command, yield_time_ms: 250, on_exit: "wake", ...geometry });
	assert.equal(started.details.completion_notification, "armed", JSON.stringify(started.details));
	const jobId = started.details.job_id;
	assert.ok(jobId !== undefined);
	return jobId;
}

async function exited(h: Harness, jobId: string): Promise<void> {
	assert.ok(await waitFor(() => h.activated.store().get(jobId)?.hasExited === true), "the terminal exited");
}

function settledTurn(): Promise<void> {
	const { promise, resolve } = Promise.withResolvers<void>();
	setImmediate(resolve);
	return promise;
}

class ManualTimers {
	private next = 0;
	private readonly due = new Map<number, () => void>();
	readonly clock: LifecycleClock = {
		setTimeoutFn: (run) => {
			this.next += 1;
			this.due.set(this.next, run);
			return this.next;
		},
		clearTimeoutFn: (handle) => {
			if (typeof handle === "number") this.due.delete(handle);
		},
	};

	async drain(): Promise<void> {
		await settledTurn();
		while (this.due.size > 0) {
			const runs = [...this.due.values()];
			this.due.clear();
			for (const run of runs) run();
			await settledTurn();
		}
	}
}

async function deliveredWake(h: Harness, timers: ManualTimers, jobId: string): Promise<void> {
	assert.ok(
		await waitFor(async () => {
			await timers.drain();
			return exitWakes(h, jobId) > 0;
		}),
		"the exit wakes the agent",
	);
	await timers.drain();
}

function finalResponse(text: string): AssistantMessage {
	return {
		role: "assistant",
		content: [{ type: "text", text }],
		api: "anthropic-messages",
		provider: "anthropic",
		model: "trace",
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "stop",
		timestamp: Date.now(),
	};
}

async function finishTurn(h: Harness, text: string): Promise<void> {
	await h.emit({
		type: "session_stop",
		messages: [],
		turn_id: 1,
		last_assistant_message: finalResponse(text),
		session_id: h.sessionManager.getSessionId(),
		stop_hook_active: false,
		signal: new AbortController().signal,
	});
	await h.emit({ type: "agent_end", messages: [] });
}

async function todoGated(timers: ManualTimers, deliver?: HarnessOptions["deliver"]): Promise<Harness> {
	const h = await started({
		lifecycleClock: timers.clock,
		stopHost: await loadStopHost(),
		pluginSettings: async () => ({ stop: "todo" }),
		deliver,
	});
	h.events.on(TODO_READ_EVENT, (request) => {
		if (!isTodoReadRequest(request)) return;
		request.reply({ kind: "ok", goal: null, openItems: [], counts: { pending: 0, in_progress: 0, completed: 3, abandoned: 0 } });
	});
	return h;
}

describe("trace: no orphaned or lingering child processes", { skip: process.platform === "win32" }, () => {
	it("kill_session leaves none of the terminal's children running", async () => {
		const marker = `omp-trace-${randomUUID()}`;
		const h = await started();
		const jobId = await startHolders(h, marker);
		await h.call("kill_session", { job_id: jobId });
		assert.deepEqual(await orphansAfterEnd(marker), []);
	});

	it("kill_session leaves none of the children of a terminal that ignores SIGTERM and SIGHUP running", { timeout: 15_000 }, async () => {
		const marker = `omp-trace-${randomUUID()}`;
		const h = await started();
		const jobId = await startHolders(h, marker, termImmuneHoldersOf);
		await h.call("kill_session", { job_id: jobId });
		assert.deepEqual(await orphansAfterEnd(marker), []);
	});

	it("session_shutdown leaves none of any terminal's children running, also of a terminal that ignores SIGTERM and SIGHUP", {
		timeout: 15_000,
	}, async () => {
		const plain = `omp-trace-${randomUUID()}`;
		const immune = `omp-trace-${randomUUID()}`;
		const h = await started();
		await startHolders(h, plain);
		await startHolders(h, immune, termImmuneHoldersOf);
		await h.shutdown();
		assert.deepEqual(await orphansAfterEnd(plain), []);
		assert.deepEqual(await orphansAfterEnd(immune), []);
	});

	it("tamper: a shell that escapes the terminal's process group is caught as an orphan", async () => {
		const marker = `omp-trace-${randomUUID()}`;
		const h = await started({ host: { shellProcess: detachingShell } });
		const jobId = await startHolders(h, marker);
		await h.call("kill_session", { job_id: jobId });
		assert.notDeepEqual(await orphansAfterEnd(marker), [], "the oracle must report the escaped children");
	});

	it("tamper: a shell that escapes the terminal's process group is caught as an orphan after session_shutdown", async () => {
		const marker = `omp-trace-${randomUUID()}`;
		const h = await started({ host: { shellProcess: detachingShell } });
		await startHolders(h, marker);
		await h.shutdown();
		assert.notDeepEqual(await orphansAfterEnd(marker), [], "the oracle must report the escaped children");
	});
});

describe("trace: one wake per terminal exit", { skip: process.platform === "win32" }, () => {
	it("a terminal that exits while the agent is idle wakes it exactly once", async () => {
		const timers = new ManualTimers();
		const h = await started({ lifecycleClock: timers.clock });
		const jobId = await backgroundWake(h, "sleep 0.5");
		await deliveredWake(h, timers, jobId);
		await h.call("list_sessions", {});
		await h.emit({ type: "agent_end", messages: [] });
		await timers.drain();
		assertSingleWake(h, jobId);
	});

	it("tamper: a host that delivers the wake twice is caught", async () => {
		const timers = new ManualTimers();
		const h = await started({
			lifecycleClock: timers.clock,
			deliver: (send) => {
				send();
				send();
			},
		});
		const jobId = await backgroundWake(h, "sleep 0.5");
		await deliveredWake(h, timers, jobId);
		assert.equal(exitWakes(h, jobId), 2);
		assert.throws(() => assertSingleWake(h, jobId), /woke the agent 2 times/);
	});
});

describe("trace: the stop gate withholds the wake of finished work", { skip: process.platform === "win32" }, () => {
	it("a done verdict withholds a normal return's wake and says the work is done", async () => {
		const timers = new ManualTimers();
		const h = await todoGated(timers);
		await h.emit({ type: "agent_start" });
		const jobId = await backgroundWake(h, "sleep 0.5");
		await finishTurn(h, "All work is finished and delivered.");
		assert.ok(
			await waitFor(async () => {
				await timers.drain();
				return h.activated.store().get(jobId) === undefined;
			}),
			"the done verdict reclaims the returned terminal",
		);
		await timers.drain();
		assert.ok(
			h.notifications.some((n) => /the agent's work is done \(todo\)/.test(n.message)),
			JSON.stringify(h.notifications),
		);
		assertNoWake(h, jobId, WITHHELD);
	});

	it("tamper: a stop gate that never decides lets the wake through and is caught", async () => {
		const timers = new ManualTimers();
		const h = await started({
			lifecycleClock: timers.clock,
			stopHost: await loadStopHost(),
			pluginSettings: async () => ({ stop: "off" }),
		});
		await h.emit({ type: "agent_start" });
		const jobId = await backgroundWake(h, "sleep 0.5");
		await finishTurn(h, "All work is finished and delivered.");
		await deliveredWake(h, timers, jobId);
		assert.throws(() => assertNoWake(h, jobId, WITHHELD), /woke the agent 1 times; a done verdict withholds/);
	});

	it("a done verdict still delivers an abnormal return", async () => {
		const timers = new ManualTimers();
		const h = await todoGated(timers);
		await h.emit({ type: "agent_start" });
		const jobId = await backgroundWake(h, "sleep 0.5; exit 3");
		await finishTurn(h, "All work is finished and delivered.");
		assert.ok(
			await waitFor(async () => {
				await timers.drain();
				return h.sent.length > 0;
			}),
			"a terminal problem wakes finished work",
		);
		assertProblemDelivered(h, jobId);
	});

	it("tamper: a host that loses the abnormal return's delivery is caught", async () => {
		const timers = new ManualTimers();
		const lost: (() => void)[] = [];
		const h = await todoGated(timers, (send) => {
			lost.push(send);
		});
		await h.emit({ type: "agent_start" });
		const jobId = await backgroundWake(h, "sleep 0.5; exit 3");
		await finishTurn(h, "All work is finished and delivered.");
		assert.ok(
			await waitFor(async () => {
				await timers.drain();
				return lost.length > 0;
			}),
			"the plugin sent the abnormal return",
		);
		assert.throws(() => assertProblemDelivered(h, jobId), /never reached the agent/);
		for (const send of lost) send();
		assertProblemDelivered(h, jobId);
	});
});

describe("trace: reading term:// consumes nothing", { skip: process.platform === "win32" }, () => {
	it("a term:// read leaves the next write_stdin observation and the armed wake intact", async () => {
		await initializeTerminalUrls();
		const timers = new ManualTimers();
		const h = await started({ lifecycleClock: timers.clock });
		const jobId = await backgroundWake(h, SCROLLED_PAYLOAD, { rows: 5 });
		await readThroughTerm(h, jobId);
		const answered = await h.call("write_stdin", { job_id: jobId, chars: "ok\r", yield_time_ms: 400 });
		assert.match(answered.details.output, /line=ok/);
		assert.equal(answered.details.status, "running", JSON.stringify(answered.details));
		assertObservationKept(answered.details.output);
		await deliveredWake(h, timers, jobId);
		assertSingleWake(h, jobId);
	});

	it("tamper: a read that takes the tool's observation is caught", async () => {
		await initializeTerminalUrls();
		const timers = new ManualTimers();
		const h = await started({ lifecycleClock: timers.clock });
		const jobId = await backgroundWake(h, SCROLLED_PAYLOAD, { rows: 5 });
		await readThroughTerm(h, jobId);
		const session = h.activated.store().get(jobId);
		assert.ok(session !== undefined);
		await session.collect({ deadlineMs: Date.now() });
		const answered = await h.call("write_stdin", { job_id: jobId, chars: "ok\r", yield_time_ms: 400 });
		assert.match(answered.details.output, /line=ok/);
		assert.throws(() => assertObservationKept(answered.details.output), /lost output/);
	});
});

describe("trace: compaction holds notices behind its barrier", { skip: process.platform === "win32" }, () => {
	it("a wake raised during auto-compaction is delivered once, after compaction ends", async () => {
		const timers = new ManualTimers();
		const h = await started({ lifecycleClock: timers.clock });
		const jobId = await backgroundWake(h, "sleep 0.5");
		await h.emit({ type: "auto_compaction_start", reason: "threshold", action: "context-full" });
		await exited(h, jobId);
		await timers.drain();
		assertNoWake(h, jobId, HELD);
		await h.emit({ type: "auto_compaction_end", action: "context-full", result: undefined, aborted: false, willRetry: false });
		await timers.drain();
		assertSingleWake(h, jobId);
	});

	it("tamper: a barrier raised for another session lets the wake through and is caught", async () => {
		const timers = new ManualTimers();
		const h = await started({ lifecycleClock: timers.clock });
		const jobId = await backgroundWake(h, "sleep 0.5");
		const other = h.contextFor({ sessionManager: SessionManager.inMemory(process.cwd()) });
		await h.emit({ type: "auto_compaction_start", reason: "threshold", action: "context-full" }, other);
		await deliveredWake(h, timers, jobId);
		assert.throws(() => assertNoWake(h, jobId, HELD), /woke the agent 1 times; compaction holds/);
		await h.emit({ type: "auto_compaction_end", action: "context-full", result: undefined, aborted: false, willRetry: false }, other);
	});
});
