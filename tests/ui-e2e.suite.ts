import assert from "node:assert/strict";
import {
	type CommonVerifyContext,
	defineUiE2eSuite,
	type TernScreen,
	type TernTreeNode,
	type TuiScreen,
	type TuiTextMatch,
	tuiColorKey,
	tuiStyleKey,
	tuiStylesDiffer,
	type UiE2eRequest,
	type UiE2eTurn,
	type UiSurfaceTarget,
} from "../src/omomp-shared/ui-e2e.ts";

// One scripted model drives every scenario: a user prompt starts a fixed sequence of tool calls,
// each picked by how many tool results the model has seen since that prompt.

type WireMessage = { readonly role: string; readonly text: string };

function partText(part: unknown): string {
	if (typeof part === "string") return part;
	if (typeof part === "object" && part !== null && "text" in part && typeof part.text === "string") return part.text;
	return "";
}

function wireMessages(request: UiE2eRequest | undefined): readonly WireMessage[] {
	return (request?.messages ?? []).map((message) => {
		if (typeof message !== "object" || message === null) return { role: "", text: "" };
		const role = "role" in message && typeof message.role === "string" ? message.role : "";
		const content = "content" in message ? message.content : undefined;
		return { role, text: Array.isArray(content) ? content.map(partText).join("") : partText(content) };
	});
}

/** The tool results since the newest user prompt holding `prompt`; undefined when no prompt holds it. */
function resultsSince(messages: readonly WireMessage[], prompt: string): readonly string[] | undefined {
	const start = messages.findLastIndex((message) => message.role === "user" && message.text.includes(prompt));
	if (start < 0) return undefined;
	return messages.slice(start + 1).flatMap((message) => (message.role === "tool" ? [message.text] : []));
}

/** The job id the run's first terminal reported in its `bash` result. */
function firstJobId(messages: readonly WireMessage[]): string {
	for (const message of messages) {
		const id = message.role === "tool" ? /^job_id: (\S+)$/m.exec(message.text)?.[1] : undefined;
		if (id !== undefined) return id;
	}
	throw new Error("ui-e2e: no tool result reported a job_id");
}

function toolCall(name: string, args: Readonly<Record<string, unknown>>): UiE2eTurn {
	return { calls: [{ name, arguments: args }] };
}

// Every command prints text its own command line does not hold: finding that text proves the output rendered.
const ECHO_TITLE = "Echo loop";
const ECHO_COMMAND = `printf 'pty-%s\\n' ready; while read -r line; do echo "got:$line"; done`;
const ECHO_READY = "pty-ready";
const STDIN_ECHO = "got:ping";
const NATIVE_COMMAND = "printf 'native-%s\\n' out";
const NATIVE_OUTPUT = "native-out";
const EXIT_COMMAND = "printf 'probe-%s\\n' done; exit 5";
const EXIT_OUTPUT = "probe-done";
const NOTICE_TITLE = "Notice probe";
const CONSOLE_TYPED = "console-typed";
const CONSOLE_ECHO = `got:${CONSOLE_TYPED}`;

const START_PROMPT = "start the echo terminal";
const STARTED_REPLY = "The echo terminal is running.";
const DRIVE_PROMPT = "drive and stop the echo terminal";
const DRIVEN_REPLY = "The terminal cards are drawn.";
const NOTICE_PROMPT = "start the notice terminal";
const NOTICE_REPLY = "The exit notices arrived.";

function reply(request: UiE2eRequest): UiE2eTurn {
	const messages = wireMessages(request);
	const notice = resultsSince(messages, NOTICE_PROMPT);
	if (notice !== undefined) {
		switch (notice.length) {
			case 0:
				// Returns while the terminal still runs: its exit a second later is unobserved and wakes the agent.
				return toolCall("bash", { command: "sleep 1; exit 3", pty: true, title: NOTICE_TITLE, yield_time_ms: 250, on_exit: "wake" });
			case 1:
				// Holds the run open past that exit, so the notices are sent mid-run instead of being judged at the stop.
				return toolCall("bash", { command: "sleep 3" });
			default:
				return { text: NOTICE_REPLY };
		}
	}
	const drive = resultsSince(messages, DRIVE_PROMPT);
	if (drive !== undefined) {
		const jobId = firstJobId(messages);
		switch (drive.length) {
			case 0:
				return toolCall("write_stdin", { job_id: jobId, chars: "ping\n", yield_time_ms: 1000 });
			case 1:
				return toolCall("kill_session", { job_id: jobId });
			case 2:
				return toolCall("bash", { command: NATIVE_COMMAND });
			case 3:
				return toolCall("bash", { command: EXIT_COMMAND, pty: true, title: "Exit probe" });
			default:
				return { text: DRIVEN_REPLY };
		}
	}
	const start = resultsSince(messages, START_PROMPT);
	if (start !== undefined) {
		if (start.length > 0) return { text: STARTED_REPLY };
		return toolCall("bash", { command: ECHO_COMMAND, pty: true, title: ECHO_TITLE, yield_time_ms: 1000 });
	}
	return { text: "unscripted request" };
}

