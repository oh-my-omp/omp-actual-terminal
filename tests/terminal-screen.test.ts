import { setDefaultTimeout } from "bun:test";
import { strict as assert } from "node:assert";
import { describe, it, type TestContext } from "node:test";

import { VtTerminal, vtEngineFootprint, vtStopCodes } from "../src/ghostty-vt.ts";
import type { TerminalProtocolEvent } from "../src/terminal-protocol.ts";
import {
	TERMINAL_HISTORY_CELLS,
	type TerminalAppearance,
	type TerminalLineSubscription,
	type TerminalObservation,
	TerminalScreen,
} from "../src/terminal-screen.ts";

setDefaultTimeout(60_000);

const encoder = new TextEncoder();
const decoder = new TextDecoder();

function terminal(
	t: TestContext,
	cols = 20,
	rows = 3,
	reply: (bytes: Uint8Array) => void = () => {},
	appearance?: () => TerminalAppearance,
) {
	const screen = new TerminalScreen(cols, rows, reply, appearance);
	t.after(() => screen.release());
	return screen;
}

function fragmented(screen: TerminalScreen, text: string): void {
	for (const byte of encoder.encode(text)) screen.write(Uint8Array.of(byte));
}

function rendered(observation: TerminalObservation, text: string, historyLines = 0, historyMayBeTruncated = false) {
	assert.equal(observation.kind, "rendered");
	if (observation.kind !== "rendered") throw new Error("expected rendered observation");
	assert.equal(observation.text, text);
	assert.equal(observation.historyLines, historyLines);
	assert.equal(observation.historyMayBeTruncated, historyMayBeTruncated);
	return observation;
}

function cellRows(t: TestContext, text: string, cols: number, rows: number) {
	const screen = terminal(t, cols, rows);
	screen.write(encoder.encode(text));
	const { grid } = screen.project();
	return Array.from({ length: rows }, (_, row) =>
		Array.from({ length: cols }, (_, col) => {
			const cell = grid.cell(row, col);
			assert.ok(cell);
			return { ...cell, chars: cell.chars || (cell.width === 0 ? "" : " ") };
		}),
	);
}

function styledRoundTrip(t: TestContext, input: string, cols = 32, rows = 3): void {
	const source = terminal(t, cols, rows);
	fragmented(source, input);
	const styled = source.styledScreen();
	const expected = cellRows(t, input, cols, rows);
	const replayBytes = styled.text.replaceAll("\n", "\r\n");
	assert.deepEqual(cellRows(t, replayBytes, cols, rows), expected);

	const replay = terminal(t, cols, rows);
	fragmented(replay, replayBytes);
	assert.deepEqual(cellRows(t, replay.styledScreen().text.replaceAll("\n", "\r\n"), cols, rows), expected);
}

