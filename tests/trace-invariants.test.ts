import { setDefaultTimeout } from "bun:test";
import { strict as assert } from "node:assert";
import { randomUUID } from "node:crypto";
import { after, afterEach, before, describe, it } from "node:test";
import type { AssistantMessage } from "@oh-my-pi/pi-ai";
import type { ShellProcessSpec } from "@oh-my-pi/pi-coding-agent/exec/shell-process-protocol";
import { InternalUrlRouter } from "@oh-my-pi/pi-coding-agent/internal-urls";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { isTodoReadRequest, TODO_READ_EVENT } from "../src/omomp-shared/todo-read.ts";
import { loadStopHost } from "../src/stop-gate.ts";
import type { NoticeTimers } from "../src/terminal-notice.ts";
import { initializeTerminalUrls } from "../src/terminal-url.ts";
import { createHarness, type Harness, type HarnessOptions, waitFor } from "./harness.ts";
import { stubTerminalHost } from "./stub-shell.ts";

setDefaultTimeout(60_000);

const live = new Set<Harness>();
const strays = new Set<number>();
const markers = new Set<string>();

before(async () => {
	InternalUrlRouter.resetForTests();
	await initializeTerminalUrls();
});

after(() => {
	InternalUrlRouter.resetForTests();
});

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

function ownGroupChildren(marker: string, leader: number): number[] {
	const listing = Bun.spawnSync(["ps", "-A", "-o", "pid=,pgid=,command="]).stdout.toString();
	return listing
		.split("\n")
		.map((line) => /^(\d+)\s+(\d+)\s+(.*)$/.exec(line.trim()))
		.filter((match): match is RegExpExecArray => match !== null && (match[3] ?? "").includes(marker))
		.map((match) => ({ pid: Number(match[1]), pgid: Number(match[2]) }))
		.filter((row) => Number.isInteger(row.pid) && row.pid !== process.pid && row.pid !== leader && row.pgid === row.pid)
		.map((row) => row.pid);
}

async function assertOwnProcessGroups(h: Harness, terminalId: string, marker: string): Promise<void> {
	const leader = h.activated.store().get(terminalId)?.pid;
	assert.ok(leader !== undefined, "the terminal has a leader pid");
	assert.ok(
		await waitFor(() => ownGroupChildren(marker, leader).length >= 2),
		"the terminal's background children run in process groups of their own in its session",
	);
}

async function orphansAfterEnd(marker: string, withinMs?: number): Promise<number[]> {
	await waitFor(() => markedProcesses(marker).length === 0, withinMs);
	const remaining = markedProcesses(marker);
	for (const pid of remaining) strays.add(pid);
	return remaining;
}

function holdersOf(marker: string): string {
	const holder = `perl -e 'sleep 600' ${marker}`;
	return `set -m; ${holder} & ${holder} & echo holders-started; wait`;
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
	const terminalId = started.details.job_id;
	assert.ok(terminalId !== undefined, JSON.stringify(started.details));
	assert.ok(await waitFor(() => markedProcesses(marker).length >= 2), "the terminal's children started");
	return terminalId;
}

function exitWakes(h: Harness, terminalId: string): number {
	return h.notices().filter((notice) => notice.job_id === terminalId && notice.body.kind === "exit_wake").length;
}

function assertSingleWake(h: Harness, terminalId: string): void {
	const count = exitWakes(h, terminalId);
	if (count !== 1) throw new Error(`terminal ${terminalId} woke the agent ${count} times; exactly one wake is the invariant`);
}

const WITHHELD = "a done verdict withholds a normal return's wake";
const HELD = "compaction holds every wake until it ends";

function assertNoWake(h: Harness, terminalId: string, rule: string): void {
	const count = exitWakes(h, terminalId);
	if (count !== 0) throw new Error(`terminal ${terminalId} woke the agent ${count} times; ${rule}`);
}

