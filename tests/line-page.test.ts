import { strict as assert } from "node:assert";
import { describe, it } from "node:test";
import { DEFAULT_MAX_BYTES } from "@oh-my-pi/pi-coding-agent/tools/streaming-output";
import { pageLines } from "../src/line-page.ts";

const rows = Array.from({ length: 10 }, (_, index) => `row-${index + 1}`);

describe("a page of terminal lines", () => {
	it("stops at the line limit and names the line to continue at", () => {
		const page = pageLines("term://a", rows, { selector: { kind: "none" }, maxLines: 3, numbered: false });
		assert.equal(page.content, "row-1\nrow-2\nrow-3");
		assert.deepEqual(page.notes, ["Continue at term://a:4- (10 lines)."]);
	});

	it("gives the last lines and separate ranges under their own numbers", () => {
		const tail = pageLines("term://a", rows, { selector: { kind: "tail", count: 2 }, maxLines: 100, numbered: true });
		assert.equal(tail.content, "9|row-9\n10|row-10");
		const ranges = pageLines("term://a", rows, {
			selector: {
				kind: "lines",
				ranges: [
					{ startLine: 2, endLine: 3 },
					{ startLine: 7, endLine: 7 },
				],
			},
			maxLines: 100,
			numbered: true,
		});
		assert.equal(ranges.content, "2|row-2\n3|row-3\n7|row-7");
		assert.deepEqual(ranges.notes, []);
	});

	it("clips a line that alone passes the byte limit and goes on after it", () => {
		const page = pageLines("term://a", ["x".repeat(DEFAULT_MAX_BYTES + 10), "next"], {
			selector: { kind: "none" },
			maxLines: 100,
			numbered: false,
		});
		assert.equal(Buffer.byteLength(page.content), DEFAULT_MAX_BYTES);
		assert.deepEqual(page.notes, ["Line 1 clipped to the read byte limit.", "Continue at term://a:2- (2 lines)."]);
	});

	it("says so when the range lies past the end", () => {
		const page = pageLines("term://a", rows, {
			selector: { kind: "lines", ranges: [{ startLine: 20, endLine: 30 }] },
			maxLines: 100,
			numbered: false,
		});
		assert.equal(page.content, "");
		assert.deepEqual(page.notes, ["No lines in the requested range (10 lines)."]);
	});
});
