import { strict as assert } from "node:assert";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, it } from "node:test";
import { type AgentGeneration, type AgentHost, type AgentIdentity, parkedRuntimes } from "../../src/agent-park.ts";
import type { BashParams } from "../../src/bash-tool.ts";
import type { ListedSession } from "../../src/index.ts";
import type { LifecycleClock } from "../../src/terminal-lifecycle.ts";
import { createHarness, type Harness, waitFor } from "../../tests/harness.ts";
import { stubJobManager } from "../../tests/stub-shell.ts";

const MINUTE = 60_000;
const AGENT = "0-Worker";

function agentRef(generation: number): AgentGeneration {
	return {
		id: AGENT,
		generation,
		displayName: AGENT,
		kind: "sub",
		status: "idle",
		session: null,
		sessionFile: null,
		createdAt: 0,
		lastActivity: 0,
	};
}

class FakeOmp implements AgentHost {
	private nextGeneration = 1;
	generation = agentRef(1);
	adopted = false;
	parking = false;
	revives = 0;
	reviver: (() => Promise<void>) | undefined;
	private readonly ended = new Set<(generation: AgentGeneration) => void>();

	identify(agentId: string): AgentIdentity | undefined {
		return agentId === AGENT ? { agentId, generation: this.generation } : undefined;
	}
	isParking(agent: AgentIdentity): boolean {
		return this.parking && agent.generation === this.generation;
	}
	isAdopted(agent: AgentIdentity): boolean {
		return this.adopted && agent.generation === this.generation;
	}
	async revive(): Promise<void> {
		this.revives++;
		assert.ok(this.reviver, "a revive was expected");
		await this.reviver();
	}
	onEnded(listener: (generation: AgentGeneration) => void): () => void {
		this.ended.add(listener);
		return () => this.ended.delete(listener);
	}
	release(): void {
		for (const listener of this.ended) listener(this.generation);
	}
	reset(): void {
		this.release();
		this.generation = agentRef(++this.nextGeneration);
		this.adopted = false;
		this.parking = false;
		this.revives = 0;
		this.reviver = undefined;
	}
}

const omp = new FakeOmp();
const live = new Set<Harness>();
let jobs = stubJobManager();

async function started(lifecycleClock: LifecycleClock = {}): Promise<Harness> {
	const h = await createHarness({
		agentHost: omp,
		agent: { kind: "sub", id: AGENT, name: "worker", depth: 1 },
		jobs,
		lifecycleClock,
		endToolCalls: true,
	});
	live.add(h);
	await h.start();
	return h;
}

afterEach(async () => {
	omp.parking = false;
	for (const h of live) await h.shutdown();
	live.clear();
	omp.reset();
	jobs = stubJobManager();
	await parkedRuntimes().settled();
});

function manualClock(): { readonly clock: LifecycleClock; advance(ms: number): void } {
	let now = Date.now();
	let sweep: (() => void) | undefined;
	return {
		clock: {
			nowFn: () => now,
			setIntervalFn: (callback) => {
				sweep = callback;
				return 1;
			},
			clearIntervalFn: () => {
				sweep = undefined;
			},
		},
		advance: (ms) => {
			now += ms;
			sweep?.();
		},
	};
}

async function listed(h: Harness, id: string): Promise<ListedSession | undefined> {
	return (await h.call("list_sessions", {})).details.sessions.find((session) => session.job_id === id);
}

const settle = () => Bun.sleep(400);
const quiet = () => Bun.sleep(1000);

function alive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
}

async function startBackground(
	h: Harness,
	command: string,
	extra: Pick<BashParams, "on_exit"> = {},
): Promise<{ sid: string; pid: number }> {
	const result = await h.call("bash", { pty: true, command, title: "job", shell: "/bin/sh", yield_time_ms: 250, ...extra });
	const sid = result.details.job_id;
	assert.ok(sid !== undefined, JSON.stringify(result.details));
	const pid = (await listed(h, sid))?.pid;
	assert.ok(pid !== undefined);
	return { sid, pid };
}

async function park(h: Harness): Promise<void> {
	omp.adopted = true;
	omp.parking = true;
	await h.shutdown();
	omp.parking = false;
}

function noticeKinds(h: Harness): Array<[string, string]> {
	return h.notices().map((notice) => [notice.job_id, notice.body.kind]);
}

function programStatusOf(h: Harness): [string, string, string] {
	const [notice] = h.notices();
	assert.ok(notice);
	if (notice.body.kind !== "program_status") assert.fail(`expected a program_status notice, got ${notice.body.kind}`);
	return [notice.body.state, notice.body.app, notice.body.message];
}

const osc = (payload: string) => `printf '\\033]${payload}\\007'`;

