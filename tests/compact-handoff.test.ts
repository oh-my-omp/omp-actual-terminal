import { beforeEach, describe, expect, test } from "bun:test";
import { createFileOps, DEFAULT_COMPACTION_SETTINGS } from "@oh-my-pi/pi-agent-core/compaction";
import type { ExtensionEvent } from "@oh-my-pi/pi-coding-agent";
import { ExtensionRuntime, loadExtensionFromFactory } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/loader";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { EventBus } from "@oh-my-pi/pi-coding-agent/utils/event-bus";
import type { PtySessionSource } from "../src/compact-handoff-wiring.ts";
import {
	COMPACT_HANDOFF_SOURCE,
	createCompactNoticeSender,
	formatPtySessionsSnapshot,
	registerActualTerminalCompactHandoff,
} from "../src/compact-handoff-wiring.ts";
import {
	enterCompactionBarrier,
	getSharedCompactCoordinator,
	isCompacting,
	releaseCompactionBarrier,
} from "../src/omomp-shared/compact-handoff.ts";
import { stubExtensionContext } from "../src/omomp-shared/host-stub.ts";
import type { NoticeMessage } from "../src/terminal-notice.ts";
import { MAIN_AGENT } from "./harness.ts";

const preview: PtySessionSource = {
	id: "bg_1",
	title: "astro preview 4391",
	displayCommand: "node_modules/.bin/astro preview --port 4391",
	cwd: "/repo/site",
	hasExited: false,
	exitCode: null,
	pid: 4242,
	terminalUrl: "term://bg_1-astro",
	logPath: "/tmp/omp-actual-terminal-1.log",
};
const build: PtySessionSource = {
	id: "bg_2",
	title: "build check",
	displayCommand: "bun run build",
	cwd: "/repo",
	hasExited: true,
	exitCode: 0,
	pid: 4243,
	terminalUrl: "term://bg_2-build",
	logPath: "/tmp/omp-actual-terminal-2.log",
};

async function handoff(terminals: PtySessionSource[]) {
	const sessionManager = SessionManager.inMemory("/repo");
	const cwd = sessionManager.getCwd();
	const ctx = stubExtensionContext({ cwd, sessionManager, model: undefined, agent: MAIN_AGENT });
	const extension = await loadExtensionFromFactory(
		(pi) => registerActualTerminalCompactHandoff(pi, () => terminals),
		cwd,
		new EventBus(),
		new ExtensionRuntime(),
		"omp-actual-terminal",
	);
	const emit = async (event: ExtensionEvent) => {
		const handlers = extension.handlers.get(event.type);
		if (!handlers?.length) throw new Error(`No handler registered for ${event.type}`);
		const results: unknown[] = [];
		for (const handler of handlers) {
			const result: unknown = await handler(event, ctx);
			if (result !== undefined) results.push(result);
		}
		return results;
	};
	const firstKeptEntryId = sessionManager.appendMessage({ role: "user", content: "continue", timestamp: 1 });
	return {
		sessionManager,
		firstKeptEntryId,
		emit,
		compacting: () => emit({ type: "session.compacting", messages: [], sessionId: sessionManager.getSessionId() }),
		commit: async (tokensBefore: number) => {
			const id = sessionManager.appendCompaction("summary", undefined, firstKeptEntryId, tokensBefore);
			const entry = sessionManager.getEntry(id);
			if (entry?.type !== "compaction") throw new Error(`Missing compaction ${id}`);
			await emit({ type: "session_compact", compactionEntry: entry, fromExtension: false });
		},
		start: () => emit({ type: "before_agent_start", reason: "prompt", prompt: "continue", systemPrompt: [] }),
	};
}

function expectClaim(results: unknown[], claim: RegExp | string) {
	expect(results).toHaveLength(1);
	const matcher = typeof claim === "string" ? expect.stringContaining(claim) : expect.stringMatching(claim);
	expect(results).toHaveProperty("0.context", expect.arrayContaining([matcher]));
}

function notice(label: string): NoticeMessage {
	return { content: `notice:${label}`, details: { notices: [] } };
}

