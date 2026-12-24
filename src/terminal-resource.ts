import { randomUUID } from "node:crypto";

import { type RecordPlace, readFinalScreen, readLogText, readRecord, type TerminalRecord } from "./terminal-record.ts";
import { decodeProjection, encodeProjection, type TerminalProjection } from "./terminal-screen.ts";

export interface TerminalOperations {
	writeStdin(content: string, toolCallId?: string, signal?: AbortSignal): Promise<{ text: string; isError: boolean }>;
	kill(signal: string | undefined, toolCallId?: string): Promise<{ text: string; killed: boolean }>;
	setOnExit(policy: "wake" | "none"): string;
	cancelMonitor(): string;
}

export interface OpenTerminal {
	readonly id: string;
	readonly agentId: string;
	readonly project: () => TerminalProjection;
	readonly onRead: () => void;
	operations: TerminalOperations | undefined;
}

type Question = "presence" | "screen";
type ThreadMessage =
	| { readonly kind: "ask"; readonly request: string; readonly id: string; readonly question: Question }
	| { readonly kind: "answer"; readonly request: string; readonly screen: string | undefined };

interface OpenTerminals {
	readonly terminals: Map<string, OpenTerminal>;
	readonly channel: BroadcastChannel;
	readonly waiting: Map<string, (screen: string | undefined) => void>;
}

const ANSWER_MS = 1_000;
const openSymbol = Symbol.for("omp-actual-terminal.open-terminals");
const threadGlobal = globalThis as typeof globalThis & { [openSymbol]?: OpenTerminals };

function connect(): OpenTerminals {
	const terminals = new Map<string, OpenTerminal>();
	const waiting = new Map<string, (screen: string | undefined) => void>();
	const channel = new BroadcastChannel("omp-actual-terminal.open-terminals");
	const post = (message: ThreadMessage): void => channel.postMessage(message);
	channel.onmessage = (event) => {
		const data: ThreadMessage = event.data;
		switch (data.kind) {
			case "ask": {
				const terminal = terminals.get(data.id);
				if (terminal === undefined) return;
				const screen = data.question === "screen" ? encodeProjection(terminal.project()) : undefined;
				post({ kind: "answer", request: data.request, screen });
				if (data.question === "screen") terminal.onRead();
				return;
			}
			case "answer":
				waiting.get(data.request)?.(data.screen);
				return;
		}
	};
	channel.unref();
	return { terminals, channel, waiting };
}

threadGlobal[openSymbol] ??= connect();
const open: OpenTerminals = threadGlobal[openSymbol];

export function holdOpen(terminal: OpenTerminal): void {
	open.terminals.set(terminal.id, terminal);
}

export function dropOpen(id: string): void {
	open.terminals.delete(id);
}

export function openTerminal(id: string): OpenTerminal | undefined {
	return open.terminals.get(id);
}

type Answer = { readonly kind: "held"; readonly screen: string | undefined } | { readonly kind: "nobody" };

async function askHolder(id: string, question: Question): Promise<Answer> {
	const request = randomUUID();
	const answered = Promise.withResolvers<Answer>();
	const timer = setTimeout(() => answered.resolve({ kind: "nobody" }), ANSWER_MS);
	open.waiting.set(request, (screen) => answered.resolve({ kind: "held", screen }));
	open.channel.postMessage({ kind: "ask", request, id, question } satisfies ThreadMessage);
	try {
		return await answered.promise;
	} finally {
		clearTimeout(timer);
		open.waiting.delete(request);
	}
}

export class TerminalResourceError extends Error {
	constructor(
		readonly code: "unknown_terminal" | "invalid_terminal_target" | "terminal_page_out_of_range" | "no_final_screen" | "terminal_closed",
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

export async function readTerminal(place: RecordPlace, id: string): Promise<TerminalReading> {
	const record = readRecord(place, id);
	if (record === undefined) throw unknownTerminal(id);
	if (record.state.kind === "open") {
		const held = openTerminal(id);
		if (held !== undefined) {
			const projection = held.project();
			held.onRead();
			return { kind: "open", record, projection };
		}
		if (record.ompPid === process.pid) {
			const answer = await askHolder(id, "screen");
			if (answer.kind === "held" && answer.screen !== undefined)
				return { kind: "open", record, projection: decodeProjection(answer.screen) };
		}
	}
	openTerminal(id)?.onRead();
	const settled = readRecord(place, id) ?? record;
	const projection = settled.state.kind === "closed" ? await readFinalScreen(place, id) : undefined;
	if (projection !== undefined) return { kind: "closed", record: settled, projection };
	return { kind: "cut_off", record: settled, log: (await readLogText(place, id)) ?? "" };
}

export async function isOpen(record: TerminalRecord): Promise<boolean> {
	if (record.state.kind === "closed") return false;
	if (openTerminal(record.id) !== undefined) return true;
	return record.ompPid === process.pid && (await askHolder(record.id, "presence")).kind === "held";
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
