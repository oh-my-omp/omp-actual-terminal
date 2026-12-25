import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { Type } from "@oh-my-pi/omptype/typebox";
import type { AgentToolResult, ExtensionTheme, ToolDefinition } from "@oh-my-pi/pi-coding-agent";
import { loadExtensions } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/loader";
import { DEFAULT_MAX_LINES } from "@oh-my-pi/pi-coding-agent/tools/streaming-output";
import type { JSXNode, UiNode } from "@oh-my-pi/pi-tui";
import { isUiNode, setNativeRenderingForTest } from "@oh-my-pi/pi-tui";
import type { FinalScreenOutput } from "../src/collect.ts";
import { stubExtensionApi } from "../src/omomp-shared/host-stub.ts";
import {
	type ActivatedExtension,
	bashToolHooks,
	killShellArgs,
	parseResultView,
	presentOnOmp,
	terminalStepsShellArgs,
	toShellResult,
	withHostPresentation,
} from "../src/omp-presentation.ts";
import { SessionStore } from "../src/session-store.ts";
import { TerminalGrid } from "../src/terminal-screen.ts";
import {
	type FinalizeKillInput,
	type FinalizeProcessInput,
	finalizeKillResult,
	finalizeProcessResult,
	type ProcessResultDetails,
	renderKillResultText,
	renderProcessResultText,
	truncationMarker,
} from "../src/tool-result.ts";

function finalScreen(text: string): FinalScreenOutput {
	const lines = text.split("\n");
	return {
		kind: "final-screen",
		projection: {
			view: { screen: "normal", cols: 120, rows: lines.length, cursor: { row: 1, col: 1 } },
			retainedLines: lines,
			screenLines: lines,
			grid: new TerminalGrid(0, 0, new Uint32Array(0), []),
			appearance: "dark",
			historyMayBeTruncated: false,
		},
	};
}

const exitedDetails: ProcessResultDetails = {
	chunk_id: "86445f",
	wall_time_seconds: 0.007,
	output: "ok\n",
	original_token_count: 1,
	log_path: "/tmp/omp-presentation-exit.log",
	output_bytes_total: 3,
	operation: "bash",
	status: "exited",
	running: false,
	exit_code: 0,
	cwd: "/repo",
	command: "echo ok",
	yield_time_ms: 10000,
};

const processInput: FinalizeProcessInput = {
	operation: "bash",
	running: false,
	wallTimeSec: 0.25,
	collected: finalScreen("last output\n"),
	terminalId: undefined,
	exitCode: 0,
	signal: null,
	failure: null,
	logPath: "/tmp/omp-presentation-process.log",
};

const killInput: FinalizeKillInput = {
	wallTimeSec: 0.003,
	collected: finalScreen("last output\n"),
	totalBytes: 12,
	terminalId: "5e8d2b1c4a90",
	pid: 45828,
	requestedSignal: "SIGTERM",
	exitCode: undefined,
	signal: "SIGTERM",
	failure: null,
	logPath: "/tmp/omp-presentation-kill.log",
	cwd: "/repo",
	command: "cat",
	escalated: false,
	killed: true,
};

function processView(details: ProcessResultDetails) {
	return parseResultView(
		{
			details,
			content: [{ type: "text", text: renderProcessResultText(details) }],
			isError: false,
		},
		false,
	);
}

function stepsView(details: ProcessResultDetails) {
	return parseResultView(
		{
			details,
			content: [{ type: "text", text: renderProcessResultText(details) }],
			isError: false,
		},
		false,
	);
}

const noisyOutput = Array.from({ length: DEFAULT_MAX_LINES + 1000 }, (_, index) => `line-${index + 1}`).join("\n");