async function startProtocolTerminal(h: Harness): Promise<{ sid: string; go: () => void; cleanup: () => void }> {
	const dir = mkdtempSync(join(tmpdir(), "oat-park-"));
	const flag = join(dir, "go");
	const boom = Buffer.from("boom").toString("base64");
	const script = [
		"sleep 1",
		osc("7501;state=done:id=tests:app=claude"),
		"sleep 0.5",
		osc("9;build finished"),
		"sleep 0.5",
		osc("7501;state=blocked:kind=permission:id=gate:app=claude"),
		`while [ ! -f '${flag}' ]; do sleep 0.1; done`,
		osc(`7501;state=error:id=gate:app=claude:msg=${boom}`),
		"sleep 30",
	].join("; ");
	const { sid } = await startBackground(h, script);
	return { sid, go: () => writeFileSync(flag, ""), cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

async function protocolBlocked(h: Harness, sid: string): Promise<boolean> {
	return waitFor(async () => (await listed(h, sid))?.protocol.statuses.some((status) => status.state === "blocked") === true);
}

describe("a subagent's terminals across omp's park", { skip: process.platform === "win32" }, () => {
	it("survive the park, and the revived agent drives them by their session ids", async () => {
		const first = await started();
		const { sid, pid } = await startBackground(first, "sleep 300");
		await park(first);
		await settle();
		assert.ok(alive(pid), "the park killed nothing");
		const revived = await started();
		assert.equal((await listed(revived, sid))?.running, true);
		const killed = await revived.call("kill_session", { job_id: sid });
		assert.ok(killed.details.found);
		assert.equal(killed.details.killed, true);
		assert.equal(alive(pid), false);
		assert.equal(first.sent.length + revived.sent.length, 0);
	});

	it("a normal exit never revives a parked agent, even with on_exit wake; an unread terminal is reclaimed silently at its TTL", async () => {
		const { clock, advance } = manualClock();
		const first = await started(clock);
		const { sid } = await startBackground(first, "sleep 0.5", { on_exit: "wake" });
		await park(first);
		await waitFor(async () => (await listed(first, sid))?.running === false);
		await settle();
		advance(30 * MINUTE);
		assert.ok(await waitFor(async () => (await listed(first, sid)) === undefined), "reclaimed at its TTL");
		await settle();
		assert.equal(omp.revives, 0);
		assert.equal(first.sent.length, 0, "neither exit_wake, unread nor reclaimed went out");
	});

	it("an abnormal return revives the parked agent and reaches it through the revived activation", async () => {
		const first = await started();
		const { sid } = await startBackground(first, "sleep 1; exit 3");
		await park(first);
		const revivals: Harness[] = [];
		omp.reviver = async () => {
			revivals.push(await started());
		};
		assert.ok(await waitFor(() => (revivals[0]?.sent.length ?? 0) > 0), "the problem reached the revived agent");
		assert.equal(omp.revives, 1);
		const revived = revivals[0];
		assert.ok(revived);
		assert.deepEqual(noticeKinds(revived), [[sid, "abnormal_return"]]);
		assert.equal(first.sent.length, 0, "nothing went to the parked activation");
	});

	it("a parked agent is not revived by program status done/blocked or a notification, but by a program status error", {
		timeout: 15_000,
	}, async () => {
		const first = await started();
		const terminal = await startProtocolTerminal(first);
		try {
			await park(first);
			const revivals: Harness[] = [];
			omp.reviver = async () => {
				revivals.push(await started());
			};
			assert.ok(await protocolBlocked(first, terminal.sid), "the done, notification and blocked sequences were processed");
			await quiet();
			assert.equal(omp.revives, 0);
			assert.equal(first.sent.length, 0);
			terminal.go();
			assert.ok(await waitFor(() => (revivals[0]?.sent.length ?? 0) > 0, 2000), "the error reached the revived agent");
			assert.equal(omp.revives, 1);
			const revived = revivals[0];
			assert.ok(revived);
			assert.deepEqual(noticeKinds(revived), [[terminal.sid, "program_status"]]);
			assert.deepEqual(programStatusOf(revived), ["error", "claude", "boom"]);
			await quiet();
			assert.equal(revived.sent.length, 1);
			assert.equal(first.sent.length, 0, "nothing went to the parked activation");
		} finally {
			terminal.cleanup();
		}
	});

	it("end when omp releases the parked agent", async () => {
		const first = await started();
		const { pid } = await startBackground(first, "trap '' TERM; sleep 300");
		await park(first);
		assert.equal(parkedRuntimes().size, 1);
		omp.release();
		await parkedRuntimes().settled();
		assert.equal(alive(pid), false, "the release killed it, escalating past SIGTERM");
		assert.equal(parkedRuntimes().size, 0);
	});

	it("an idle adopted agent gets no turn from a normal exit wake, and one from an abnormal return", async () => {
		const first = await started();
		omp.adopted = true;
		const normal = await startBackground(first, "sleep 0.3", { on_exit: "wake" });
		await waitFor(async () => (await listed(first, normal.sid))?.running === false);
		await settle();
		assert.equal(first.sent.length, 0);
		const problem = await startBackground(first, "sleep 0.3; exit 3");
		assert.ok(await waitFor(() => first.sent.length > 0), "the abnormal return woke the agent");
		assert.deepEqual(noticeKinds(first), [[problem.sid, "abnormal_return"]]);
	});

	it("an idle adopted agent gets no turn from program status done/blocked or a notification, and one from a program status error", {
		timeout: 15_000,
	}, async () => {
		const first = await started();
		omp.adopted = true;
		const terminal = await startProtocolTerminal(first);
		try {
			assert.ok(await protocolBlocked(first, terminal.sid), "the done, notification and blocked sequences were processed");
			await quiet();
			assert.equal(first.sent.length, 0);
			terminal.go();
			assert.ok(await waitFor(() => first.sent.length > 0, 2000), "the program status error woke the agent");
			assert.deepEqual(noticeKinds(first), [[terminal.sid, "program_status"]]);
			assert.deepEqual(programStatusOf(first), ["error", "claude", "boom"]);
			await quiet();
			assert.equal(first.sent.length, 1);
		} finally {
			terminal.cleanup();
		}
	});
});