function assertProblemDelivered(h: Harness, terminalId: string): void {
	if (!h.notices().some((notice) => notice.job_id === terminalId && notice.body.kind === "abnormal_return")) {
		throw new Error(`terminal ${terminalId}'s abnormal return never reached the agent; a done verdict still delivers it`);
	}
}

const SCROLLED_PAYLOAD =
	'read go; echo payload-1; for i in 1 2 3 4 5 6 7 8; do echo "filler-$i"; done; IFS= read -r line; echo "line=$line"; read end';

function assertObservationKept(output: string): void {
	if (!output.includes("payload-1")) {
		throw new Error("the next observation lost output that scrolled past the screen before a term:// read; reads consume nothing");
	}
}

function release(h: Harness, terminalId: string): void {
	assert.equal(h.activated.store().get(terminalId)?.write(new TextEncoder().encode("\r")), true, "the terminal still waits for its line");
}

async function readThroughTerm(h: Harness, terminalId: string): Promise<void> {
	release(h, terminalId);
	assert.ok(
		await waitFor(async () => {
			const shown = await h.readUrl(`term://${terminalId}`);
			return shown.includes("payload-1") && shown.includes("filler-8");
		}),
		"term:// shows the output that scrolled past the screen",
	);
}

async function backgroundWake(h: Harness, command: string, geometry: { readonly rows?: number } = {}): Promise<string> {
	const started = await h.call("bash", { pty: true, title: "Wake", command, yield_time_ms: 250, on_exit: "wake", ...geometry });
	assert.equal(started.details.completion_notification, "armed", JSON.stringify(started.details));
	const terminalId = started.details.job_id;
	assert.ok(terminalId !== undefined);
	return terminalId;
}

async function exited(h: Harness, terminalId: string): Promise<void> {
	assert.ok(await waitFor(() => h.activated.store().get(terminalId) === undefined), "the terminal exited");
}

function settledTurn(): Promise<void> {
	const { promise, resolve } = Promise.withResolvers<void>();
	setImmediate(resolve);
	return promise;
}

