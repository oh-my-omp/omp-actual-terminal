import type * as InternalUrls from "@oh-my-pi/pi-coding-agent/internal-urls";
import type { ResolveContext, WriteContext } from "@oh-my-pi/pi-coding-agent/internal-urls/types";
import { pageLines } from "./line-page.ts";
import { registerInternalScheme } from "./omomp-shared/internal-url.ts";
import { oneLine, sanitizeOutputText } from "./output-safety.ts";
import { writeTerminalImage } from "./terminal-image.ts";
import { listRecords, type RecordEnding, type RecordPlace, recordPlace, type TerminalRecord } from "./terminal-record.ts";
import {
	isOpen,
	openTerminal,
	parseTerminalTarget,
	readTerminal,
	refusedTerminal,
	type TerminalOperations,
	type TerminalReading,
	TerminalResourceError,
	terminalText,
} from "./terminal-resource.ts";

const handlerBrand = Symbol.for("omp-actual-terminal.term-handler");

type TerminalUrlHandler = InternalUrls.ProtocolHandler & {
	readonly scheme: "term";
	readonly spec: InternalUrls.SchemeSpec & {
		readonly backing: "file";
		readonly selectors: "lines";
		readonly immutable: false;
		readonly write: InternalUrls.SchemeWritePolicy;
	};
	readonly [handlerBrand]: true;
};

type InternalUrlRouterHost = Pick<typeof InternalUrls, "InternalUrlRouter">;

export function parseInternalUrlRouterHost(value: Partial<InternalUrlRouterHost>): InternalUrlRouterHost {
	const { InternalUrlRouter } = value;
	if (typeof InternalUrlRouter !== "function" || typeof InternalUrlRouter.instance !== "function") {
		throw new Error("omp-actual-terminal: internal-urls lacks InternalUrlRouter.instance; requalify term:// integration");
	}
	return { InternalUrlRouter };
}

function writeOnlyReadError(host: string, path: string): string {
	switch (path) {
		case "/kill":
			return `term://${host}/kill is write-only; reading it did not stop anything. Call write with ${JSON.stringify({ path: `term://${host}/kill`, content: "" })} to terminate, or read term://${host} for output.`;
		case "/on_exit":
			return `term://${host}/on_exit is write-only; reading it changed nothing. Call write with ${JSON.stringify({ path: `term://${host}/on_exit`, content: "none" })} ("wake" or "none").`;
		case "/monitor":
			return `term://${host}/monitor is write-only; reading it cancelled nothing. Call write with ${JSON.stringify({ path: `term://${host}/monitor`, content: "cancel" })} to cancel.`;
		default:
			return `term://${host}${path} is write-only.`;
	}
}

function callerRecords(context: ResolveContext | WriteContext | undefined): RecordPlace {
	const conversation = context?.localProtocolOptions;
	const artifactsDir = context?.session?.getArtifactsDir?.() ?? conversation?.getArtifactsDir?.() ?? null;
	return recordPlace(artifactsDir, conversation?.getSessionId?.() ?? "");
}

function endingText({ cause, exitCode, signal, failure }: RecordEnding): string {
	const status = [
		exitCode === null ? undefined : `exit_code=${exitCode}`,
		signal === null ? undefined : `signal=${signal}`,
		failure === null ? undefined : `failure=${JSON.stringify(oneLine(sanitizeOutputText(failure), 200))}`,
	].filter((part) => part !== undefined);
	switch (cause.kind) {
		case "exit":
			return ["exited", ...status].join(" ");
		case "killed":
			return ["killed", ...status].join(" ");
		case "timeout":
			return [`timeout=${cause.seconds}s`, ...status].join(" ");
		case "conversation_ended":
			return ["closed with the conversation", ...status].join(" ");
		case "run_ended":
			return ["closed at the end of its agent's run", ...status].join(" ");
	}
}

function shown(value: string, max: number): string {
	return oneLine(sanitizeOutputText(value), max);
}

function stateText(record: TerminalRecord, open: boolean): string {
	if (open) return "open";
	return record.state.kind === "closed" ? `closed: ${endingText(record.state.ending)}` : "closed: omp ended without recording how";
}

