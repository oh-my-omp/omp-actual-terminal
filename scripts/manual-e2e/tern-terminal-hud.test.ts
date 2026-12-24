import assert from "node:assert/strict";
import { describe, it, type TestContext } from "node:test";
import type { ExtensionAPI, ExtensionUiHost } from "@oh-my-pi/pi-coding-agent";
import { KeybindingsManager } from "@oh-my-pi/pi-coding-agent/config/keybindings/keybindings";
import type { ExtensionCustomFactory, ExtensionCustomOptions } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/types";
import { isUiNode, type KeyEvent, setNativeRenderingForTest, signal, type UiNode } from "@oh-my-pi/pi-tui";
import { renderBlock } from "@oh-my-pi/pi-tui/term/render";
import { loadThemeSync } from "@oh-my-pi/pi-tui/theme/loader";
import { importHostConsole } from "../../src/host-internals.ts";
import { stubExtensionApi, stubExtensionContext } from "../../src/omomp-shared/host-stub.ts";
import { ExecSession } from "../../src/session.ts";
import { SessionStore } from "../../src/session-store.ts";
import {
	consoleGrid,
	consoleHead,
	KILL_ACTION,
	LEAVE_ACTION,
	mountTerminalHud,
	openTerminalConsole,
	TERMINALS_COMMAND,
} from "../../src/tern-terminal-hud.ts";
import { type Notification, uiContext } from "../../tests/harness.ts";

function properties(node: UiNode): Readonly<Record<string, unknown>> {
	return { ...node.props() };
}

function children(node: UiNode): UiNode[] {
	return [...node.children()];
}

function walk(node: UiNode): UiNode[] {
	return [node, ...children(node).flatMap(walk)];
}

function buttons(node: UiNode): string[] {
	return walk(node)
		.filter((child) => child.kind === "button")
		.map((button) => {
			const actions = properties(button).actions;
			assert.ok(typeof actions === "object" && actions !== null && "click" in actions, "a button carries its click action");
			return String(actions.click);
		});
}

function headSpans(node: UiNode): unknown {
	const first = children(node)[0];
	assert.ok(first, "the ANSI Console draws its head first");
	assert.equal(first.kind, "text");
	return properties(first).spans;
}

function screen(node: UiNode): UiNode {
	const found = walk(node).find((child) => child.kind === "ansi");
	assert.ok(found, "the Console shows the terminal's screen");
	return found;
}

function screenText(node: UiNode): string {
	const text = properties(screen(node)).text;
	assert.ok(typeof text === "string", "the screen is drawn as text");
	return text;
}

function actionEvent(act: string) {
	return { type: "action", key: "", act, mods: [] } as const;
}

function keyEvent(id: string, text?: string): KeyEvent {
	return text === undefined ? { id, kind: "press", raw: id } : { id, text, kind: "press", raw: text };
}

function typeKeys(root: UiNode, text: string): void {
	for (const char of text) {
		const key = char === "\r" ? keyEvent("enter") : char === " " ? keyEvent("space") : keyEvent(char, char);
		assert.equal(root.handlers.onKey?.(key), true, "the Console takes the key");
	}
}

function waitFor(
	condition: () => boolean,
	subscribe: (listener: () => void) => () => void,
	message: string | (() => string),
): Promise<void> {
	if (condition()) return Promise.resolve();
	const { promise, resolve, reject } = Promise.withResolvers<void>();
	const timeout = AbortSignal.timeout(8000);
	const failed = () => {
		unsubscribe();
		reject(new Error(typeof message === "string" ? message : message()));
	};
	const changed = () => {
		if (!condition()) return;
		unsubscribe();
		timeout.removeEventListener("abort", failed);
		resolve();
	};
	const unsubscribe = subscribe(changed);
	timeout.addEventListener("abort", failed, { once: true });
	changed();
	return promise;
}

function screenShows(session: ExecSession, needle: string): Promise<void> {
	return waitFor(
		() => session.styledScreen()?.text.includes(needle) === true,
		(listener) => session.onScreenChange(listener),
		() => `screen shows ${needle}; screen is ${JSON.stringify(session.styledScreen()?.text)}`,
	);
}

interface CustomCall {
	readonly root: UiNode;
	readonly promise: Promise<unknown>;
	readonly options: ExtensionCustomOptions | undefined;
	readonly resolved: boolean;
}

let nextActivation = 0;