class ManualTimers implements NoticeTimers {
	private next = 0;
	private readonly due = new Map<number, () => void>();
	readonly setTimeoutFn = (run: () => void): unknown => {
		this.next += 1;
		this.due.set(this.next, run);
		return this.next;
	};
	readonly clearTimeoutFn = (handle: unknown): void => {
		if (typeof handle === "number") this.due.delete(handle);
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

async function deliveredWake(h: Harness, timers: ManualTimers, terminalId: string): Promise<void> {
	assert.ok(
		await waitFor(async () => {
			await timers.drain();
			return exitWakes(h, terminalId) > 0;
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
		timers,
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
	it("kill_session leaves none of the terminal's children running, including a background child in its own process group", async () => {
		const marker = `omp-trace-${randomUUID()}`;
		const h = await started();
		const terminalId = await startHolders(h, marker);
		await assertOwnProcessGroups(h, terminalId, marker);
		await h.call("kill_session", { job_id: terminalId });
		assert.deepEqual(await orphansAfterEnd(marker), []);
	});

	it("kill_session leaves none of the children of a terminal that ignores SIGTERM and SIGHUP running", async () => {
		const marker = `omp-trace-${randomUUID()}`;
		const h = await started();
		const terminalId = await startHolders(h, marker, termImmuneHoldersOf);
		await assertOwnProcessGroups(h, terminalId, marker);
		await h.call("kill_session", { job_id: terminalId });
		assert.deepEqual(await orphansAfterEnd(marker), []);
	});

	it("session_shutdown leaves none of any terminal's children running, also of a terminal that ignores SIGTERM and SIGHUP", async () => {
		const plain = `omp-trace-${randomUUID()}`;
		const immune = `omp-trace-${randomUUID()}`;
		const h = await started();
		const plainId = await startHolders(h, plain);
		const immuneId = await startHolders(h, immune, termImmuneHoldersOf);
		await assertOwnProcessGroups(h, plainId, plain);
		await assertOwnProcessGroups(h, immuneId, immune);
		await h.shutdown();
		assert.deepEqual(await orphansAfterEnd(plain), []);
		assert.deepEqual(await orphansAfterEnd(immune), []);
	});

	it("tamper: a shell that escapes the terminal's process group is caught as an orphan", async () => {
		const marker = `omp-trace-${randomUUID()}`;
		const h = await started({ host: { shellProcess: detachingShell } });
		const terminalId = await startHolders(h, marker);
		await h.call("kill_session", { job_id: terminalId });
		assert.notDeepEqual(await orphansAfterEnd(marker, 1000), [], "the oracle must report the escaped children");
	});

	it("tamper: a shell that escapes the terminal's process group is caught as an orphan after session_shutdown", async () => {
		const marker = `omp-trace-${randomUUID()}`;
		const h = await started({ host: { shellProcess: detachingShell } });
		await startHolders(h, marker);
		await h.shutdown();
		assert.notDeepEqual(await orphansAfterEnd(marker, 1000), [], "the oracle must report the escaped children");
	});
});

describe("trace: one wake per terminal exit", { skip: process.platform === "win32" }, () => {
	it("a terminal that exits while the agent is idle wakes it exactly once", async () => {
		const timers = new ManualTimers();
		const h = await started({ timers });
		const terminalId = await backgroundWake(h, "read x");
		release(h, terminalId);
		await deliveredWake(h, timers, terminalId);
		await h.call("list_sessions", {});
		await h.emit({ type: "agent_end", messages: [] });
		await timers.drain();
		assertSingleWake(h, terminalId);
	});

	it("tamper: a host that delivers the wake twice is caught", async () => {
		const timers = new ManualTimers();
		const h = await started({
			timers,
			deliver: (send) => {
				send();
				send();
			},
		});
		const terminalId = await backgroundWake(h, "read x");
		release(h, terminalId);
		await deliveredWake(h, timers, terminalId);
		assert.equal(exitWakes(h, terminalId), 2);
		assert.throws(() => assertSingleWake(h, terminalId), /woke the agent 2 times/);
	});
});

describe("trace: the stop gate withholds the wake of finished work", { skip: process.platform === "win32" }, () => {
	it("a done verdict withholds a normal return's wake and says the work is done", async () => {
		const timers = new ManualTimers();
		const h = await todoGated(timers);
		await h.emit({ type: "agent_start" });
		const terminalId = await backgroundWake(h, "read x");
		await finishTurn(h, "All work is finished and delivered.");
		release(h, terminalId);
		assert.ok(
			await waitFor(async () => {
				await timers.drain();
				return h.activated.store().get(terminalId) === undefined;
			}),
			"the terminal closed at its exit",
		);
		await timers.drain();
		assert.ok(
			h.notifications.some((n) => /the agent's work is done \(todo\)/.test(n.message)),
			JSON.stringify(h.notifications),
		);
		assertNoWake(h, terminalId, WITHHELD);
	});

	it("tamper: a stop gate that never decides lets the wake through and is caught", async () => {
		const timers = new ManualTimers();
		const h = await started({
			timers,
			stopHost: await loadStopHost(),
			pluginSettings: async () => ({ stop: "off" }),
		});
		await h.emit({ type: "agent_start" });
		const terminalId = await backgroundWake(h, "read x");
		await finishTurn(h, "All work is finished and delivered.");
		release(h, terminalId);
		await deliveredWake(h, timers, terminalId);
		assert.throws(() => assertNoWake(h, terminalId, WITHHELD), /woke the agent 1 times; a done verdict withholds/);
	});

	it("a done verdict still delivers an abnormal return", async () => {
		const timers = new ManualTimers();
		const h = await todoGated(timers);
		await h.emit({ type: "agent_start" });
		const terminalId = await backgroundWake(h, "read x; exit 3");
		await finishTurn(h, "All work is finished and delivered.");
		release(h, terminalId);
		assert.ok(
			await waitFor(async () => {
				await timers.drain();
				return h.sent.length > 0;
			}),
			"a terminal problem wakes finished work",
		);
		assertProblemDelivered(h, terminalId);
	});

	it("tamper: a host that loses the abnormal return's delivery is caught", async () => {
		const timers = new ManualTimers();
		const lost: (() => void)[] = [];
		const h = await todoGated(timers, (send) => {
			lost.push(send);
		});
		await h.emit({ type: "agent_start" });
		const terminalId = await backgroundWake(h, "read x; exit 3");
		await finishTurn(h, "All work is finished and delivered.");
		release(h, terminalId);
		assert.ok(
			await waitFor(async () => {
				await timers.drain();
				return lost.length > 0;
			}),
			"the plugin sent the abnormal return",
		);
		assert.throws(() => assertProblemDelivered(h, terminalId), /never reached the agent/);
		for (const send of lost) send();
		assertProblemDelivered(h, terminalId);
	});
});

describe("trace: reading term:// consumes nothing", { skip: process.platform === "win32" }, () => {
	it("a term:// read leaves the next terminal_steps observation and the armed wake intact", async () => {
		const timers = new ManualTimers();
		const h = await started({ timers });
		const terminalId = await backgroundWake(h, SCROLLED_PAYLOAD, { rows: 5 });
		await readThroughTerm(h, terminalId);
		const answered = await h.call("terminal_steps", { job_id: terminalId, steps: "line ok\nidle 1s" });
		assert.match(answered.details.output, /line=ok/);
		assert.equal(answered.details.status, "running", JSON.stringify(answered.details));
		assertObservationKept(answered.details.output);
		release(h, terminalId);
		await deliveredWake(h, timers, terminalId);
		assertSingleWake(h, terminalId);
	});

	it("tamper: a read that takes the tool's observation is caught", async () => {
		const timers = new ManualTimers();
		const h = await started({ timers });
		const terminalId = await backgroundWake(h, SCROLLED_PAYLOAD, { rows: 5 });
		await readThroughTerm(h, terminalId);
		const session = h.activated.store().get(terminalId);
		assert.ok(session !== undefined);
		await session.collect({ deadlineMs: Date.now() });
		const answered = await h.call("terminal_steps", { job_id: terminalId, steps: "line ok\nidle 1s" });
		assert.match(answered.details.output, /line=ok/);
		assert.throws(() => assertObservationKept(answered.details.output), /lost output/);
	});
});

describe("trace: compaction holds notices behind its barrier", { skip: process.platform === "win32" }, () => {
	it("a wake raised during auto-compaction is delivered once, after compaction ends", async () => {
		const timers = new ManualTimers();
		const h = await started({ timers });
		const terminalId = await backgroundWake(h, "read x");
		await h.emit({ type: "auto_compaction_start", reason: "threshold", action: "context-full" });
		release(h, terminalId);
		await exited(h, terminalId);
		await timers.drain();
		assertNoWake(h, terminalId, HELD);
		await h.emit({ type: "auto_compaction_end", action: "context-full", result: undefined, aborted: false, willRetry: false });
		await timers.drain();
		assertSingleWake(h, terminalId);
	});

	it("tamper: a barrier raised for another session lets the wake through and is caught", async () => {
		const timers = new ManualTimers();
		const h = await started({ timers });
		const terminalId = await backgroundWake(h, "read x");
		const other = h.contextFor({ sessionManager: SessionManager.inMemory(process.cwd()) });
		await h.emit({ type: "auto_compaction_start", reason: "threshold", action: "context-full" }, other);
		release(h, terminalId);
		await deliveredWake(h, timers, terminalId);
		assert.throws(() => assertNoWake(h, terminalId, HELD), /woke the agent 1 times; compaction holds/);
		await h.emit({ type: "auto_compaction_end", action: "context-full", result: undefined, aborted: false, willRetry: false }, other);
	});
});
