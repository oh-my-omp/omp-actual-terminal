type Code =
	| { readonly kind: "character"; readonly character: string }
	| { readonly kind: "control"; readonly bytes: "\r" | "\x1b" | "\t" | "\x7f" }
	| { readonly kind: "functional"; readonly number: number; readonly trailer: string };

export interface Key {
	readonly code: Code;
	readonly modifiers: number;
}

export type ParsedKey = { readonly kind: "ok"; readonly key: Key } | { readonly kind: "error"; readonly reason: string };

const SHIFT = 1;
const ALT = 2;
const CTRL = 4;
const SUPER = 8;
const HYPER = 16;

const MODIFIERS: ReadonlyMap<string, number> = new Map([
	["shift", SHIFT],
	["alt", ALT],
	["option", ALT],
	["opt", ALT],
	["ctrl", CTRL],
	["control", CTRL],
	["meta", SUPER],
	["cmd", SUPER],
	["command", SUPER],
	["super", SUPER],
	["hyper", HYPER],
]);

const control = (bytes: "\r" | "\x1b" | "\t" | "\x7f"): Code => ({ kind: "control", bytes });
const functional = (number: number, trailer: string): Code => ({ kind: "functional", number, trailer });

const NAMED: ReadonlyMap<string, Code> = new Map([
	["enter", control("\r")],
	["return", control("\r")],
	["escape", control("\x1b")],
	["esc", control("\x1b")],
	["tab", control("\t")],
	["backspace", control("\x7f")],
	["insert", functional(2, "~")],
	["delete", functional(3, "~")],
	["del", functional(3, "~")],
	["left", functional(1, "D")],
	["arrowleft", functional(1, "D")],
	["right", functional(1, "C")],
	["arrowright", functional(1, "C")],
	["up", functional(1, "A")],
	["arrowup", functional(1, "A")],
	["down", functional(1, "B")],
	["arrowdown", functional(1, "B")],
	["home", functional(1, "H")],
	["end", functional(1, "F")],
	["pageup", functional(5, "~")],
	["pagedown", functional(6, "~")],
	["space", { kind: "character", character: " " }],
	["menu", functional(29, "~")],
]);

const FUNCTION_KEYS: readonly Code[] = [
	functional(1, "P"),
	functional(1, "Q"),
	functional(13, "~"),
	functional(1, "S"),
	...[15, 17, 18, 19, 20, 21, 23, 24].map((number) => functional(number, "~")),
	...Array.from({ length: 23 }, (_, index) => functional(0xe020 + index, "u")),
];
const F3 = FUNCTION_KEYS[2];

function functionKey(name: string): Code | undefined {
	const number = /^f(\d+)$/.exec(name)?.[1];
	return number === undefined ? undefined : FUNCTION_KEYS[Number(number) - 1];
}

function splitCombo(combo: string): { readonly held: string; readonly name: string } {
	const at = combo.lastIndexOf("+");
	if (at < 0) return { held: "", name: combo };
	if (at < combo.length - 1) return { held: combo.slice(0, at), name: combo.slice(at + 1) };
	return { held: combo.slice(0, at).replace(/\+$/, ""), name: "+" };
}

export function parseKey(combo: string): ParsedKey {
	const { held, name } = splitCombo(combo);
	let modifiers = 0;
	for (const part of held.split("+")) {
		if (part === "") continue;
		const modifier = MODIFIERS.get(part.toLowerCase());
		if (modifier === undefined) return { kind: "error", reason: `unknown modifier ${JSON.stringify(part)} in ${JSON.stringify(combo)}` };
		modifiers |= modifier;
	}
	const special = NAMED.get(name.toLowerCase()) ?? functionKey(name.toLowerCase());
	if (special !== undefined) return { kind: "ok", key: { code: special, modifiers } };
	if ([...name].length !== 1) return { kind: "error", reason: `unknown key ${JSON.stringify(combo)}` };
	const lower = name.toLowerCase();
	return lower === name
		? { kind: "ok", key: { code: { kind: "character", character: name }, modifiers } }
		: { kind: "ok", key: { code: { kind: "character", character: lower }, modifiers: modifiers | SHIFT } };
}

const CONTROLLED: ReadonlyMap<string, string> = new Map([
	...[" ", "2", "@"].map((key) => [key, "\0"] as const),
	...["3", "["].map((key) => [key, "\x1b"] as const),
	...["4", "\\"].map((key) => [key, "\x1c"] as const),
	...["5", "]"].map((key) => [key, "\x1d"] as const),
	...["6", "^", "~"].map((key) => [key, "\x1e"] as const),
	...["7", "_", "/"].map((key) => [key, "\x1f"] as const),
	...["8", "?"].map((key) => [key, "\x7f"] as const),
]);

function controlled(character: string): string {
	return /^[a-z]$/.test(character) ? String.fromCharCode(character.charCodeAt(0) - 0x60) : (CONTROLLED.get(character) ?? character);
}

function legacyCharacter(character: string, modifiers: number): string | undefined {
	const upper = [...character.toUpperCase()][0]!;
	const usesUpper = (modifiers & SHIFT) !== 0 && upper !== character && !((modifiers & CTRL) !== 0 && /^[a-z]$/.test(character));
	const typed = usesUpper ? upper : character;
	const rest = usesUpper ? modifiers & ~SHIFT : modifiers;
	switch (rest) {
		case ALT:
			return `\x1b${typed}`;
		case CTRL:
			return controlled(typed);
		case CTRL | ALT:
			return `\x1b${controlled(typed)}`;
		case CTRL | SHIFT:
			return typed === " " ? "\0" : undefined;
		case ALT | SHIFT:
			return typed === " " ? "\x1b " : undefined;
		default:
			return undefined;
	}
}

function encodeCharacter(character: string, modifiers: number): string {
	if ((modifiers & ~SHIFT) === 0) return modifiers === 0 ? character : [...character.toUpperCase()][0]!;
	const legacy = /^[ -@[-~]$/.test(character) ? legacyCharacter(character, modifiers) : undefined;
	return legacy ?? `\x1b[${character.codePointAt(0)};${modifiers + 1}u`;
}

function encodeControl(bytes: string, modifiers: number): string {
	const prefix = (modifiers & ALT) !== 0 ? "\x1b" : "";
	if (bytes === "\t" && (modifiers & SHIFT) !== 0) return `${prefix}\x1b[Z`;
	if (bytes === "\x7f" && (modifiers & CTRL) !== 0) return `${prefix}\b`;
	return `${prefix}${bytes}`;
}

export function encodeKey({ code, modifiers }: Key, applicationCursorKeys: boolean): string {
	switch (code.kind) {
		case "character":
			return encodeCharacter(code.character, modifiers);
		case "control":
			return encodeControl(code.bytes, modifiers);
		case "functional": {
			if (modifiers !== 0) return `\x1b[${code.number};${modifiers + 1}${code.trailer}`;
			if (code === F3) return "\x1bOR";
			if (code.number !== 1) return `\x1b[${code.number}${code.trailer}`;
			return /[PQS]/.test(code.trailer) || applicationCursorKeys ? `\x1bO${code.trailer}` : `\x1b[${code.trailer}`;
		}
	}
}

export function typedByKey({ code, modifiers }: Key): string {
	return code.kind === "character" && (modifiers & ~SHIFT) === 0 ? encodeCharacter(code.character, modifiers) : "\n";
}
