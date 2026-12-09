import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { type KeyEvent, setNativeRenderingForTest } from "@oh-my-pi/pi-tui";
import { type HostConsole, importHostConsole } from "../src/host-internals.ts";
import {
	consoleGrid,
	consoleKeyBytes,
	openTerminalConsole,
	type TerminalEntry,
	type TerminalState,
	terminalPageFrame,
} from "../src/tern-terminal-hud.ts";
import { uiContext } from "./harness.ts";

function entry(state: TerminalState): TerminalEntry {
	return {
		id: "bg_7",
		title: "Terminal 7",
		state,
		screen: { text: "\x1b[31mscreen-7\x1b[0m", view: { screen: "normal", cols: 100, rows: 24, cursor: { row: 1, col: 1 } } },
	};
}

const exited = (exitCode: number | null): TerminalState => ({ kind: "exited", exitCode, signal: null, failure: null });

function keyEvent(id: string, text?: string): KeyEvent {
	return text === undefined ? { id, kind: "press", raw: id } : { id, text, kind: "press", raw: text };
}

describe("Console head", () => {
	it("names the terminal's id, title and state, and says removed once it is no longer stored", () => {
		for (const [state, label, tone] of [
			[{ kind: "running" }, "running", "accent"],
			[exited(0), "exit 0", "success"],
			[exited(1), "exit 1", "error"],
			[{ kind: "exited", exitCode: 0, signal: null, failure: "spawn\nfailed" }, "failed: spawn failed", "error"],
		] satisfies [TerminalState, string, string][]) {
			const value = entry(state);
			assert.deepEqual(terminalPageFrame(value, value.id), {
				role: "omp.overlay.console",
				anchor: "bottom",
				size: "full",
				head: [{ t: "Console · ", s: "muted" }, { t: "bg_7 " }, { t: value.title }, { t: "  " }, { t: label, s: tone }],
			});
		}
		assert.deepEqual(terminalPageFrame(undefined, "bg_7").head, [
			{ t: "Console · ", s: "muted" },
			{ t: "bg_7 " },
			{ t: "removed", s: "muted" },
		]);
	});
});

it("opens nothing for an id no activation stores", () => {
	const ui = uiContext({ custom: () => assert.fail("a missing terminal must not open a Console") });
	assert.equal(openTerminalConsole("bg_missing", ui), false);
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