beforeEach(() => {
	getSharedCompactCoordinator().resetForTest();
});

describe("omp-actual-terminal compact handoff", () => {
	test("Plane 1 notice barrier holds omp-actual-terminal-notice while compacting and sends the held notices in order as one message after commit/abort", () => {
		const sm = SessionManager.inMemory("/repo");
		let now = 1000;
		const sent: string[] = [];
		const sender = createCompactNoticeSender({
			sendImmediate: (m) => sent.push(m.content),
			sessionManager: () => sm,
			nowFn: () => now,
		});
		sender.send(notice("idle-1"));
		expect(sent).toEqual(["notice:idle-1"]);
		expect(sender.queuedCount()).toBe(0);
		enterCompactionBarrier(sm);
		expect(isCompacting(sm)).toBe(true);
		sender.send(notice("exit_wake"));
		sender.send(notice("monitor_match"));
		expect(sent).toEqual(["notice:idle-1"]);
		expect(sender.queuedCount()).toBe(2);
		now++;
		releaseCompactionBarrier(sm);
		expect(isCompacting(sm)).toBe(false);
		expect(sent).toEqual(["notice:idle-1", "notice:exit_wake\n\nnotice:monitor_match"]);
		expect(sender.queuedCount()).toBe(0);
		enterCompactionBarrier(sm);
		sender.send(notice("stale-before-switch"));
		expect(sender.queuedCount()).toBe(1);
		sender.clearQueued();
		now++;
		releaseCompactionBarrier(sm);
		expect(sent).toEqual(["notice:idle-1", "notice:exit_wake\n\nnotice:monitor_match"]);
	});

	test("a notice due in the millisecond a notice message went out waits for a later millisecond, so omp stamps every notice message apart", () => {
		const sm = SessionManager.inMemory("/repo");
		let now = 1000;
		const retries: Array<() => void> = [];
		const sent: Array<{ at: number; content: string }> = [];
		const sender = createCompactNoticeSender({
			sendImmediate: (m) => sent.push({ at: now, content: m.content }),
			sessionManager: () => sm,
			nowFn: () => now,
			setTimeoutFn: (retry) => retries.push(retry),
		});
		enterCompactionBarrier(sm);
		sender.send(notice("abnormal_return"));
		releaseCompactionBarrier(sm);
		sender.send(notice("exit_wake"));
		sender.send(notice("monitor_match"));
		expect(sent).toEqual([{ at: 1000, content: "notice:abnormal_return" }]);
		expect(sender.queuedCount()).toBe(2);
		expect(retries).toHaveLength(1);

		// A retry that runs in the same millisecond holds the notices for another.
		retries.shift()?.();
		expect(sent).toHaveLength(1);
		expect(retries).toHaveLength(1);

		now++;
		retries.shift()?.();
		now++;
		sender.send(notice("monitor_end"));
		expect(sent).toEqual([
			{ at: 1000, content: "notice:abnormal_return" },
			{ at: 1001, content: "notice:exit_wake\n\nnotice:monitor_match" },
			{ at: 1002, content: "notice:monitor_end" },
		]);
		expect(retries).toHaveLength(0);
	});

	test("a notice due in the millisecond a send that spanned milliseconds returned waits for a later one", () => {
		let now = 1000;
		const retries: Array<() => void> = [];
		const sent: Array<{ at: number; content: string }> = [];
		const sender = createCompactNoticeSender({
			// omp stamps the message late in a call that returns a millisecond after it started.
			sendImmediate: (m) => {
				now++;
				sent.push({ at: now, content: m.content });
			},
			sessionManager: () => undefined,
			nowFn: () => now,
			setTimeoutFn: (retry) => retries.push(retry),
		});
		sender.send(notice("abnormal_return"));
		sender.send(notice("exit_wake"));
		expect(sent).toEqual([{ at: 1001, content: "notice:abnormal_return" }]);
		expect(retries).toHaveLength(1);

		now++;
		retries.shift()?.();
		expect(sent).toEqual([
			{ at: 1001, content: "notice:abnormal_return" },
			{ at: 1003, content: "notice:exit_wake" },
		]);
	});

	test("Plane 2B emits inactiveClaim when SessionStore is empty and emits claim + delta-stream PTY table when active", async () => {
		const terminals: PtySessionSource[] = [];
		const h = await handoff(terminals);
		const empty = await h.compacting();
		expect(getSharedCompactCoordinator().getLastPrepared(h.sessionManager)?.inactiveStatefulPluginIds).toContain("omp-actual-terminal");
		expectClaim(
			empty,
			/^harness-provided \[omp-actual-terminal\].*Zero live PTY terminals exist at compaction.*source="omp-actual-terminal\/sessions".*NEVER list historical prefix terminal[^\n]*$(?![\s\S])/,
		);
		await h.commit(100000);
		expect(await h.start()).toEqual([]);

		terminals.push(preview, build);
		await h.emit({ type: "auto_compaction_start", reason: "threshold", action: "remote" });
		expect(isCompacting(h.sessionManager)).toBe(true);
		const active = await h.compacting();
		expectClaim(active, "[omp-actual-terminal]");
		expectClaim(active, `source="${COMPACT_HANDOFF_SOURCE}"`);
		expectClaim(active, "2 terminal(s): 1 running, 1 exited");
		await h.commit(450000);
		expect(isCompacting(h.sessionManager)).toBe(false);
		const results = await h.start();
		expect(results).toHaveLength(1);
		expect(results).toHaveProperty("0.message.content", expect.stringContaining(`<system-reminder source="${COMPACT_HANDOFF_SOURCE}">`));
		expect(results).toHaveProperty(
			"0.message.content",
			expect.stringContaining("[Authoritative PTY Terminal Table — omp-actual-terminal]"),
		);
		expect(results).toHaveProperty("0.message.content", expect.stringContaining("bg_1 [running] pid=4242 term://bg_1-astro"));
		expect(results).toHaveProperty("0.message.content", expect.stringContaining("bg_2 [exited(0)] pid=4243 term://bg_2-build"));
		expect(results).toHaveProperty("0.message.content", expect.stringContaining("/tmp/omp-actual-terminal-1.log"));
	});

	test("PTY table rows keep a title and command byte for byte apart from whitespace", () => {
		const formatted = formatPtySessionsSnapshot({
			sessions: [
				{
					jobId: "echo",
					title: "red  \u001b[31mtitle",
					command: "echo\n\u001b[31mred",
					cwd: "/repo",
					status: "running",
					exitCode: null,
					pid: 100,
					terminalUrl: undefined,
					logPath: "/tmp/a.log",
				},
			],
		});
		expect(formatted).toContain("| red \u001b[31mtitle | cwd=/repo | cmd=`echo \u001b[31mred` |");
	});

	test("Plane 2B before_agent_start reads live SessionStore state when PTY exits during compaction", async () => {
		const terminals = [preview];
		const h = await handoff(terminals);
		await h.emit({
			type: "session_before_compact",
			preparation: {
				firstKeptEntryId: h.firstKeptEntryId,
				messagesToSummarize: [],
				turnPrefixMessages: [],
				recentMessages: [],
				isSplitTurn: false,
				tokensBefore: 450000,
				fileOps: createFileOps(),
				settings: DEFAULT_COMPACTION_SETTINGS,
			},
			branchEntries: h.sessionManager.getBranch(),
			signal: new AbortController().signal,
		});
		expect(isCompacting(h.sessionManager)).toBe(true);
		expectClaim(await h.compacting(), "1 terminal(s): 1 running, 0 exited");
		terminals[0] = { ...preview, hasExited: true, exitCode: 0 };
		await h.commit(450000);
		const results = await h.start();
		expect(results).toHaveLength(1);
		expect(results).toHaveProperty("0.message.content", expect.stringContaining(`<system-reminder source="${COMPACT_HANDOFF_SOURCE}">`));
		expect(results).toHaveProperty("0.message.content", expect.stringContaining("bg_1 [exited(0)]"));
		expect(results).not.toHaveProperty("0.message.content", expect.stringContaining("bg_1 [running]"));
	});
});