describe("omp shell result presentation", () => {
	it("presents a zero exit as output only, with milliseconds and a successful exit code", () => {
		const view = processView(exitedDetails);
		assert.equal(view.kind, "exited");
		assert.deepEqual(toShellResult(view), {
			content: [{ type: "text", text: exitedDetails.output }],
			details: { exitCode: 0, wallTimeMs: exitedDetails.wall_time_seconds * 1000 },
			isError: false,
		});
	});

	it("classifies a nonzero exit as an error even when the tool envelope is not an error", () => {
		const details = { ...exitedDetails, output: "boom\n", exit_code: 3, command: "echo boom; exit 3" };
		const view = processView(details);
		assert.equal(view.kind, "exited");
		assert.deepEqual(toShellResult(view), {
			content: [{ type: "text", text: "boom\n" }],
			details: { exitCode: 3, wallTimeMs: 7 },
			isError: true,
		});
	});

	for (const operation of ["bash", "terminal_steps"] as const) {
		it(`presents a yielded live ${operation} result as open`, () => {
			const details: ProcessResultDetails = {
				chunk_id: "6cba2f",
				wall_time_seconds: 0.501,
				output: "",
				original_token_count: 0,
				log_path: "/tmp/omp-presentation-live.log",
				output_bytes_total: 0,
				operation,
				status: "running",
				running: true,
				job_id: "0f3c9a5d7b21",
				cwd: "/repo",
				command: "sleep 3; echo done",
				tool_time_utc: "2026-10-10T11:34:59.455Z",
			};
			const view = processView(details);
			assert.equal(view.kind, "open");
			assert.deepEqual(toShellResult(view), {
				content: [{ type: "text", text: "" }],
				details: { wallTimeMs: 501, terminalId: "0f3c9a5d7b21" },
				isError: false,
			});
		});
	}

	it("presents partial details as streaming without terminal or background metadata", () => {
		const details = {
			job_id: "0f3c9a5d7b21",
			pid: 45842,
			running: true,
			total_bytes: 18,

			command: "printf 'update-1\\n'; sleep 0.35; printf 'update-2\\n'",
			cwd: "/repo",
			log_path: "/tmp/omp-presentation-stream.log",
			output: "update-1\nupdate-2\n",
		};
		const view = parseResultView({ details, content: [{ type: "text", text: details.output }] }, true);
		assert.deepEqual(view, { kind: "streaming", output: details.output });
		const result = toShellResult(view);
		assert.deepEqual(result, { content: [{ type: "text", text: details.output }], details: {}, isError: false });
		for (const field of ["exitCode", "wallTimeMs", "async"]) {
			assert.equal(Object.hasOwn(result.details, field), false);
		}
	});

	it("appends the exact recovery marker after a blank line and keeps it last", () => {
		const details = finalizeProcessResult({
			...processInput,
			collected: finalScreen(noisyOutput),
		});
		const marker = truncationMarker(details.truncation, details.log_path);
		assert.equal(details.truncation?.truncated, true);
		const total = DEFAULT_MAX_LINES + 1000;
		assert.equal(marker, `[Showing lines 1001-${total} of ${total}. Full output: ${details.log_path}]`);
		const result = toShellResult(processView(details));
		assert.ok(result.content[0]);
		assert.equal(result.content[0].text, `${details.output.replace(/\n+$/, "")}\n\n${marker}`);
		assert.equal(result.content[0].text.split("\n").at(-1), marker);
		assert.equal(result.isError, false);
	});

	it("shows a nonexistent-workdir failure and marks it as an error", () => {
		const failure =
			"process error: ENOENT: no such file or directory, posix_spawn 'bash' (check shell binary and workdir: /definitely/not/a/real/dir)";
		const details: ProcessResultDetails = {
			...exitedDetails,
			output: "",
			exit_code: undefined,
			wall_time_seconds: 0.001,
			failure_message: failure,
			cwd: "/definitely/not/a/real/dir",
			command: "echo hi",
		};
		const view = processView(details);
		assert.equal(view.kind, "exited");
		assert.deepEqual(toShellResult(view), {
			content: [{ type: "text", text: `[failure: ${failure}]` }],
			details: { exitCode: undefined, wallTimeMs: 1 },
			isError: true,
		});
	});

	it("marks signal-terminated exec as an error and shows its signal", () => {
		const details = finalizeProcessResult({ ...processInput, exitCode: undefined, signal: "SIGTERM" });
		const view = processView(details);
		assert.equal(view.kind, "exited");
		assert.deepEqual(toShellResult(view), {
			content: [{ type: "text", text: "last output\n\n[signal: SIGTERM]" }],
			details: { exitCode: undefined, wallTimeMs: 250 },
			isError: true,
		});
	});

	it("does not treat the expected SIGTERM from successful kill as an error", () => {
		const details = finalizeKillResult(killInput);
		assert.equal(details.signal, "SIGTERM");
		const view = parseResultView({ details, content: [{ type: "text", text: renderKillResultText(details) }] }, false);
		assert.equal(view.kind, "killed");
		assert.deepEqual(toShellResult(view), {
			content: [{ type: "text", text: details.output }],
			details: { wallTimeMs: 3 },
			isError: false,
		});
	});

	it("shows SIGKILL escalation without making a successful kill an error", () => {
		const details = finalizeKillResult({ ...killInput, escalated: true, signal: "SIGKILL" });
		const view = parseResultView({ details, content: [] }, false);
		assert.equal(view.kind, "killed");
		assert.deepEqual(toShellResult(view), {
			content: [{ type: "text", text: "last output\n\n[escalated to SIGKILL]" }],
			details: { wallTimeMs: 3 },
			isError: false,
		});
	});

	it("shows failed kill diagnostics and marks the result as an error", () => {
		const failure = "process still running; session remains registered";
		const details = finalizeKillResult({ ...killInput, killed: false, signal: null, failure, escalated: true });
		const view = parseResultView({ details, content: [] }, false);
		assert.equal(view.kind, "kill_failed");
		assert.deepEqual(toShellResult(view), {
			content: [{ type: "text", text: `last output\n\n[kill failed: ${failure}]` }],
			details: { wallTimeMs: 3 },
			isError: true,
		});
	});

	it("preserves thrown-error text and error status without details", () => {
		const view = parseResultView(
			{
				details: undefined,
				content: [{ type: "text", text: "unknown job_id: 0f3c9a5d7b21" }],
				isError: true,
			},
			false,
		);
		assert.deepEqual(view, { kind: "message", text: "unknown job_id: 0f3c9a5d7b21", isError: true });
		assert.deepEqual(toShellResult(view), {
			content: [{ type: "text", text: "unknown job_id: 0f3c9a5d7b21" }],
			details: {},
			isError: true,
		});
	});

	it("strips ANSI and OSC controls from persisted output and failure notices", () => {
		const details = {
			...exitedDetails,
			output: "\x1b[31mred\x1b[0m\x1b]52;c;YXR0YWNrZXI=\x07\n",
			failure_message: "\x1b[31mbad\x1b[0m\x1b]0;unsafe title\x1b\\ workdir",
		};
		const result = toShellResult(processView(details));
		assert.ok(result.content[0]);
		assert.equal(result.content[0].text, "red\n\n[failure: bad workdir]");
		for (const control of "\u001b\u0007\u009b\u009d") assert.equal(result.content[0].text.includes(control), false);
		assert.equal(result.isError, true);
	});

	for (const scenario of ["signal", "failure", "escalated kill", "failed kill"] as const) {
		it(`keeps recovery marker last when truncated output also has a ${scenario} notice`, () => {
			const collected = finalScreen(noisyOutput);
			const details =
				scenario === "signal" || scenario === "failure"
					? finalizeProcessResult({
							...processInput,
							collected,
							exitCode: undefined,
							signal: scenario === "signal" ? "SIGTERM" : null,
							failure: scenario === "failure" ? "process error" : null,
						})
					: finalizeKillResult({
							...killInput,
							collected,
							escalated: true,
							killed: scenario === "escalated kill",
							signal: scenario === "escalated kill" ? "SIGKILL" : null,
							failure: scenario === "failed kill" ? "process still running" : null,
						});
			const marker = truncationMarker(details.truncation, details.log_path);
			assert.equal(details.truncation?.truncated, true);
			assert.ok(marker);
			const [first] = toShellResult(parseResultView({ details, content: [] }, false)).content;
			assert.ok(first);
			const { text } = first;
			assert.equal(text.split("\n").at(-1), marker);
			assert.ok(text.startsWith(`${details.output.replace(/\n+$/, "")}\n\n`), "notices must follow a blank line");
		});
	}
});

