import { readFileSync } from "node:fs";

import type {
	ProgramStatusKind,
	ProgramStatusReport,
	ProgramStatusState,
	ProgressState,
	SemanticPromptAction,
} from "./terminal-protocol.ts";
import type { TerminalAppearance } from "./terminal-screen.ts";

const WASM_URL = new URL("../vendor/ghostty-vt-small.wasm", import.meta.url);
const SUCCESS = 0;
const OUT_OF_SPACE = -3;
const NO_VALUE = -4;
const UNSUPPORTED = -8;
const SIZE_MAX = 0xffffffff;
const CONTINUATION_LIMIT = 64 * 1024 * 1024;
const UNROUTED = 0;
const I32 = 0x7f;

interface GhosttyExports {
	readonly memory: WebAssembly.Memory;
	readonly table: WebAssembly.Table;
	ghostty_type_json(): number;
	ghostty_wasm_alloc(len: number): number;
	ghostty_wasm_free(ptr: number, len: number): void;
	ghostty_wasm_alloc_opaque(): number;
	ghostty_wasm_take_opaque(slot: number): number;
	ghostty_terminal_new(allocator: number, slot: number, cols: number, rows: number): number;
	ghostty_terminal_free(terminal: number): void;
	ghostty_terminal_resize(terminal: number, cols: number, rows: number, cellWidth: number, cellHeight: number): number;
	ghostty_terminal_set(terminal: number, option: number, value: number): number;
	ghostty_terminal_vt_write_until(terminal: number, data: number, len: number, boundaries: number, stop: number): number;
	ghostty_terminal_get(terminal: number, data: number, out: number): number;
	ghostty_terminal_grid_ref(terminal: number, point: number, out: number): number;
	ghostty_terminal_grid_ref_track(terminal: number, point: number, slot: number): number;
	ghostty_grid_ref_cell(ref: number, out: number): number;
	ghostty_grid_ref_row(ref: number, out: number): number;
	ghostty_grid_ref_style(ref: number, out: number): number;
	ghostty_grid_ref_graphemes(ref: number, buf: number, len: number, written: number): number;
	ghostty_row_get(row: bigint, data: number, out: number): number;
	ghostty_tracked_grid_ref_free(ref: number): void;
	ghostty_tracked_grid_ref_point(ref: number, tag: number, out: number): number;
	ghostty_color_scheme_report_encode(scheme: number, buf: number, len: number, written: number): number;
	ghostty_snapshot_encode_buf(terminal: number, buf: number, len: number, written: number): number;
	ghostty_snapshot_decoder_new_buf(allocator: number, slot: number, ptr: number, len: number): number;
	ghostty_snapshot_decoder_decode(decoder: number, slot: number): number;
	ghostty_snapshot_decoder_free(decoder: number): void;
}

type FunctionName = Exclude<keyof GhosttyExports, "memory" | "table">;

const FUNCTION_NAMES: readonly FunctionName[] = [
	"ghostty_type_json",
	"ghostty_wasm_alloc",
	"ghostty_wasm_free",
	"ghostty_wasm_alloc_opaque",
	"ghostty_wasm_take_opaque",
	"ghostty_terminal_new",
	"ghostty_terminal_free",
	"ghostty_terminal_resize",
	"ghostty_terminal_set",
	"ghostty_terminal_vt_write_until",
	"ghostty_terminal_get",
	"ghostty_terminal_grid_ref",
	"ghostty_terminal_grid_ref_track",
	"ghostty_grid_ref_cell",
	"ghostty_grid_ref_row",
	"ghostty_grid_ref_style",
	"ghostty_grid_ref_graphemes",
	"ghostty_row_get",
	"ghostty_tracked_grid_ref_free",
	"ghostty_tracked_grid_ref_point",
	"ghostty_color_scheme_report_encode",
	"ghostty_snapshot_encode_buf",
	"ghostty_snapshot_decoder_new_buf",
	"ghostty_snapshot_decoder_decode",
	"ghostty_snapshot_decoder_free",
];

function parseExports(exports: Readonly<Record<string, unknown>>): GhosttyExports {
	const memory = exports.memory;
	const table = exports.__indirect_function_table;
	if (!(memory instanceof WebAssembly.Memory)) throw new Error("libghostty-vt: missing memory export");
	if (!(table instanceof WebAssembly.Table)) throw new Error("libghostty-vt: missing __indirect_function_table export");
	const functions: Partial<Record<FunctionName, unknown>> = {};
	for (const name of FUNCTION_NAMES) {
		const value = exports[name];
		if (typeof value !== "function") throw new Error(`libghostty-vt: missing export ${name}`);
		functions[name] = value;
	}
	return { memory, table, ...(functions as Omit<GhosttyExports, "memory" | "table">) };
}

type JsonObject = { readonly [key: string]: Json };
type Json = null | boolean | number | string | readonly Json[] | JsonObject;

