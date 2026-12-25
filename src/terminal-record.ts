import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { readdir, readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { isMainThread } from "node:worker_threads";

import { decodeProjection, encodeProjection, type TerminalProjection } from "./terminal-screen.ts";
import { answerThreads, askThreads } from "./thread-exchange.ts";

const RECORDS_DIR = "terminal.d";
const TERMINAL_ID = /^[0-9a-f]{16}$/;

export type RecordCause =
	| { readonly kind: "exit" }
	| { readonly kind: "killed" }
	| { readonly kind: "timeout"; readonly seconds: number }
	| { readonly kind: "conversation_ended" }
	| { readonly kind: "run_ended" };

export interface RecordEnding {
	readonly endedAt: number;
	readonly cause: RecordCause;
	readonly exitCode: number | null;
	readonly signal: string | null;
	readonly failure: string | null;
}

export type RecordState = { readonly kind: "open" } | { readonly kind: "closed"; readonly ending: RecordEnding };

export interface TerminalRecord {
	readonly id: string;
	readonly agentId: string;
	readonly title: string;
	readonly command: string;
	readonly cwd: string;
	readonly shell: string;
	readonly ompPid: number;
	readonly startedAt: number;
	readonly state: RecordState;
}

export type RecordPlace = { readonly kind: "directory"; readonly dir: string } | { readonly kind: "memory"; readonly conversation: string };

export interface HeldRecord {
	readonly record: TerminalRecord;
	readonly screen: string | undefined;
}

const heldSymbol = Symbol.for("omp-actual-terminal.sessionless-records");
const processGlobal = globalThis as typeof globalThis & { [heldSymbol]?: Map<string, Map<string, HeldRecord>> };
processGlobal[heldSymbol] ??= new Map();
const heldRecords: Map<string, Map<string, HeldRecord>> = processGlobal[heldSymbol];

function putHeld(conversation: string, held: HeldRecord): void {
	const records = heldRecords.get(conversation) ?? new Map<string, HeldRecord>();
	records.set(held.record.id, held);
	heldRecords.set(conversation, records);
}

function heldRecord(conversation: string, id: string): HeldRecord | undefined {
	return heldRecords.get(conversation)?.get(id);
}

function heldRecordsOf(conversation: string): readonly TerminalRecord[] {
	return [...(heldRecords.get(conversation)?.values() ?? [])].map(({ record }) => record);
}

if (isMainThread) {
	answerThreads("records", (question) => {
		switch (question.kind) {
			case "hold":
				putHeld(question.conversation, question.held);
				return { kind: "hold" };
			case "record":
				return { kind: "record", held: heldRecord(question.conversation, question.id) };
			case "records":
				return { kind: "records", records: heldRecordsOf(question.conversation) };
			case "presence":
			case "screen":
				return undefined;
		}
	});
}

async function holdRecord(conversation: string, held: HeldRecord): Promise<void> {
	if (isMainThread) {
		putHeld(conversation, held);
		return;
	}
	if ((await askThreads({ kind: "hold", conversation, held })) === undefined) throw new Error("omp's main thread did not keep the record");
}

async function findHeld(conversation: string, id: string): Promise<HeldRecord | undefined> {
	if (isMainThread) return heldRecord(conversation, id);
	const answer = await askThreads({ kind: "record", conversation, id });
	return answer?.kind === "record" ? answer.held : undefined;
}

async function listHeld(conversation: string): Promise<readonly TerminalRecord[]> {
	if (isMainThread) return heldRecordsOf(conversation);
	const answer = await askThreads({ kind: "records", conversation });
	return answer?.kind === "records" ? answer.records : [];
}

export function recordPlace(artifactsDir: string | null, conversation: string): RecordPlace {
	return artifactsDir === null ? { kind: "memory", conversation } : { kind: "directory", dir: join(artifactsDir, RECORDS_DIR) };
}

export function isTerminalId(value: string): boolean {
	return TERMINAL_ID.test(value);
}

export function newTerminalId(): string {
	return randomBytes(8).toString("hex");
}

export function logPathOf(place: RecordPlace, id: string): string | undefined {
	return place.kind === "directory" ? join(place.dir, `${id}.log`) : undefined;
}

function metaPath(dir: string, id: string): string {
	return join(dir, `${id}.json`);
}

function screenPath(dir: string, id: string): string {
	return join(dir, `${id}.screen.json`);
}

export function prepareRecords(place: RecordPlace): void {
	if (place.kind === "directory") mkdirSync(place.dir, { recursive: true, mode: 0o700 });
}

export async function openRecord(place: RecordPlace, record: TerminalRecord): Promise<void> {
	switch (place.kind) {
		case "directory":
			writeFileSync(metaPath(place.dir, record.id), JSON.stringify(record), { mode: 0o600, flag: "wx" });
			return;
		case "memory":
			await holdRecord(place.conversation, { record, screen: undefined });
			return;
	}
}

async function replaceFile(path: string, content: string): Promise<void> {
	const staged = `${path}.tmp`;
	await writeFile(staged, content, { mode: 0o600 });
	await rename(staged, path);
}

export async function closeRecord(
	place: RecordPlace,
	record: TerminalRecord,
	ending: RecordEnding,
	projection: TerminalProjection | undefined,
): Promise<void> {
	const closed: TerminalRecord = { ...record, state: { kind: "closed", ending } };
	const screen = projection === undefined ? undefined : encodeProjection(projection);
	switch (place.kind) {
		case "directory":
			if (screen !== undefined) await replaceFile(screenPath(place.dir, record.id), screen);
			await replaceFile(metaPath(place.dir, record.id), JSON.stringify(closed));
			return;
		case "memory":
			await holdRecord(place.conversation, { record: closed, screen });
			return;
	}
}

function isFields(value: unknown): value is Readonly<Record<string, unknown>> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseCause(value: unknown): RecordCause | undefined {
	if (!isFields(value)) return undefined;
	switch (value.kind) {
		case "exit":
		case "killed":
		case "conversation_ended":
		case "run_ended":
			return { kind: value.kind };
		case "timeout":
			return typeof value.seconds === "number" ? { kind: "timeout", seconds: value.seconds } : undefined;
		default:
			return undefined;
	}
}

function parseState(value: unknown): RecordState | undefined {
	if (!isFields(value)) return undefined;
	if (value.kind === "open") return { kind: "open" };
	if (value.kind !== "closed" || !isFields(value.ending)) return undefined;
	const { endedAt, exitCode, signal, failure } = value.ending;
	const cause = parseCause(value.ending.cause);
	if (cause === undefined || typeof endedAt !== "number") return undefined;
	return {
		kind: "closed",
		ending: {
			endedAt,
			cause,
			exitCode: typeof exitCode === "number" ? exitCode : null,
			signal: typeof signal === "string" ? signal : null,
			failure: typeof failure === "string" ? failure : null,
		},
	};
}

export function parseRecord(text: string): TerminalRecord | undefined {
	let value: unknown;
	try {
		value = JSON.parse(text);
	} catch {
		return undefined;
	}
	if (!isFields(value)) return undefined;
	const { id, agentId, title, command, cwd, shell, ompPid, startedAt } = value;
	const state = parseState(value.state);
	if (
		state === undefined ||
		typeof id !== "string" ||
		!isTerminalId(id) ||
		typeof agentId !== "string" ||
		typeof title !== "string" ||
		typeof command !== "string" ||
		typeof cwd !== "string" ||
		typeof shell !== "string" ||
		typeof ompPid !== "number" ||
		typeof startedAt !== "number"
	)
		return undefined;
	return { id, agentId, title, command, cwd, shell, ompPid, startedAt, state };
}

export async function readRecord(place: RecordPlace, id: string): Promise<TerminalRecord | undefined> {
	if (!isTerminalId(id)) return undefined;
	if (place.kind === "memory") return (await findHeld(place.conversation, id))?.record;
	const path = metaPath(place.dir, id);
	return existsSync(path) ? parseRecord(await readFile(path, "utf8")) : undefined;
}

export async function listRecords(place: RecordPlace): Promise<readonly TerminalRecord[]> {
	if (place.kind === "memory") return listHeld(place.conversation);
	const { dir } = place;
	if (!existsSync(dir)) return [];
	const ids = (await readdir(dir)).flatMap((name) => (/^[0-9a-f]{16}\.json$/.test(name) ? [name.slice(0, 16)] : []));
	const records = await Promise.all(ids.map(async (id) => parseRecord(await readFile(metaPath(dir, id), "utf8"))));
	return records.filter((record) => record !== undefined).sort((a, b) => a.startedAt - b.startedAt);
}

export async function readFinalScreen(place: RecordPlace, id: string): Promise<TerminalProjection | undefined> {
	if (place.kind === "memory") {
		const screen = (await findHeld(place.conversation, id))?.screen;
		return screen === undefined ? undefined : decodeProjection(screen);
	}
	const path = screenPath(place.dir, id);
	return existsSync(path) ? decodeProjection(await readFile(path, "utf8")) : undefined;
}

export async function readLogText(place: RecordPlace, id: string): Promise<string | undefined> {
	const path = logPathOf(place, id);
	return path !== undefined && existsSync(path) ? readFile(path, "utf8") : undefined;
}