function mountHud(t: TestContext, hasUI = true) {
	const store = new SessionStore({ maxSessions: 20, lruProtectedCount: 0 });
	const calls: CustomCall[] = [];
	const killCalls: string[] = [];
	const sessions: ExecSession[] = [];
	const notices: Notification[] = [];
	const selects: { readonly title: string; readonly options: string[] }[] = [];
	let pick: (options: string[]) => string | undefined = () => undefined;
	const commands = new Map<string, Parameters<ExtensionAPI["registerCommand"]>[1]>();
	const prefix = `bg_${++nextActivation}_`;
	let nextSpawnId = 1;
	const terminal = signal({ columns: 100, rows: 50 });
	const host: ExtensionUiHost = {
		requestRender() {},
		size: () => terminal(),
		suspend: (run) => run(),
	};
	const keybindings = KeybindingsManager.inMemory();
	const ui = uiContext({
		custom<T>(factory: ExtensionCustomFactory<T>, options?: ExtensionCustomOptions): Promise<T> {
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
				options,
				get resolved(): boolean {
					return resolved;
				},
			});
			return promise;
		},
		async select(title, items) {
			const options = items.map((item) => {
				if (typeof item !== "string") assert.fail("expected a terminal label");
				return item;
			});
			selects.push({ title, options });
			return pick(options);
		},
		notify(message, type) {
			notices.push({ message, type });
		},
	});
	const unsupported = (): never => assert.fail("the terminals command must not control the host session");
	const ctx = Object.assign(stubExtensionContext({ hasUI, ui }), {
		waitForIdle: unsupported,
		newSession: unsupported,
		branch: unsupported,
		navigateTree: unsupported,
		switchSession: unsupported,
		reload: unsupported,
	});
	const pi = stubExtensionApi({
		registerCommand(name, command) {
			commands.set(name, command);
		},
	});
	mountTerminalHud(
		pi,
		() => store,
		async (id) => {
			killCalls.push(id);
			const session = store.get(id);
			assert.ok(session, "kill targets a stored real session");
			const ended = waitFor(
				() => session.hasExited,
				(listener) => session.onExit(listener),
				"killed child exits",
			);
			session.terminate("SIGKILL");
			await ended;
			store.remove(id);
			return true;
		},
	);
	const command = commands.get(TERMINALS_COMMAND);
	assert.ok(command, "the extension registers its terminals command");

	t.after(async () => {
		for (const call of calls) call.root.handlers.onAction?.(LEAVE_ACTION, actionEvent(LEAVE_ACTION));
		for (const session of sessions) session.terminate("SIGKILL");
		await Promise.all(
			sessions.map((session) =>
				waitFor(
					() => session.hasExited,
					(listener) => session.onExit(listener),
					"all test children exited",
				),
			),
		);
		await Promise.all(sessions.map((session) => session.release()));
		for (const session of sessions) store.remove(session.id);
	});

	return {
		store,
		calls,
		killCalls,
		notices,
		selects,
		command,
		ui,
		choose(choice: (options: string[]) => string | undefined) {
			pick = choice;
		},
		run(args: string): Promise<void> {
			return command.handler(args, ctx);
		},
		resize(columns: number, rows: number) {
			terminal.set({ columns, rows });
		},
		open(id: string): CustomCall {
			assert.equal(openTerminalConsole(id, ui), true, "the terminal's Console opens");
			const call = calls.at(-1);
			assert.ok(call, "the Console asked the UI to show its view");
			assert.deepEqual(call.options, { overlay: true });
			return call;
		},
		spawn(command = [process.execPath, "-e", "process.stdin.resume()"], size = { cols: 80, rows: 24 }): ExecSession {
			const session = ExecSession.spawn(`${prefix}${nextSpawnId++}`, {
				title: "Test terminal",
				agentId: "Main",
				records: () => ({ kind: "memory", conversation: "" }),
				shell: "test",
				command,
				cwd: process.cwd(),
				env: process.env,
				...size,
			});
			sessions.push(session);
			assert.equal(session.failureMessage, null, "child spawn succeeds");
			store.insert(session);
			return session;
		},
	};
}

const SIZER = [
	process.execPath,
	"-e",
	[
		"process.stdin.setRawMode(true)",
		"const size = () => [process.stdout.rows, process.stdout.columns].join(' ')",
		"process.stdout.on('resize', () => process.stdout.write('resized ' + size() + '\\n'))",
		"let pending = ''",
		"process.stdin.on('data', (data) => { const lines = (pending + data).split('\\r'); pending = lines.pop(); for (const line of lines) process.stdout.write('got ' + line + ' size ' + size() + '\\n') })",
		"process.stdout.write('ready\\n')",
	].join("; "),
];

