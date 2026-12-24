import { strict as assert } from "node:assert";
import { describe, it, type TestContext } from "node:test";
import type { ExtensionAPI, ExtensionUiHost } from "@oh-my-pi/pi-coding-agent";
import { KeybindingsManager } from "@oh-my-pi/pi-coding-agent/config/keybindings/keybindings";
import type { ExtensionCustomFactory, ExtensionCustomOptions } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/types";
import { isUiNode, type KeyEvent, signal, type UiNode } from "@oh-my-pi/pi-tui";
import { stubExtensionApi, stubExtensionContext } from "../src/omomp-shared/host-stub.ts";
import { IS_WINDOWS } from "../src/shell.ts";
import { KILL_ACTION, mountTerminalHud, TERMINALS_COMMAND } from "../src/tern-terminal-hud.ts";
import { createHarness, type Harness, type HarnessOptions, OmpAgents, subagent, uiContext, waitFor } from "./harness.ts";

interface CustomCall {
	readonly root: UiNode;
	readonly promise: Promise<unknown>;
	readonly resolved: boolean;
}

interface ConsoleView {
	readonly calls: readonly CustomCall[];
	readonly killCalls: readonly string[];
	run(terminalId: string): Promise<void>;
}

function mountConsole(harness: Harness): ConsoleView {
	const calls: CustomCall[] = [];
	const killCalls: string[] = [];
	const commands = new Map<string, Parameters<ExtensionAPI["registerCommand"]>[1]>();
	const terminal = signal({ columns: 100, rows: 50 });
	const host: ExtensionUiHost = {
		requestRender() {},
		size: () => terminal(),
		suspend: (run) => run(),
	};
	const keybindings = KeybindingsManager.inMemory();
	const ui = uiContext({
		custom<T>(factory: ExtensionCustomFactory<T>, _options?: ExtensionCustomOptions): Promise<T> {
			const { promise, resolve } = Promise.withResolvers<T>();
			let resolved = false;
			const done = (result: T): void => {
				resolved = true;
				resolve(result);
			};
			const output = factory(host, ui.theme, keybindings, done);
			assert.equal(output instanceof Promise, false, "the Console builds its view synchronously");
			assert.ok(isUiNode(output), "the Console builds one root node");
			calls.push({
				root: output,
				promise,
				get resolved(): boolean {
					return resolved;
				},
			});
			return promise;
		},
		notify() {},
	});
	const pi = stubExtensionApi({
		registerCommand(name, command) {
			commands.set(name, command);
		},
	});
	mountTerminalHud(pi, harness.activated.store, async (id) => {
		killCalls.push(id);
		return harness.activated.kill(id);
	});
	const command = commands.get(TERMINALS_COMMAND);
	assert.ok(command, "the extension registers its terminals command");
	const unsupported = (): never => assert.fail("the terminals command must not control the host session");
	const ctx = Object.assign(stubExtensionContext({ hasUI: true, ui }), {
		waitForIdle: unsupported,
		newSession: unsupported,
		branch: unsupported,
		navigateTree: unsupported,
		switchSession: unsupported,
		reload: unsupported,
	});
	return {
		calls,
		killCalls,
		async run(terminalId: string): Promise<void> {
			await command.handler(terminalId, ctx);
		},
	};
}

function keyEvent(char: string): KeyEvent {
	if (char === "\r") return { id: "enter", kind: "press", raw: "enter" };
	if (char === " ") return { id: "space", text: " ", kind: "press", raw: " " };
	return { id: char, text: char, kind: "press", raw: char };
}

function typeText(root: UiNode, text: string): void {
	for (const char of text) assert.equal(root.handlers.onKey?.(keyEvent(char)), true, "the Console takes the key");
}

function actionEvent(act: string) {
	return { type: "action", key: "", act, mods: [] } as const;
}

function alive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
}

async function gone(pid: number): Promise<boolean> {
	return waitFor(() => !alive(pid), 5000);
}

async function started(t: TestContext, options: HarnessOptions = {}): Promise<Harness> {
	const harness = await createHarness({ endToolCalls: true, ...options });
	t.after(() => harness.shutdown());
	await harness.start();
	return harness;
}

async function openTerminal(
	harness: Harness,
	command: string,
): Promise<{ readonly id: string; readonly pid: number; readonly output: string }> {
	const { details } = await harness.call("bash", { command, pty: true, yield_time_ms: 300 });
	assert.equal(details.running, true, details.output);
	const id = details.terminal_id;
	assert.ok(id !== undefined);
	const listed = (await harness.call("list_sessions", {})).details.sessions.find((entry) => entry.terminal_id === id);
	assert.ok(listed?.pid !== undefined);
	return { id, pid: listed.pid, output: details.output };
}

async function screenShows(harness: Harness, id: string, needle: string): Promise<void> {
	const text = (): string => harness.activated.store().get(id)?.liveSnapshot()?.text ?? "";
	assert.ok(await waitFor(() => text().includes(needle), 4000), text());
}

describe("a person's Console paths", { skip: IS_WINDOWS }, () => {
	it("types into a main agent's terminal and ends it with End", async (t) => {
		const h = await started(t);
		const { id, pid } = await openTerminal(h, `read -r line; printf 'heard:%s\\n' "$line"; cat`);
		const view = mountConsole(h);
		await view.run(id);
		const [call] = view.calls;
		assert.ok(call, "the terminal's Console opened");

		typeText(call.root, "main-person\r");
		await screenShows(h, id, "heard:main-person");

		call.root.handlers.onAction?.(KILL_ACTION, actionEvent(KILL_ACTION));
		assert.ok(await waitFor(() => call.resolved, 4000), "End closes the Console once the terminal leaves the store");
		await call.promise;
		assert.deepEqual(view.killCalls, [id]);
		assert.ok(await gone(pid), "End ends the terminal's process");
		assert.deepEqual((await h.call("list_sessions", {})).details.sessions, []);
	});

	it("types into a subagent's terminal and ends it with End without the owner check", async (t) => {
		const omp = new OmpAgents();
		omp.launch("Kid");
		const main = await started(t, { omp });
		const kid = await started(t, { omp, agent: subagent("Kid") });
		const { id, pid } = await openTerminal(kid, `read -r line; printf 'heard:%s\\n' "$line"; cat`);
		const owned = /not_terminal_owner: .*agent Kid/;
		await assert.rejects(main.call("write_stdin", { terminal_id: id, chars: "tool\r" }), owned);
		await assert.rejects(main.call("kill_session", { terminal_id: id }), owned);

		const mainView = mountConsole(main);
		const kidView = mountConsole(kid);
		await mainView.run(id);
		const [call] = mainView.calls;
		assert.ok(call, "the subagent terminal's Console opened in the person's UI");

		typeText(call.root, "kid-person\r");
		await screenShows(kid, id, "heard:kid-person");

		call.root.handlers.onAction?.(KILL_ACTION, actionEvent(KILL_ACTION));
		assert.ok(await waitFor(() => call.resolved, 4000), "End closes the Console once the subagent terminal leaves its owner's store");
		await call.promise;
		assert.deepEqual(kidView.killCalls, [id], "the owner activation's kill runs");
		assert.deepEqual(mainView.killCalls, [], "the main activation did not end another agent's terminal");
		assert.ok(await gone(pid), "End ends the subagent terminal's process");
		assert.equal(kid.activated.store().get(id), undefined);
	});
});
