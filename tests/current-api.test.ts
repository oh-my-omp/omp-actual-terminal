import assert from "node:assert/strict";
import test from "node:test";
import { ExtensionRuntime, loadExtensionFromFactory } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/loader";
import type { ExtensionRuntime as RuntimeActions } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/types";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { EventBus } from "@oh-my-pi/pi-coding-agent/utils/event-bus";
import { activate } from "../src/index.ts";
import { stubExtensionApi, stubExtensionContext } from "../src/omomp-shared/host-stub.ts";
import { MAIN_AGENT, OmpAgents, uiContext } from "./harness.ts";
import { stubBoundSession, stubTerminalHost } from "./stub-shell.ts";

test("session startup preserves builtin bash without a keep-builtin-bash flag", async () => {
	const cwd = process.cwd();
	const sessionManager = SessionManager.inMemory(cwd);
	const host = stubTerminalHost({}, stubBoundSession(sessionManager));
	let active = ["bash", "read", "terminal_steps"];
	const runtime: RuntimeActions = new ExtensionRuntime();
	runtime.getActiveTools = () => active;
	runtime.setActiveTools = async (names) => {
		active = names;
	};
	const { handlers, flags } = await loadExtensionFromFactory(
		(pi) => {
			pi.getFlag = () => assert.fail("startup must not require a builtin-bash flag");
			activate(pi, () => "dark", host, new OmpAgents().host);
		},
		cwd,
		new EventBus(),
		runtime,
		"omp-actual-terminal",
	);
	let widgetReads = 0;
	const ui = uiContext();
	const setWidget = ui.setWidget;
	Object.defineProperty(ui, "setWidget", {
		get() {
			widgetReads++;
			return setWidget;
		},
	});
	const ctx = stubExtensionContext({ mode: "print", hasUI: false, agent: MAIN_AGENT, cwd, sessionManager, ui });
	const start = handlers.get("session_start");
	const shutdown = handlers.get("session_shutdown");
	assert.ok(start?.length);
	assert.ok(shutdown?.length);
	try {
		for (const handler of start) await handler({ type: "session_start" }, ctx);
		assert.equal(flags.has("keep-builtin-bash"), false);
		assert.equal(widgetReads, 0, "no widget work or legacy capability probes with no sessions");
		assert.deepEqual(active, ["bash", "read", "terminal_steps"]);
		assert.ok(handlers.has("agent_start"));
		assert.ok(handlers.has("agent_end"));
		assert.ok(handlers.has("session_stop"));
		assert.equal(handlers.has("agent_settled"), false);
	} finally {
		for (const handler of shutdown) await handler({ type: "session_shutdown" }, ctx);
	}
});

test("a rejected run-event registration fails activation rather than selecting a legacy fallback", () => {
	const pi = stubExtensionApi({
		events: new EventBus(),
		registerTool: () => {},
		registerCommand: () => {},
		registerFlag: () => {},
		registerMessageRenderer: () => {},
		on: (event) => {
			if (event === "agent_end") throw new Error("registration rejected");
		},
	});
	assert.throws(() => activate(pi, () => "dark", stubTerminalHost(), new OmpAgents().host), /registration rejected/);
});
