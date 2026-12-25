import { encodeKey, type Key, parseKey, typedByKey } from "./keys.ts";

export type Matcher = { readonly kind: "text"; readonly text: string } | { readonly kind: "regex"; readonly regex: RegExp };

export type StepAction =
	| { readonly kind: "line"; readonly text: string }
	| { readonly kind: "text"; readonly text: string }
	| { readonly kind: "key"; readonly keys: readonly Key[] }
	| { readonly kind: "paste"; readonly text: string }
	| { readonly kind: "hex"; readonly bytes: Uint8Array }
	| { readonly kind: "expect"; readonly matcher: Matcher }
	| { readonly kind: "idle"; readonly ms: number }
	| { readonly kind: "exit" };

export interface Step {
	readonly line: number;
	readonly source: string;
	readonly action: StepAction;
}

export interface StepProblem {
	readonly line: number;
	readonly reason: string;
}

export type ParsedSteps =
	| { readonly kind: "ok"; readonly steps: readonly Step[] }
	| { readonly kind: "invalid"; readonly problems: readonly StepProblem[] };

type ParsedAction = { readonly kind: "ok"; readonly action: StepAction } | { readonly kind: "error"; readonly reason: string };

export const STEP_NAMES = ["line", "text", "key", "paste", "hex", "expect", "idle", "exit"] as const;

const MAX_DURATION_MS = 2_147_483_647;
const REGEX = /^\/(.*)\/([dgimsuvy]*)$/;
const DURATION = /^(\d+(?:\.\d+)?)(ms|s|m|h)$/;
const DURATION_UNITS: Readonly<Record<string, number>> = { ms: 1, s: 1000, m: 60_000, h: 3_600_000 };

const ok = (action: StepAction): ParsedAction => ({ kind: "ok", action });
const error = (reason: string): ParsedAction => ({ kind: "error", reason });

function parseDuration(value: string): number | undefined {
	const match = DURATION.exec(value.trim());
	if (match === null) return undefined;
	const ms = Math.round(Number(match[1]) * DURATION_UNITS[match[2]!]!);
	return ms >= 1 && ms <= MAX_DURATION_MS ? ms : undefined;
}

function parseMatcher(value: string): Matcher | string {
	if (value === "") return "expect needs the text, or a /regex/, to wait for";
	const literal = REGEX.exec(value);
	if (literal === null) return { kind: "text", text: value };
	const source = literal[1]!;
	const flags = literal[2]!;
	if (source === "") return "the regex is empty";
	try {
		const regex = new RegExp(source, flags);
		return { kind: "regex", regex: regex.global || regex.sticky ? new RegExp(source, flags.replace(/[gy]/g, "")) : regex };
	} catch (cause) {
		return `invalid regex: ${cause instanceof Error ? cause.message : String(cause)}`;
	}
}

function parseKeys(value: string): ParsedAction {
	const names = value.split(/\s+/).filter((name) => name !== "");
	if (names.length === 0) return error("key needs at least one key, for example Enter or Ctrl+c");
	const keys: Key[] = [];
	const problems: string[] = [];
	for (const name of names) {
		const parsed = parseKey(name);
		if (parsed.kind === "ok") keys.push(parsed.key);
		else problems.push(parsed.reason);
	}
	return problems.length > 0 ? error(problems.join("; ")) : ok({ kind: "key", keys });
}

function parseHex(value: string): ParsedAction {
	const digits = value.replace(/\s+/g, "");
	if (digits === "" || digits.length % 2 !== 0 || !/^[0-9a-fA-F]+$/.test(digits))
		return error("hex needs whole bytes, for example 1b 5b 41");
	return ok({ kind: "hex", bytes: new Uint8Array(Buffer.from(digits, "hex")) });
}

function parseIdle(value: string): ParsedAction {
	const ms = parseDuration(value);
	return ms === undefined ? error("idle needs a duration such as 500ms, 2s or 5m") : ok({ kind: "idle", ms });
}

function parseAction(name: string, value: string): ParsedAction {
	switch (name) {
		case "line":
			return ok({ kind: "line", text: value });
		case "text":
			return value === "" ? error("text needs the text to type") : ok({ kind: "text", text: value });
		case "key":
			return parseKeys(value);
		case "hex":
			return parseHex(value);
		case "expect": {
			const matcher = parseMatcher(value);
			return typeof matcher === "string" ? error(matcher) : ok({ kind: "expect", matcher });
		}
		case "idle":
			return parseIdle(value);
		case "exit":
			return value.trim() === "" ? ok({ kind: "exit" }) : error("exit takes nothing after it");
		default:
			return error(`unknown operation ${JSON.stringify(name)}; use ${STEP_NAMES.join(", ")}`);
	}
}

