import { type VtCell, type VtColor, type VtLineCell, type VtStop, type VtStopCodes, type VtStyle, VtTerminal, type VtTracked, vtStopCodes } from "./ghostty-vt.ts";
import type { InputScreen } from "./input-wait.ts";
import type { MonitorStart } from "./monitor-subscription.ts";
import { Osc99Assembler, type TerminalProtocolEvent } from "./terminal-protocol.ts";

const CR = 0x0d;
const LF = 0x0a;
const ESC = 0x1b;
const CAN = 0x18;
const SUB = 0x1a;
const CSI_INTRODUCER = 0x5b;
const C1_CSI = 0x9b;
const BACKSLASH = 0x5c;
const PRIVATE_MARKER = 0x3f;
const SET_MODE = 0x68;
const RESET_MODE = 0x6c;
const OSC_CAPTURE_BYTES = 16 * 1024;
const encoder = new TextEncoder();
const COLOR_RESET = encoder.encode("\x1b]110\x07\x1b]111\x07");
const COLOR_RESET_AFTER_ESC = encoder.encode("\\\x1b]110\x07\x1b]111\x07\x1b");
const OSC_NUMBER = /^(?:0|[1-9][0-9]*)$/;
const decoder = new TextDecoder();

export const TERMINAL_HISTORY_CELLS = 240_000;

export type TerminalScreenKind = "normal" | "alternate";

export interface TerminalView {
	readonly screen: TerminalScreenKind;
	readonly cols: number;
	readonly rows: number;
	readonly cursor: { readonly row: number; readonly col: number };
}

export type TerminalObservation =
	| { readonly kind: "unchanged"; readonly view: TerminalView }
	| {
			readonly kind: "rendered";
			readonly view: TerminalView;
			readonly text: string;
			readonly historyLines: number;
			readonly historyMayBeTruncated: boolean;
	  };

export interface TerminalSnapshot {
	readonly view: TerminalView;
	readonly text: string;
}

export interface TerminalCell {
	readonly chars: string;
	readonly width: 0 | 1 | 2;
	readonly foreground: VtColor;
	readonly background: VtColor;
	readonly bold: boolean;
	readonly dim: boolean;
	readonly italic: boolean;
	readonly underline: boolean;
	readonly inverse: boolean;
	readonly invisible: boolean;
	readonly strikethrough: boolean;
}

const BOLD = 1;
const DIM = 2;
const ITALIC = 4;
const UNDERLINE = 8;
const INVERSE = 16;
const INVISIBLE = 32;
const STRIKETHROUGH = 64;
const PRESENT = 128;
const WIDTH_SHIFT = 8;
const PALETTE = 1 << 24;
const RGB = 2 << 24;
const COLOR_VALUE = 0xffffff;

function unpackColor(word: number): VtColor {
	switch (word & ~COLOR_VALUE) {
		case PALETTE: return { kind: "palette", value: word & COLOR_VALUE };
		case RGB: return { kind: "rgb", value: word & COLOR_VALUE };
		default: return { kind: "default" };
	}
}

function packColor(color: VtColor): number {
	switch (color.kind) {
		case "palette": return PALETTE | color.value;
		case "rgb": return RGB | color.value;
		case "default": return 0;
	}
}

function packStyle(style: VtStyle): number {
	return (style.bold ? BOLD : 0) | (style.dim ? DIM : 0) | (style.italic ? ITALIC : 0) |
		(style.underline ? UNDERLINE : 0) | (style.inverse ? INVERSE : 0) |
		(style.invisible ? INVISIBLE : 0) | (style.strikethrough ? STRIKETHROUGH : 0);
}

export class TerminalGrid {
	constructor(
		readonly rows: number,
		readonly cols: number,
		private readonly words: Uint32Array,
		private readonly chars: readonly string[],
	) {}

	cell(row: number, col: number): TerminalCell | undefined {
		const index = row * this.cols + col;
		const flags = this.words[index * 3 + 2]!;
		if ((flags & PRESENT) === 0) return undefined;
		return {
			chars: this.chars[index]!,
			width: ((flags >> WIDTH_SHIFT) & 3) as 0 | 1 | 2,
			foreground: unpackColor(this.words[index * 3]!),
			background: unpackColor(this.words[index * 3 + 1]!),
			bold: (flags & BOLD) !== 0,
			dim: (flags & DIM) !== 0,
			italic: (flags & ITALIC) !== 0,
			underline: (flags & UNDERLINE) !== 0,
			inverse: (flags & INVERSE) !== 0,
			invisible: (flags & INVISIBLE) !== 0,
			strikethrough: (flags & STRIKETHROUGH) !== 0,
		};
	}
}

export interface TerminalProjection {
	readonly view: TerminalView;
	readonly retainedLines: readonly string[];
	readonly screenLines: readonly string[];
	readonly grid: TerminalGrid;
	readonly appearance: TerminalAppearance;
	readonly historyMayBeTruncated: boolean;
}

export interface StyledScreen {
	readonly view: TerminalView;
	readonly text: string;
}

export interface TerminalLineSubscription {
	cancel(): void;
	finish(): boolean;
}

interface Row {
	readonly text: string;
	readonly wrapped: boolean;
}

const EMPTY_ROW: Row = Object.freeze({ text: "", wrapped: false });

interface ObservedScreen {
	readonly screen: TerminalScreenKind;
	readonly rows: readonly Row[];
	readonly cursorRow: number;
	readonly cursorCol: number;
	readonly altEpoch: number;
}

function rowText(cells: readonly VtCell[]): string {
	let text = "";
	for (const cell of cells) {
		if (cell.width !== 0) text += cell.chars === "" ? " " : cell.chars;
	}
	return text;
}