describe("omp shell argument presentation", () => {
	it("describes streamed partial args, steps text, a file and more than twelve lines", () => {
		assert.deepEqual(terminalStepsShellArgs(undefined), { command: "# steps → ?\n…" });
		assert.deepEqual(terminalStepsShellArgs({}), { command: "# steps → ?\n…" });
		assert.deepEqual(terminalStepsShellArgs({ job_id: "0f3c9a5d7b21" }), { command: "# steps → 0f3c9a5d7b21\n…" });
		assert.deepEqual(terminalStepsShellArgs({ steps: "line ping\nexpect got:ping\n" }), {
			command: "# steps → ?\nline ping\nexpect got:ping",
		});
		assert.deepEqual(terminalStepsShellArgs({ job_id: "0f3c9a5d7b21", steps: "line ping\nexpect got:ping" }), {
			command: "# steps → 0f3c9a5d7b21\nline ping\nexpect got:ping",
		});
		assert.deepEqual(terminalStepsShellArgs({ job_id: "0f3c9a5d7b21", file: "local://steps.txt" }), {
			command: "# steps → 0f3c9a5d7b21\nfile local://steps.txt",
		});
		const lines = Array.from({ length: 14 }, (_, index) => `line ${index + 1}`);
		assert.deepEqual(terminalStepsShellArgs({ job_id: "0f3c9a5d7b21", steps: lines.join("\n") }), {
			command: ["# steps → 0f3c9a5d7b21", ...lines.slice(0, 12), "… 2 more lines"].join("\n"),
		});
	});

	it("describes default and custom kill signals, including streamed missing args", () => {
		assert.deepEqual(killShellArgs({ job_id: "0f3c9a5d7b21" }), { command: "# kill 0f3c9a5d7b21 (SIGTERM)" });
		assert.deepEqual(killShellArgs({ job_id: "0f3c9a5d7b21", signal: "SIGINT" }), { command: "# kill 0f3c9a5d7b21 (SIGINT)" });
		assert.deepEqual(killShellArgs(undefined), { command: "# kill ? (SIGTERM)" });
	});
});