function typedText(action: StepAction): string {
	switch (action.kind) {
		case "line":
			return `${action.text}\n`;
		case "text":
		case "paste":
			return action.text;
		case "key":
			return action.keys.map(typedByKey).join("");
		case "hex":
			return new TextDecoder().decode(action.bytes);
		case "expect":
		case "idle":
		case "exit":
			return "";
	}
}

function matchEnd(matcher: Matcher, row: string): number | undefined {
	switch (matcher.kind) {
		case "text": {
			const start = row.indexOf(matcher.text);
			return start < 0 ? undefined : start + matcher.text.length;
		}
		case "regex": {
			const found = matcher.regex.exec(row);
			return found === null ? undefined : found.index + found[0].length;
		}
	}
}

function typedMatchAt(typed: string, matcher: Matcher): number | undefined {
	for (const { 0: row, index } of typed.matchAll(/\P{Cc}+/gu)) {
		const end = matchEnd(matcher, row) ?? matchEnd(matcher, row.trimEnd());
		if (end !== undefined) return index + Math.max(end - 1, 0);
	}
	return undefined;
}

function stepTypingAt(typing: readonly Step[], position: number): Step {
	let index = 0;
	for (let end = typedText(typing[0]!.action).length; end <= position; end += typedText(typing[index]!.action).length) index++;
	return typing[index]!;
}

function ownTextProblems(steps: readonly Step[]): StepProblem[] {
	const problems: StepProblem[] = [];
	let typing: Step[] = [];
	let waited = false;
	for (const step of steps) {
		if (step.action.kind === "expect") {
			waited = true;
			const { matcher } = step.action;
			const at = typedMatchAt(typing.map(({ action }) => typedText(action)).join(""), matcher);
			if (at === undefined) continue;
			const own = stepTypingAt(typing, at);
			problems.push({
				line: step.line,
				reason: `this would match the text line ${own.line} types, which the terminal shows at once; wait for something only the program prints, for example a whole line with /^…$/`,
			});
		} else if (typedText(step.action) !== "") {
			if (waited) typing = [];
			waited = false;
			typing.push(step);
		}
	}
	return problems;
}

export function parseSteps(source: string): ParsedSteps {
	const rows = source.split(/\r?\n/);
	const steps: Step[] = [];
	const problems: StepProblem[] = [];
	for (let index = 0; index < rows.length; index++) {
		const row = rows[index]!.trimStart();
		if (row.trim() === "" || row.startsWith("#")) continue;
		const line = index + 1;
		const space = row.indexOf(" ");
		const name = space < 0 ? row : row.slice(0, space);
		const value = space < 0 ? "" : row.slice(space + 1);
		let parsed: ParsedAction;
		if (name === "paste") {
			const marker = /^<<(\S+)\s*$/.exec(value)?.[1];
			const end = marker === undefined ? -1 : rows.findIndex((candidate, at) => at > index && candidate.trim() === marker);
			if (marker === undefined) parsed = error("paste needs an end marker, for example paste <<END");
			else if (end < 0) parsed = error(`paste has no closing line ${marker}`);
			else parsed = ok({ kind: "paste", text: rows.slice(index + 1, end).join("\n") });
			if (end >= 0) index = end;
			else if (marker !== undefined) index = rows.length;
		} else {
			parsed = parseAction(name, value);
		}
		if (parsed.kind === "error") {
			problems.push({ line, reason: parsed.reason });
			continue;
		}
		steps.push({ line, source: row, action: parsed.action });
	}
	if (problems.length > 0) return { kind: "invalid", problems };
	const own = ownTextProblems(steps);
	if (own.length > 0) return { kind: "invalid", problems: own };
	if (steps.length === 0) return { kind: "invalid", problems: [{ line: 1, reason: "there is no operation" }] };
	return { kind: "ok", steps };
}

export function pressesOnlyCtrlC(steps: readonly Step[]): boolean {
	return steps.every(({ action }) => action.kind === "key" && action.keys.every((key) => encodeKey(key, false) === "\x03"));
}

export function matches(matcher: Matcher, line: string): boolean {
	switch (matcher.kind) {
		case "text":
			return line.includes(matcher.text);
		case "regex":
			return matcher.regex.test(line);
	}
}

const PASTE_START = "\x1b[200~";
const PASTE_END = "\x1b[201~";

export interface InputModes {
	readonly applicationCursorKeys: boolean;
	readonly bracketedPaste: boolean;
}

export function keyBytes(keys: readonly Key[], modes: InputModes): string {
	return keys.map((key) => encodeKey(key, modes.applicationCursorKeys)).join("");
}

export function pasteBytes(text: string, modes: InputModes): string {
	if (!modes.bracketedPaste) return text.replace(/\n/g, "\r");
	return `${PASTE_START}${text.replaceAll(PASTE_END, "")}${PASTE_END}`;
}