async function listing(place: RecordPlace): Promise<string> {
	const records = await listRecords(place);
	const rows = await Promise.all(
		records.map(async (record) => {
			const open = await isOpen(record);
			const ended = record.state.kind === "closed" ? ` ended=${new Date(record.state.ending.endedAt).toISOString()}` : "";
			const text = `  term://${record.id} ${JSON.stringify(shown(record.title, 80))} agent=${record.agentId} [${stateText(record, open)}] started=${new Date(record.startedAt).toISOString()}${ended} cwd=${shown(record.cwd, 200)} cmd=${JSON.stringify(shown(record.command, 60))}`;
			return { open, text };
		}),
	);
	const openCount = rows.filter((row) => row.open).length;
	const header = `Terminals of this conversation (${openCount} open, ${rows.length - openCount} closed):`;
	return rows.length === 0 ? `${header}\n  (no terminals)` : `${header}\n${rows.map((row) => row.text).join("\n")}`;
}

function readingNote({ kind, record }: TerminalReading): string {
	const lines = [
		`terminal ${record.id} of agent ${record.agentId} [${stateText(record, kind === "open")}]`,
		`command: ${shown(record.command, 1000)}`,
		`cwd: ${shown(record.cwd, 1000)}`,
		`started: ${new Date(record.startedAt).toISOString()}`,
	];
	if (record.state.kind === "closed") lines.push(`ended: ${new Date(record.state.ending.endedAt).toISOString()}`);
	return lines.join("\n");
}

async function operationsOf(context: WriteContext | undefined, id: string): Promise<TerminalOperations> {
	const caller = context?.session?.getAgentId?.() ?? undefined;
	const held = openTerminal(id);
	if (caller !== undefined && held?.agentId === caller && held.operations !== undefined) return held.operations;
	throw await refusedTerminal(callerRecords(context), id, caller);
}