function cardNode(render: JSXNode | undefined): UiNode {
	if (render === undefined || !isUiNode(render)) assert.fail("the shell card is not one node");
	return render;
}

function childOf(node: UiNode, kind: string): UiNode {
	const child = node.children().find((candidate) => candidate.kind === kind);
	if (child === undefined) assert.fail(`the shell card has no ${kind} node`);
	return child;
}

function propsOf(node: UiNode): Record<string, unknown> {
	return { ...node.props() };
}

function spanTokens(node: UiNode): ReadonlyArray<{ readonly t: string; readonly s?: string }> {
	const spans: unknown = propsOf(node).spans;
	if (!Array.isArray(spans)) return [];
	const list: readonly unknown[] = spans;
	const tokens: Array<{ t: string; s?: string }> = [];
	for (const span of list) {
		if (typeof span !== "object" || span === null || !("t" in span) || typeof span.t !== "string") continue;
		tokens.push("s" in span && typeof span.s === "string" ? { t: span.t, s: span.s } : { t: span.t });
	}
	return tokens;
}

function kinds(node: UiNode): readonly string[] {
	return node.children().map((child) => child.kind);
}

function headOf(card: UiNode): UiNode {
	const head = card.children()[0];
	if (head === undefined || head.kind !== "row") assert.fail("the card's first row is not a head row");
	return head;
}

function glyphOf(head: UiNode): { readonly kind: string; readonly name?: unknown; readonly tone?: unknown } | undefined {
	const first = head.children()[0];
	if (first === undefined || first.kind === "text") return undefined;
	const props = propsOf(first);
	return { kind: first.kind, name: props.name, tone: props.tone };
}

function lastText(card: UiNode): UiNode {
	const footer = card.children().at(-1);
	if (footer === undefined || footer.kind !== "text") assert.fail("the card has no footer text");
	return footer;
}