function withoutSgr(text: string): string {
	// biome-ignore lint/suspicious/noControlCharactersInRegex: SGR sequences start with a literal ESC.
	return text.replace(/\x1b\[[0-9;]*m/g, "");
}

function protocol(t: TestContext, cols = 40, rows = 3) {
	const replies: string[] = [];
	const events: TerminalProtocolEvent[] = [];
	const screen = terminal(t, cols, rows, (bytes) => replies.push(decoder.decode(bytes)));
	screen.onProtocolEvent((event) => events.push(event));
	return { screen, replies, events };
}

const base64 = (text: string) => Buffer.from(text).toString("base64");

describe("TerminalScreen observable terminal state", () => {
	it("collapses carriage-return progress to its final state", (t) => {
		const screen = terminal(t);
		fragmented(screen, "progress 10%\rprogress 90%\rprogress 99%");
		rendered(screen.observe(), "progress 99%");
	});

	it("parses fragmented CSI and split UTF-8 CJK without losing character width", (t) => {
		const screen = terminal(t);
		fragmented(screen, "old text\r\x1b[2K完成");
		const observation = rendered(screen.observe(), "完成");
		assert.deepEqual(observation.view, { screen: "normal", cols: 20, rows: 3, cursor: { row: 1, col: 5 } });
	});

	it("reports initial history and screen, then unseen history and the full screen, then unchanged", (t) => {
		const screen = terminal(t);
		fragmented(screen, "1\r\n2\r\n3\r\n4\r\n5\r\n6");
		rendered(screen.observe(), "1\n2\n3\n4\n5\n6", 3);
		fragmented(screen, "\r\n7\r\n8\r\n9\r\n10");
		const observation = rendered(screen.observe(), "7\n8\n9\n10", 1);
		assert.deepEqual(screen.observe(), { kind: "unchanged", view: observation.view });
	});

	it("replaces rows on a cursor-up redraw rather than appending the redraw", (t) => {
		const screen = terminal(t);
		fragmented(screen, "first\r\nsecond");
		rendered(screen.observe(), "first\nsecond");
		fragmented(screen, "\x1b[1A\r\x1b[2Knew first\x1b[1B\r\x1b[2Knew second");
		rendered(screen.observe(), "new first\nnew second");
	});

	it("rewrites the screen without turning already reported history into unseen history", (t) => {
		const screen = terminal(t);
		fragmented(screen, "A\r\nB\r\nC");
		rendered(screen.observe(), "A\nB\nC");
		fragmented(screen, "\r\nD\r\nE\x1b[1;1H\x1b[2KX");
		rendered(screen.observe(), "X\nD\nE");
	});

	it("joins a wrapped logical line across the history/screen boundary", (t) => {
		const screen = terminal(t, 4, 3);
		fragmented(screen, "abcdefghij\r\nK\r\nL");
		rendered(screen.observe(), "abcdefghij\nK\nL", 1);
	});

	it("never resumes output in the middle of an already observed wrapped logical line", (t) => {
		const screen = terminal(t, 4, 3);
		fragmented(screen, "abcdefghij");
		rendered(screen.observe(), "abcdefghij");
		fragmented(screen, "\r\nK\r\nL");
		rendered(screen.observe(), "abcdefghij\nK\nL", 1);
	});

	it("renders alternate-screen entry, leaves idle alternate state unchanged, and renders normal return", (t) => {
		const screen = terminal(t);
		fragmented(screen, "normal");
		const normal = rendered(screen.observe(), "normal");
		fragmented(screen, "\x1b[?1049h\x1b[Halternate");
		const alternate = rendered(screen.observe(), "alternate");
		assert.equal(alternate.view.screen, "alternate");
		assert.deepEqual(screen.observe(), { kind: "unchanged", view: alternate.view });
		fragmented(screen, "\x1b[?1049l");
		assert.deepEqual(rendered(screen.observe(), "normal").view, normal.view);
	});

	it("recognizes a new alternate-screen entry even when its rows and cursor match, also inside one write", (t) => {
		const screen = terminal(t);
		fragmented(screen, "\x1b[?1049h\x1b[Hx");
		const first = rendered(screen.observe(), "x");
		fragmented(screen, "\x1b[?1049l\x1b[?1049h\x1b[Hx");
		assert.deepEqual(rendered(screen.observe(), "x").view, first.view);
		screen.write(encoder.encode("\x1b[?1049l\x1b[?1049h\x1b[Hx"));
		assert.deepEqual(rendered(screen.observe(), "x").view, first.view);
	});

	it("scrolls only the DECSTBM region without adding region rows to history", (t) => {
		const screen = terminal(t, 20, 5);
		fragmented(screen, "A\r\nB\r\nC\r\nD\r\nE");
		rendered(screen.observe(), "A\nB\nC\nD\nE");
		fragmented(screen, "\x1b[2;4r\x1b[4;1H\r\nX");
		rendered(screen.observe(), "A\nC\nD\nX\nE");
	});

	it("honors child-issued ED3 without erasing the visible screen", (t) => {
		const screen = terminal(t);
		fragmented(screen, "1\r\n2\r\n3\r\n4\r\n5\r\n6\x1b[3J");
		rendered(screen.observe(), "4\n5\n6");
	});

	it("honors child-issued RIS by clearing history and resetting the visible screen and cursor", (t) => {
		const screen = terminal(t);
		fragmented(screen, "1\r\n2\r\n3\r\n4\r\n5\r\n6\x1bcreset");
		const observation = rendered(screen.observe(), "reset");
		assert.deepEqual(observation.view.cursor, { row: 1, col: 6 });
	});

	it("flags history beyond the cell cap and starts a fresh history boundary after observation", (t) => {
		const cols = 240;
		const rows = 3;
		const cap = Math.max(rows, Math.floor(TERMINAL_HISTORY_CELLS / cols));
		const screen = terminal(t, cols, rows);
		const lines = Array.from({ length: cap + rows + 2 }, (_, index) => `line-${index}`);
		screen.write(encoder.encode(lines.join("\r\n")));
		rendered(screen.observe(), lines.slice(2).join("\n"), cap, true);
		fragmented(screen, "\r\nnext");
		rendered(screen.observe(), [...lines.slice(-2), "next"].join("\n"));
	});

	it("keeps exactly the cell cap of history at the new width after a resize", (t) => {
		const rows = 3;
		const wide = 240;
		const cap = Math.max(rows, Math.floor(TERMINAL_HISTORY_CELLS / wide));
		const screen = terminal(t, 80, rows);
		screen.resize(wide, rows);
		const lines = Array.from({ length: 3 * cap }, (_, index) => `line-${index}`);
		screen.write(encoder.encode(lines.join("\r\n")));
		const { retainedLines, historyMayBeTruncated } = screen.project();
		assert.deepEqual(retainedLines, lines.slice(-(cap + rows)));
		assert.equal(historyMayBeTruncated, true);
		rendered(screen.observe(), lines.slice(-(cap + rows)).join("\n"), cap, true);
	});

	for (const kind of ["normal", "alternate"] as const) {
		it(`renders a cursor-only move on the ${kind} screen`, (t) => {
			const screen = terminal(t);
			fragmented(screen, `${kind === "alternate" ? "\x1b[?1049h\x1b[H" : ""}text`);
			rendered(screen.observe(), "text");
			fragmented(screen, "\x1b[2;3H");
			const observation = rendered(screen.observe(), "text");
			assert.deepEqual(observation.view.cursor, { row: 2, col: 3 });
			assert.deepEqual(screen.observe(), { kind: "unchanged", view: observation.view });
		});
	}

	it("keeps the normal screen and its history readable while the alternate screen is active", (t) => {
		const screen = terminal(t, 10, 2);
		screen.write(encoder.encode("one\r\ntwo\r\nthree\x1b[?1049h\x1b[Halt"));
		const projection = screen.project();
		assert.equal(projection.view.screen, "alternate");
		assert.deepEqual(projection.screenLines, ["alt"]);
		assert.deepEqual(projection.retainedLines, ["one", "two", "three"]);
	});

	it("reports a pending wrap at the last column as the column past the edge", (t) => {
		const screen = terminal(t, 5, 2);
		screen.write(encoder.encode("abcde"));
		assert.equal(screen.inputProbe()?.cursorCol, 5);
		screen.write(encoder.encode("\b"));
		assert.equal(screen.inputProbe()?.cursorCol, 3);
	});

	it("follows application cursor keys mode", (t) => {
		const screen = terminal(t);
		assert.equal(screen.applicationCursorKeys(), false);
		screen.write(encoder.encode("\x1b[?1h"));
		assert.equal(screen.applicationCursorKeys(), true);
		screen.write(encoder.encode("\x1b[?1l"));
		assert.equal(screen.applicationCursorKeys(), false);
	});

	it("keeps OSC title, clipboard and hyperlink payloads out of rendered text", (t) => {
		const screen = terminal(t);
		fragmented(screen, "\x1b]0;secret-title\x07before\x1b]52;c;c2VjcmV0\x1b\\\x1b]8;;https://secret.example/\x1b\\link\x1b]8;;\x1b\\after");
		rendered(screen.observe(), "beforelinkafter");
	});

	it("consumes observations in order at distinct history boundaries", (t) => {
		const screen = terminal(t);
		fragmented(screen, "1\r\n2\r\n3\r\n4");
		const observation = rendered(screen.observe(), "1\n2\n3\n4", 1);
		assert.deepEqual(screen.observe(), { kind: "unchanged", view: observation.view });
	});

	it("takes a non-consuming snapshot", (t) => {
		const screen = terminal(t);
		fragmented(screen, "1\r\n2\r\n3\r\n4");
		const snapshot = screen.snapshot();
		assert.equal(snapshot.text, "2\n3\n4");
		const observation = rendered(screen.observe(), "1\n2\n3\n4", 1);
		assert.deepEqual(snapshot.view, observation.view);
	});

	it("release is idempotent, ignores later writes and rejects observation", (t) => {
		const replies: string[] = [];
		const screen = terminal(t, 20, 3, (bytes) => replies.push(decoder.decode(bytes)));
		fragmented(screen, "\x1b[2;4H\x1b[6n");
		screen.release();
		screen.release();
		assert.deepEqual(replies, ["\x1b[2;4R"]);
		fragmented(screen, "ignored\x1b[6n");
		assert.deepEqual(replies, ["\x1b[2;4R"]);
		assert.throws(() => screen.observe(), /terminal screen observed after release/);
	});

	it("frees every engine resource it creates across terminal lifetimes", () => {
		const cycle = () => {
			const screen = new TerminalScreen(80, 24, () => {});
			screen.write(encoder.encode(`${"x".repeat(200)}\r\n`.repeat(50)));
			screen.observe();
			screen.subscribeLines(
				() => true,
				() => {},
				() => true,
			);
			screen.release();
		};
		for (let index = 0; index < 20; index++) cycle();
		const before = vtEngineFootprint();
		for (let index = 0; index < 200; index++) cycle();
		assert.deepEqual(vtEngineFootprint(), before);
	});

	it("defers engine callback failures until the whole chunk is parsed and keeps the shared engine usable", () => {
		const noop = () => {};
		const bytes = encoder.encode("a\x1b[cb\x1b]2;t\x07c");
		const drive = (step: (boundaries: number, end: number) => { start: number; consumed: number }) => {
			let position = 0;
			while (position < bytes.length) {
				const stop = step(vtStopCodes().oscEnd, bytes.length);
				position = stop.start + stop.consumed;
			}
		};
		for (let index = 0; index < 50; index++) {
			const vt = VtTerminal.create(20, 3, {
				writePty: () => {
					throw new Error("reply");
				},
				titleChanged: () => {
					throw new Error("title");
				},
				pwdChanged: noop,
				reset: noop,
				desktopNotification: noop,
				progressReport: noop,
				programStatus: noop,
				semanticPrompt: noop,
				renderHold: noop,
				colorScheme: () => "dark",
			});
			try {
				assert.throws(
					() => vt.feed(bytes, drive),
					(error: unknown) => {
						assert.ok(error instanceof AggregateError);
						assert.deepEqual(
							error.errors.map((cause: Error) => cause.message),
							["reply", "title"],
						);
						return true;
					},
				);
				assert.equal(
					vt
						.row(0, 20)
						?.cells.map((cell) => cell.chars)
						.join(""),
					"abc",
				);
			} finally {
				vt.free();
			}
		}
	});

	it("frees the engine terminal when construction fails", () => {
		const failing = () =>
			new TerminalScreen(
				20,
				3,
				() => {},
				() => {
					throw new Error("no appearance");
				},
			);
		assert.throws(failing, /no appearance/);
		const before = vtEngineFootprint();
		for (let index = 0; index < 50; index++) assert.throws(failing, /no appearance/);
		assert.deepEqual(vtEngineFootprint(), before);
	});

	it("keeps the primary screen when the alternate screen is entered after ignored or C1 bytes", (t) => {
		for (const enter of [
			[0x1b, 0x00, 0x5b],
			[0x1b, 0x7f, 0x5b],
			[0x1b, 0x9b],
			[0x1b, 0xc2, 0x9b],
			[0x1b, 0x5b, 0x31, 0x9b],
		]) {
			const screen = terminal(t);
			screen.write(Uint8Array.from([...encoder.encode("normal\r\n"), ...enter, ...encoder.encode("?1049halt")]));
			const projection = screen.project();
			assert.equal(projection.view.screen, "alternate", JSON.stringify(enter));
			assert.deepEqual(projection.retainedLines, ["normal"], JSON.stringify(enter));
		}
		const designated = terminal(t);
		designated.write(encoder.encode("\x1b([?1049h"));
		assert.equal(designated.project().view.screen, "normal");
		assert.equal(designated.snapshot().text, "?1049h");
	});

	it("reflows the primary screen when resized inside the alternate screen, as the engine does on leave", (t) => {
		for (const [from, to, input, expected] of [
			[
				[10, 3],
				[30, 4],
				"aaaaaaaaaaaaaaa\r\nbb\r\n完成完成完成x\r\nline4\r\nline5",
				["aaaaaaaaaaaaaaa", "bb", "完成完成完成x", "line4", "line5"],
			],
			[
				[30, 3],
				[7, 3],
				"abcdefghijklmnopqrstuvwxyz0123\r\nshort\r\n完成完成完成完成完成\r\nend",
				["abcdefg", "hijklmn", "opqrstu", "vwxyz01", "23", "short", "完成完", "成完成", "完成完", "成", "end"],
			],
		] as const) {
			const screen = terminal(t, from[0], from[1]);
			screen.write(encoder.encode(`${input}\x1b[?1049h\x1b[Halt`));
			screen.resize(to[0], to[1]);
			assert.deepEqual(screen.project().retainedLines, expected);
			screen.write(encoder.encode("\x1b[?1049l"));
			assert.deepEqual(screen.project().retainedLines, expected);
		}
	});

	it("shows the primary screen inside the alternate screen as the engine restores it after resizes", (t) => {
		for (const [from, sizes, input, expected] of [
			[[9, 3], [[10, 3]], `a${"完成".repeat(8)}\r\ntail`, ["a完成完成", "完成完成完", "成完成完成", "完成", "tail"]],
			[[5, 3], [[8, 3]], "abc       \r\ndef", ["abc", "", "def"]],
			[[12, 3], [[12, 5]], "👨‍👩‍👧‍👦 x  👨‍👩‍👧‍👦 tail", ["👨‍👩‍👧‍👦 x", "👨‍👩‍👧‍👦 tai", "l"]],
			[[10, 3], [[6, 3]], "ab\x1b[3Ccd efgh\r\nz", ["ab   c", "d efgh", "z"]],
			[[10, 3], [[4, 3]], "a\x1b[44m\x1b[K\x1b[0m\r\nb", ["a", "", "", "b"]],
			[[4, 2], [[1, 4]], "完ab", ["", "a", "b"]],
			[[3, 3], [[2, 4]], "abcdef\x1b[1;3H\x1b[K", ["ab", "", "de", "f"]],
			[
				[20, 4],
				[
					[10, 4],
					[15, 4],
				],
				`a${"完成".repeat(12)}\r\ntail`,
				["a完成完成完成完", "成完成完成完成", "完成完成完成完", "成完成", "tail"],
			],
			[
				[3, 4],
				[
					[3, 2],
					[2, 4],
				],
				"ab界cd\x1b[1;3H\x1b[K",
				["ab", "界", "cd"],
			],
		] as const) {
			const screen = terminal(t, from[0], from[1]);
			screen.write(encoder.encode(`${input}\x1b[?1049halt`));
			for (const [cols, rows] of sizes) screen.resize(cols, rows);
			const during = screen.project().retainedLines;
			screen.write(encoder.encode("\x1b[?1049l"));
			assert.deepEqual(screen.project().retainedLines, expected, JSON.stringify(input));
			assert.deepEqual(during, expected, JSON.stringify(input));
		}
	});

	it("keeps the history the engine keeps when the width shrinks and grows again inside the alternate screen", (t) => {
		const screen = terminal(t, 240, 4);
		screen.write(encoder.encode(Array.from({ length: 1500 }, (_, index) => `row ${index}`).join("\r\n")));
		screen.write(encoder.encode("\x1b[?1049h"));
		screen.resize(300, 4);
		screen.resize(240, 4);
		const during = screen.project();
		screen.write(encoder.encode("\x1b[?1049l"));
		const after = screen.project();
		assert.equal(during.retainedLines.length, 1004);
		assert.deepEqual(during.retainedLines, after.retainedLines);
		assert.equal(during.historyMayBeTruncated, true);
	});

	it("delivers the in-band size report while resizing", (t) => {
		const replies: string[] = [];
		const screen = terminal(t, 20, 3, (bytes) => replies.push(decoder.decode(bytes)));
		screen.write(encoder.encode("\x1b[?2048h"));
		replies.length = 0;
		screen.resize(21, 4);
		assert.deepEqual(replies, ["\x1b[48;4;21;4;21t"]);
	});

	it("keeps a failure with the write that caused it when a listener writes again while it is dispatched", (t) => {
		const inner: unknown[] = [];
		const screen = terminal(t, 20, 3, () => {
			try {
				screen.write(encoder.encode("y"));
			} catch (error) {
				inner.push(error);
			}
		});
		screen.onProtocolEvent(() => {
			throw new Error("listener");
		});
		assert.throws(() => screen.write(encoder.encode("\x1b]9;a\x07\x1b[cx")), /listener/);
		assert.deepEqual(inner, []);
		assert.equal(screen.snapshot().text, "xy");
	});

	it("keeps the outer write's events and failures out of a write or resize made by a line listener during the write", (t) => {
		for (const nested of ["write", "resize"] as const) {
			const screen = terminal(t, 20, 3);
			screen.write(encoder.encode("\x1b[?1049h"));
			const inner: unknown[] = [];
			const notified: string[] = [];
			let subscription: TerminalLineSubscription | undefined;
			screen.subscribeLines(
				() => true,
				() => {
					try {
						if (nested === "resize") screen.resize(21, 4);
						else screen.write(encoder.encode("i"));
					} catch (error) {
						inner.push(error);
					}
				},
				(handle) => {
					subscription = handle;
					return true;
				},
			);
			screen.onProtocolEvent((event) => {
				notified.push(event.kind);
				throw new Error("outer notification");
			});
			assert.throws(() => screen.write(encoder.encode("\x1b]9;x\x07A\rB")), /outer notification/, nested);
			assert.deepEqual(inner, [], nested);
			assert.deepEqual(notified, ["desktop_notification"], nested);
			subscription?.cancel();
		}
	});

	it("reads graphemes longer than the first read buffer", (t) => {
		const screen = terminal(t, 20, 3);
		const grapheme = `e${"\u0301".repeat(40)}`;
		screen.write(encoder.encode(`${grapheme}x`));
		assert.equal(screen.snapshot().text, `${grapheme}x`);
	});

	it("keeps parsing and dispatching in order when a listener, the reply sink or the appearance source throws", (t) => {
		const log: string[] = [];
		let failing = false;
		const screen = terminal(
			t,
			20,
			3,
			(bytes) => {
				log.push(`reply ${JSON.stringify(decoder.decode(bytes))}`);
				if (failing) throw new Error("reply");
			},
			() => {
				if (failing) throw new Error("appearance");
				return "dark";
			},
		);
		screen.onProtocolEvent(() => {
			throw new Error("listener");
		});
		screen.onProtocolEvent((event) => log.push(event.kind === "desktop_notification" ? `notify ${event.body}` : event.kind));
		const stopChange = screen.onChange(() => {
			throw new Error("change");
		});
		screen.onChange(() => log.push("change"));
		for (let index = 0; index < 20; index++) {
			log.length = 0;
			assert.throws(
				() => screen.write(encoder.encode("\x1b]9;a\x07\x1b[c\x1b]9;b\x07x")),
				(error: unknown) => {
					assert.ok(error instanceof AggregateError);
					assert.deepEqual(
						error.errors.map((cause: Error) => cause.message),
						["listener", "listener", "change"],
					);
					return true;
				},
			);
			assert.deepEqual(log, ["notify a", 'reply "\\u001b[?62;22c"', "notify b", "change"]);
		}
		assert.throws(() => screen.resize(21, 3), /change/);
		stopChange();
		failing = true;
		assert.throws(() => screen.write(encoder.encode("\x1b[cy")), AggregateError);
		failing = false;
		screen.write(encoder.encode("\r\nok"));
		assert.equal(screen.snapshot().text, "xxxxxxxxxxxxxxxxxxxxy\nok");
	});
});

describe("TerminalScreen protocol replies", () => {
	it("answers device, cursor, version, mode and keyboard queries even when fragmented", (t) => {
		const { screen, replies } = protocol(t);
		fragmented(screen, "\x1b[c\x1b[>c\x1b[5n\x1b[2;4H\x1b[6n\x1b[>q\x1b[?2026$p\x1b[?2031$p\x1b[?u");
		assert.deepEqual(replies, [
			"\x1b[?62;22c",
			"\x1b[>1;0;0c",
			"\x1b[0n",
			"\x1b[2;4R",
			"\x1bP>|libghostty\x1b\\",
			"\x1b[?2026;2$y",
			"\x1b[?2031;2$y",
			"\x1b[?0u",
		]);
	});

	it("answers program status and Kitty notification capability queries", (t) => {
		const { screen, replies } = protocol(t);
		fragmented(screen, "\x1b]7501;?\x1b\\\x1b]99;i=job-1:p=?;\x1b\\\x1b]99;p=?;\x07");
		assert.deepEqual(replies, [
			"\x1b]7501;?:states=idle,working,done,blocked,error:kinds=permission,question,auth\x1b\\",
			"\x1b]99;i=job-1:p=?;p=title,body,?:u=0,1,2:o=always\x1b\\",
			"\x1b]99;p=?;p=title,body,?:u=0,1,2:o=always\x1b\\",
		]);
	});

	it("answers OSC 10/11 colour queries from the current appearance, before a following DA1, and ignores colour sets", (t) => {
		const replies: string[] = [];
		let appearance: TerminalAppearance = "light";
		const screen = terminal(
			t,
			20,
			3,
			(bytes) => replies.push(decoder.decode(bytes)),
			() => appearance,
		);
		fragmented(screen, "\x1b]11;?\x07\x1b]10;?\x1b\\\x1b]11;rgb:1234/1234/1234\x07\x1b]11;?\x07\x1b]10;red;?\x1b\\\x1b]10;?\x07\x1b[c");
		assert.deepEqual(replies, [
			"\x1b]11;rgb:ffff/ffff/ffff\x07",
			"\x1b]10;rgb:0000/0000/0000\x1b\\",
			"\x1b]11;rgb:ffff/ffff/ffff\x07",
			"\x1b]11;rgb:ffff/ffff/ffff\x1b\\",
			"\x1b]10;rgb:0000/0000/0000\x07",
			"\x1b[?62;22c",
		]);
		appearance = "dark";
		replies.length = 0;
		fragmented(screen, "\x1b]11;?\x07\x1b]10;?\x07");
		assert.deepEqual(replies, ["\x1b]11;rgb:0000/0000/0000\x07", "\x1b]10;rgb:ffff/ffff/ffff\x07"]);
	});

	it("restores the appearance colours after a colour set ended by a bare ESC", (t) => {
		const { screen, replies } = protocol(t);
		screen.write(encoder.encode("\x1b]11;rgb:1234/1234/1234\x1b\x1b]11;?\x07"));
		fragmented(screen, "\x1b]10;rgb:1234/1234/1234\x1b\x1b]10;?\x07");
		screen.write(encoder.encode("\x1b]11;rgb:1234/1234/1234\x1b"));
		screen.write(encoder.encode("\\\x1b]11;?\x07"));
		assert.deepEqual(replies, ["\x1b]11;rgb:0000/0000/0000\x07", "\x1b]10;rgb:ffff/ffff/ffff\x07", "\x1b]11;rgb:0000/0000/0000\x07"]);
	});

	it("treats only plain decimal OSC numbers as commands and skips C0 bytes inside OSC strings", (t) => {
		const { screen, replies, events } = protocol(t);
		screen.write(encoder.encode("\x1b]0x63;?\x07\x1b]+99;p=?;\x07\x1b]099;p=?;\x07\x1b]99 ;p=?;\x07"));
		screen.write(encoder.encode("\x1b]9\x01;hid\x02den\x07"));
		assert.deepEqual(replies, []);
		assert.deepEqual(events, [{ kind: "desktop_notification", protocol: "osc9", title: "", body: "hidden", urgency: undefined }]);
	});

	it("reports the colour scheme on request and, once mode 2031 is on, after the appearance changes", (t) => {
		const replies: string[] = [];
		let appearance: TerminalAppearance = "dark";
		const screen = terminal(
			t,
			20,
			3,
			(bytes) => replies.push(decoder.decode(bytes)),
			() => appearance,
		);
		screen.write(encoder.encode("\x1b[?996n"));
		appearance = "light";
		screen.write(encoder.encode("x\x1b[?996n"));
		assert.deepEqual(replies, ["\x1b[?997;1n", "\x1b[?997;2n"]);
		replies.splice(1);
		screen.write(encoder.encode("\x1b[?2031h\x1b[?2031$p"));
		appearance = "dark";
		screen.write(encoder.encode("y"));
		appearance = "light";
		screen.write(encoder.encode("z"));
		assert.deepEqual(replies, ["\x1b[?997;1n", "\x1b[?2031;1$y", "\x1b[?997;1n", "\x1b[?997;2n"]);
	});

	it("refuses clipboard access, stores no Kitty images and answers no image queries", (t) => {
		const { screen, replies, events } = protocol(t);
		fragmented(
			screen,
			"a\x1b]52;c;?\x07\x1b]52;c;c2VjcmV0\x07\x1b_Gi=31,s=1,v=1,a=q,t=d,f=24;AAAA\x1b\\\x1b_Ga=T,f=100;iVBORw0KGgo=\x1b\\b",
		);
		screen.write(encoder.encode("\x1b]5522;type=read\x1b\\"));
		assert.deepEqual(replies, ["\x1b]5522;type=read:status=EPERM\x1b\\"]);
		assert.deepEqual(events, []);
		assert.equal(screen.snapshot().text, "ab");
	});
});

describe("TerminalScreen protocol events", () => {
	it("reports program status, progress, prompts, title, directory and synchronized output in stream order", (t) => {
		const { screen, events } = protocol(t);
		fragmented(
			screen,
			[
				`\x1b]7501;state=blocked:kind=permission:app=claude:title=${base64("Run")}:msg=${base64("Allow tool run?")}\x1b\\`,
				"\x1b]7501;state=working:id=sub:progress=40\x07",
				"\x1b]9;4;1;42\x07",
				"\x1b]133;A\x07\x1b]133;D;3\x07",
				"\x1b]2;window title\x07",
				"\x1b]7;file:///tmp/work\x07",
				"\x1b[?2026h\x1b[?2026l",
			].join(""),
		);
		assert.deepEqual(events, [
			{
				kind: "program_status",
				state: "blocked",
				statusKind: "permission",
				progress: undefined,
				id: "",
				app: "claude",
				title: "Run",
				message: "Allow tool run?",
			},
			{ kind: "program_status", state: "working", statusKind: undefined, progress: 40, id: "sub", app: "", title: "", message: "" },
			{ kind: "progress", state: "set", progress: 42 },
			{ kind: "semantic_prompt", action: "prompt_start", exitCode: undefined },
			{ kind: "semantic_prompt", action: "command_end", exitCode: 3 },
			{ kind: "title_changed", title: "window title" },
			{ kind: "pwd_changed", pwd: "file:///tmp/work" },
			{ kind: "render_hold", held: true },
			{ kind: "render_hold", held: false },
		]);
		assert.equal(screen.snapshot().text, "");
	});

	it("reports desktop notifications from OSC 9, OSC 777 and single or chunked OSC 99 without drawing them", (t) => {
		const { screen, events } = protocol(t);
		fragmented(
			screen,
			[
				"a\x1b]9;build finished\x07",
				"\x1b]777;notify;Deploy;Succeeded\x1b\\",
				"\x1b]99;;plain title\x1b\\",
				`\x1b]99;i=n1:d=0:e=1;${base64("Chunked ")}\x1b\\`,
				"\x1b]99;i=n1:d=0;title\x1b\\",
				`\x1b]99;i=n1:p=body:e=1:u=2;${base64("body text")}\x1b\\b`,
			].join(""),
		);
		assert.deepEqual(events, [
			{ kind: "desktop_notification", protocol: "osc9", title: "", body: "build finished", urgency: undefined },
			{ kind: "desktop_notification", protocol: "osc777", title: "Deploy", body: "Succeeded", urgency: undefined },
			{ kind: "desktop_notification", protocol: "osc99", title: "plain title", body: "", urgency: undefined },
			{ kind: "desktop_notification", protocol: "osc99", title: "Chunked title", body: "body text", urgency: "critical" },
		]);
		assert.equal(screen.snapshot().text, "ab");
	});

	it("reports every program status state and kind, every progress state, each prompt mark and both title commands", (t) => {
		const { screen, events } = protocol(t);
		const states = ["idle", "working", "done", "blocked", "error"] as const;
		const kinds = ["permission", "question", "auth"] as const;
		fragmented(
			screen,
			[
				...states.map((state) => `\x1b]7501;state=${state}\x07`),
				...kinds.map((kind) => `\x1b]7501;state=blocked:kind=${kind}\x07`),
				"\x1b]9;4;0\x07\x1b]9;4;1;5\x07\x1b]9;4;2;60\x07\x1b]9;4;3\x07\x1b]9;4;4;70\x07",
				"\x1b]133;A\x07\x1b]133;B\x07\x1b]133;C\x07\x1b]133;D;0\x07",
				"\x1b]0;icon and title\x07\x1b]2;title only\x07",
			].join(""),
		);
		const status = (state: (typeof states)[number], statusKind?: (typeof kinds)[number]) => ({
			kind: "program_status",
			state,
			statusKind,
			progress: undefined,
			id: "",
			app: "",
			title: "",
			message: "",
		});
		assert.deepEqual(events, [
			...states.map((state) => status(state)),
			...kinds.map((kind) => status("blocked", kind)),
			{ kind: "progress", state: "remove", progress: undefined },
			{ kind: "progress", state: "set", progress: 5 },
			{ kind: "progress", state: "error", progress: 60 },
			{ kind: "progress", state: "indeterminate", progress: undefined },
			{ kind: "progress", state: "pause", progress: 70 },
			{ kind: "semantic_prompt", action: "prompt_start", exitCode: undefined },
			{ kind: "semantic_prompt", action: "input_start", exitCode: undefined },
			{ kind: "semantic_prompt", action: "output_start", exitCode: undefined },
			{ kind: "semantic_prompt", action: "command_end", exitCode: 0 },
			{ kind: "title_changed", title: "icon and title" },
			{ kind: "title_changed", title: "title only" },
		]);
	});

	it("reads OSC 99 urgency, rejects malformed base64 and caps text by UTF-8 bytes on character boundaries", (t) => {
		const { screen, events } = protocol(t);
		screen.write(
			encoder.encode(
				`\x1b]99;u=0;low\x1b\\\x1b]99;u=1;normal\x1b\\\x1b]99;e=1;${base64("ab").slice(0, 3)}\x1b\\\x1b]99;e=1;${base64("ok")}\x1b\\`,
			),
		);
		screen.write(encoder.encode(`\x1b]99;e=1;YW!j\x1b\\`));
		for (const text of ["é".repeat(3000), "😀".repeat(1500), "€".repeat(2000)])
			screen.write(encoder.encode(`\x1b]99;p=body;${text}\x1b\\`));
		screen.write(encoder.encode(`\x1b]99;i=t:d=0;${"€".repeat(1000)}\x1b\\\x1b]99;i=t;${"€".repeat(1000)}\x1b\\`));
		assert.deepEqual(events.slice(0, 3), [
			{ kind: "desktop_notification", protocol: "osc99", title: "low", body: "", urgency: "low" },
			{ kind: "desktop_notification", protocol: "osc99", title: "normal", body: "", urgency: "normal" },
			{ kind: "desktop_notification", protocol: "osc99", title: "ok", body: "", urgency: undefined },
		]);
		const capped = events.slice(3).map((event) => (event.kind === "desktop_notification" ? event.body : ""));
		assert.deepEqual(capped, ["é".repeat(2048), "😀".repeat(1024), "€".repeat(1365), ""]);
		const title = events.at(-1)!;
		assert.ok(title.kind === "desktop_notification");
		assert.equal(title.title, "€".repeat(1365));
	});

	it("reports a reset as cleared progress and program status when the child sends RIS", (t) => {
		const { screen, events } = protocol(t);
		screen.write(encoder.encode("\x1b]7501;state=working\x07\x1b]9;4;3\x07"));
		events.length = 0;
		screen.write(encoder.encode("\x1bc"));
		assert.deepEqual(events, [
			{ kind: "progress", state: "remove", progress: undefined },
			{ kind: "program_status", state: "clear", statusKind: undefined, progress: undefined, id: "", app: "", title: "", message: "" },
		]);
	});

	it("bounds unfinished OSC 99 notifications by count and by text size", (t) => {
		const { screen, events } = protocol(t);
		screen.write(encoder.encode("\x1b]99;i=first:d=0;lost\x1b\\"));
		for (let index = 0; index < 1000; index++) screen.write(encoder.encode(`\x1b]99;i=open${index}:d=0;x\x1b\\`));
		screen.write(encoder.encode("\x1b]99;i=first;kept\x1b\\"));
		for (let index = 0; index < 100; index++) screen.write(encoder.encode(`\x1b]99;i=big:d=0:p=body;${"y".repeat(1000)}\x1b\\`));
		screen.write(encoder.encode("\x1b]99;i=big:p=body;end\x1b\\"));
		assert.equal(events.length, 2);
		assert.deepEqual(events[0], { kind: "desktop_notification", protocol: "osc99", title: "kept", body: "", urgency: undefined });
		const big = events[1]!;
		assert.ok(big.kind === "desktop_notification");
		assert.ok(big.body.length <= 4096 && big.body.length >= 4000, `body length ${big.body.length}`);
	});

	it("keeps sixteen unfinished OSC 99 notifications, evicting the oldest, and forgets them on RIS", (t) => {
		const { screen, events } = protocol(t);
		const open = (count: number) => {
			for (let index = 0; index < count; index++) screen.write(encoder.encode(`\x1b]99;i=other${index}:d=0;x\x1b\\`));
		};
		screen.write(encoder.encode("\x1b]99;i=kept:d=0;first \x1b\\"));
		open(15);
		screen.write(encoder.encode("\x1b]99;i=kept;second\x1b\\\x1b]99;i=lost:d=0;first \x1b\\"));
		open(16);
		screen.write(encoder.encode("\x1b]99;i=lost;second\x1b\\\x1b]99;i=older:d=0;first \x1b\\\x1b]99;i=reset:d=0;first \x1b\\\x1bc"));
		screen.write(encoder.encode("\x1b]99;i=older;second\x1b\\\x1b]99;i=reset;second\x1b\\"));
		assert.deepEqual(
			events.filter((event) => event.kind === "desktop_notification").map((event) => event.title),
			["first second", "second", "second", "second"],
		);
	});

	it("drops OSC strings cancelled by CAN or SUB", (t) => {
		const { screen, events } = protocol(t);
		screen.write(encoder.encode("\x1b]9;never\x18\x1b]99;;never\x1a\x1b]9;shown\x07"));
		assert.deepEqual(events, [{ kind: "desktop_notification", protocol: "osc9", title: "", body: "shown", urgency: undefined }]);
	});

	it("skips C0 bytes inside OSC numbers and bodies as the engine does", (t) => {
		const { screen, events } = protocol(t);
		screen.write(encoder.encode("\x1b]99;;ti\x01tle\x1b\\\x1b]7\x0077;notify;T;B\x07"));
		assert.deepEqual(events, [
			{ kind: "desktop_notification", protocol: "osc99", title: "title", body: "", urgency: undefined },
			{ kind: "desktop_notification", protocol: "osc777", title: "T", body: "B", urgency: undefined },
		]);
		assert.equal(screen.snapshot().text, "");
	});
});

describe("TerminalScreen styled display", () => {
	for (const [name, base] of [
		["foreground palette", 30],
		["bright foreground palette", 90],
		["background palette", 40],
		["bright background palette", 100],
	] as const) {
		it(`round-trips all eight ${name} colors and returns to defaults`, (t) => {
			const colors = Array.from({ length: 8 }, (_, index) => `\x1b[${base + index}m${index}`).join("");
			styledRoundTrip(t, `default ${colors}\x1b[0m end`);
		});
	}

	it("round-trips 256-color foreground and background at low, middle and high indices", (t) => {
		styledRoundTrip(t, "\x1b[38;5;16;48;5;255mA\x1b[38;5;87;48;5;123mB\x1b[38;5;255;48;5;16mC\x1b[0mD");
	});

	it("round-trips truecolor foreground and background including zero and maximum channels", (t) => {
		styledRoundTrip(t, "\x1b[38;2;0;17;255;48;2;255;0;93mA\x1b[38;2;255;128;0;48;2;0;255;255mB\x1b[0mC");
	});

	it("projects SGR attributes and colours into the cell grid", (t) => {
		const [row] = cellRows(
			t,
			"\x1b[1mB\x1b[0;2mD\x1b[0;3mI\x1b[0;4mU\x1b[0;7mV\x1b[0;8mH\x1b[0;9mS\x1b[0;38;2;1;2;3;48;5;200mR\x1b[0;31mP\x1b[0mN\x1b[48;2;4;5;6mG\x1b[0;95m完\x1b[0m",
			13,
			1,
		);
		const styles = row!.map(
			({ chars, width, foreground, background, bold, dim, italic, underline, inverse, invisible, strikethrough }) => ({
				chars,
				width,
				foreground,
				background,
				flags: [bold, dim, italic, underline, inverse, invisible, strikethrough].map(Number).join(""),
			}),
		);
		const plain = { width: 1, foreground: { kind: "default" }, background: { kind: "default" } };
		const wide = { foreground: { kind: "palette", value: 13 }, background: { kind: "default" }, flags: "0000000" };
		assert.deepEqual(styles, [
			{ chars: "B", ...plain, flags: "1000000" },
			{ chars: "D", ...plain, flags: "0100000" },
			{ chars: "I", ...plain, flags: "0010000" },
			{ chars: "U", ...plain, flags: "0001000" },
			{ chars: "V", ...plain, flags: "0000100" },
			{ chars: "H", ...plain, flags: "0000010" },
			{ chars: "S", ...plain, flags: "0000001" },
			{ chars: "R", width: 1, foreground: { kind: "rgb", value: 0x010203 }, background: { kind: "palette", value: 200 }, flags: "0000000" },
			{ chars: "P", width: 1, foreground: { kind: "palette", value: 1 }, background: { kind: "default" }, flags: "0000000" },
			{ chars: "N", ...plain, flags: "0000000" },
			{ chars: "G", width: 1, foreground: { kind: "default" }, background: { kind: "rgb", value: 0x040506 }, flags: "0000000" },
			{ chars: "完", width: 2, ...wide },
			{ chars: "", width: 0, ...wide },
		]);
	});

	it("round-trips bold, italic, underline and inverse across individual and combined transitions", (t) => {
		styledRoundTrip(t, "\x1b[1mB\x1b[22;3mI\x1b[23;4mU\x1b[24;7mV\x1b[1;3;4;31;44mX\x1b[22;23;24;27mC\x1b[0mD");
	});

	it("emits wide CJK glyphs once and trims default trailing spaces and blank rows", (t) => {
		const screen = terminal(t);
		fragmented(screen, "\x1b[31m完成\x1b[0m   \r\n\r\n");
		assert.equal(withoutSgr(screen.styledScreen().text), "完成");
		styledRoundTrip(t, "\x1b[31m完成\x1b[0m   \r\n\r\n");
	});

	it("keeps a trailing colored-background run, including a row containing only styled blanks", (t) => {
		const input = "X\x1b[44m   \x1b[0m  \r\n\x1b[48;2;12;34;56m  \x1b[0m";
		const screen = terminal(t);
		fragmented(screen, input);
		assert.equal(withoutSgr(screen.styledScreen().text), "X   \n  ");
		styledRoundTrip(t, input);
	});

	it("shows the active alternate screen and restores the normal screen on exit", (t) => {
		const screen = terminal(t);
		fragmented(screen, "\x1b[31mnormal\x1b[0m\x1b[?1049h\x1b[H\x1b[44malternate\x1b[0m");
		const alternate = screen.styledScreen();
		assert.equal(alternate.view.screen, "alternate");
		assert.equal(withoutSgr(alternate.text), "alternate");
		assert.deepEqual(cellRows(t, alternate.text, 20, 3), cellRows(t, "\x1b[44malternate\x1b[0m", 20, 3));
		fragmented(screen, "\x1b[?1049l");
		const normal = screen.styledScreen();
		assert.equal(normal.view.screen, "normal");
		assert.equal(withoutSgr(normal.text), "normal");
	});

	it("reconstructs only SGR rather than leaking child OSC, movement, erase or mode-switch controls", (t) => {
		const screen = terminal(t);
		fragmented(screen, "obsolete\x1b[2J\x1b[H\x1b]0;secret-title\x07\x1b[?2004h\x1b[?25l\x1b[?1049h\x1b[H\x1b[2;3H\x1b[32m完成\x1b[0m");
		const text = screen.styledScreen().text;
		assert.equal(withoutSgr(text), "\n  完成");
		assert.ok(text.includes("\x1b["), "fixture must retain styling to exercise the SGR allowlist");
		assert.ok(!withoutSgr(text).includes("\x1b"), "every escape must be an SGR sequence");
		assert.ok(!withoutSgr(text).includes("\x07"), "OSC terminators must not survive");
	});

	it("does not consume pending rendered content or its unseen history", (t) => {
		const screen = terminal(t);
		fragmented(screen, "1\r\n2\r\n3\r\n\x1b[31m4\x1b[0m");
		const styled = screen.styledScreen();
		assert.equal(withoutSgr(styled.text), "1\n2\n3\n4");
		const observation = rendered(screen.observe(), "1\n2\n3\n4", 1);
		assert.deepEqual(styled.view, observation.view);
		assert.deepEqual(screen.observe(), { kind: "unchanged", view: observation.view });
	});

	it("keeps the history a consuming observation reported, while the next observation reports only rows scrolled since", (t) => {
		const screen = terminal(t);
		fragmented(screen, "1\r\n2\r\n3\r\n4\r\n5");
		rendered(screen.observe(), "1\n2\n3\n4\n5", 2);
		fragmented(screen, "\r\n6\r\n7");
		assert.equal(withoutSgr(screen.styledScreen().text), "1\n2\n3\n4\n5\n6\n7");
		rendered(screen.observe(), "5\n6\n7");
		assert.equal(withoutSgr(screen.styledScreen().text), "1\n2\n3\n4\n5\n6\n7");
	});
});

describe("TerminalScreen parsed change subscriptions", () => {
	it("notifies once per child write, with no historical replay, and not on observation", (t) => {
		const screen = terminal(t);
		fragmented(screen, "before");
		const seen: string[] = [];
		screen.onChange(() => seen.push(withoutSgr(screen.styledScreen().text)));
		assert.deepEqual(seen, []);
		screen.write(encoder.encode("\r\x1b[2K\x1b[31mafter\x1b[0m"));
		assert.deepEqual(seen, ["after"]);
		rendered(screen.observe(), "after");
		assert.deepEqual(seen, ["after"], "a consuming observation must not notify");
	});

	it("stops notifying immediately after unsubscribe", (t) => {
		const screen = terminal(t);
		let calls = 0;
		const unsubscribe = screen.onChange(() => {
			calls++;
		});
		screen.write(encoder.encode("first"));
		assert.equal(calls, 1);
		unsubscribe();
		unsubscribe();
		fragmented(screen, " later");
		assert.equal(calls, 1);
		assert.equal(screen.snapshot().text, "first later");
	});

	it("clears subscribers on release and ignores subsequent writes", (t) => {
		const replies: string[] = [];
		const screen = terminal(t, 20, 3, (bytes) => replies.push(decoder.decode(bytes)));
		let calls = 0;
		let events = 0;
		screen.onChange(() => {
			calls++;
		});
		screen.onProtocolEvent(() => {
			events++;
		});
		screen.write(encoder.encode("first\x1b[6n\x1b]2;title\x07"));
		assert.deepEqual([calls, events, replies], [1, 1, ["\x1b[1;6R"]]);
		screen.release();
		screen.write(encoder.encode("ignored\x1b[6n\x1b]2;title\x07"));
		assert.deepEqual([calls, events, replies], [1, 1, ["\x1b[1;6R"]]);
	});
});