const KEYS = [
	process.execPath,
	"-e",
	[
		"process.stdin.setRawMode(true)",
		"let received = 0",
		"process.stdin.on('data', (data) => process.stdout.write('keys:' + (received += data.length) + '\\n'))",
		"process.stdout.write('keys-ready\\n')",
	].join("; "),
];

const encoder = new TextEncoder();

function paintedRows(root: UiNode): string[] {
	return renderBlock(root, 100, { theme: loadThemeSync("dark") }).rows.map((row) => Bun.stripANSI(row).trimEnd());
}

function assertTailInView(rows: readonly string[], footer: readonly string[]): void {
	assert.ok(rows.length <= 50, `the Console fits the 50-row screen; it paints ${rows.length} rows`);
	const newest = rows.indexOf("line 200");
	assert.ok(newest >= 0, "the newest line is on screen");
	assert.equal(rows.includes("line 1"), false, "the oldest line gives way to the newest");
	const count = rows.findIndex((row) => /^… \d+ more lines$/.test(row));
	assert.ok(count >= 0 && count < newest, "a row above the newest lines says how many earlier lines are hidden");
	assert.ok(
		rows.some((row) => footer.every((label) => row.includes(label))),
		`${footer.join(", ")} stay on screen`,
	);
}

describe("Console node structure", () => {
	it("heads the ANSI Console with its first row", async (t) => {
		const h = mountHud(t);
		const session = h.spawn();
		const { root } = h.open(session.id);
		assert.equal(root.kind, "col");
		assert.deepEqual(headSpans(root), [
			{ t: "Console · ", s: "muted" },
			{ t: `${session.id} ` },
			{ t: "Test terminal" },
			{ t: "  " },
			{ t: "running", s: "accent" },
		]);
		assert.deepEqual(buttons(root), [KILL_ACTION, LEAVE_ACTION]);
	});

	it("takes the card of omp's own Console in Tern: its sheet, title line, buttons and grid", async (t) => {
		setNativeRenderingForTest(true);
		t.after(() => setNativeRenderingForTest(false));
		const hostConsole = await importHostConsole();
		if (typeof hostConsole === "string") assert.fail(hostConsole);
		const h = mountHud(t);
		const session = h.spawn();
		const call = h.open(session.id);
		const { role, anchor, size } = properties(call.root);
		assert.equal(call.root.kind, "overlay");
		assert.deepEqual({ role, anchor, size }, { role: "omp.overlay.console", anchor: "top", size: "lg" });
		const roles = walk(call.root).map((node) => properties(node).role);
		assert.ok(roles.includes("omp.console.head") && roles.includes("omp.console.command"));
		const texts = walk(call.root).map((node) => properties(node).text);
		assert.ok(texts.includes(`${session.id} Test terminal`), JSON.stringify(texts));
		assert.deepEqual(buttons(call.root), [LEAVE_ACTION, KILL_ACTION]);
		const { cols, rows } = session.styledScreen()?.view ?? {};
		assert.deepEqual({ cols, rows }, hostConsole.gridFor(100, 50));

		session.terminate("SIGKILL");
		await waitFor(
			() => session.hasExited,
			(listener) => session.onExit(listener),
			"the child exits",
		);
		assert.deepEqual(buttons(call.root), [LEAVE_ACTION], "a finished terminal can only be left");
		call.root.handlers.onAction?.(LEAVE_ACTION, actionEvent(LEAVE_ACTION));
		await call.promise;
	});
});