function exitedPty(exitCode: number, output: string): AgentToolResult {
	return {
		details: { operation: "bash", status: "exited", running: false, output, exit_code: exitCode, wall_time_seconds: 0.033 },
		content: [],
	};
}

const stepsParameters = Type.Object({
	job_id: Type.Optional(Type.String()),
	steps: Type.Optional(Type.String()),
	file: Type.Optional(Type.String()),
});

async function terminalStepsTool(): Promise<ToolDefinition<typeof stepsParameters, ProcessResultDetails>> {
	const registered: ToolDefinition<typeof stepsParameters, ProcessResultDetails>[] = [];
	const presented = await presentOnOmp(
		stubExtensionApi({
			registerTool: (tool) => {
				registered.push(tool as unknown as ToolDefinition<typeof stepsParameters, ProcessResultDetails>);
			},
		}),
	);
	presented.registerTool({
		name: "terminal_steps",
		label: "Terminal steps",
		description: "Test registration",
		parameters: stepsParameters,
		execute: async () => {
			throw new Error("This presentation test must not execute a tool");
		},
	});
	const tool = registered[0];
	if (tool === undefined) assert.fail("presentOnOmp registered no terminal_steps tool");
	return tool;
}

function terminalStepsCard(
	tool: ToolDefinition<typeof stepsParameters, ProcessResultDetails>,
	result: AgentToolResult,
	options: { readonly expanded: boolean; readonly isPartial: boolean },
	args: Readonly<Record<string, unknown>>,
): UiNode {
	const render = tool.renderResult;
	if (render === undefined) assert.fail("terminal_steps has no renderResult");
	const rendered = render(result, options, undefined as unknown as ExtensionTheme, args);
	if (rendered === undefined) assert.fail("terminal_steps rendered no card");
	return cardNode(rendered as JSXNode);
}