function runJobId(ctx: CommonVerifyContext): string {
	return firstJobId(wireMessages(ctx.requests.at(-1)));
}

const TOOL_RENDER: UiSurfaceTarget = { kind: "tool-render", file: "src/omp-presentation.ts" };
const SESSIONS_STATUS: UiSurfaceTarget = { kind: "status", file: "src/index.ts", name: "omp-actual-terminal.sessions" };
const NOTICE_RENDERER: UiSurfaceTarget = { kind: "message-renderer", file: "src/index.ts", name: "omp-actual-terminal-notice" };
const CONSOLE_UI: UiSurfaceTarget = { kind: "custom-ui", file: "src/tern-terminal-hud.ts" };
const TERMINALS_COMMAND: UiSurfaceTarget = { kind: "command", file: "src/tern-terminal-hud.ts", name: "terminals" };

const RUNNING_STATUS = "omp-actual-terminal: 1 session running";
const NO_TERMINALS = "omp-actual-terminal: no terminals to open";
const UNKNOWN_TERMINAL = "omp-actual-terminal: no terminal nope";
const PICKER_TITLE = "Open a terminal's Console";
const CONSOLE_FOOTER = "Keys go to the terminal";
const ABNORMAL_REASON = "returned abnormally: exit_code=3";
const WAKE_REASON = "on_exit wake";
const WAKE_ROW = /exited \(exit_code=3\) after \d+s; on_exit wake$/;

// ------------------------------------------------------------------ TUI

function lastMatch(screen: TuiScreen, needle: string): TuiTextMatch {
	const hit = screen.findText(needle).at(-1);
	assert.ok(hit !== undefined, `the TUI shows no ${JSON.stringify(needle)}\n${screen.dumpAnnotated()}`);
	return hit;
}

/** The first match of `needle` on `row` at or after `fromCol`. */
function onRow(screen: TuiScreen, row: number, needle: string, fromCol = 0): TuiTextMatch {
	const hit = screen.findText(needle).find((match) => match.row === row && match.col >= fromCol);
	assert.ok(hit !== undefined, `row ${row} holds no ${JSON.stringify(needle)}\n${screen.dumpAnnotated()}`);
	return hit;
}

/** The first match of `needle` in the `within` rows below `head`. */
function below(screen: TuiScreen, head: TuiTextMatch, needle: string, within = 8): TuiTextMatch {
	const hit = screen.findText(needle).find((match) => match.row > head.row && match.row <= head.row + within);
	assert.ok(
		hit !== undefined,
		`no ${JSON.stringify(needle)} within ${within} rows below ${JSON.stringify(head.lineText.trim())}\n${screen.dumpAnnotated()}`,
	);
	return hit;
}

/** A card's head row: the tool label strong, then the summary in a style of its own. */
function headRow(screen: TuiScreen, label: string, summary: string): TuiTextMatch {
	const head = lastMatch(screen, `${label} ${summary}`);
	const labelPart = onRow(screen, head.row, label, head.col);
	const summaryPart = onRow(screen, head.row, summary, labelPart.endCol);
	assert.ok(labelPart.dominantStyle.bold, `the ${label} label is not strong: ${tuiStyleKey(labelPart.dominantStyle)}`);
	assert.ok(
		tuiStylesDiffer(labelPart.dominantStyle, summaryPart.dominantStyle),
		`the ${label} label and its summary share ${tuiStyleKey(labelPart.dominantStyle)}\n${screen.dumpAnnotated()}`,
	);
	return head;
}

function foreground(match: TuiTextMatch): string {
	return tuiColorKey(match.dominantStyle.fg);
}