describe("Console with real terminals", () => {
	it("sends typed keys and pastes to the running terminal", async (t) => {
		const h = mountHud(t);
		const session = h.spawn(KEYS);
		await screenShows(session, "keys-ready");
		const root = h.open(session.id).root;

		typeKeys(root, "hi\r");
		assert.equal(root.handlers.onPaste?.({ text: "p" }), true, "the Console takes the paste");
		await screenShows(session, "keys:4");
		assert.match(screenText(root), /keys:4/);
	});

	it("shows output written after opening and re-grids the terminal when the screen resizes", async (t) => {
		const h = mountHud(t);
		const session = h.spawn(SIZER);
		await screenShows(session, "ready");
		const root = h.open(session.id).root;
		await screenShows(session, "resized 36 98");

		typeKeys(root, "first\r");
		await screenShows(session, "got first size 36 98");
		assert.match(screenText(root), /got first size 36 98/);

		session.write(encoder.encode("model\r"));
		await screenShows(session, "got model size 36 98");
		assert.match(screenText(root), /got model size 36 98/, "the Console shows what the process wrote after it opened");

		h.resize(120, 60);
		await waitFor(
			() => session.styledScreen()?.view.cols === 118,
			(listener) => session.onScreenChange(listener),
			() => `the grid follows the screen size; grid is ${session.styledScreen()?.view.cols}`,
		);
		await screenShows(session, "resized 44 118");
		typeKeys(root, "after\r");
		await screenShows(session, "got after size 44 118");
	});

	it("shows the newest lines above End and Leave once a running terminal's history outgrows the ANSI screen", async (t) => {
		const h = mountHud(t);
		const session = h.spawn([
			process.execPath,
			"-e",
			["for (let i = 1; i <= 200; i++) process.stdout.write('line ' + i + '\\n')", "process.stdin.resume()"].join("; "),
		]);
		await screenShows(session, "line 200");
		const { root } = h.open(session.id);
		const grid = consoleGrid(100, 50);
		await waitFor(
			() => session.styledScreen()?.view.rows === grid.rows,
			(listener) => session.onScreenChange(listener),
			() => `the terminal takes the Console grid; rows are ${session.styledScreen()?.view.rows}`,
		);

		assertTailInView(paintedRows(root), ["Keys go to the terminal", "End", "Leave"]);
	});

	it("shows the newest lines above Leave for a finished terminal taller than the Console", async (t) => {
		const h = mountHud(t);
		const session = h.spawn([process.execPath, "-e", "for (let i = 1; i <= 200; i++) process.stdout.write('line ' + i + '\\n')"], {
			cols: 80,
			rows: 80,
		});
		await waitFor(
			() => session.hasExited,
			(listener) => session.onExit(listener),
			"the child exits",
		);
		await screenShows(session, "line 200");
		const { root } = h.open(session.id);

		assertTailInView(paintedRows(root), ["Terminal finished", "Leave"]);
	});

	it("leaves the terminal running on Esc and gives it back the size its call started it with", async (t) => {
		const h = mountHud(t);
		const session = h.spawn(SIZER);
		await screenShows(session, "ready");
		const call = h.open(session.id);
		const writes = t.mock.method(session, "write");
		await waitFor(
			() => session.styledScreen()?.view.cols === 98,
			(listener) => session.onScreenChange(listener),
			"the Console grids the terminal",
		);
		await screenShows(session, "resized 36 98");

		assert.equal(call.root.handlers.onKey?.(keyEvent("escape")), true);
		await call.promise;
		assert.equal(call.resolved, true, "leaving resolves the custom view");
		assert.equal(writes.mock.callCount(), 0, "Esc is navigation, not terminal input");
		assert.equal(session.hasExited, false, "Esc leaves the terminal running");
		await screenShows(session, "resized 24 80");

		session.write(encoder.encode("after\r"));
		await screenShows(session, "got after size 24 80");
	});

	it("stops forwarding keys once its child exits and drops End", async (t) => {
		const h = mountHud(t);
		const session = h.spawn([
			process.execPath,
			"-e",
			"process.stdout.write('ready\\n'); process.stdin.once('data', () => process.exit(0))",
		]);
		await screenShows(session, "ready");
		const call = h.open(session.id);
		typeKeys(call.root, "exit\r");
		await waitFor(
			() => session.hasExited,
			(listener) => session.onExit(listener),
			"the child exits",
		);
		const writes = t.mock.method(session, "write");

		typeKeys(call.root, "ignored-after-exit");
		assert.equal(writes.mock.callCount(), 0, "the Console gates writes rather than relying on ExecSession to reject them");
		assert.deepEqual(buttons(call.root), [LEAVE_ACTION]);
		assert.deepEqual(h.killCalls, []);
	});

	it("ends the terminal as a person through End and closes once the terminal leaves the store", async (t) => {
		const h = mountHud(t);
		const session = h.spawn();
		const call = h.open(session.id);
		assert.deepEqual(buttons(call.root), [KILL_ACTION, LEAVE_ACTION], "End only while running");

		call.root.handlers.onAction?.(KILL_ACTION, actionEvent(KILL_ACTION));
		await waitFor(
			() => h.store.get(session.id) === undefined,
			(listener) => h.store.subscribe(listener),
			"End removes the ended terminal",
		);
		assert.deepEqual(h.killCalls, [session.id]);
		assert.equal(session.hasExited, true);
		assert.equal(await call.promise, undefined);
		assert.equal(call.resolved, true, "a terminal that left the store closes its Console");
	});

	it("closes when its terminal leaves the store by any other path, and then opens again", async (t) => {
		const h = mountHud(t);
		const first = h.spawn();
		const call = h.open(first.id);
		h.store.remove(first.id);
		await call.promise;
		assert.equal(call.resolved, true);

		const second = h.spawn();
		h.open(second.id);
	});

	it("keeps one Console per UI: a second terminal opens none while one is showing", async (t) => {
		const h = mountHud(t);
		const shown = h.spawn();
		const call = h.open(shown.id);
		const later = h.spawn();
		assert.equal(openTerminalConsole(later.id, h.ui), false);
		assert.equal(h.calls.length, 1);

		call.root.handlers.onAction?.(LEAVE_ACTION, actionEvent(LEAVE_ACTION));
		await call.promise;
		h.open(later.id);
	});
});