describe("omp shell card hooks", () => {
	const collapsed = { expanded: false, isPartial: false };
	const expanded = { expanded: true, isPartial: false };
	const bash = bashToolHooks(() => "Bash");

	it("draws a head row in the terminal: error glyph, strong label, muted command summary, then output and footer", () => {
		const card = cardNode(
			bash.renderResult(exitedPty(3, "hello-from-pty\n"), collapsed, undefined, {
				command: "printf hello-from-pty; exit 3",
				pty: true,
			}),
		);
		assert.deepEqual(kinds(card), ["row", "ansi", "text"]);
		const head = headOf(card);
		assert.deepEqual(glyphOf(head), { kind: "icon", name: "status.error", tone: "error" });
		assert.deepEqual(
			head
				.children()
				.slice(1)
				.map((child) => spanTokens(child).map((span) => span.s)),
			[["strong"], ["muted"]],
		);
		assert.equal(propsOf(head.children()[2]!).truncate, "end");
		assert.equal(propsOf(childOf(card, "ansi")).text, "hello-from-pty");
		assert.equal(spanTokens(lastText(card))[0]?.s, "error");
	});

	it("gives a zero exit the success glyph in the terminal head", () => {
		const card = cardNode(bash.renderResult(exitedPty(0, "ok\n"), collapsed, undefined, { command: "true", pty: true }));
		assert.deepEqual(glyphOf(headOf(card)), { kind: "icon", name: "status.success", tone: "success" });
		assert.equal(spanTokens(lastText(card))[0]?.s, "success");
	});

	it("spins the head glyph while the call runs and keeps the head row in the streamed card", () => {
		const call = cardNode(bash.renderCall({ command: "sleep 9", pty: true }, collapsed));
		assert.equal(glyphOf(headOf(call))?.kind, "spinner");
		const streaming = cardNode(
			bash.renderResult(
				{ details: { operation: "bash", job_id: "0f3c9a5d7b21", running: true, output: "tick\n" }, content: [] },
				{ expanded: false, isPartial: true },
				undefined,
				{ command: "sleep 9", pty: true },
			),
		);
		assert.equal(glyphOf(headOf(streaming))?.kind, "spinner");
		assert.deepEqual(kinds(streaming), ["row", "ansi", "text"]);
	});

	it("folds the terminal body: the full command and output only when expanded", () => {
		const output = `${Array.from({ length: 30 }, (_, index) => `line-${index}`).join("\n")}\n`;
		const args = { command: "seq 30\necho done", pty: true };
		const folded = cardNode(bash.renderResult(exitedPty(0, output), collapsed, undefined, args));
		assert.deepEqual(kinds(folded), ["row", "ansi", "text"]);
		assert.equal(String(propsOf(childOf(folded, "ansi")).text).split("\n").length, 10);
		const open = cardNode(bash.renderResult(exitedPty(0, output), expanded, undefined, args));
		assert.deepEqual(kinds(open), ["row", "code", "ansi", "text"]);
		assert.equal(String(propsOf(childOf(open, "ansi")).text).split("\n").length, 30);
		assert.equal(spanTokens(headOf(open).children()[2]!)[0]?.t.includes("\n"), false);
	});

	it("keeps the Tern body headless: the pty card is command, ansi screen and footer, omp's own bash is left to the host", (t) => {
		t.after(() => setNativeRenderingForTest(false));
		setNativeRenderingForTest(true);
		const card = cardNode(bash.renderResult(exitedPty(3, "boom\n"), collapsed, undefined, { command: "exit 3", pty: true }));
		assert.deepEqual(kinds(card), ["code", "ansi", "text"]);
		assert.equal(spanTokens(lastText(card))[0]?.s, "error");
		const native: AgentToolResult = { details: { wallTimeMs: 12 }, content: [{ type: "text", text: "hello from omp\n" }] };
		assert.equal(bash.renderCall({ command: "echo hello" }, collapsed), undefined);
		assert.equal(bash.renderResult(native, collapsed, undefined, { command: "echo hello" }), undefined);
		assert.equal(kinds(cardNode(bash.renderCall({ command: "ssh host", pty: true }, collapsed)))[0], "code");
	});

	it("draws omp's own bash in the terminal from the host's details shape", () => {
		const done: AgentToolResult = { details: { wallTimeMs: 12 }, content: [{ type: "text", text: "hello from omp\n" }] };
		const card = cardNode(bash.renderResult(done, collapsed, undefined, { command: "echo hello" }));
		assert.deepEqual(glyphOf(headOf(card)), { kind: "icon", name: "status.success", tone: "success" });
		assert.equal(propsOf(childOf(card, "ansi")).text, "hello from omp");

		const failed: AgentToolResult = { details: { exitCode: 2 }, content: [{ type: "text", text: "nope\n" }], isError: true };
		assert.deepEqual(glyphOf(headOf(cardNode(bash.renderResult(failed, collapsed, undefined, { command: "false" })))), {
			kind: "icon",
			name: "status.error",
			tone: "error",
		});

		const background: AgentToolResult = {
			details: { async: { state: "running", jobId: "3d9e1f7a2c64", type: "bash" } },
			content: [],
		};
		const live = cardNode(bash.renderResult(background, collapsed, undefined, { command: "sleep 9" }));
		assert.equal(glyphOf(headOf(live)), undefined);
		assert.equal(spanTokens(lastText(live))[0]?.s, "warning");
	});

	it("names an open terminal and a native background job in the footer", () => {
		const terminal = cardNode(
			bash.renderResult(
				{
					details: { operation: "bash", status: "running", job_id: "0f3c9a5d7b21", running: true, output: "tick\n" },
					content: [],
				},
				collapsed,
				undefined,
				{ command: "sleep 9", pty: true },
			),
		);
		assert.equal(spanTokens(lastText(terminal))[0]?.t, "background · terminal 0f3c9a5d7b21");
		const job = cardNode(
			bash.renderResult(
				{ details: { async: { state: "running", jobId: "3d9e1f7a2c64", type: "bash" } }, content: [] },
				collapsed,
				undefined,
				{ command: "sleep 9" },
			),
		);
		assert.equal(spanTokens(lastText(job))[0]?.t, "background · job 3d9e1f7a2c64");
	});

	it("draws terminal steps operations, the background note and the stopped note on its cards", async () => {
		const tool = await terminalStepsTool();
		const details: ProcessResultDetails = {
			chunk_id: "6cba2f",
			wall_time_seconds: 0.5,
			output: "got:ping\n",
			original_token_count: 1,
			log_path: "/tmp/omp-presentation-steps.log",
			output_bytes_total: 9,
			operation: "terminal_steps",
			status: "running",
			running: true,
			job_id: "0f3c9a5d7b21",
			cwd: "/repo",
			command: "printf 'pty-%s\\n' ready; while read -r line; do echo \"got:$line\"; done",
			steps: { state: "background", total: 2, at: { line: 2, source: "expect got:ping" } },
		};
		const backgroundArgs = { job_id: "0f3c9a5d7b21", steps: "line ping\nexpect got:ping" };
		const backgroundView = stepsView(details);
		assert.equal(backgroundView.kind, "open");
		if (backgroundView.kind !== "open") assert.fail("terminal_steps background result is not open");
		assert.equal(backgroundView.steps, "[steps in the background at line 2: expect got:ping]");
		assert.deepEqual(toShellResult(backgroundView), {
			content: [{ type: "text", text: "got:ping\n\n[steps in the background at line 2: expect got:ping]" }],
			details: { wallTimeMs: 500, terminalId: "0f3c9a5d7b21" },
			isError: false,
		});
		const backgroundResult: AgentToolResult = {
			details,
			content: [{ type: "text", text: renderProcessResultText(details) }],
			isError: false,
		};
		const backgroundCard = terminalStepsCard(tool, backgroundResult, collapsed, backgroundArgs);
		assert.deepEqual(kinds(backgroundCard), ["row", "ansi", "text"]);
		const backgroundHead = headOf(backgroundCard);
		assert.equal(glyphOf(backgroundHead), undefined);
		const backgroundParts = backgroundHead.children();
		assert.deepEqual(spanTokens(backgroundParts[backgroundParts.length - 2]!), [{ t: "Terminal steps", s: "strong" }]);
		assert.deepEqual(spanTokens(backgroundParts[backgroundParts.length - 1]!), [
			{ t: "# steps → 0f3c9a5d7b21 line ping expect got:ping", s: "muted" },
		]);
		const backgroundOutput = String(propsOf(childOf(backgroundCard, "ansi")).text);
		assert.match(backgroundOutput, /got:ping/);
		assert.match(backgroundOutput, /\[steps in the background at line 2: expect got:ping\]/);
		assert.deepEqual(spanTokens(lastText(backgroundCard))[0], { t: "background · terminal 0f3c9a5d7b21", s: "warning" });
		const expandedCard = terminalStepsCard(tool, backgroundResult, expanded, backgroundArgs);
		assert.deepEqual(kinds(expandedCard), ["row", "text", "ansi", "text"]);
		assert.deepEqual(spanTokens(expandedCard.children()[1]!), [{ t: "# steps → 0f3c9a5d7b21\nline ping\nexpect got:ping", s: "muted" }]);

		const stoppedDetails: ProcessResultDetails = {
			...details,
			status: "exited",
			running: false,
			exit_code: 0,
			steps: {
				state: "stopped",
				total: 3,
				at: { line: 2, source: "expect never" },
				cause: "terminal_ended",
				notRun: [{ line: 3, source: "line after" }],
			},
		};
		const stoppedArgs = { job_id: "0f3c9a5d7b21", steps: "line ping\nexpect never\nline after" };
		const stoppedView = stepsView(stoppedDetails);
		assert.equal(stoppedView.kind, "exited");
		if (stoppedView.kind !== "exited") assert.fail("terminal_steps stopped result is not exited");
		assert.equal(stoppedView.steps, "[steps stopped at line 2: expect never; 1 not run]");
		assert.equal(stoppedView.abnormal, false);
		assert.deepEqual(toShellResult(stoppedView), {
			content: [{ type: "text", text: "got:ping\n\n[steps stopped at line 2: expect never; 1 not run]" }],
			details: { exitCode: 0, wallTimeMs: 500 },
			isError: false,
		});
		const stoppedResult: AgentToolResult = {
			details: stoppedDetails,
			content: [{ type: "text", text: renderProcessResultText(stoppedDetails) }],
			isError: false,
		};
		const stoppedCard = terminalStepsCard(tool, stoppedResult, collapsed, stoppedArgs);
		assert.deepEqual(kinds(stoppedCard), ["row", "ansi", "text"]);
		const stoppedHead = headOf(stoppedCard);
		assert.deepEqual(glyphOf(stoppedHead), { kind: "icon", name: "status.success", tone: "success" });
		const stoppedParts = stoppedHead.children();
		assert.deepEqual(spanTokens(stoppedParts[stoppedParts.length - 2]!), [{ t: "Terminal steps", s: "strong" }]);
		assert.deepEqual(spanTokens(stoppedParts[stoppedParts.length - 1]!), [
			{ t: "# steps → 0f3c9a5d7b21 line ping expect never line after", s: "muted" },
		]);
		const stoppedOutput = String(propsOf(childOf(stoppedCard, "ansi")).text);
		assert.match(stoppedOutput, /\[steps stopped at line 2: expect never; 1 not run\]/);
		assert.deepEqual(spanTokens(lastText(stoppedCard))[0], { t: "exit 0", s: "success" });
	});
});