// ------------------------------------------------------------------ Tern

async function textsOf(screen: TernScreen, selector: string): Promise<readonly string[]> {
	return (await screen.tree(selector)).map((node) => node.text.replace(/\s+/g, " ").trim());
}

/** Polls the visible tree until a node under `selector` shows `needle`, and returns that node. */
async function waitForNode(screen: TernScreen, selector: string, needle: string): Promise<TernTreeNode> {
	const deadline = Date.now() + 10_000;
	for (;;) {
		const node = (await screen.tree(selector)).find((candidate) => candidate.text.replace(/\s+/g, " ").includes(needle));
		if (node !== undefined) {
			assert.ok(node.rect[2] > 0 && node.rect[3] > 0, `${JSON.stringify(needle)} has an empty rect ${JSON.stringify(node.rect)}`);
			return node;
		}
		if (Date.now() > deadline) throw new Error(`Tern never showed ${JSON.stringify(needle)} in ${selector}`);
		await Bun.sleep(150);
	}
}

async function waitForNone(screen: TernScreen, selector: string): Promise<void> {
	const deadline = Date.now() + 10_000;
	while ((await screen.tree(selector)).length > 0) {
		if (Date.now() > deadline) throw new Error(`Tern still shows ${selector}`);
		await Bun.sleep(150);
	}
}

async function colorOf(screen: TernScreen, selector: string, needle: string): Promise<string> {
	const match = await screen.findByText(selector, needle);
	assert.ok(match !== undefined, `Tern shows no ${JSON.stringify(needle)} in ${selector}`);
	assert.equal(match.computed.visible, true, `${JSON.stringify(needle)} is not visible`);
	return match.computed.color;
}

/** Opens each folded work row, so every tool's card is drawn in full. */
async function unfoldWork(screen: TernScreen): Promise<void> {
	for (let attempt = 0; attempt < 12; attempt++) {
		if ((await screen.tree(".sf-work-line:not(.open)")).length === 0) return;
		await screen.click(".sf-work-line:not(.open)");
		await Bun.sleep(250);
	}
	assert.deepEqual(await textsOf(screen, ".sf-work-line:not(.open)"), [], "Tern keeps a work row folded");
}

async function submit(screen: TernScreen, text: string): Promise<void> {
	await screen.type(text);
	await screen.key("Enter");
}

