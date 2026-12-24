import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { InternalUrlRouter } from "@oh-my-pi/pi-coding-agent/internal-urls";
import { closeRecord, newTerminalId, openRecord, recordPlace } from "../src/terminal-record.ts";
import { dropOpen, holdOpen } from "../src/terminal-resource.ts";
import { TerminalScreen } from "../src/terminal-screen.ts";
import { initializeTerminalUrls, parseInternalUrlRouterHost } from "../src/terminal-url.ts";

const UNKNOWN_TERMINAL = "0123456789abcdef";

describe("term:// registration", () => {
	beforeEach(() => {
		InternalUrlRouter.resetForTests();
	});

	afterAll(() => {
		InternalUrlRouter.resetForTests();
	});

	test("a host whose internal-urls module lacks InternalUrlRouter.instance fails with a requalify error", () => {
		expect(() => parseInternalUrlRouterHost({})).toThrow("internal-urls lacks InternalUrlRouter.instance");
		expect(() => parseInternalUrlRouterHost({ InternalUrlRouter: class {} })).toThrow("internal-urls lacks InternalUrlRouter.instance");
	});

	test("an in-process reload replaces the handler a version before the shared copy registered", async () => {
		const old = { [Symbol.for("omp-actual-terminal.term-handler")]: true, scheme: "term", spec: {} };
		InternalUrlRouter.instance().register(old);
		await initializeTerminalUrls();
		const now = InternalUrlRouter.instance().getHandler("term");
		expect(now).toBeDefined();
		expect(now).not.toBe(old);
	});

	test("a reload replaces the handler this version registered", async () => {
		await initializeTerminalUrls();
		const first = InternalUrlRouter.instance().getHandler("term");
		await initializeTerminalUrls();
		expect(InternalUrlRouter.instance().getHandler("term")).not.toBe(first);
	});

	test("a term:// handler another plugin registered is refused and kept", async () => {
		const foreign = { scheme: "term", spec: {} };
		InternalUrlRouter.instance().register(foreign);
		await expect(initializeTerminalUrls()).rejects.toThrow("term:// belongs to another handler");
		expect(InternalUrlRouter.instance().getHandler("term")).toBe(foreign);
	});

	test("writes reach the terminal the address names: its owner only, and only while it is open", async () => {
		await initializeTerminalUrls();
		const router = InternalUrlRouter.instance();
		const handler = router.getHandler("term");
		expect(handler).toBeDefined();
		const probe = newTerminalId();
		expect(handler.promptReference?.()).toContain("write term://<terminal_id>/kill");
		expect(handler.spec.write?.via).toBe("handler");
		expect(handler.spec.write?.payload).toBe("verbatim");
		expect(handler.spec.write?.scope).toBe("workspace");
		expect(handler.spec.write?.tier(new URL(`term://${probe}/kill`), "", undefined)).toBe("exec");
		expect(handler.spec.write?.cancels?.(new URL(`term://${probe}`))).toBe(false);
		expect(handler.spec.write?.cancels?.(new URL(`term://${probe}/kill`))).toBe(true);
		expect(handler.spec.write?.cancels?.(new URL(`term://${probe}/monitor`))).toBe(true);
		expect(handler.spec.write?.cancels?.(new URL(`term://${probe}/on_exit`))).toBe(false);

		const screen = new TerminalScreen(40, 5, () => {});
		const id = newTerminalId();
		const url = `term://${id}`;
		const owner = { session: { getAgentId: () => "Main" } };
		const otherAgent = { session: { getAgentId: () => "Kid" } };
		const calls = [];
		const record = {
			id,
			agentId: "Main",
			title: "shell",
			command: "bash",
			cwd: "/",
			shell: "bash",
			ompPid: process.pid,
			startedAt: Date.now(),
			state: { kind: "open" },
		};
		const place = recordPlace(null, "");
		await openRecord(place, record);
		holdOpen({
			id,
			agentId: "Main",
			project: () => screen.project(),
			operations: {
				writeStdin: async (content) => {
					calls.push(["stdin", content]);
					return { text: "[still running]", isError: false };
				},
				kill: async (signal) => {
					calls.push(["kill", signal]);
					return { text: "[killed]", killed: true };
				},
				setOnExit: (policy) => {
					calls.push(["on_exit", policy]);
					return `on_exit policy=${policy}`;
				},
				cancelMonitor: () => {
					calls.push(["monitor"]);
					return "cancelled";
				},
			},
		});
		try {
			await expect(router.resolve(`${url}/kill`)).rejects.toThrow(/write-only/);
			await expect(router.resolve(`${url}/on_exit`)).rejects.toThrow(/write-only/);
			await expect(router.resolve(`${url}/monitor`)).rejects.toThrow(/write-only/);
			expect((await router.write(url, "echo hello", owner))?.isError).toBeUndefined();
			await router.write(`${url}/kill`, "SIGINT", owner);
			await router.write(`${url}/kill?signal=SIGKILL`, "", owner);
			await router.write(`${url}/on_exit`, "wake", owner);
			await router.write(`${url}/monitor`, "cancel", owner);
			await expect(router.write(`${url}/on_exit`, "bad", owner)).rejects.toThrow(/requires content "wake" or "none"/);
			await expect(router.write(`${url}/monitor`, "start", owner)).rejects.toThrow(/requires content "cancel"/);
			await expect(router.write(url, "echo hello", otherAgent)).rejects.toThrow(`not_terminal_owner: Terminal ${id} belongs to agent Main`);
			await expect(router.write(`${url}/kill`, "SIGINT", otherAgent)).rejects.toThrow(`not_terminal_owner: Terminal ${id}`);
			await expect(router.write(url, "echo hello")).rejects.toThrow(`not_terminal_owner: Terminal ${id}`);
			await expect(router.write(url, "echo hello", { session: {} })).rejects.toThrow(`not_terminal_owner: Terminal ${id}`);
			expect(calls).toEqual([["stdin", "echo hello"], ["kill", "SIGINT"], ["kill", "SIGKILL"], ["on_exit", "wake"], ["monitor"]]);
		} finally {
			dropOpen(id);
			screen.release();
		}
		await closeRecord(place, record, { endedAt: Date.now(), cause: { kind: "exit" }, exitCode: 0, signal: null, failure: null }, undefined);
		await expect(router.write(url, "late", owner)).rejects.toThrow(`terminal_closed: Terminal ${id} is closed`);
		await expect(router.write(url, "late", otherAgent)).rejects.toThrow(`terminal_closed: Terminal ${id}`);
		await expect(router.write(`term://${UNKNOWN_TERMINAL}`, "nobody", owner)).rejects.toThrow(
			`unknown_terminal: This conversation has no terminal ${UNKNOWN_TERMINAL}`,
		);
		await expect(router.write(`term://${UNKNOWN_TERMINAL}`, "nobody")).rejects.toThrow(/unknown_terminal/);
	});
});