export async function initializeTerminalUrls(): Promise<void> {
	const { InternalUrlRouter } = parseInternalUrlRouterHost(await import("@oh-my-pi/pi-coding-agent/internal-urls"));
	const router = InternalUrlRouter.instance();
	const handler: TerminalUrlHandler = {
		[handlerBrand]: true,
		scheme: "term",
		spec: {
			backing: "file",
			selectors: "lines",
			immutable: false,
			write: {
				via: "handler",
				payload: "verbatim",
				scope: "workspace",
				tier: () => "exec",
				cancels: (url) => url.pathname.endsWith("/kill") || url.pathname.endsWith("/monitor"),
			},
		},
		promptDoc(): string {
			return "`term://` / `term://<terminal_id>` / `term://<terminal_id>/screen.png` — List this conversation's PTY terminals, open and closed, or read one; write `term://<terminal_id>` (stdin), `term://<terminal_id>/kill`, `term://<terminal_id>/on_exit` (`wake`|`none`), or `term://<terminal_id>/monitor` (`cancel`).";
		},
		promptReference(): string {
			return [
				"term:// — PTY terminals of this conversation, readable by every agent, after they close and after omp restarts; only the agent that opened a terminal writes to it",
				"  read term://                                      list every agent's terminals, open and closed",
				"  read term://<terminal_id>                         retained history (normal screen) or active screen (alternate screen), then its command, directory, times and ending",
				"  read term://<terminal_id>/screen                  visible screen text",
				"  read term://<terminal_id>/page/<n>                paged lines (1-based, or negative from end such as -1)",
				"  read term://<terminal_id>/screen.png              styled terminal screenshot",
				"  write term://<terminal_id>                        send stdin text (appends Enter unless ending in CR/LF; empty = Enter)",
				"  write term://<terminal_id>/kill[?signal=SIGTERM]  terminate terminal (content empty or signal name)",
				'  write term://<terminal_id>/on_exit                set exit wake policy: "wake" or "none"',
				'  write term://<terminal_id>/monitor                cancel active monitor subscription: "cancel"',
			].join("\n");
		},
		async resolve(url, context) {
			const host = url.rawHost || url.hostname;
			const path = url.rawPathname ?? url.pathname;
			const place = callerRecords(context);
			if (!host) {
				if (path !== "" && path !== "/") {
					throw new TerminalResourceError("invalid_terminal_target", `Expected term:// or term://<terminal_id>; received ${url.href}.`);
				}
				return { url: url.href, content: await listing(place), contentType: "text/plain", immutable: false, isDirectory: true };
			}
			if (path === "/kill" || path === "/on_exit" || path === "/monitor") {
				throw new Error(writeOnlyReadError(host, path));
			}
			const target = parseTerminalTarget(path);
			const reading = await readTerminal(place, host);
			const text = sanitizeOutputText(reading.kind === "cut_off" ? reading.log : terminalText(reading.projection, target));
			const note = readingNote(reading);
			const resource = { url: url.href, contentType: "text/plain", immutable: false };
			const request = context?.linePage;
			if (request === undefined) return { ...resource, content: `${text}\n${note}` };
			const page = pageLines(url.href, text.split("\n"), request);
			return { ...resource, content: page.content, notes: [note, ...page.notes], linePage: { totalLines: page.totalLines } };
		},
		async locate(url, context) {
			const host = url.rawHost || url.hostname;
			const path = url.rawPathname ?? url.pathname;
			if (!host || path !== "/screen.png") return null;
			const reading = await readTerminal(callerRecords(context), host);
			if (reading.kind === "cut_off") {
				throw new TerminalResourceError(
					"no_final_screen",
					`omp ended before saving the screen of ${host}; read term://${host} for its log.`,
				);
			}
			return writeTerminalImage(reading.projection, reading.kind === "open");
		},
		async write(url, content, context) {
			const host = url.rawHost || url.hostname;
			const path = url.rawPathname ?? url.pathname;
			if (!host) {
				throw new Error(
					"term:// is read-only; write to term://<terminal_id>, term://<terminal_id>/kill, term://<terminal_id>/on_exit, or term://<terminal_id>/monitor.",
				);
			}
			const operations = await operationsOf(context, host);
			const toolCallId = context?.toolCall?.id;
			switch (path) {
				case "":
				case "/": {
					const { text, isError } = await operations.writeStdin(content, toolCallId, context?.signal);
					return {
						content: [{ type: "text", text }],
						details: { touchesNoFiles: true },
						...(isError ? { isError: true } : {}),
					};
				}
				case "/kill": {
					const querySignal = url.searchParams.get("signal")?.trim() || undefined;
					const bodySignal = content.trim() || undefined;
					if (querySignal && bodySignal && querySignal.toUpperCase() !== bodySignal.toUpperCase()) {
						throw new Error(`term://${host}/kill: conflicting signals in query (${querySignal}) and body (${bodySignal}).`);
					}
					const { text, killed } = await operations.kill(querySignal ?? bodySignal);
					return {
						content: [{ type: "text", text }],
						details: { touchesNoFiles: true },
						...(killed ? {} : { isError: true }),
					};
				}
				case "/on_exit": {
					const policy = content.trim();
					if (policy !== "wake" && policy !== "none") {
						throw new Error(`term://${host}/on_exit requires content "wake" or "none".`);
					}
					return { content: [{ type: "text", text: operations.setOnExit(policy) }], details: { touchesNoFiles: true } };
				}
				case "/monitor": {
					if (content.trim() !== "cancel") {
						throw new Error(`term://${host}/monitor requires content "cancel".`);
					}
					return { content: [{ type: "text", text: operations.cancelMonitor() }], details: { touchesNoFiles: true } };
				}
				default:
					throw new Error(`Unsupported term:// write path "${path}"; use /kill, /on_exit, or /monitor.`);
			}
		},
	};
	const existing = router.getHandler("term");
	if (existing !== undefined && handlerBrand in existing && existing[handlerBrand] === true) router.unregister("term");
	const outcome = registerInternalScheme(router, "omp-actual-terminal/term", handler);
	switch (outcome.kind) {
		case "registered":
			if (router.getHandler("term") !== handler) {
				throw new Error("omp-actual-terminal: InternalUrlRouter did not retain term handler identity");
			}
			return;
		case "builtin":
		case "held":
			throw new Error(
				`omp-actual-terminal: term:// belongs to another handler (${outcome.reason}); restart omp after upgrading the plugin`,
			);
	}
}