export default defineUiE2eSuite({
	scenarios: [
		{
			id: "terminal-tool-cards",
			covers: [TOOL_RENDER, SESSIONS_STATUS],
			rows: 80,
			timeoutMs: 60_000,
			provider: { kind: "dynamic", reply },
			steps: [
				{ kind: "type", text: START_PROMPT },
				{ kind: "key", combo: "Enter" },
				{ kind: "expect-text", text: STARTED_REPLY },
				{ kind: "expect-text", text: ECHO_READY },
				{ kind: "type", text: DRIVE_PROMPT },
				{ kind: "key", combo: "Enter" },
				{ kind: "expect-text", text: DRIVEN_REPLY },
			],
			activationMarkers: [STARTED_REPLY, ECHO_READY, STDIN_ECHO, NATIVE_OUTPUT, EXIT_OUTPUT, DRIVEN_REPLY],
			assertTui(ctx) {
				const { screen } = ctx;
				const jobId = runJobId(ctx);

				const echo = headRow(screen, "Bash", ECHO_COMMAND);
				below(screen, echo, ECHO_READY, 3);
				const background = below(screen, echo, `background · job ${jobId}`);

				const write = headRow(screen, "Send input", `# stdin → ${jobId}: "ping\\n"`);
				below(screen, write, STDIN_ECHO, 5);
				below(screen, write, `background · job ${jobId}`);

				const kill = headRow(screen, "Terminate session", `# kill ${jobId} (SIGTERM)`);
				const killed = below(screen, kill, "killed");

				const native = headRow(screen, "Bash", NATIVE_COMMAND);
				onRow(screen, native.row, "✓");
				below(screen, native, NATIVE_OUTPUT, 3);
				const success = below(screen, native, "exit 0");

				const exit = headRow(screen, "Bash", EXIT_COMMAND);
				onRow(screen, exit.row, "✘");
				below(screen, exit, EXIT_OUTPUT, 3);
				const failure = below(screen, exit, "exit 5");

				const order = [echo, write, kill, native, exit].map((head) => head.row);
				assert.deepEqual(
					order,
					order.toSorted((a, b) => a - b),
					`the cards are out of call order: rows ${order.join(", ")}`,
				);
				const tones = [background, killed, success, failure].map(foreground);
				assert.equal(new Set(tones).size, 4, `background, killed, exit 0 and exit 5 share a color: ${tones.join(", ")}`);
				assert.notEqual(
					tuiColorKey(failure.dominantStyle.bg),
					tuiColorKey(success.dominantStyle.bg),
					"a failed card has a successful card's background",
				);
				assert.equal(screen.findText("session running").length, 0, `the status still counts a running terminal\n${screen.dumpAnnotated()}`);
			},
			async assertTern(ctx) {
				const { screen } = ctx;
				const jobId = runJobId(ctx);
				await unfoldWork(screen);

				const headlines = await textsOf(screen, ".sf-tool .sf-code");
				assert.ok(headlines.includes(`$ ${ECHO_COMMAND}`), `no headline of the echo terminal in ${JSON.stringify(headlines)}`);
				assert.ok(headlines.includes(`$ ${EXIT_COMMAND}`), `no headline of the failing terminal in ${JSON.stringify(headlines)}`);
				assert.ok(
					!headlines.some((headline) => headline.includes(NATIVE_COMMAND)),
					`the plugin drew a bash call without pty: ${JSON.stringify(headlines)}`,
				);
				const muted = await textsOf(screen, ".sf-tool .sf-t-muted");
				for (const text of [`# stdin → ${jobId}: "ping\\n"`, `# kill ${jobId} (SIGTERM)`, "killed"]) {
					assert.ok(muted.includes(text), `no ${JSON.stringify(text)} in ${JSON.stringify(muted)}`);
				}
				const warnings = await textsOf(screen, ".sf-tool .sf-t-warning");
				assert.deepEqual(warnings, [`background · job ${jobId}`, `background · job ${jobId}`]);
				assert.deepEqual(await textsOf(screen, ".sf-tool .sf-t-error"), ["exit 5"]);
				assert.ok((await screen.tree(".sf-tool .sf-ansi")).length >= 4, "a terminal card draws no output pane");
				for (const output of [ECHO_READY, STDIN_ECHO, NATIVE_OUTPUT, EXIT_OUTPUT]) await screen.expectSurface(output);

				const colors = [
					await colorOf(screen, ".sf-tool .sf-t-warning", `background · job ${jobId}`),
					await colorOf(screen, ".sf-tool .sf-t-muted", "killed"),
					await colorOf(screen, ".sf-tool .sf-t-error", "exit 5"),
				];
				assert.equal(new Set(colors).size, 3, `background, killed and exit 5 share a color: ${colors.join(", ")}`);
				const status = await textsOf(screen, ".sf-seg-t");
				assert.ok(
					!status.some((text) => text.includes("session running")),
					`the status still counts a running terminal: ${JSON.stringify(status)}`,
				);
			},
		},
		{
			id: "terminals-console-tui",
			backends: ["tui"],
			covers: [TERMINALS_COMMAND, CONSOLE_UI, SESSIONS_STATUS],
			timeoutMs: 60_000,
			provider: { kind: "dynamic", reply },
			steps: [
				{ kind: "type", text: "/terminals" },
				{ kind: "key", combo: "Enter" },
				{ kind: "expect-text", text: NO_TERMINALS },
				{ kind: "type", text: START_PROMPT },
				{ kind: "key", combo: "Enter" },
				{ kind: "expect-text", text: STARTED_REPLY },
				{ kind: "expect-text", text: RUNNING_STATUS },
				{ kind: "type", text: "/terminals nope" },
				{ kind: "key", combo: "Enter" },
				{ kind: "expect-text", text: UNKNOWN_TERMINAL },
				{ kind: "type", text: "/terminals" },
				{ kind: "key", combo: "Enter" },
				{ kind: "expect-text", text: PICKER_TITLE },
				{ kind: "expect-text", text: `${ECHO_TITLE}  running` },
				{ kind: "key", combo: "Enter" },
				{ kind: "expect-text", text: CONSOLE_FOOTER },
				{ kind: "type", text: CONSOLE_TYPED },
				{ kind: "key", combo: "Enter" },
				{ kind: "expect-text", text: CONSOLE_ECHO },
				// Esc leaves the Console with the terminal running; omp reads a lone ESC as the Escape key after a
				// second under the kitty keyboard protocol, so nothing is typed before then.
				{ kind: "key", combo: "Escape" },
				{ kind: "wait", ms: 1500 },
				{ kind: "type", text: "/terminals" },
				{ kind: "key", combo: "Enter" },
				{ kind: "wait", ms: 500 },
				{ kind: "key", combo: "Enter" },
				{ kind: "wait", ms: 500 },
			],
			activationMarkers: [NO_TERMINALS, UNKNOWN_TERMINAL, RUNNING_STATUS, CONSOLE_FOOTER, CONSOLE_ECHO],
			assertTui(ctx) {
				const { screen } = ctx;
				const jobId = runJobId(ctx);
				// The reopened Console: its head, the screen the terminal kept while it was left, and its footer.
				const head = lastMatch(screen, `Console · ${jobId} ${ECHO_TITLE}  running`);
				const label = onRow(screen, head.row, "Console · ");
				const title = onRow(screen, head.row, ECHO_TITLE);
				const state = onRow(screen, head.row, "running", title.endCol);
				assert.notEqual(foreground(label), foreground(title), `the Console label looks like the title\n${screen.dumpAnnotated()}`);
				assert.notEqual(foreground(state), foreground(title), `the running state looks like the title\n${screen.dumpAnnotated()}`);
				const lines = screen.lines.slice(head.row + 1).map((line) => line.trim());
				const footer = lines.findIndex((line) => line.startsWith(CONSOLE_FOOTER));
				assert.ok(footer > 0, `the Console has no footer\n${screen.dumpAnnotated()}`);
				assert.deepEqual(
					lines.slice(0, footer).filter((line) => line !== ""),
					[ECHO_READY, CONSOLE_TYPED, CONSOLE_ECHO],
					`the Console lost the terminal's screen or forwarded keys meant for omp\n${screen.dumpAnnotated()}`,
				);
				assert.match(lines[footer] ?? "", /\[ End \] \[ Leave ⎋ \]$/);
				lastMatch(screen, RUNNING_STATUS);
			},
		},
		{
			id: "terminals-console-tern",
			backends: ["tern"],
			covers: [TERMINALS_COMMAND, CONSOLE_UI, SESSIONS_STATUS],
			timeoutMs: 60_000,
			provider: { kind: "dynamic", reply },
			steps: [
				{ kind: "type", text: START_PROMPT },
				{ kind: "key", combo: "Enter" },
				{ kind: "expect-text", text: STARTED_REPLY },
			],
			activationMarkers: [STARTED_REPLY],
			async assertTern(ctx) {
				const { screen } = ctx;
				const jobId = runJobId(ctx);
				await waitForNode(screen, ".sf-seg-t", RUNNING_STATUS);

				await submit(screen, "/terminals nope");
				await waitForNode(screen, "*", UNKNOWN_TERMINAL);

				await submit(screen, "/terminals");
				await waitForNode(screen, "*", PICKER_TITLE);
				await waitForNode(screen, ".pk-label", `${jobId} ${ECHO_TITLE} running`);
				assert.equal((await screen.tree(".pk-label")).length, 1, "the picker lists terminals other than the one running");
				await screen.key("Enter");

				const card = await waitForNode(screen, ".sf-ov-card", `${jobId} ${ECHO_TITLE}`);
				assert.ok(card.rect[2] >= 1000, `the Console is not full-pane: ${JSON.stringify(card.rect)}`);
				assert.ok(
					(await screen.tree(".sf-overlay.sz-full.at-bottom")).length === 1,
					"the Console is not a full-size overlay anchored at the bottom",
				);
				assert.deepEqual(await textsOf(screen, ".sf-ov-head .sf-t-muted"), ["Console ·"]);
				assert.deepEqual(await textsOf(screen, ".sf-ov-head .sf-t-accent"), ["running"]);
				const titleColor = await colorOf(screen, ".sf-ov-head .sf-ov-title", jobId);
				assert.notEqual(
					await colorOf(screen, ".sf-ov-head .sf-t-muted", "Console ·"),
					titleColor,
					"the Console label looks like the title",
				);
				assert.notEqual(await colorOf(screen, ".sf-ov-head .sf-t-accent", "running"), titleColor, "the running state looks like the title");
				await waitForNode(screen, ".sf-ov-card", CONSOLE_FOOTER);
				assert.deepEqual(await textsOf(screen, ".sf-ov-card .sf-btn-label"), ["End", "Leave"]);

				// Keys typed into the Console reach the terminal, whose answer the Console draws.
				const screenBefore = await screen.tree(".sf-ov-body .sf-term-clip");
				await submit(screen, CONSOLE_TYPED);
				// The Console covers the transcript, so the terminal's answer is read off its tray card.
				await waitForNode(screen, ".sf-dock", CONSOLE_ECHO);
				const screenAfter = await screen.tree(".sf-ov-body .sf-term-clip");
				const height = (nodes: readonly TernTreeNode[]) => nodes[0]?.rect[3] ?? 0;
				assert.ok(
					height(screenAfter) > height(screenBefore),
					`the Console did not grow with the terminal's new lines: ${height(screenBefore)} → ${height(screenAfter)}`,
				);

				// Esc leaves the Console; the terminal keeps running.
				await screen.key("Escape");
				await waitForNone(screen, ".sf-ov-card");
				await waitForNode(screen, ".sf-seg-t", RUNNING_STATUS);
				await waitForNode(screen, ".sf-dock", ECHO_TITLE);
			},
		},
		{
			id: "terminal-exit-notice",
			covers: [NOTICE_RENDERER],
			timeoutMs: 60_000,
			provider: { kind: "dynamic", reply },
			steps: [
				{ kind: "type", text: NOTICE_PROMPT },
				{ kind: "key", combo: "Enter" },
				{ kind: "expect-text", text: ABNORMAL_REASON },
				{ kind: "expect-text", text: WAKE_REASON },
				{ kind: "expect-text", text: NOTICE_REPLY },
			],
			activationMarkers: [ABNORMAL_REASON, WAKE_REASON, NOTICE_REPLY],
			assertTui(ctx) {
				const { screen } = ctx;
				const jobId = runJobId(ctx);
				const rows = screen.findText(`${NOTICE_TITLE}  ${jobId}  `);
				const reasons = rows.map((row) => row.lineText.slice(row.endCol).trim());
				assert.equal(rows.length, 2, `expected one notice row per notice\n${screen.dumpAnnotated()}`);
				assert.ok(reasons.includes(ABNORMAL_REASON), JSON.stringify(reasons));
				assert.ok(
					reasons.some((reason) => WAKE_ROW.test(reason)),
					JSON.stringify(reasons),
				);
				for (const row of rows) {
					const head = onRow(screen, row.row - 1, "1 terminal notice");
					assert.ok(head.dominantStyle.bold, `the notice head is not strong: ${tuiStyleKey(head.dominantStyle)}`);
					const title = onRow(screen, row.row, NOTICE_TITLE);
					const id = onRow(screen, row.row, jobId, title.endCol);
					assert.ok(title.col > head.col, `the notice row is not inset under its head\n${screen.dumpAnnotated()}`);
					assert.ok(
						tuiStylesDiffer(id.dominantStyle, title.dominantStyle),
						`the job id looks like the title: ${tuiStyleKey(id.dominantStyle)}`,
					);
				}
			},
			async assertTern(ctx) {
				const { screen } = ctx;
				const jobId = runJobId(ctx);
				await waitForNode(screen, ".sf-kv-v", WAKE_REASON);
				assert.deepEqual(await textsOf(screen, ".sf-head"), ["1 terminal notice", "1 terminal notice"]);
				assert.deepEqual(await textsOf(screen, ".sf-kv-k"), [NOTICE_TITLE, NOTICE_TITLE]);
				const values = await textsOf(screen, ".sf-kv-v");
				assert.equal(values.length, 2, JSON.stringify(values));
				assert.ok(values.includes(`${jobId} ${ABNORMAL_REASON}`), JSON.stringify(values));
				assert.ok(
					values.some((value) => value.startsWith(`${jobId} `) && WAKE_ROW.test(value)),
					JSON.stringify(values),
				);
				assert.notEqual(
					await colorOf(screen, ".sf-kv-v .sf-t-code", jobId),
					await colorOf(screen, ".sf-kv-k", NOTICE_TITLE),
					"the job id looks like the title",
				);
			},
		},
	],
});