function sameRows(a: readonly Row[], b: readonly Row[]): boolean {
	if (a.length !== b.length) return false;
	for (let i = 0; i < a.length; i++) {
		if (a[i]!.text !== b[i]!.text || a[i]!.wrapped !== b[i]!.wrapped) return false;
	}
	return true;
}

function toLines(rows: readonly Row[], splitRow = 0): { lines: string[]; startedBefore: number } {
	const lines: string[] = [];
	let startedBefore = 0;
	rows.forEach((row, index) => {
		if (row.wrapped && lines.length > 0) {
			lines[lines.length - 1] += row.text;
			return;
		}
		lines.push(row.text);
		if (index < splitRow) startedBefore++;
	});
	const trimmed = lines.map((line) => line.trimEnd());
	while (trimmed.length > 0 && trimmed[trimmed.length - 1] === "") trimmed.pop();
	return { lines: trimmed, startedBefore: Math.min(startedBefore, trimmed.length) };
}

function physicalLines(rows: readonly Row[]): readonly string[] {
	const lines = rows.map((row) => row.text.trimEnd());
	while (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
	return Object.freeze(lines);
}

function paletteColor(color: number, base: number, brightBase: number, extended: number): string {
	if (color < 8) return String(base + color);
	if (color < 16) return String(brightBase + color - 8);
	return `${extended};5;${color}`;
}

function rgbColor(color: number, extended: number): string {
	return `${extended};2;${(color >> 16) & 0xff};${(color >> 8) & 0xff};${color & 0xff}`;
}

function styleSgr(style: VtStyle): string {
	const params: string[] = [];
	if (style.bold) params.push("1");
	if (style.dim) params.push("2");
	if (style.italic) params.push("3");
	if (style.underline) params.push("4");
	if (style.blink) params.push("5");
	if (style.inverse) params.push("7");
	if (style.invisible) params.push("8");
	if (style.strikethrough) params.push("9");
	if (style.overline) params.push("53");
	if (style.foreground.kind === "palette") params.push(paletteColor(style.foreground.value, 30, 90, 38));
	else if (style.foreground.kind === "rgb") params.push(rgbColor(style.foreground.value, 38));
	if (style.background.kind === "palette") params.push(paletteColor(style.background.value, 40, 100, 48));
	else if (style.background.kind === "rgb") params.push(rgbColor(style.background.value, 48));
	return params.join(";");
}

function isBlankCell(cell: VtCell): boolean {
	return (cell.chars === "" || cell.chars === " ") && cell.style.background.kind === "default" && !cell.style.inverse;
}

export type TerminalAppearance = "dark" | "light";

const DEFAULT_COLORS: Readonly<Record<TerminalAppearance, { readonly fg: number; readonly bg: number }>> = {
	dark: { fg: 0xffffff, bg: 0x000000 },
	light: { fg: 0x000000, bg: 0xffffff },
};

/** History rows a `cols`-wide grid keeps within `TERMINAL_HISTORY_CELLS`, at least one screen. */
function historyRows(cols: number, rows: number): number {
	return Math.max(rows, Math.floor(TERMINAL_HISTORY_CELLS / cols));
}

function engineScrollback(history: number): number {
	return history + Math.ceil(history / 2);
}

type Cut =
	| { readonly at: number; readonly kind: "sample" }
	| { readonly at: number; readonly kind: "alternate_enter" }
	| { readonly at: number; readonly kind: "mode_switched" };

const CURSOR_MOVE_FINALS = new Set([..."ABDEFGHdf"].map((final) => final.charCodeAt(0)));
const ALTERNATE_MODES = new Set([47, 1047, 1049]);

class ControlScanner {
	private state: "ground" | "escape" | "csi" = "ground";
	private prefix = 0;
	private intermediate = false;
	private param = 0;
	private alternateParam = false;
	private pendingCarriageReturn = false;

	scan(bytes: Uint8Array, sampling: boolean): Cut[] {
		const cuts: Cut[] = [];
		if (this.pendingCarriageReturn && sampling && bytes[0] !== LF && bytes[0] !== CR) cuts.push({ at: 0, kind: "sample" });
		this.pendingCarriageReturn = false;
		for (let index = 0; index < bytes.length; index++) {
			const byte = bytes[index]!;
			if (byte === CAN || byte === SUB) {
				this.state = "ground";
				continue;
			}
			if (byte === ESC) {
				this.state = "escape";
				this.intermediate = false;
				continue;
			}
			if (this.state !== "ground" && byte >= 0x80 && byte <= 0x9f) {
				if (byte === C1_CSI) this.startCsi();
				else this.state = "ground";
				continue;
			}
			switch (this.state) {
				case "ground":
					if (byte !== CR) break;
					if (index + 1 === bytes.length) this.pendingCarriageReturn = true;
					else if (sampling && bytes[index + 1] !== LF && bytes[index + 1] !== CR) cuts.push({ at: index + 1, kind: "sample" });
					break;
				case "escape":
					if (byte === CSI_INTRODUCER && !this.intermediate) this.startCsi();
					else if (byte >= 0x20 && byte <= 0x2f) this.intermediate = true;
					else if (byte >= 0x30 && byte <= 0x7e) this.state = "ground";
					break;
				case "csi":
					this.csiByte(byte, index, sampling, cuts);
					break;
			}
		}
		return cuts;
	}

	private startCsi(): void {
		this.state = "csi";
		this.prefix = 0;
		this.intermediate = false;
		this.param = 0;
		this.alternateParam = false;
	}

	private csiByte(byte: number, index: number, sampling: boolean, cuts: Cut[]): void {
		if (byte >= 0x30 && byte <= 0x39) {
			this.param = Math.min(this.param * 10 + byte - 0x30, 100_000);
		} else if (byte === 0x3a || byte === 0x3b) {
			this.endParam();
		} else if (byte >= 0x3c && byte <= 0x3f) {
			this.prefix = byte;
		} else if (byte >= 0x20 && byte <= 0x2f) {
			this.intermediate = true;
		} else if (byte >= 0x40 && byte <= 0x7e) {
			this.state = "ground";
			this.endParam();
			if (this.intermediate) return;
			if (this.prefix === PRIVATE_MARKER && (byte === SET_MODE || byte === RESET_MODE) && this.alternateParam) {
				if (byte === SET_MODE) cuts.push({ at: index, kind: "alternate_enter" });
				cuts.push({ at: index + 1, kind: "mode_switched" });
			} else if (this.prefix === 0 && sampling && CURSOR_MOVE_FINALS.has(byte)) {
				cuts.push({ at: index, kind: "sample" });
			}
		}
	}

	private endParam(): void {
		if (ALTERNATE_MODES.has(this.param)) this.alternateParam = true;
		this.param = 0;
	}
}

class OscCapture {
	private readonly parts: Uint8Array[] = [];
	private size = 0;
	private overflow = false;

	append(bytes: Uint8Array): void {
		if (this.overflow) return;
		const kept = bytes.filter((byte) => byte >= 0x20);
		if (kept.length === 0) return;
		if (this.size + kept.length > OSC_CAPTURE_BYTES) {
			this.overflow = true;
			return;
		}
		this.parts.push(kept);
		this.size += kept.length;
	}

	finish(): EndedOsc | undefined {
		if (this.overflow) return undefined;
		const joined = new Uint8Array(this.size);
		let offset = 0;
		for (const part of this.parts) {
			joined.set(part, offset);
			offset += part.length;
		}
		const text = decoder.decode(joined);
		const separator = text.indexOf(";");
		const digits = separator < 0 ? text : text.slice(0, separator);
		return OSC_NUMBER.test(digits) ? { number: Number(digits), body: separator < 0 ? undefined : text.slice(separator + 1) } : undefined;
	}
}

interface EndedOsc {
	readonly number: number;
	readonly body: string | undefined;
}

class RowMarker {
	constructor(
		private tracked: VtTracked | undefined,
		private readonly offset: () => number,
		private readonly registry: Set<RowMarker>,
	) {
		registry.add(this);
	}

	line(): number | undefined {
		const y = this.tracked?.row();
		const line = y === undefined ? undefined : y - this.offset();
		if (line === undefined || line < 0) {
			this.dispose();
			return undefined;
		}
		return line;
	}

	dispose(): void {
		this.tracked?.free();
		this.tracked = undefined;
		this.registry.delete(this);
	}
}

interface MarkedRow {
	readonly row: Row;
	readonly marker: RowMarker;
}

interface NormalCursor {
	readonly rows: readonly MarkedRow[];
	readonly frontier: RowMarker | undefined;
}

interface LineSource {
	readonly rows: number;
	released(): boolean;
	alternate(): boolean;
	altEpoch(): number;
	history(): number;
	cursorY(): number;
	wrapped(line: number): boolean;
	readRows(kind: TerminalScreenKind, start: number, end: number): Row[];
	mark(line: number): RowMarker | undefined;
	onChange(listener: () => void): () => void;
	onReset(listener: () => void): () => void;
	onScreenSwitch(listener: (kind: TerminalScreenKind) => void): () => void;
	onSample(listener: () => void): () => void;
}

function changedLines(rows: readonly Row[], changed: readonly boolean[]): string[] {
	const lines: string[] = [];
	for (let start = 0; start < rows.length;) {
		let end = start + 1;
		while (end < rows.length && rows[end]!.wrapped) end++;
		let dirty = false;
		for (let index = start; index < end; index++) dirty ||= changed[index]!;
		if (dirty) {
			const parts: string[] = [];
			for (let index = start; index < end; index++) parts.push(rows[index]!.text);
			lines.push(parts.join("").trimEnd());
		}
		start = end;
	}
	return lines;
}

class LineSubscription implements TerminalLineSubscription {
	private readonly source: LineSource;
	private readonly onLines: (lines: readonly string[]) => void;
	private active = true;
	private normal: NormalCursor | undefined;
	private previousAlt: Row[];
	private previousEpoch: number;
	private quiet: NodeJS.Timeout | undefined;
	private maximum: NodeJS.Timeout | undefined;
	private changedAt = 0;
	private readonly unsubscribeReset: () => void;
	private readonly unsubscribeSwitch: () => void;
	private readonly unsubscribeChange: () => void;
	private readonly unsubscribeSample: () => void;

	constructor(source: LineSource, onLines: (lines: readonly string[]) => void) {
		this.source = source;
		this.onLines = onLines;
		this.normal = source.alternate() ? undefined : this.baseline();
		this.previousAlt = source.readRows("alternate", 0, source.rows);
		this.previousEpoch = source.altEpoch();
		this.unsubscribeReset = source.onReset(() => {
			this.disposeNormal();
			this.normal = undefined;
			this.previousAlt = [];
		});
		this.unsubscribeSwitch = source.onScreenSwitch((kind) => {
			if (kind === "normal" && this.normal === undefined) this.normal = this.baseline();
		});
		this.unsubscribeChange = source.onChange(() => {
			this.changedAt = performance.now();
			this.quiet ??= setTimeout(this.settle, 50);
			this.maximum ??= setTimeout(this.evaluate, 250);
		});
		this.unsubscribeSample = source.onSample(this.sampleCursorRow);
	}

	cancel(): void {
		this.active = false;
		this.clearTimers();
		this.unsubscribeChange();
		this.unsubscribeSample();
		this.unsubscribeSwitch();
		this.unsubscribeReset();
		this.disposeNormal();
	}

	finish(): boolean {
		this.clearTimers();
		this.unsubscribeChange();
		this.drain();
		this.unsubscribeSample();
		this.unsubscribeSwitch();
		if (!this.active) return false;
		this.active = false;
		this.unsubscribeReset();
		this.disposeNormal();
		return true;
	}

	private logicalStart(): number {
		let start = this.source.history();
		while (start > 0 && this.source.wrapped(start)) start--;
		return start;
	}

	private markerAt(line: number): RowMarker {
		const marker = this.source.mark(line);
		if (!marker) throw new Error("normal terminal monitor marker unavailable");
		return marker;
	}

	private capture(start: number, rows: readonly Row[], prior: ReadonlyMap<number, MarkedRow>, old?: NormalCursor): NormalCursor {
		const frontierLine = start - 1;
		const frontier = old?.frontier?.line() === frontierLine
			? old.frontier : frontierLine >= 0 ? this.markerAt(frontierLine) : undefined;
		if (old?.frontier !== frontier) old?.frontier?.dispose();
		const marked = rows.map((row, index): MarkedRow => {
			const previous = prior.get(start + index);
			return { row, marker: previous?.marker ?? this.markerAt(start + index) };
		});
		for (const [line, previous] of prior) {
			if (line < start || line >= start + rows.length) previous.marker.dispose();
		}
		return { rows: marked, frontier };
	}

	private baseline(): NormalCursor {
		const start = this.logicalStart();
		return this.capture(start, this.source.readRows("normal", start, this.source.history() + this.source.rows), new Map());
	}

	private disposeNormal(): void {
		this.normal?.frontier?.dispose();
		for (const row of this.normal?.rows ?? []) row.marker.dispose();
	}

	private clearTimers(): void {
		clearTimeout(this.quiet);
		clearTimeout(this.maximum);
		this.quiet = this.maximum = undefined;
	}

	private drain(): void {
		if (!this.active || this.source.released()) return;
		const changed = this.source.alternate() ? this.drainAlternate() : this.drainNormal();
		if (changed.length) this.onLines(changed);
	}

	private drainAlternate(): string[] {
		const previousAlt = this.previousAlt;
		const altEpoch = this.source.altEpoch();
		const rows = this.source.readRows("alternate", 0, this.source.rows);
		const changed = changedLines(rows, rows.map((row, index) =>
			row.text.trimEnd() !== (previousAlt[index]?.text.trimEnd() ?? "") || row.wrapped !== (previousAlt[index]?.wrapped ?? false) ||
			(this.previousEpoch !== altEpoch && row.text.trimEnd() !== "")));
		this.previousAlt = rows;
		this.previousEpoch = altEpoch;
		return changed;
	}

	private drainNormal(): string[] {
		const history = this.source.history();
		const cursorY = this.source.cursorY();
		const normal = this.normal;
		const prior = new Map<number, MarkedRow>();
		for (const row of normal?.rows ?? []) {
			const line = row.marker.line();
			if (line !== undefined) prior.set(line, row);
		}
		const frontierLine = normal?.frontier?.line();
		const start = frontierLine !== undefined ? frontierLine + 1 : 0;
		const rows = this.source.readRows("normal", start, history + this.source.rows);
		const oldScreenStart = (normal?.rows.length ?? 0) - this.source.rows;
		const differences = rows.map((row, index) => {
			const line = start + index;
			const positional = normal?.rows[oldScreenStart + line - history];
			const previous = prior.get(line)?.row ??
				(line >= history && positional !== undefined && positional.marker.line() === undefined && (frontierLine !== undefined || history === 0)
					? positional.row : undefined);
			if (previous) return row.text !== previous.text || row.wrapped !== previous.wrapped;
			return row.text.trimEnd() !== "" || line <= history + cursorY;
		});
		const changed = changedLines(rows, differences);
		const nextStart = this.logicalStart();
		this.normal = this.capture(nextStart, rows.slice(nextStart - start), prior, normal);
		return changed;
	}

	private readonly evaluate = (): void => {
		this.clearTimers();
		this.drain();
	};

	private readonly settle = (): void => {
		const silent = performance.now() - this.changedAt;
		if (silent < 50) this.quiet = setTimeout(this.settle, 50 - silent);
		else this.evaluate();
	};

	private readonly sampleCursorRow = (): void => {
		if (!this.active || !this.source.alternate()) return;
		if (this.previousEpoch !== this.source.altEpoch()) {
			this.previousAlt = [];
			this.previousEpoch = this.source.altEpoch();
		}
		const cursorY = this.source.cursorY();
		let start = cursorY;
		while (start > 0 && this.source.wrapped(start)) start--;
		let end = cursorY + 1;
		while (end < this.source.rows && this.source.wrapped(end)) end++;
		const rows = this.source.readRows("alternate", start, end);
		const previousAlt = this.previousAlt;
		const changed = rows.some((row, index) =>
			row.text.trimEnd() !== (previousAlt[start + index]?.text.trimEnd() ?? "") ||
			row.wrapped !== (previousAlt[start + index]?.wrapped ?? false));
		if (!changed) return;
		rows.forEach((row, index) => { previousAlt[start + index] = row; });
		this.onLines([rows.map((row) => row.text).join("").trimEnd()]);
	};
}

interface CachedRow extends Row {
	readonly cells: readonly VtLineCell[];
}

interface CellPosition {
	readonly row: number;
	readonly cell: number;
}

interface PrimaryCache {
	readonly rows: readonly CachedRow[];
	readonly history: number;
	readonly cursor: CellPosition;
}

type Outgoing =
	| { readonly kind: "reply"; readonly bytes: Uint8Array }
	| { readonly kind: "event"; readonly event: TerminalProtocolEvent };

type StepOutput = Outgoing | { readonly kind: "desktop"; readonly title: string; readonly body: string };

const SPACER_HEAD: VtLineCell = Object.freeze({ kind: "spacer_head" });
const EMPTY_CELL: VtLineCell = Object.freeze({ kind: "empty" });

function cellText(cell: VtLineCell): string {
	if (typeof cell === "string") return cell;
	switch (cell.kind) {
		case "wide": return cell.chars;
		case "empty":
		case "background":
		case "spacer_head": return " ";
	}
}

function cellWidth(cell: VtLineCell): 1 | 2 {
	return typeof cell !== "string" && cell.kind === "wide" ? 2 : 1;
}

function isEmptyCell(cell: VtLineCell): boolean {
	return typeof cell !== "string" && cell.kind === "empty";
}

function cachedRow(cells: readonly VtLineCell[], wrapped: boolean): CachedRow {
	return { text: cells.map(cellText).join(""), wrapped, cells };
}

function cellAtColumn(cells: readonly VtLineCell[], column: number): number {
	let start = 0;
	for (let index = 0; index < cells.length; index++) {
		start += cellWidth(cells[index]!);
		if (start > column) return index;
	}
	return Math.max(0, cells.length - 1);
}

function reflow(rows: readonly CachedRow[], cursor: CellPosition, cols: number): { readonly rows: CachedRow[]; readonly cursor: CellPosition } {
	const lines: VtLineCell[][] = [];
	let cursorLine = -1;
	let cursorCell = 0;
	rows.forEach((row, index) => {
		const continues = row.wrapped && lines.length > 0;
		if (!continues) lines.push([]);
		const line = lines[lines.length - 1]!;
		row.cells.forEach((cell, cellIndex) => {
			if (index === cursor.row && cellIndex === cursor.cell) {
				cursorLine = lines.length - 1;
				cursorCell = line.length;
			}
			if (typeof cell === "string" || cell.kind !== "spacer_head") line.push(cell);
		});
	});
	const reflowed: CachedRow[] = [];
	let moved: CellPosition = { row: 0, cell: 0 };
	lines.forEach((line, lineIndex) => {
		let end = line.length;
		while (end > 0 && isEmptyCell(line[end - 1]!)) end--;
		if (lineIndex === cursorLine) end = Math.max(end, Math.min(cursorCell + 1, line.length));
		let cells: VtLineCell[] = [];
		let width = 0;
		let wrapped = false;
		for (let index = 0; index < end; index++) {
			const original = line[index]!;
			const cell = cellWidth(original) > cols ? EMPTY_CELL : original;
			if (width + cellWidth(cell) > cols) {
				if (width < cols) cells.push(SPACER_HEAD);
				reflowed.push(cachedRow(cells, wrapped));
				cells = [];
				width = 0;
				wrapped = true;
			}
			if (lineIndex === cursorLine && index === cursorCell) moved = { row: reflowed.length, cell: cells.length };
			cells.push(cell);
			width += cellWidth(cell);
		}
		if (lineIndex === cursorLine && end <= cursorCell) moved = { row: reflowed.length, cell: cells.length };
		reflowed.push(cachedRow(cells, wrapped));
	});
	return { rows: reflowed, cursor: moved };
}

function subscribe<T>(listeners: Set<T>, listener: T): () => void {
	listeners.add(listener);
	return () => listeners.delete(listener);
}

export class TerminalScreen {
	private size: { cols: number; rows: number };
	private history: number;
	private readonly vt: VtTerminal;
	private readonly codes: VtStopCodes;
	private readonly reply: (bytes: Uint8Array) => void;
	private readonly appearance: () => TerminalAppearance;
	private colors: TerminalAppearance | undefined;
	private readonly scanner = new ControlScanner();
	private osc99 = new Osc99Assembler();
	private osc: OscCapture | undefined;
	private endedOsc: EndedOsc | undefined;
	private colorReset = false;
	private resetPending = false;
	private stepOutput: StepOutput[] = [];
	private outbox: Outgoing[] = [];
	private failures: unknown[] = [];
	private alternate = false;
	private altEpoch = 0;
	private primary: PrimaryCache | undefined;
	private lastNormal: ObservedScreen | undefined;
	private lastAlt: ObservedScreen | undefined;
	private lastScreen: TerminalScreenKind | undefined;
	private observedTop: RowMarker | undefined;
	private disposed = false;
	private revision = 0;
	private presentedRevision = 0;
	private readonly markers = new Set<RowMarker>();
	private readonly changeListeners = new Set<() => void>();
	private readonly sampleListeners = new Set<() => void>();
	private readonly resetListeners = new Set<() => void>();
	private readonly switchListeners = new Set<(kind: TerminalScreenKind) => void>();
	private readonly protocolListeners = new Set<(event: TerminalProtocolEvent) => void>();
	private readonly lineSource: LineSource;

	constructor(
		cols: number,
		rows: number,
		reply: (bytes: Uint8Array) => void,
		appearance: () => TerminalAppearance = () => "dark",
	) {
		this.size = { cols, rows };
		this.history = historyRows(cols, rows);
		this.reply = reply;
		this.appearance = appearance;
		this.codes = vtStopCodes();
		this.vt = new VtTerminal(cols, rows, {
			writePty: (bytes) => { this.stepOutput.push({ kind: "reply", bytes }); },
			titleChanged: (title) => this.queue({ kind: "title_changed", title }),
			pwdChanged: (pwd) => this.queue({ kind: "pwd_changed", pwd }),
			reset: () => { this.resetPending = true; },
			desktopNotification: (title, body) => { this.stepOutput.push({ kind: "desktop", title, body }); },
			progressReport: (state, progress) => this.queue({ kind: "progress", state, progress }),
			programStatus: (report) => this.queue({ kind: "program_status", ...report }),
			semanticPrompt: (action, exitCode) => this.queue({ kind: "semantic_prompt", action, exitCode }),
			renderHold: (held) => this.queue({ kind: "render_hold", held }),
			colorScheme: () => this.colors ?? "dark",
		});
		try {
			this.scoped(() => {
				this.vt.setScrollbackLines(engineScrollback(this.history));
				this.syncAppearance();
			});
		} catch (error) {
			this.vt.free();
			throw error;
		}
		const self = this;
		this.lineSource = {
			get rows() {
				return self.rows;
			},
			released: () => this.disposed,
			alternate: () => this.alternate,
			altEpoch: () => this.altEpoch,
			history: () => this.window().history,
			cursorY: () => this.vt.cursorY,
			wrapped: (line) => this.vt.wrapped(line + this.window().offset),
			readRows: (kind, start, end) => this.readRows(kind, start, end),
			mark: (line) => this.mark(line),
			onChange: (listener) => this.onChange(listener),
			onReset: (listener) => subscribe(this.resetListeners, listener),
			onScreenSwitch: (listener) => subscribe(this.switchListeners, listener),
			onSample: (listener) => subscribe(this.sampleListeners, listener),
		};
	}

	write(chunk: Uint8Array): void {
		if (this.disposed || chunk.length === 0) return;
		this.scoped(() => {
			this.syncAppearance();
			const cuts = this.scanner.scan(chunk, this.sampleListeners.size > 0);
			try {
				this.feed(chunk, cuts);
			} catch (error) {
				this.failures.push(error);
			}
			this.dispatch();
		});
	}

	private feed(chunk: Uint8Array, cuts: readonly Cut[]): void {
		this.vt.feed(chunk, (step) => {
			let position = 0;
			const advance = (limit: number): void => {
				while (position < limit) {
					const stop = step(this.codes.oscStart | this.codes.oscEnd | (this.colorReset ? this.codes.ground : 0), limit);
					this.trackOsc(chunk, stop);
					position = stop.start + stop.consumed;
					this.afterStep(stop);
					if (this.colorReset && (stop.reached & this.codes.oscEnd) !== 0 && stop.end === this.codes.stEsc && chunk[position] !== BACKSLASH) {
						this.colorReset = false;
						this.inject(COLOR_RESET_AFTER_ESC);
					}
				}
			};
			for (const cut of cuts) {
				advance(cut.at);
				this.applyCut(cut);
			}
			advance(chunk.length);
		});
	}

	private dispatch(): void {
		const outbox = this.outbox;
		this.outbox = [];
		for (const out of outbox) {
			switch (out.kind) {
				case "reply":
					this.guard(() => this.reply(out.bytes));
					break;
				case "event":
					for (const listener of this.protocolListeners) this.guard(() => listener(out.event));
					break;
			}
		}
		this.notifyChange();
	}

	private queue(event: TerminalProtocolEvent): void {
		this.stepOutput.push({ kind: "event", event });
	}

	private guard(run: () => void): void {
		try {
			run();
		} catch (error) {
			this.failures.push(error);
		}
	}

	private scoped(run: () => void): void {
		const outer = this.failures;
		this.failures = [];
		try {
			run();
		} catch (error) {
			this.failures.push(error);
		}
		const failures = this.failures;
		this.failures = outer;
		if (failures.length === 1) throw failures[0];
		if (failures.length > 1) throw new AggregateError(failures, "terminal screen listeners failed");
	}

	private trackOsc(chunk: Uint8Array, stop: VtStop): void {
		const bytes = chunk.subarray(stop.start, stop.start + stop.consumed);
		if (stop.reached & this.codes.oscEnd) {
			const osc = this.osc;
			this.osc = undefined;
			osc?.append(bytes.subarray(0, bytes.length - 1));
			if (osc && stop.end !== this.codes.cancelled && stop.end !== this.codes.aborted) this.endedOsc = osc.finish();
		} else {
			this.osc?.append(bytes);
		}
		if (stop.reached & this.codes.oscStart) this.osc = new OscCapture();
	}

	private afterStep(stop: VtStop): void {
		if (this.colorReset && (stop.reached & this.codes.ground) !== 0) {
			this.colorReset = false;
			this.inject(COLOR_RESET);
		}
		const osc = this.endedOsc;
		this.endedOsc = undefined;
		this.takeStepOutput(osc?.number === 777 ? "osc777" : "osc9");
		if (osc) this.handleOsc(osc);
		if (this.resetPending) {
			this.resetPending = false;
			this.primary = undefined;
			this.osc99 = new Osc99Assembler();
			for (const listener of this.resetListeners) this.guard(listener);
		}
		this.checkAlternate();
	}

	private takeStepOutput(protocol: "osc9" | "osc777"): void {
		for (const entry of this.stepOutput) {
			this.outbox.push(entry.kind === "desktop"
				? { kind: "event", event: { kind: "desktop_notification", protocol, title: entry.title, body: entry.body, urgency: undefined } }
				: entry);
		}
		this.stepOutput = [];
	}

	private handleOsc(osc: EndedOsc): void {
		if (osc.number === 99) {
			const result = this.osc99.accept(osc.body ?? "");
			switch (result.kind) {
				case "none": return;
				case "query": this.outbox.push({ kind: "reply", bytes: encoder.encode(result.reply) }); return;
				case "notification":
					this.outbox.push({ kind: "event", event: { kind: "desktop_notification", protocol: "osc99", title: result.title, body: result.body, urgency: result.urgency } });
					return;
			}
		}
		if ((osc.number === 10 || osc.number === 11) && osc.body !== undefined && osc.body.split(";").some((part) => part !== "?")) {
			this.colorReset = true;
		}
	}

	private inject(bytes: Uint8Array): void {
		try {
			this.vt.feed(bytes, (step) => {
				let position = 0;
				while (position < bytes.length) {
					const stop = step(this.codes.oscEnd, bytes.length);
					position = stop.start + stop.consumed;
				}
			});
		} catch (error) {
			this.failures.push(error);
		}
	}

	private applyCut(cut: Cut): void {
		switch (cut.kind) {
			case "sample":
				for (const listener of this.sampleListeners) this.guard(listener);
				return;
			case "alternate_enter":
				if (!this.alternate) this.primary = this.cachePrimary();
				return;
			case "mode_switched":
				return;
		}
	}

	private cachePrimary(): PrimaryCache {
		const { offset, history } = this.window();
		const rows: CachedRow[] = [];
		for (let line = 0; line < history + this.rows; line++) {
			const row = this.vt.line(line + offset, this.cols);
			rows.push(row ? cachedRow(row.cells, row.wrapped) : { ...EMPTY_ROW, cells: [] });
		}
		const cursorRow = this.vt.scrollbackRows + this.vt.cursorY - offset;
		const cursor = { row: cursorRow, cell: cellAtColumn(rows[cursorRow]?.cells ?? [], this.vt.cursorX) };
		return { rows, history, cursor };
	}

	private checkAlternate(): void {
		const alternate = this.vt.alternate;
		if (alternate === this.alternate) return;
		this.alternate = alternate;
		if (alternate) this.altEpoch++;
		else this.primary = undefined;
		for (const listener of this.switchListeners) this.guard(() => listener(alternate ? "alternate" : "normal"));
	}

	private syncAppearance(): void {
		let appearance: TerminalAppearance;
		try {
			appearance = this.appearance();
		} catch (error) {
			this.failures.push(error);
			return;
		}
		if (appearance === this.colors) return;
		const changed = this.colors !== undefined;
		this.colors = appearance;
		const colors = DEFAULT_COLORS[appearance];
		this.vt.setDefaultColors(colors.fg, colors.bg);
		if (changed && this.vt.mode(2031)) this.outbox.push({ kind: "reply", bytes: this.vt.colorSchemeReport(appearance) });
	}

	get cols(): number {
		return this.size.cols;
	}

	get rows(): number {
		return this.size.rows;
	}

	resize(cols: number, rows: number): void {
		if (this.disposed || (cols === this.cols && rows === this.rows)) return;
		const reflows = cols !== this.cols;
		this.vt.resize(cols, rows);
		this.scoped(() => {
			this.failures.push(...this.vt.takeFailures());
			this.size = { cols, rows };
			this.history = historyRows(cols, rows);
			this.vt.setScrollbackLines(engineScrollback(this.history));
			if (this.primary) {
				const after = reflows ? reflow(this.primary.rows, this.primary.cursor, cols) : this.primary;
				const history = Math.max(0, after.rows.length - rows);
				const dropped = Math.max(0, history - this.history);
				this.primary = {
					rows: after.rows.slice(dropped),
					history: history - dropped,
					cursor: { row: after.cursor.row - dropped, cell: after.cursor.cell },
				};
			}
			this.takeStepOutput("osc9");
			this.dispatch();
		});
	}

	/** Whether the program asked for application cursor keys (DECCKM); arrow keys a person types must follow it. */
	applicationCursorKeys(): boolean {
		return !this.disposed && this.vt.mode(1);
	}

	onChange(listener: () => void): () => void {
		return subscribe(this.changeListeners, listener);
	}

	onProtocolEvent(listener: (event: TerminalProtocolEvent) => void): () => void {
		return subscribe(this.protocolListeners, listener);
	}

	private notifyChange(): void {
		this.revision++;
		for (const listener of this.changeListeners) this.guard(listener);
	}

	parsedRevision(): number {
		return this.revision;
	}

	private window(): { readonly offset: number; readonly history: number } {
		const scrollback = this.vt.scrollbackRows;
		const history = Math.min(scrollback, this.history);
		return { offset: scrollback - history, history };
	}

	private mark(line: number): RowMarker | undefined {
		const tracked = this.vt.track(line + this.window().offset);
		return tracked ? new RowMarker(tracked, () => this.window().offset, this.markers) : undefined;
	}

	private readRows(kind: TerminalScreenKind, start: number, end: number): Row[] {
		const rows: Row[] = [];
		if ((kind === "alternate") !== this.alternate) {
			const cached = kind === "normal" ? this.primary?.rows ?? [] : [];
			for (let line = start; line < end; line++) rows.push(cached[line] ?? EMPTY_ROW);
			return rows;
		}
		const { offset } = this.window();
		for (let line = start; line < end; line++) {
			const row = this.vt.row(line + offset, this.cols);
			rows.push(row ? { text: rowText(row.cells), wrapped: row.wrapped } : EMPTY_ROW);
		}
		return rows;
	}

	private view(): TerminalView {
		return {
			screen: this.alternate ? "alternate" : "normal",
			cols: this.cols,
			rows: this.rows,
			cursor: { row: this.vt.cursorY + 1, col: Math.min(this.vt.cursorX, this.cols - 1) + 1 },
		};
	}

	private visibleRows(): Row[] {
		const history = this.window().history;
		return this.readRows(this.alternate ? "alternate" : "normal", history, history + this.rows);
	}

	snapshot(): TerminalSnapshot {
		return { view: this.view(), text: toLines(this.visibleRows()).lines.join("\n") };
	}

	inputProbe(): (InputScreen & { readonly revision: number; readonly presented: boolean }) | undefined {
		if (this.disposed) return undefined;
		return {
			kind: this.alternate ? "alternate" : "normal",
			rows: this.visibleRows(),
			cursorRow: this.vt.cursorY,
			cursorCol: this.vt.pendingWrap ? this.cols : this.vt.cursorX,
			revision: this.revision,
			presented: this.presentedRevision === this.revision,
		};
	}

	unseen(revision: number): boolean {
		return !this.disposed && revision === this.revision && this.presentedRevision !== revision;
	}

	project(): TerminalProjection {
		if (this.disposed) throw new Error("terminal screen read after release");
		const { offset, history } = this.window();
		const words = new Uint32Array(this.rows * this.cols * 3);
		const chars: string[] = new Array(this.rows * this.cols).fill("");
		const screen: Row[] = [];
		for (let y = 0; y < this.rows; y++) {
			const row = this.vt.row(history + y + offset, this.cols);
			if (!row) {
				screen.push(EMPTY_ROW);
				continue;
			}
			screen.push({ text: rowText(row.cells), wrapped: row.wrapped });
			row.cells.forEach((cell, x) => {
				const index = y * this.cols + x;
				chars[index] = cell.chars;
				words[index * 3] = packColor(cell.style.foreground);
				words[index * 3 + 1] = packColor(cell.style.background);
				words[index * 3 + 2] = PRESENT | (cell.width << WIDTH_SHIFT) | packStyle(cell.style);
			});
		}
		const retained = this.alternate
			? this.primary ?? { rows: [], history: 0 }
			: { rows: [...this.readRows("normal", 0, history), ...screen], history };
		const view = this.view();
		return Object.freeze({
			view: Object.freeze({ ...view, cursor: Object.freeze(view.cursor) }),
			retainedLines: physicalLines(retained.rows),
			screenLines: physicalLines(screen),
			grid: new TerminalGrid(this.rows, this.cols, words, chars),
			appearance: this.appearance(),
			historyMayBeTruncated: retained.history >= this.history,
		});
	}

	styledScreen(): StyledScreen {
		const { offset, history } = this.window();
		const lines: string[] = [];
		for (let y = 0; y < history + this.rows; y++) {
			const row = this.vt.row(y + offset, this.cols);
			if (!row) {
				lines.push("");
				continue;
			}
			let end = 0;
			row.cells.forEach((cell, x) => {
				if (!isBlankCell(cell)) end = x + 1;
			});
			let out = "";
			let current = "";
			for (let x = 0; x < end; x++) {
				const cell = row.cells[x]!;
				if (cell.width === 0) continue;
				const sgr = styleSgr(cell.style);
				if (sgr !== current) {
					out += sgr === "" ? "\x1b[0m" : `\x1b[0;${sgr}m`;
					current = sgr;
				}
				out += cell.chars || " ";
			}
			lines.push(current === "" ? out : `${out}\x1b[0m`);
		}
		while (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
		return { view: this.view(), text: lines.join("\n") };
	}

	subscribeLines(
		isRunning: () => boolean,
		onLines: (lines: readonly string[]) => void,
		accept: (handle: TerminalLineSubscription) => boolean,
		signal?: AbortSignal,
	): MonitorStart {
		if (signal?.aborted || this.disposed) return "cancelled";
		if (!isRunning()) return "not_running";
		const handle = new LineSubscription(this.lineSource, onLines);
		try {
			if (!accept(handle)) {
				handle.cancel();
				return "cancelled";
			}
		} catch (error) {
			handle.cancel();
			throw error;
		}
		return "accepted";
	}

	observe(): TerminalObservation {
		if (this.disposed) throw new Error("terminal screen observed after release");
		this.presentedRevision = this.revision;
		const view = this.view();

		if (this.alternate) {
			const rows = this.readRows("alternate", 0, this.rows);
			const current: ObservedScreen = {
				screen: "alternate",
				rows,
				cursorRow: view.cursor.row,
				cursorCol: view.cursor.col,
				altEpoch: this.altEpoch,
			};
			const previous = this.lastScreen === "alternate" ? this.lastAlt : undefined;
			this.lastAlt = current;
			this.lastScreen = "alternate";
			if (
				previous &&
				previous.altEpoch === current.altEpoch &&
				previous.cursorRow === current.cursorRow &&
				previous.cursorCol === current.cursorCol &&
				sameRows(previous.rows, rows)
			) {
				return { kind: "unchanged", view };
			}
			return {
				kind: "rendered",
				view,
				text: toLines(rows).lines.join("\n"),
				historyLines: 0,
				historyMayBeTruncated: false,
			};
		}

		const baseY = this.window().history;
		const topLine = this.observedTop?.line();
		const start = topLine !== undefined ? Math.min(topLine, baseY) : 0;
		const history = this.readRows("normal", start, baseY);
		const screen = this.readRows("normal", baseY, baseY + this.rows);
		const previous = this.lastNormal;
		const returningFromAlt = this.lastScreen === "alternate";
		this.lastNormal = { screen: "normal", rows: screen, cursorRow: view.cursor.row, cursorCol: view.cursor.col, altEpoch: 0 };
		this.lastScreen = "normal";

		const priorRows = previous?.rows ?? [];
		let skip = 0;
		while (
			skip < history.length &&
			skip < priorRows.length &&
			history[skip]!.text === priorRows[skip]!.text &&
			history[skip]!.wrapped === priorRows[skip]!.wrapped
		) {
			skip++;
		}
		while (skip > 0 && (skip < history.length ? history[skip]! : screen[0])?.wrapped) skip--;
		const newHistory = history.slice(skip);
		const historyMayBeTruncated = topLine === undefined && baseY >= this.history;

		this.observedTop?.dispose();
		this.observedTop = this.mark(baseY);

		if (
			previous &&
			!returningFromAlt &&
			newHistory.length === 0 &&
			previous.cursorRow === view.cursor.row &&
			previous.cursorCol === view.cursor.col &&
			sameRows(previous.rows, screen)
		) {
			return { kind: "unchanged", view };
		}
		const { lines, startedBefore } = toLines([...newHistory, ...screen], newHistory.length);
		return {
			kind: "rendered",
			view,
			text: lines.join("\n"),
			historyLines: startedBefore,
			historyMayBeTruncated,
		};
	}

	release(): void {
		if (this.disposed) return;
		this.disposed = true;
		this.changeListeners.clear();
		this.protocolListeners.clear();
		this.sampleListeners.clear();
		this.resetListeners.clear();
		this.switchListeners.clear();
		for (const marker of [...this.markers]) marker.dispose();
		this.vt.free();
	}
}
