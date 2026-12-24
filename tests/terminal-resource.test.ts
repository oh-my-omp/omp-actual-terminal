import { strict as assert } from "node:assert";
import { describe, it } from "node:test";

import { parseTerminalTarget, terminalText } from "../src/terminal-resource.ts";
import { decodeProjection, encodeProjection, TerminalScreen } from "../src/terminal-screen.ts";

const encoder = new TextEncoder();

describe("non-consuming terminal resources", () => {
	it("pages physical rows without consuming the next history observation", async (t) => {
		const screen = new TerminalScreen(5, 2, () => {});
		t.after(() => screen.release());
		screen.write(encoder.encode("abcdefghij\r\nnext\r\nlast"));
		const projection = screen.project();
		assert.deepEqual(projection.retainedLines, ["abcde", "fghij", "next", "last"]);
		assert.equal(terminalText(projection, parseTerminalTarget("/page/1")), "abcde\nfghij");
		assert.equal(terminalText(projection, parseTerminalTarget("/page/-1")), "next\nlast");
		assert.throws(() => terminalText(projection, parseTerminalTarget("/page/3")), /terminal_page_out_of_range.*2 total pages/);
		const observation = screen.observe();
		assert.equal(observation.kind, "rendered");
		if (observation.kind === "rendered") assert.equal(observation.text, "abcdefghij\nnext\nlast");
	});

	it("keeps normal history separate from the alternate screen and copies the styled grid", async (t) => {
		const screen = new TerminalScreen(10, 2, () => {});
		t.after(() => screen.release());
		screen.write(encoder.encode("normal\x1b[?1049h\x1b[H\x1b[31m中文AB"));
		const projection = screen.project();
		assert.deepEqual(projection.retainedLines, ["normal"]);
		assert.deepEqual(projection.screenLines, ["中文AB"]);
		assert.equal(projection.view.screen, "alternate");
		assert.deepEqual(projection.grid.cell(0, 0)!.foreground, { kind: "palette", value: 1 });
		assert.equal(projection.grid.cell(0, 0)!.width, 2);
		assert.equal(projection.grid.cell(0, 1)!.width, 0);
		screen.write(encoder.encode("\r\x1b[2Kchanged"));
		screen.project();
		assert.deepEqual(projection.screenLines, ["中文AB"]);
		assert.equal(projection.grid.cell(0, 0)!.chars, "中");
	});

	it("reads what a human sees: the alternate screen while it is active, normal history after it", async (t) => {
		const screen = new TerminalScreen(10, 2, () => {});
		t.after(() => screen.release());
		screen.write(encoder.encode("before\r\nprompt\x1b[?1049h\x1b[Htmux pane\r\nstatus"));
		const alternate = screen.project();
		assert.equal(terminalText(alternate, parseTerminalTarget("")), "tmux pane\nstatus");
		assert.equal(terminalText(alternate, parseTerminalTarget("/page/-1")), "tmux pane\nstatus");
		assert.equal(terminalText(alternate, parseTerminalTarget("/screen")), "tmux pane\nstatus");
		screen.write(encoder.encode("\x1b[?1049l\r\nafter"));
		const normal = screen.project();
		assert.equal(terminalText(normal, parseTerminalTarget("")), "before\nprompt\nafter");
	});

	it("reads the same styled screen back from its saved form", (t) => {
		const screen = new TerminalScreen(10, 2, () => {});
		t.after(() => screen.release());
		screen.write(encoder.encode("one\r\ntwo\r\n\x1b[1;31m中\x1b[0m\x1b[48;2;1;2;3mx"));
		const projection = screen.project();
		const saved = decodeProjection(encodeProjection(projection));
		assert.deepEqual(saved.retainedLines, projection.retainedLines);
		assert.deepEqual(saved.view, projection.view);
		for (let col = 0; col < 10; col++) assert.deepEqual(saved.grid.cell(1, col), projection.grid.cell(1, col));
	});
});