describe("host presentation activation", () => {
	const parameters = Type.Object({ command: Type.Optional(Type.String()) });
	const definition: ToolDefinition<typeof parameters, ProcessResultDetails> = {
		name: "bash",
		label: "Exec",
		description: "Test registration",
		parameters,
		execute: async () => {
			throw new Error("This registration test must not execute a tool");
		},
	};

	it("rejects a non-omp host at factory invocation without activating or registering tools", () => {
		let registrations = 0;
		const api = stubExtensionApi({
			registerTool: () => {
				registrations++;
			},
		});
		Reflect.deleteProperty(api, "arktype");
		let activations = 0;
		const factory = withHostPresentation((host): ActivatedExtension => {
			activations++;
			host.registerTool(definition);
			return { store: () => new SessionStore(), kill: async () => false };
		});
		assert.throws(() => factory(api), {
			name: "Error",
			message: /^omp-actual-terminal only supports omp \(oh-my-pi\).*current host is not omp/,
		});
		assert.equal(activations, 0);
		assert.equal(registrations, 0);
	});

	it("preserves tool definition getters during registerTool and loads extensions without Settings.init()", async () => {
		const registered: Pick<ToolDefinition, "description" | "parameters">[] = [];
		const host = stubExtensionApi({ registerTool: (tool) => registered.push(tool) });
		const presented = await presentOnOmp(host);
		let descriptionGets = 0;
		let parameterGets = 0;
		const lazyDefinition: ToolDefinition<typeof parameters, ProcessResultDetails> = {
			name: "terminal_steps",
			label: "Exec",
			get description() {
				descriptionGets++;
				return "Lazy description";
			},
			get parameters() {
				parameterGets++;
				return parameters;
			},
			execute: async () => {
				throw new Error("This registration test must not execute a tool");
			},
		};
		presented.registerTool(lazyDefinition);
		assert.equal(registered.length, 1);
		assert.ok(registered[0]);
		assert.equal(descriptionGets, 0);
		assert.equal(parameterGets, 0);
		assert.equal(typeof Object.getOwnPropertyDescriptor(registered[0], "description")?.get, "function");
		assert.equal(typeof Object.getOwnPropertyDescriptor(registered[0], "parameters")?.get, "function");
		assert.equal(Object.getOwnPropertyDescriptor(registered[0], "lenientArgValidation")?.value, true);
		assert.equal(registered[0].description, "Lazy description");
		assert.equal(registered[0].parameters, parameters);
		assert.equal(descriptionGets, 1);
		assert.equal(parameterGets, 1);

		const entry = fileURLToPath(new URL("../src/index.ts", import.meta.url));
		const loaded = await loadExtensions([entry], process.cwd());
		assert.deepEqual(loaded.errors, []);
		assert.equal(loaded.extensions[0]?.tools.has("bash"), false);
		assert.ok(loaded.extensions[0]?.tools.has("terminal_steps"));
	});
});
