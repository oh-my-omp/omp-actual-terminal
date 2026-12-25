import { type RecordPlace, readFinalScreen, readLogText, readRecord, type TerminalRecord } from "./terminal-record.ts";
import { decodeProjection, encodeProjection, type TerminalProjection } from "./terminal-screen.ts";
import { answerThreads, askThreads } from "./thread-exchange.ts";

export interface TerminalOperations {
	writeStdin(content: string, toolCallId?: string, signal?: AbortSignal): Promise<{ text: string; isError: boolean }>;
	kill(signal: string | undefined): Promise<{ text: string; killed: boolean }>;
	setOnExit(policy: "wake" | "none"): string;
	cancelMonitor(): string;
}

export interface OpenTerminal {
	readonly id: string;
	readonly agentId: string;
	readonly project: () => TerminalProjection;
	operations: TerminalOperations | undefined;
}

const openSymbol = Symbol.for("omp-actual-terminal.open-terminals");
const threadGlobal = globalThis as typeof globalThis & { [openSymbol]?: Map<string, OpenTerminal> };
threadGlobal[openSymbol] ??= new Map();
const openTerminals: Map<string, OpenTerminal> = threadGlobal[openSymbol];

export function holdOpen(terminal: OpenTerminal): void {
	openTerminals.set(terminal.id, terminal);
}

export function dropOpen(id: string): void {
	openTerminals.delete(id);
}

export function openTerminal(id: string): OpenTerminal | undefined {
	return openTerminals.get(id);
}

answerThreads("open-terminals", (question) => {
	switch (question.kind) {
		case "presence":
			return openTerminals.has(question.id) ? { kind: "presence" } : undefined;
		case "screen": {
			const terminal = openTerminals.get(question.id);
			return terminal === undefined ? undefined : { kind: "screen", screen: encodeProjection(terminal.project()) };
		}
		case "hold":
		case "record":
		case "records":
			return undefined;
	}
});

export class TerminalResourceError extends Error {
	constructor(
		readonly code:
			| "unknown_terminal"
			| "terminal_closed"
			| "not_terminal_owner"
			| "invalid_terminal_target"
			| "terminal_page_out_of_range"
			| "no_final_screen",
		message: string,
	) {
		super(`${code}: ${message}`);
		this.name = "TerminalResourceError";
	}
}

export type TerminalReading =
	| { readonly kind: "open"; readonly record: TerminalRecord; readonly projection: TerminalProjection }
	| { readonly kind: "closed"; readonly record: TerminalRecord; readonly projection: TerminalProjection }
	| { readonly kind: "cut_off"; readonly record: TerminalRecord; readonly log: string };

function unknownTerminal(id: string): TerminalResourceError {
	return new TerminalResourceError("unknown_terminal", `This conversation has no terminal ${id}; read term:// lists its terminals.`);
}

export function closedTerminal(id: string): TerminalResourceError {
	return new TerminalResourceError(
		"terminal_closed",
		`Terminal ${id} is closed and takes no more operations; read term://${id} for its record.`,
	);
}

export async function refusedTerminal(place: RecordPlace, id: string, caller: string | undefined): Promise<TerminalResourceError> {
	const record = await readRecord(place, id);
	if (record === undefined) return unknownTerminal(id);
	if (record.agentId === caller || !(await isOpen(record))) return closedTerminal(id);
	return new TerminalResourceError(
		"not_terminal_owner",
		`Terminal ${id} belongs to agent ${record.agentId}, and only that agent operates it; reading term://${id} works for every agent.`,
	);
}

export async function readTerminal(place: RecordPlace, id: string): Promise<TerminalReading> {
	const record = await readRecord(place, id);
	if (record === undefined) throw unknownTerminal(id);
	if (record.state.kind === "open") {
		const held = openTerminal(id);
		if (held !== undefined) return { kind: "open", record, projection: held.project() };
		if (record.ompPid === process.pid) {
			const answer = await askThreads({ kind: "screen", id });
			if (answer?.kind === "screen") return { kind: "open", record, projection: decodeProjection(answer.screen) };
		}
	}
	const settled = (await readRecord(place, id)) ?? record;
	const projection = settled.state.kind === "closed" ? await readFinalScreen(place, id) : undefined;
	if (projection !== undefined) return { kind: "closed", record: settled, projection };
	return { kind: "cut_off", record: settled, log: (await readLogText(place, id)) ?? "" };
}

export async function isOpen(record: TerminalRecord): Promise<boolean> {
	if (record.state.kind === "closed") return false;
	if (openTerminal(record.id) !== undefined) return true;
	return record.ompPid === process.pid && (await askThreads({ kind: "presence", id: record.id })) !== undefined;
}

export type TerminalReadTarget =
	| { readonly kind: "retained" }
	| { readonly kind: "screen" }
	| { readonly kind: "page"; readonly page: number };

export function parseTerminalTarget(path: string): TerminalReadTarget {
	if (path === "" || path === "/") return { kind: "retained" };
	if (path === "/screen") return { kind: "screen" };
	const page = /^\/page\/(-?[1-9]\d*)$/.exec(path);
	if (page) {
		const value = Number(page[1]);
		if (Number.isSafeInteger(value)) return { kind: "page", page: value };
	}
	throw new TerminalResourceError("invalid_terminal_target", `Expected /screen or /page/N; received ${path}.`);
}

function visibleLines(projection: TerminalProjection): readonly string[] {
	switch (projection.view.screen) {
		case "normal":
			return projection.retainedLines;
		case "alternate":
			return projection.screenLines;
	}
}

export function terminalText(projection: TerminalProjection, target: TerminalReadTarget): string {
	switch (target.kind) {
		case "retained":
			return visibleLines(projection).join("\n");
		case "screen":
			return projection.screenLines.join("\n");
		case "page": {
			const lines = visibleLines(projection);
			const totalPages = Math.max(1, Math.ceil(lines.length / projection.view.rows));
			const page = target.page > 0 ? target.page : totalPages + target.page + 1;
			if (page < 1 || page > totalPages) {
				throw new TerminalResourceError("terminal_page_out_of_range", `Page ${target.page} is outside ${totalPages} total pages.`);
			}
			const start = (page - 1) * projection.view.rows;
			return lines.slice(start, start + projection.view.rows).join("\n");
		}
	}
}
