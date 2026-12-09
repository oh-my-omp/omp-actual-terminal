import { strict as assert } from "node:assert";
import { it } from "node:test";
import { NO_OUTPUT } from "../src/collect.ts";
import { finalizeProcessResult, renderProcessResultText } from "../src/tool-result.ts";

it("render: held-open sessions carry the explanatory note, exited sessions do not", () => {
	const running = finalizeProcessResult({
		operation: "bash",
		wallTimeSec: 1,
		collected: NO_OUTPUT,
		jobId: "bg_7",
		exitCode: undefined,
		signal: null,
		failure: null,
		extra: { note: "shell has exited, but background process(es) still hold the terminal" },
	});
	const runningText = renderProcessResultText(running);
	assert.match(runningText, /\[still running\]/);
	assert.match(runningText, /note: shell has exited, but background process/);

	const exited = finalizeProcessResult({
		operation: "bash",
		wallTimeSec: 0.1,
		collected: NO_OUTPUT,
		jobId: undefined,
		exitCode: 0,
		signal: null,
		failure: null,
	});
	const exitedText = renderProcessResultText(exited);
	assert.match(exitedText, /\[exited\]/);
	assert.doesNotMatch(exitedText, /note:/);
});