describe("terminals command", () => {
	it("lists the stored terminals and opens the one a person picks", async (t) => {
		const h = mountHud(t);
		const first = h.spawn();
		const second = h.spawn();
		h.choose((options) => options.find((option) => option.startsWith(`${second.id} `)));

		await h.run("");
		assert.equal(h.selects.length, 1);
		const [selection] = h.selects;
		assert.ok(selection);
		const listed = selection.options;
		assert.ok(
			listed.some((option) => option.startsWith(`${first.id} `)),
			"the first terminal is listed",
		);
		assert.ok(
			listed.some((option) => option.startsWith(`${second.id} `) && option.includes("Test terminal") && option.includes("running")),
			"a row names the job id, title and state",
		);
		assert.equal(h.calls.length, 1, "picking a terminal opens one Console");
		const [call] = h.calls;
		assert.ok(call);
		assert.deepEqual(headSpans(call.root), consoleHead({ id: second.id, title: "Test terminal", state: { kind: "running" } }, second.id));
	});

	it("opens nothing when the person dismisses the list", async (t) => {
		const h = mountHud(t);
		h.spawn();
		await h.run("");
		assert.equal(h.selects.length, 1);
		assert.equal(h.calls.length, 0);
	});

	it("opens a named job id without a list and completes job ids", async (t) => {
		const h = mountHud(t);
		const session = h.spawn();
		assert.deepEqual(
			h.command.getArgumentCompletions?.(session.id)?.map((item) => item.value),
			[session.id],
		);

		await h.run(` ${session.id} `);
		assert.equal(h.selects.length, 0, "a named terminal needs no list");
		assert.equal(h.calls.length, 1);
	});

	it("reports an unknown job id, an empty list and an open Console instead of opening", async (t) => {
		const h = mountHud(t);
		await h.run("bg_missing");
		await h.run("");
		const session = h.spawn();
		h.open(session.id);
		await h.run(session.id);
		assert.equal(h.calls.length, 1, "only the direct open showed a Console");
		assert.deepEqual(
			h.notices.map((notice) => notice.type),
			["warning", "info", "warning"],
		);
		const [missing, empty, showing] = h.notices;
		assert.ok(missing && empty && showing);
		assert.match(missing.message, /no terminal bg_missing/);
		assert.match(empty.message, /no terminals to open/);
		assert.match(showing.message, /already showing/);
	});

	it("lists another activation's terminals after its own and opens one in the calling UI", async (t) => {
		const main = mountHud(t);
		const subagent = mountHud(t, false);
		const own = main.spawn();
		const child = subagent.spawn();
		main.choose((options) => options.find((option) => option.startsWith(`${child.id} `)));

		await main.run("");
		const [selection] = main.selects;
		assert.ok(selection);
		const listed = selection.options.map((option) => option.split(" ")[0]);
		assert.ok(
			listed.indexOf(own.id) >= 0 && listed.indexOf(own.id) < listed.indexOf(child.id),
			"the calling session's terminals come before another activation's",
		);
		assert.equal(main.calls.length, 1, "the picked subagent terminal opens in the calling UI");
		assert.equal(subagent.calls.length, 0);

		const other = mountHud(t);
		await other.run(own.id);
		assert.equal(other.calls.length, 1, "a second UI opens its own Console while the first shows one");
	});

	it("opens nothing in a session without a UI", async (t) => {
		const h = mountHud(t, false);
		const session = h.spawn();
		await h.run(session.id);
		assert.equal(h.calls.length, 0);
		const [notice] = h.notices;
		assert.ok(notice);
		assert.match(notice.message, /needs the interactive UI/);
	});
});
