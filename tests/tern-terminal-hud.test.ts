import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { type KeyEvent, setNativeRenderingForTest } from "@oh-my-pi/pi-tui";
import { type HostConsole, importHostConsole } from "../src/host-internals.ts";
import { SessionStore } from "../src/session-store.ts";
import { consoleGrid, consoleHead, consoleKeyBytes, openTerminalConsole } from "../src/tern-terminal-hud.ts";
import { uiContext } from "./harness.ts";

function keyEvent(id: string, text?: string): KeyEvent {
	return text === undefined ? { id, kind: "press", raw: id } : { id, text, kind: "press", raw: text };
}

it("heads the Console with the terminal's id and title", () => {
	assert.deepEqual(consoleHead({ id: "0f3c9a5d7b21", title: "Terminal 7" }), [
		{ t: "Console · ", s: "muted" },
		{ t: "0f3c9a5d7b21 " },
		{ t: "Terminal 7" },
	]);
});

it("opens nothing for an id the session has no open terminal for", () => {
	const ui = uiContext({ custom: () => assert.fail("a missing terminal must not open a Console") });
	const store = new SessionStore();
	const terminals = { store: () => store, kill: () => assert.fail("nothing to end") };
	assert.equal(openTerminalConsole(terminals, "0f3c9a5d7b21", ui), false);
});

async function ompConsole(): Promise<HostConsole> {
	const hostConsole = await importHostConsole();
	if (typeof hostConsole === "string") assert.fail(hostConsole);
	return hostConsole;
}

describe("Console bytes and grid against omp's own Console", () => {
	const keys: KeyEvent[] = [
		keyEvent("up"),
		keyEvent("left"),
		keyEvent("home"),
		keyEvent("end"),
		keyEvent("pageup"),
		keyEvent("delete"),
		keyEvent("shift+tab"),
		keyEvent("enter"),
		keyEvent("tab"),
		keyEvent("space", " "),
		keyEvent("backspace"),
		keyEvent("escape"),
		keyEvent("ctrl+c"),
		keyEvent("alt+x", "x"),
		keyEvent("é", "é"),
		{ id: "f5", kind: "press", raw: "\x1b[15~" },
		{ id: "ctrl+shift+a", kind: "press", raw: "\x1b[97;6u" },
		{ id: "a", text: "a", kind: "release", raw: "a" },
	];

	it("sends every key as omp's ptyKeyBytes does, in both cursor modes", async () => {
		const omp = await ompConsole();
		for (const applicationCursorKeys of [false, true]) {
			for (const key of keys) {
				assert.equal(
					consoleKeyBytes(key, applicationCursorKeys),
					omp.keyBytes(key, applicationCursorKeys),
					`${key.id} application=${applicationCursorKeys}`,
				);
			}
		}
	});

	it("sizes the grid as PtyConsoleModel.gridFor does in Tern and in the ANSI TUI", async (t) => {
		const omp = await ompConsole();
		t.after(() => setNativeRenderingForTest(false));
		for (const native of [false, true]) {
			setNativeRenderingForTest(native);
			for (const [columns, rows] of [
				[10, 3],
				[80, 24],
				[100, 50],
				[233, 61],
			] as const) {
				assert.deepEqual(consoleGrid(columns, rows), omp.gridFor(columns, rows), `${columns}x${rows} native=${native}`);
			}
		}
	});
});