function isJsonObject(value: Json): value is JsonObject {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

function member(value: Json, key: string, path: string): Json {
	if (!isJsonObject(value)) throw new Error(`libghostty-vt ABI: ${path} is not an object`);
	const next = value[key];
	if (next === undefined) throw new Error(`libghostty-vt ABI: ${path}.${key} is missing`);
	return next;
}

function numberAt(value: Json, path: string): number {
	if (typeof value !== "number") throw new Error(`libghostty-vt ABI: ${path} is not a number`);
	return value;
}

interface Bits {
	readonly lsb: number;
	readonly width: number;
}

class Abi {
	constructor(private readonly types: Json) {}

	private type(name: string): Json {
		return member(this.types, name, "types");
	}

	size(name: string): number {
		return numberAt(member(this.type(name), "size", name), `${name}.size`);
	}

	offset(name: string, field: string): number {
		return numberAt(
			member(member(member(this.type(name), "fields", name), field, name), "offset", `${name}.${field}`),
			`${name}.${field}.offset`,
		);
	}

	value(name: string, key: string): number {
		return numberAt(member(member(this.type(name), "values", name), key, name), `${name}.${key}`);
	}

	bits(name: string, ...path: readonly string[]): Bits {
		let node = this.type(name);
		let lsb = 0;
		let width = 0;
		let label = name;
		for (let index = 0; index < path.length; index++) {
			const field = member(member(node, "bits", label), path[index]!, label);
			label = `${label}.${path[index]}`;
			lsb += numberAt(member(field, "lsb", label), `${label}.lsb`);
			width = numberAt(member(field, "width", label), `${label}.width`);
			if (index + 1 < path.length) {
				const arm = path[++index]!;
				node = member(member(field, "arms", label), arm, label);
				label = `${label}.${arm}`;
			}
		}
		return { lsb, width };
	}

	callback(name: string): { readonly params: number; readonly returns: boolean } {
		const node = this.type(name);
		const params = member(node, "params", name);
		if (!Array.isArray(params)) throw new Error(`libghostty-vt ABI: ${name}.params is not an array`);
		const returned = member(member(node, "return", name), "type", `${name}.return`);
		return { params: params.length, returns: returned !== "void" };
	}
}

function field(word: { lo: number; hi: number }, bits: Bits): number {
	let value = 0;
	for (let bit = 0; bit < bits.width; bit++) {
		const position = bits.lsb + bit;
		const set = position < 32 ? (word.lo >>> position) & 1 : (word.hi >>> (position - 32)) & 1;
		if (set) value += 2 ** bit;
	}
	return value;
}

function leb(value: number): number[] {
	const out: number[] = [];
	do {
		let byte = value & 0x7f;
		value >>>= 7;
		if (value !== 0) byte |= 0x80;
		out.push(byte);
	} while (value !== 0);
	return out;
}

function wasmName(text: string): number[] {
	const bytes = [...new TextEncoder().encode(text)];
	return [...leb(bytes.length), ...bytes];
}

function wasmSection(id: number, content: readonly number[]): number[] {
	return [id, ...leb(content.length), ...content];
}

interface TrampolineSpec {
	readonly name: CallbackName;
	readonly params: number;
	readonly returns: boolean;
}

function trampolineModule(specs: readonly TrampolineSpec[]): Uint8Array {
	const signature = (spec: TrampolineSpec) => [
		0x60,
		...leb(spec.params),
		...Array(spec.params).fill(I32),
		...(spec.returns ? [1, I32] : [0]),
	];
	const types = specs.flatMap(signature);
	const imports = specs.flatMap((spec, index) => [...wasmName("h"), ...wasmName(spec.name), 0x00, ...leb(index)]);
	const functions = specs.flatMap((_, index) => leb(index));
	const exports = specs.flatMap((spec, index) => [...wasmName(spec.name), 0x00, ...leb(specs.length + index)]);
	const bodies = specs.flatMap((spec, index) => {
		const instructions = [
			0x00,
			...Array.from({ length: spec.params }, (_, param) => [0x20, ...leb(param)]).flat(),
			0x10,
			...leb(index),
			0x0b,
		];
		return [...leb(instructions.length), ...instructions];
	});
	return Uint8Array.from([
		0x00,
		0x61,
		0x73,
		0x6d,
		0x01,
		0x00,
		0x00,
		0x00,
		...wasmSection(1, [...leb(specs.length), ...types]),
		...wasmSection(2, [...leb(specs.length), ...imports]),
		...wasmSection(3, [...leb(specs.length), ...functions]),
		...wasmSection(7, [...leb(specs.length), ...exports]),
		...wasmSection(10, [...leb(specs.length), ...bodies]),
	]);
}

interface VtEvents {
	writePty(bytes: Uint8Array): void;
	titleChanged(title: string): void;
	pwdChanged(pwd: string): void;
	reset(): void;
	desktopNotification(title: string, body: string): void;
	progressReport(state: ProgressState, progress: number | undefined): void;
	programStatus(report: ProgramStatusReport): void;
	semanticPrompt(action: SemanticPromptAction, exitCode: number | undefined): void;
	renderHold(held: boolean): void;
	colorScheme(): TerminalAppearance;
}

type CallbackName =
	| "writePty"
	| "titleChanged"
	| "pwdChanged"
	| "reset"
	| "desktopNotification"
	| "progressReport"
	| "programStatus"
	| "semanticPrompt"
	| "renderHold"
	| "colorScheme";

const CALLBACKS: readonly { readonly name: CallbackName; readonly type: string; readonly option: string }[] = [
	{ name: "writePty", type: "GhosttyTerminalWritePtyFn", option: "WRITE_PTY" },
	{ name: "titleChanged", type: "GhosttyTerminalTitleChangedFn", option: "TITLE_CHANGED" },
	{ name: "pwdChanged", type: "GhosttyTerminalPwdChangedFn", option: "PWD_CHANGED" },
	{ name: "reset", type: "GhosttyTerminalResetFn", option: "RESET" },
	{ name: "desktopNotification", type: "GhosttyTerminalDesktopNotificationFn", option: "DESKTOP_NOTIFICATION" },
	{ name: "progressReport", type: "GhosttyTerminalProgressReportFn", option: "PROGRESS_REPORT" },
	{ name: "programStatus", type: "GhosttyTerminalProgramStatusFn", option: "PROGRAM_STATUS" },
	{ name: "semanticPrompt", type: "GhosttyTerminalSemanticPromptFn", option: "SEMANTIC_PROMPT" },
	{ name: "renderHold", type: "GhosttyTerminalRenderHoldFn", option: "RENDER_HOLD" },
	{ name: "colorScheme", type: "GhosttyTerminalColorSchemeFn", option: "COLOR_SCHEME" },
];

export type VtColor =
	| { readonly kind: "default" }
	| { readonly kind: "palette"; readonly value: number }
	| { readonly kind: "rgb"; readonly value: number };

export interface VtStyle {
	readonly foreground: VtColor;
	readonly background: VtColor;
	readonly bold: boolean;
	readonly dim: boolean;
	readonly italic: boolean;
	readonly underline: boolean;
	readonly blink: boolean;
	readonly inverse: boolean;
	readonly invisible: boolean;
	readonly strikethrough: boolean;
	readonly overline: boolean;
}

const DEFAULT_COLOR: VtColor = Object.freeze({ kind: "default" });

const DEFAULT_STYLE: VtStyle = Object.freeze({
	foreground: DEFAULT_COLOR,
	background: DEFAULT_COLOR,
	bold: false,
	dim: false,
	italic: false,
	underline: false,
	blink: false,
	inverse: false,
	invisible: false,
	strikethrough: false,
	overline: false,
});

export interface VtCell {
	readonly chars: string;
	readonly width: 0 | 1 | 2;
	readonly style: VtStyle;
}

interface VtRow {
	readonly cells: readonly VtCell[];
	readonly wrapped: boolean;
}

interface Registration {
	readonly events: VtEvents;
	failures: unknown[];
}

export interface VtStop {
	readonly start: number;
	readonly consumed: number;
	readonly reached: number;
	readonly end: number;
}

interface Layout {
	readonly option: Readonly<Record<string, number>>;
	readonly data: Readonly<Record<string, number>>;
	readonly boundary: { readonly oscStart: number; readonly oscEnd: number; readonly ground: number };
	readonly stringEnd: { readonly stEsc: number; readonly cancelled: number; readonly aborted: number };
	readonly screenAlternate: number;
	readonly pointScreen: number;
	readonly point: { readonly size: number; readonly tag: number; readonly x: number; readonly y: number };
	readonly gridRef: { readonly size: number; readonly x: number };
	readonly string: { readonly ptr: number; readonly len: number };
	readonly stop: { readonly size: number; readonly consumed: number; readonly reached: number; readonly end: number };
	readonly status: {
		readonly state: number;
		readonly kind: number;
		readonly progress: number;
		readonly id: number;
		readonly app: number;
		readonly title: number;
		readonly message: number;
	};
	readonly statusStates: ReadonlyMap<number, ProgramStatusState>;
	readonly statusKinds: ReadonlyMap<number, ProgramStatusKind>;
	readonly notification: { readonly title: number; readonly body: number };
	readonly progress: { readonly state: number; readonly progress: number };
	readonly progressStates: ReadonlyMap<number, ProgressState>;
	readonly prompt: { readonly kind: number; readonly hasExitCode: number; readonly exitCode: number };
	readonly promptKinds: ReadonlyMap<number, SemanticPromptAction>;
	readonly scheme: { readonly dark: number; readonly light: number };
	readonly modeConfig: { readonly mode: number; readonly value: number };
	readonly rowWrap: number;
	readonly cell: {
		readonly contentTag: Bits;
		readonly codepoint: Bits;
		readonly bgPalette: Bits;
		readonly bgR: Bits;
		readonly bgG: Bits;
		readonly bgB: Bits;
		readonly styleId: Bits;
		readonly wide: Bits;
	};
	readonly content: { readonly codepoint: number; readonly grapheme: number; readonly bgPalette: number; readonly bgRgb: number };
	readonly wide: { readonly wide: number; readonly spacerTail: number; readonly spacerHead: number };
	readonly style: {
		readonly size: number;
		readonly fg: number;
		readonly bg: number;
		readonly flags: number;
		readonly colorTag: number;
		readonly colorValue: number;
		readonly palette: number;
		readonly tagPalette: number;
		readonly tagRgb: number;
		readonly bold: Bits;
		readonly italic: Bits;
		readonly faint: Bits;
		readonly blink: Bits;
		readonly inverse: Bits;
		readonly invisible: Bits;
		readonly strikethrough: Bits;
		readonly overline: Bits;
		readonly underline: Bits;
	};
	readonly colorRgb: { readonly r: number; readonly g: number; readonly b: number };
}

function reverse<T extends string>(abi: Abi, type: string, names: Readonly<Record<string, T>>): ReadonlyMap<number, T> {
	return new Map(Object.entries(names).map(([key, value]) => [abi.value(type, key), value]));
}

function layoutFrom(abi: Abi): Layout {
	const options = [
		"USERDATA",
		"KITTY_IMAGE_STORAGE_LIMIT",
		"SCROLLBACK_MAX_BYTES",
		"SCROLLBACK_MAX_LINES",
		"CONTINUATION_MAX_BYTES",
		"COLOR_FOREGROUND",
		"COLOR_BACKGROUND",
		...CALLBACKS.map((callback) => callback.option),
	];
	const data = ["CURSOR_X", "CURSOR_Y", "CURSOR_PENDING_WRAP", "ACTIVE_SCREEN", "TITLE", "PWD", "SCROLLBACK_ROWS", "MODE"];
	const coordinate = abi.offset("GhosttyPoint", "value");
	return {
		option: Object.fromEntries(options.map((name) => [name, abi.value("GhosttyTerminalOption", name)])),
		data: Object.fromEntries(data.map((name) => [name, abi.value("GhosttyTerminalData", name)])),
		boundary: {
			oscStart: abi.value("GhosttyTerminalBoundary", "OSC_START"),
			oscEnd: abi.value("GhosttyTerminalBoundary", "OSC_END"),
			ground: abi.value("GhosttyTerminalBoundary", "GROUND"),
		},
		stringEnd: {
			stEsc: abi.value("GhosttyTerminalStringEnd", "ST_ESC"),
			cancelled: abi.value("GhosttyTerminalStringEnd", "CANCELLED"),
			aborted: abi.value("GhosttyTerminalStringEnd", "ABORTED"),
		},
		screenAlternate: abi.value("GhosttyTerminalScreen", "ALTERNATE"),
		pointScreen: abi.value("GhosttyPointTag", "SCREEN"),
		point: {
			size: abi.size("GhosttyPoint"),
			tag: abi.offset("GhosttyPoint", "tag"),
			x: coordinate + abi.offset("GhosttyPointCoordinate", "x"),
			y: coordinate + abi.offset("GhosttyPointCoordinate", "y"),
		},
		gridRef: { size: abi.size("GhosttyGridRef"), x: abi.offset("GhosttyGridRef", "x") },
		string: { ptr: abi.offset("GhosttyString", "ptr"), len: abi.offset("GhosttyString", "len") },
		stop: {
			size: abi.size("GhosttyTerminalWriteStop"),
			consumed: abi.offset("GhosttyTerminalWriteStop", "consumed"),
			reached: abi.offset("GhosttyTerminalWriteStop", "reached"),
			end: abi.offset("GhosttyTerminalWriteStop", "end"),
		},
		status: {
			state: abi.offset("GhosttyTerminalProgramStatus", "state"),
			kind: abi.offset("GhosttyTerminalProgramStatus", "kind"),
			progress: abi.offset("GhosttyTerminalProgramStatus", "progress"),
			id: abi.offset("GhosttyTerminalProgramStatus", "id"),
			app: abi.offset("GhosttyTerminalProgramStatus", "app"),
			title: abi.offset("GhosttyTerminalProgramStatus", "title"),
			message: abi.offset("GhosttyTerminalProgramStatus", "message"),
		},
		statusStates: reverse(abi, "GhosttyProgramStatusState", {
			IDLE: "idle",
			WORKING: "working",
			DONE: "done",
			BLOCKED: "blocked",
			ERROR: "error",
			CLEAR: "clear",
		}),
		statusKinds: reverse(abi, "GhosttyProgramStatusKind", { PERMISSION: "permission", QUESTION: "question", AUTH: "auth" }),
		notification: {
			title: abi.offset("GhosttyTerminalDesktopNotification", "title"),
			body: abi.offset("GhosttyTerminalDesktopNotification", "body"),
		},
		progress: {
			state: abi.offset("GhosttyTerminalProgressReport", "state"),
			progress: abi.offset("GhosttyTerminalProgressReport", "progress"),
		},
		progressStates: reverse(abi, "GhosttyTerminalProgressState", {
			REMOVE: "remove",
			SET: "set",
			ERROR: "error",
			INDETERMINATE: "indeterminate",
			PAUSE: "pause",
		}),
		prompt: {
			kind: abi.offset("GhosttyTerminalSemanticPrompt", "kind"),
			hasExitCode: abi.offset("GhosttyTerminalSemanticPrompt", "has_exit_code"),
			exitCode: abi.offset("GhosttyTerminalSemanticPrompt", "exit_code"),
		},
		promptKinds: reverse(abi, "GhosttySemanticPromptKind", {
			PROMPT_START: "prompt_start",
			INPUT_START: "input_start",
			OUTPUT_START: "output_start",
			COMMAND_END: "command_end",
		}),
		scheme: { dark: abi.value("GhosttyColorScheme", "DARK"), light: abi.value("GhosttyColorScheme", "LIGHT") },
		modeConfig: { mode: abi.offset("GhosttyTerminalModeConfig", "mode"), value: abi.offset("GhosttyTerminalModeConfig", "value") },
		rowWrap: abi.value("GhosttyRowData", "WRAP_CONTINUATION"),
		cell: {
			contentTag: abi.bits("GhosttyCell", "content_tag"),
			codepoint: abi.bits("GhosttyCell", "content", "CODEPOINT", "codepoint"),
			bgPalette: abi.bits("GhosttyCell", "content", "BG_COLOR_PALETTE", "index"),
			bgR: abi.bits("GhosttyCell", "content", "BG_COLOR_RGB", "r"),
			bgG: abi.bits("GhosttyCell", "content", "BG_COLOR_RGB", "g"),
			bgB: abi.bits("GhosttyCell", "content", "BG_COLOR_RGB", "b"),
			styleId: abi.bits("GhosttyCell", "style_id"),
			wide: abi.bits("GhosttyCell", "wide"),
		},
		content: {
			codepoint: abi.value("GhosttyCellContentTag", "CODEPOINT"),
			grapheme: abi.value("GhosttyCellContentTag", "CODEPOINT_GRAPHEME"),
			bgPalette: abi.value("GhosttyCellContentTag", "BG_COLOR_PALETTE"),
			bgRgb: abi.value("GhosttyCellContentTag", "BG_COLOR_RGB"),
		},
		wide: {
			wide: abi.value("GhosttyCellWide", "WIDE"),
			spacerTail: abi.value("GhosttyCellWide", "SPACER_TAIL"),
			spacerHead: abi.value("GhosttyCellWide", "SPACER_HEAD"),
		},
		style: {
			size: abi.size("GhosttyStyle"),
			fg: abi.offset("GhosttyStyle", "fg_color"),
			bg: abi.offset("GhosttyStyle", "bg_color"),
			flags: abi.offset("GhosttyStyle", "flags"),
			colorTag: abi.offset("GhosttyStyleColor", "tag"),
			colorValue: abi.offset("GhosttyStyleColor", "value"),
			palette: abi.offset("GhosttyStyleColorValue", "palette"),
			tagPalette: abi.value("GhosttyStyleColorTag", "PALETTE"),
			tagRgb: abi.value("GhosttyStyleColorTag", "RGB"),
			bold: abi.bits("GhosttyStyleFlags", "bold"),
			italic: abi.bits("GhosttyStyleFlags", "italic"),
			faint: abi.bits("GhosttyStyleFlags", "faint"),
			blink: abi.bits("GhosttyStyleFlags", "blink"),
			inverse: abi.bits("GhosttyStyleFlags", "inverse"),
			invisible: abi.bits("GhosttyStyleFlags", "invisible"),
			strikethrough: abi.bits("GhosttyStyleFlags", "strikethrough"),
			overline: abi.bits("GhosttyStyleFlags", "overline"),
			underline: abi.bits("GhosttyStyleFlags", "underline"),
		},
		colorRgb: { r: abi.offset("GhosttyColorRgb", "r"), g: abi.offset("GhosttyColorRgb", "g"), b: abi.offset("GhosttyColorRgb", "b") },
	};
}

const decoder = new TextDecoder();
const SCRATCH_BYTES = 256;
const GRAPHEME_CAPACITY = 32;

class Engine {
	readonly exports: GhosttyExports;
	readonly layout: Layout;
	private readonly callbacks = new Map<CallbackName, number>();
	private readonly terminals = new Map<number, Registration>();
	private nextId = 1;
	private input = 0;
	private inputCapacity = 0;
	private writing = false;
	readonly scratch: number;
	readonly slot: number;
	readonly stop: number;
	readonly point: number;
	readonly ref: number;
	readonly cell: number;
	readonly row: number;
	readonly style: number;
	readonly graphemes: number;
	readonly written: number;

	constructor() {
		const module = new WebAssembly.Module(readFileSync(WASM_URL));
		this.exports = parseExports(new WebAssembly.Instance(module, {}).exports);
		const manifest: Json = JSON.parse(this.cString(this.exports.ghostty_type_json()));
		const types = new Abi(member(manifest, "types", "manifest"));
		this.layout = layoutFrom(types);
		const abi = this.layout;
		this.scratch = this.alloc(SCRATCH_BYTES);
		this.slot = this.exports.ghostty_wasm_alloc_opaque();
		if (this.slot === 0) throw new Error("libghostty-vt: out of memory");
		this.stop = this.alloc(abi.stop.size);
		this.point = this.alloc(abi.point.size);
		this.ref = this.alloc(abi.gridRef.size);
		this.cell = this.alloc(8);
		this.row = this.alloc(8);
		this.style = this.alloc(abi.style.size);
		this.graphemes = this.alloc(GRAPHEME_CAPACITY * 4);
		this.written = this.alloc(4);
		this.installTrampolines(types);
	}

	private installTrampolines(abi: Abi): void {
		const specs = CALLBACKS.map(({ name, type }): TrampolineSpec => ({ name, ...abi.callback(type) }));
		const handlers: Record<string, (...args: number[]) => number | undefined> = {};
		for (const spec of specs) handlers[spec.name] = (...args: number[]) => this.guarded(spec.name, args);
		const trampolines = new WebAssembly.Instance(new WebAssembly.Module(trampolineModule(specs)), { h: handlers }).exports;
		const table = this.exports.table;
		const base = table.grow(specs.length);
		specs.forEach((spec, index) => {
			table.set(base + index, trampolines[spec.name]);
			this.callbacks.set(spec.name, base + index);
		});
	}

	get tableLength(): number {
		return this.exports.table.length;
	}

	get memoryBytes(): number {
		return this.exports.memory.buffer.byteLength;
	}

	view(): DataView {
		return new DataView(this.exports.memory.buffer);
	}

	bytes(): Uint8Array {
		return new Uint8Array(this.exports.memory.buffer);
	}

	alloc(len: number): number {
		const ptr = this.exports.ghostty_wasm_alloc(len);
		if (ptr === 0) throw new Error("libghostty-vt: out of memory");
		return ptr;
	}

	cString(ptr: number): string {
		const bytes = this.bytes();
		let end = ptr;
		while (bytes[end] !== 0) end++;
		return decoder.decode(bytes.subarray(ptr, end));
	}

	string(ptr: number): string {
		const view = this.view();
		const start = view.getUint32(ptr + this.layout.string.ptr, true);
		const len = view.getUint32(ptr + this.layout.string.len, true);
		return len === 0 ? "" : decoder.decode(this.bytes().subarray(start, start + len));
	}

	register(events: VtEvents): number {
		const id = this.nextId++;
		this.terminals.set(id, { events, failures: [] });
		return id;
	}

	unregister(id: number): void {
		this.terminals.delete(id);
	}

	callback(name: CallbackName): number {
		const index = this.callbacks.get(name);
		if (index === undefined) throw new Error(`libghostty-vt: no trampoline for ${name}`);
		return index;
	}

	inputBuffer(bytes: Uint8Array): { readonly ptr: number; readonly release: () => void } {
		if (this.writing) {
			const ptr = this.alloc(bytes.length);
			this.bytes().set(bytes, ptr);
			return { ptr, release: () => this.exports.ghostty_wasm_free(ptr, bytes.length) };
		}
		if (bytes.length > this.inputCapacity) {
			if (this.input !== 0) this.exports.ghostty_wasm_free(this.input, this.inputCapacity);
			this.inputCapacity = Math.max(bytes.length, 64 * 1024);
			this.input = this.alloc(this.inputCapacity);
		}
		this.bytes().set(bytes, this.input);
		this.writing = true;
		return {
			ptr: this.input,
			release: () => {
				this.writing = false;
			},
		};
	}

	takeFailures(id: number): unknown[] {
		const registration = this.terminals.get(id);
		if (!registration || registration.failures.length === 0) return [];
		const failures = registration.failures;
		registration.failures = [];
		return failures;
	}

	private guarded(name: CallbackName, args: readonly number[]): number | undefined {
		try {
			return this.dispatch(name, args);
		} catch (error) {
			this.terminals.get(args[1]!)?.failures.push(error);
			return name === "colorScheme" ? 0 : undefined;
		}
	}

	private dispatch(name: CallbackName, args: readonly number[]): number | undefined {
		const events = this.terminals.get(args[1]!)?.events;
		if (!events) return name === "colorScheme" ? 0 : undefined;
		const layout = this.layout;
		const view = this.view();
		switch (name) {
			case "writePty":
				events.writePty(this.bytes().slice(args[2]!, args[2]! + args[3]!));
				return undefined;
			case "titleChanged":
				events.titleChanged(this.terminalString(args[0]!, layout.data.TITLE!));
				return undefined;
			case "pwdChanged":
				events.pwdChanged(this.terminalString(args[0]!, layout.data.PWD!));
				return undefined;
			case "reset":
				events.reset();
				return undefined;
			case "desktopNotification":
				events.desktopNotification(this.string(args[2]! + layout.notification.title), this.string(args[2]! + layout.notification.body));
				return undefined;
			case "progressReport": {
				const state = layout.progressStates.get(view.getInt32(args[2]! + layout.progress.state, true));
				const progress = view.getInt8(args[2]! + layout.progress.progress);
				if (state) events.progressReport(state, progress < 0 ? undefined : progress);
				return undefined;
			}
			case "programStatus": {
				const report = args[2]!;
				const state = layout.statusStates.get(view.getInt32(report + layout.status.state, true));
				if (!state) return undefined;
				const progress = view.getInt8(report + layout.status.progress);
				events.programStatus({
					state,
					statusKind: layout.statusKinds.get(view.getInt32(report + layout.status.kind, true)),
					progress: progress < 0 ? undefined : progress,
					id: this.string(report + layout.status.id),
					app: this.string(report + layout.status.app),
					title: this.string(report + layout.status.title),
					message: this.string(report + layout.status.message),
				});
				return undefined;
			}
			case "semanticPrompt": {
				const event = args[2]!;
				const action = layout.promptKinds.get(view.getInt32(event + layout.prompt.kind, true));
				if (action) {
					const hasExitCode = view.getUint8(event + layout.prompt.hasExitCode) !== 0;
					events.semanticPrompt(action, hasExitCode ? view.getInt32(event + layout.prompt.exitCode, true) : undefined);
				}
				return undefined;
			}
			case "renderHold":
				events.renderHold(args[2] !== 0);
				return undefined;
			case "colorScheme":
				view.setInt32(args[2]!, events.colorScheme() === "dark" ? layout.scheme.dark : layout.scheme.light, true);
				return 1;
		}
	}

	private terminalString(terminal: number, data: number): string {
		const out = this.alloc(8);
		try {
			return this.exports.ghostty_terminal_get(terminal, data, out) === SUCCESS ? this.string(out) : "";
		} finally {
			this.exports.ghostty_wasm_free(out, 8);
		}
	}
}

function throwFailures(failures: readonly unknown[]): void {
	if (failures.length === 1) throw failures[0];
	if (failures.length > 1) throw new AggregateError(failures, "libghostty-vt callbacks failed");
}

let shared: Engine | undefined;

function engine(): Engine {
	shared ??= new Engine();
	return shared;
}

export function vtEngineFootprint(): { readonly tableLength: number; readonly memoryBytes: number } {
	const current = engine();
	return { tableLength: current.tableLength, memoryBytes: current.memoryBytes };
}

export interface VtStopCodes {
	readonly oscStart: number;
	readonly oscEnd: number;
	readonly ground: number;
	readonly stEsc: number;
	readonly cancelled: number;
	readonly aborted: number;
}

export function vtStopCodes(): VtStopCodes {
	const { boundary, stringEnd } = engine().layout;
	return { ...boundary, ...stringEnd };
}

export class VtTracked {
	constructor(
		private readonly engineRef: Engine,
		private handle: number,
	) {}

	row(): number | undefined {
		if (this.handle === 0) return undefined;
		const { exports, layout, point } = this.engineRef;
		if (exports.ghostty_tracked_grid_ref_point(this.handle, layout.pointScreen, point + layout.point.x) !== SUCCESS) return undefined;
		return this.engineRef.view().getUint32(point + layout.point.y, true);
	}

	free(): void {
		if (this.handle === 0) return;
		this.engineRef.exports.ghostty_tracked_grid_ref_free(this.handle);
		this.handle = 0;
	}
}

export class VtTerminal {
	private constructor(
		private readonly engine: Engine,
		private handle: number,
		private readonly id: number,
	) {}

	static create(cols: number, rows: number, events: VtEvents): VtTerminal {
		const current = engine();
		const { exports, layout, slot } = current;
		if (exports.ghostty_terminal_new(0, slot, cols, rows) !== SUCCESS) throw new Error("libghostty-vt: terminal creation failed");
		const terminal = new VtTerminal(current, exports.ghostty_wasm_take_opaque(slot), current.register(events));
		try {
			terminal.set(layout.option.USERDATA!, terminal.id);
			for (const { name, option } of CALLBACKS) terminal.set(layout.option[option]!, current.callback(name));
			current.view().setBigUint64(current.scratch, 0n, true);
			const images = exports.ghostty_terminal_set(terminal.handle, layout.option.KITTY_IMAGE_STORAGE_LIMIT!, current.scratch);
			if (images !== SUCCESS && images !== UNSUPPORTED) throw new Error(`libghostty-vt: disabling Kitty images failed (${images})`);
			terminal.setU32(layout.option.SCROLLBACK_MAX_BYTES!, SIZE_MAX);
			terminal.setU32(layout.option.CONTINUATION_MAX_BYTES!, CONTINUATION_LIMIT);
		} catch (error) {
			terminal.free();
			throw error;
		}
		return terminal;
	}

	clone(): VtTerminal {
		const { exports, slot, written } = this.engine;
		this.engine.view().setUint32(written, 0, true);
		const sized = exports.ghostty_snapshot_encode_buf(this.handle, 0, 0, written);
		if (sized !== SUCCESS && sized !== OUT_OF_SPACE) throw new Error(`libghostty-vt: snapshot size failed (${sized})`);
		const length = this.engine.view().getUint32(written, true);
		const buffer = this.engine.alloc(length);
		try {
			const encoded = exports.ghostty_snapshot_encode_buf(this.handle, buffer, length, written);
			if (encoded !== SUCCESS) throw new Error(`libghostty-vt: snapshot failed (${encoded})`);
			const opened = exports.ghostty_snapshot_decoder_new_buf(0, slot, buffer, length);
			if (opened !== SUCCESS) throw new Error(`libghostty-vt: snapshot decoder failed (${opened})`);
			const decoder = exports.ghostty_wasm_take_opaque(slot);
			try {
				const decoded = exports.ghostty_snapshot_decoder_decode(decoder, slot);
				if (decoded !== SUCCESS) throw new Error(`libghostty-vt: snapshot restore failed (${decoded})`);
				return new VtTerminal(this.engine, exports.ghostty_wasm_take_opaque(slot), UNROUTED);
			} finally {
				exports.ghostty_snapshot_decoder_free(decoder);
			}
		} finally {
			exports.ghostty_wasm_free(buffer, length);
		}
	}

	private set(option: number, value: number): void {
		const result = this.engine.exports.ghostty_terminal_set(this.handle, option, value);
		if (result !== SUCCESS) throw new Error(`libghostty-vt: terminal option ${option} failed (${result})`);
	}

	private setU32(option: number, value: number): void {
		this.engine.view().setUint32(this.engine.scratch, value, true);
		this.set(option, this.engine.scratch);
	}

	setScrollbackLines(lines: number): void {
		this.setU32(this.engine.layout.option.SCROLLBACK_MAX_LINES!, lines);
	}

	setDefaultColors(foreground: number, background: number): void {
		const { layout, scratch } = this.engine;
		for (const [option, color] of [
			[layout.option.COLOR_FOREGROUND!, foreground],
			[layout.option.COLOR_BACKGROUND!, background],
		] as const) {
			const view = this.engine.view();
			view.setUint8(scratch + layout.colorRgb.r, (color >> 16) & 0xff);
			view.setUint8(scratch + layout.colorRgb.g, (color >> 8) & 0xff);
			view.setUint8(scratch + layout.colorRgb.b, color & 0xff);
			this.set(option, scratch);
		}
	}

	colorSchemeReport(scheme: TerminalAppearance): Uint8Array {
		const { exports, layout, scratch, written } = this.engine;
		const result = exports.ghostty_color_scheme_report_encode(
			scheme === "dark" ? layout.scheme.dark : layout.scheme.light,
			scratch,
			SCRATCH_BYTES,
			written,
		);
		if (result !== SUCCESS) throw new Error(`libghostty-vt: color scheme report failed (${result})`);
		const length = this.engine.view().getUint32(written, true);
		return this.engine.bytes().slice(scratch, scratch + length);
	}

	feed(bytes: Uint8Array, drive: (step: (boundaries: number, end: number) => VtStop) => void): void {
		if (bytes.length === 0) return;
		const { exports, layout, stop } = this.engine;
		const input = this.engine.inputBuffer(bytes);
		let offset = 0;
		let failures: unknown[];
		try {
			drive((boundaries, end) => {
				if (end <= offset || end > bytes.length) throw new Error(`libghostty-vt: empty write step ${offset}..${end}`);
				this.engine.view().setUint32(stop, layout.stop.size, true);
				const result = exports.ghostty_terminal_vt_write_until(this.handle, input.ptr + offset, end - offset, boundaries, stop);
				if (result !== SUCCESS && result !== NO_VALUE) throw new Error(`libghostty-vt: write failed (${result})`);
				const view = this.engine.view();
				const step: VtStop = {
					start: offset,
					consumed: view.getUint32(stop + layout.stop.consumed, true),
					reached: view.getUint32(stop + layout.stop.reached, true),
					end: view.getInt32(stop + layout.stop.end, true),
				};
				offset += step.consumed;
				if (step.consumed === 0 && step.reached === 0) throw new Error("libghostty-vt: write step made no progress");
				return step;
			});
		} finally {
			input.release();
			failures = this.engine.takeFailures(this.id);
		}
		throwFailures(failures);
	}

	resize(cols: number, rows: number): void {
		const result = this.engine.exports.ghostty_terminal_resize(this.handle, cols, rows, 1, 1);
		if (result !== SUCCESS) throwFailures([new Error(`libghostty-vt: resize failed (${result})`), ...this.engine.takeFailures(this.id)]);
	}

	takeFailures(): unknown[] {
		return this.engine.takeFailures(this.id);
	}

	private getU32(data: number, size: 1 | 2 | 4): number {
		const { exports, scratch } = this.engine;
		this.engine.view().setUint32(scratch, 0, true);
		const result = exports.ghostty_terminal_get(this.handle, data, scratch);
		if (result !== SUCCESS) throw new Error(`libghostty-vt: terminal data ${data} failed (${result})`);
		const view = this.engine.view();
		return size === 1 ? view.getUint8(scratch) : size === 2 ? view.getUint16(scratch, true) : view.getUint32(scratch, true);
	}

	get cursorX(): number {
		return this.getU32(this.engine.layout.data.CURSOR_X!, 2);
	}

	get cursorY(): number {
		return this.getU32(this.engine.layout.data.CURSOR_Y!, 2);
	}

	get pendingWrap(): boolean {
		return this.getU32(this.engine.layout.data.CURSOR_PENDING_WRAP!, 1) !== 0;
	}

	get alternate(): boolean {
		return this.getU32(this.engine.layout.data.ACTIVE_SCREEN!, 4) === this.engine.layout.screenAlternate;
	}

	get scrollbackRows(): number {
		return this.getU32(this.engine.layout.data.SCROLLBACK_ROWS!, 4);
	}

	mode(mode: number): boolean {
		const { exports, layout, scratch } = this.engine;
		const view = this.engine.view();
		view.setUint16(scratch + layout.modeConfig.mode, mode, true);
		view.setUint8(scratch + layout.modeConfig.value, 0);
		if (exports.ghostty_terminal_get(this.handle, layout.data.MODE!, scratch) !== SUCCESS) return false;
		return this.engine.view().getUint8(scratch + layout.modeConfig.value) !== 0;
	}

	private resolve(y: number, tag: number): boolean {
		const { exports, layout, point, ref } = this.engine;
		const view = this.engine.view();
		view.setInt32(point + layout.point.tag, tag, true);
		view.setUint16(point + layout.point.x, 0, true);
		view.setUint32(point + layout.point.y, y, true);
		return exports.ghostty_terminal_grid_ref(this.handle, point, ref) === SUCCESS;
	}

	track(y: number): VtTracked | undefined {
		const { exports, layout, point, slot } = this.engine;
		const view = this.engine.view();
		view.setInt32(point + layout.point.tag, layout.pointScreen, true);
		view.setUint16(point + layout.point.x, 0, true);
		view.setUint32(point + layout.point.y, y, true);
		if (exports.ghostty_terminal_grid_ref_track(this.handle, point, slot) !== SUCCESS) return undefined;
		return new VtTracked(this.engine, exports.ghostty_wasm_take_opaque(slot));
	}

	row(y: number, cols: number): VtRow | undefined {
		if (!this.resolve(y, this.engine.layout.pointScreen)) return undefined;
		return this.readRow(cols);
	}

	wrapped(y: number): boolean {
		if (!this.resolve(y, this.engine.layout.pointScreen)) return false;
		return this.rowWrapped();
	}

	private rowWrapped(): boolean {
		const { exports, layout, ref, row, scratch } = this.engine;
		if (exports.ghostty_grid_ref_row(ref, row) !== SUCCESS) return false;
		const value = this.engine.view().getBigUint64(row, true);
		this.engine.view().setUint8(scratch, 0);
		if (exports.ghostty_row_get(value, layout.rowWrap, scratch) !== SUCCESS) return false;
		return this.engine.view().getUint8(scratch) !== 0;
	}

	private readRow(cols: number): VtRow {
		const { exports, layout, ref, cell, style } = this.engine;
		const wrapped = this.rowWrapped();
		const cells: VtCell[] = [];
		const styles = new Map<number, VtStyle>();
		const word = { lo: 0, hi: 0 };
		for (let x = 0; x < cols; x++) {
			this.engine.view().setUint16(ref + layout.gridRef.x, x, true);
			if (exports.ghostty_grid_ref_cell(ref, cell) !== SUCCESS) {
				cells.push({ chars: "", width: 1, style: DEFAULT_STYLE });
				continue;
			}
			const view = this.engine.view();
			word.lo = view.getUint32(cell, true);
			word.hi = view.getUint32(cell + 4, true);
			const tag = field(word, layout.cell.contentTag);
			const wide = field(word, layout.cell.wide);
			const styleId = field(word, layout.cell.styleId);
			let cellStyle = DEFAULT_STYLE;
			if (styleId !== 0) {
				let cached = styles.get(styleId);
				if (!cached) {
					cached = exports.ghostty_grid_ref_style(ref, style) === SUCCESS ? this.decodeStyle(style) : DEFAULT_STYLE;
					styles.set(styleId, cached);
				}
				cellStyle = cached;
			}
			let chars = "";
			if (tag === layout.content.codepoint) {
				const codepoint = field(word, layout.cell.codepoint);
				chars = codepoint === 0 ? "" : String.fromCodePoint(codepoint);
			} else if (tag === layout.content.grapheme) {
				chars = this.graphemes();
			} else if (tag === layout.content.bgPalette) {
				cellStyle = { ...cellStyle, background: { kind: "palette", value: field(word, layout.cell.bgPalette) } };
			} else if (tag === layout.content.bgRgb) {
				const value = (field(word, layout.cell.bgR) << 16) | (field(word, layout.cell.bgG) << 8) | field(word, layout.cell.bgB);
				cellStyle = { ...cellStyle, background: { kind: "rgb", value } };
			}
			const width = wide === layout.wide.wide ? 2 : wide === layout.wide.spacerTail ? 0 : 1;
			cells.push({ chars: wide === layout.wide.spacerHead ? "" : chars, width, style: cellStyle });
		}
		return { cells, wrapped };
	}

	private graphemes(): string {
		const { exports, ref, graphemes, written } = this.engine;
		const result = exports.ghostty_grid_ref_graphemes(ref, graphemes, GRAPHEME_CAPACITY, written);
		if (result === NO_VALUE) return "";
		if (result === SUCCESS) return this.codepoints(graphemes, this.engine.view().getUint32(written, true));
		if (result !== OUT_OF_SPACE) throw new Error(`libghostty-vt: grapheme read failed (${result})`);
		const needed = this.engine.view().getUint32(written, true);
		const buffer = this.engine.alloc(needed * 4);
		try {
			const retried = exports.ghostty_grid_ref_graphemes(ref, buffer, needed, written);
			if (retried !== SUCCESS) throw new Error(`libghostty-vt: grapheme read failed (${retried})`);
			return this.codepoints(buffer, this.engine.view().getUint32(written, true));
		} finally {
			exports.ghostty_wasm_free(buffer, needed * 4);
		}
	}

	private codepoints(ptr: number, count: number): string {
		const view = this.engine.view();
		let text = "";
		for (let index = 0; index < count; index++) text += String.fromCodePoint(view.getUint32(ptr + index * 4, true));
		return text;
	}

	private decodeStyle(ptr: number): VtStyle {
		const layout = this.engine.layout.style;
		const rgb = this.engine.layout.colorRgb;
		const view = this.engine.view();
		const color = (base: number): VtColor => {
			const tag = view.getUint8(base + layout.colorTag);
			const value = base + layout.colorValue;
			if (tag === layout.tagPalette) return { kind: "palette", value: view.getUint8(value + layout.palette) };
			if (tag === layout.tagRgb) {
				return {
					kind: "rgb",
					value: (view.getUint8(value + rgb.r) << 16) | (view.getUint8(value + rgb.g) << 8) | view.getUint8(value + rgb.b),
				};
			}
			return DEFAULT_COLOR;
		};
		const flags = { lo: view.getUint16(ptr + layout.flags, true), hi: 0 };
		return {
			foreground: color(ptr + layout.fg),
			background: color(ptr + layout.bg),
			bold: field(flags, layout.bold) !== 0,
			dim: field(flags, layout.faint) !== 0,
			italic: field(flags, layout.italic) !== 0,
			underline: field(flags, layout.underline) !== 0,
			blink: field(flags, layout.blink) !== 0,
			inverse: field(flags, layout.inverse) !== 0,
			invisible: field(flags, layout.invisible) !== 0,
			strikethrough: field(flags, layout.strikethrough) !== 0,
			overline: field(flags, layout.overline) !== 0,
		};
	}

	free(): void {
		if (this.handle === 0) return;
		this.engine.exports.ghostty_terminal_free(this.handle);
		this.engine.unregister(this.id);
		this.handle = 0;
	}
}
