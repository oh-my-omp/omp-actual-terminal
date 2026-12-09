import { randomBytes } from "node:crypto";
import {
	closeSync,
	constants,
	createReadStream,
	createWriteStream,
	ftruncate,
	futimesSync,
	openSync,
	read as readFd,
	type Stats,
	write as writeFd,
	writev,
} from "node:fs";
import { type FileHandle, link, lstat, open, readdir, unlink, utimes } from "node:fs/promises";
import { tmpdir, uptime } from "node:os";
import { join } from "node:path";
import { pipeline } from "node:stream/promises";
import { createGzip } from "node:zlib";

export const MAX_SESSION_LOG_BYTES = 8 * 1024 * 1024;
export const SESSION_LOG_TAIL_BYTES = 4 * 1024 * 1024;
export const LOG_ARCHIVE_AGE_MS = 24 * 60 * 60 * 1000;
export const LOG_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;
export const MAX_LOG_DIR_BYTES = 256 * 1024 * 1024;
const SCAN_INTERVAL_MS = 24 * 60 * 60 * 1000;
const LOG_PREFIX = "omp-actual-terminal-";

interface LogArchiveRegistry {
	readonly openLogs: Set<string>;
	timer: NodeJS.Timeout | undefined;
	scan: Promise<readonly ArchiveResult[]> | undefined;
}

const registrySymbol = Symbol.for("omp-actual-terminal.log-archive");
const processGlobal = globalThis as typeof globalThis & { [registrySymbol]?: LogArchiveRegistry };
processGlobal[registrySymbol] ??= { openLogs: new Set(), timer: undefined, scan: undefined };
const registry: LogArchiveRegistry = processGlobal[registrySymbol];
export const openSessionLogs: ReadonlySet<string> = registry.openLogs;

export interface LogName {
	readonly pid: number;
	readonly kind: "log" | "archive";
}

export type SkipReason = "not_regular" | "foreign_owner" | "recent" | "writer_alive" | "changed" | "archive_exists" | "error";

export type ArchiveResult =
	| { readonly name: string; readonly kind: "archived" }
	| { readonly name: string; readonly kind: "deleted"; readonly reason: "expired" | "quota" }
	| { readonly name: string; readonly kind: "skipped"; readonly reason: SkipReason; readonly detail?: string };

export interface ArchivePolicy {
	readonly now: number;
	readonly bootTime: number;
	readonly selfPid: number;
	readonly openLogs: ReadonlySet<string>;
	readonly pidExists: (pid: number) => boolean;
}

export function sessionLogName(jobId: string): string {
	return `${LOG_PREFIX}${process.pid}-${jobId}-${randomBytes(4).toString("hex")}.log`;
}

export function parseLogName(name: string): LogName | undefined {
	const owned = /^omp-actual-terminal-(\d+)-.+-[0-9a-f]{8}\.log(\.gz)?$/.exec(name);
	return owned ? { pid: Number(owned[1]), kind: owned[2] ? "archive" : "log" } : undefined;
}

const WRITEV_MAX_BUFFERS = 1024;

function unwrittenTail(batch: readonly Uint8Array[], written: number): Uint8Array[] {
	const tail: Uint8Array[] = [];
	let offset = written;
	for (const chunk of batch) {
		if (offset >= chunk.length) {
			offset -= chunk.length;
			continue;
		}
		tail.push(offset === 0 ? chunk : chunk.subarray(offset));
		offset = 0;
	}
	return tail;
}

export type ScreenPoint = { readonly kind: "leave"; readonly offset: number } | { readonly kind: "exit" };

export interface SessionLogOptions {
	readonly raw: boolean;
	readonly visibleScreen: (point: ScreenPoint) => string | undefined;
}

const NEWLINE = 0x0a;

function lineAlignedTail(window: Buffer, hasPreviousByte: boolean): Buffer {
	if (!hasPreviousByte) return window;
	if (window[0] === NEWLINE) return window.subarray(1);
	const cut = window.indexOf(NEWLINE, 1);
	if (cut >= 0 && cut + 1 < window.length) return window.subarray(cut + 1);
	let start = 1;
	while (start < window.length && (window[start]! & 0xc0) === 0x80) start++;
	return window.subarray(start);
}

function truncationNotice(omittedBytes: number): Buffer {
	return Buffer.from(`[log truncated: earlier ${omittedBytes} bytes omitted]\n`);
}

function batchTail(batch: readonly Uint8Array[], bytes: number): Buffer {
	const tail = Buffer.allocUnsafe(bytes);
	let end = bytes;
	for (let index = batch.length - 1; index >= 0 && end > 0; index--) {
		const chunk = batch[index]!;
		const take = Math.min(chunk.length, end);
		tail.set(chunk.subarray(chunk.length - take), end - take);
		end -= take;
	}
	return tail;
}

async function readAt(fd: number, length: number, position: number): Promise<Buffer> {
	const buffer = Buffer.allocUnsafe(length);
	let filled = 0;
	while (filled < length) {
		const step = Promise.withResolvers<number>();
		readFd(fd, buffer, filled, length - filled, position + filled, (error, bytesRead) =>
			error ? step.reject(error) : step.resolve(bytesRead),
		);
		const bytesRead = await step.promise;
		if (bytesRead === 0) throw new Error(`read ${filled} of ${length} log bytes`);
		filled += bytesRead;
	}
	return buffer;
}

async function writeAt(fd: number, data: Buffer, position: number): Promise<void> {
	let written = 0;
	while (written < data.length) {
		const step = Promise.withResolvers<number>();
		writeFd(fd, data, written, data.length - written, position + written, (error, bytesWritten) =>
			error ? step.reject(error) : step.resolve(bytesWritten),
		);
		const bytesWritten = await step.promise;
		if (bytesWritten === 0) throw new Error(`write wrote 0 of ${data.length - written} log bytes`);
		written += bytesWritten;
	}
}

function truncateTo(fd: number, length: number): Promise<void> {
	const done = Promise.withResolvers<void>();
	ftruncate(fd, length, (error) => (error ? done.reject(error) : done.resolve()));
	return done.promise;
}

const IDLE_FLUSH_MS = 100;
const LINE_FLUSH_BYTES = 64 * 1024;
const NOTICE_ALTERNATE_ENTERED = "[alternate screen entered]\n";
const NOTICE_ALTERNATE_LEFT = "[alternate screen left]\n";
const NOTICE_ALTERNATE_LEFT_AT_EXIT = "[alternate screen left at exit]\n";

const BEL = 0x07;
const CAN = 0x18;
const SUB = 0x1a;
const ESC = 0x1b;
const BACKSLASH = 0x5c;
const CARRIAGE_RETURN = 0x0d;
const ALTERNATE_SCREEN_MODES: readonly number[] = [1049, 1047, 47];
const PARAM_CLAMP = 100000;
const TAB_BYTE = Uint8Array.of(0x09);

const PLAIN_BYTES: Uint8Array = (() => {
	const table = new Uint8Array(256);
	for (let byte = 0; byte < 256; byte++) table[byte] = (byte >= 0x20 && byte !== 0x7f) || byte === 0x09 ? 1 : 0;
	return table;
})();

type ScanMode = "text" | "esc" | "escIntermediate" | "csi" | "csiIntermediate" | "oscBody" | "stringBody" | "stringEsc";
type SequenceMode = Exclude<ScanMode, "text">;
type CsiMarker = "unset" | "private" | "plain";
type ScreenMode = "main" | "alternate";

function assertNever(value: never): never {
	throw new Error(`unhandled scanner state ${String(value)}`);
}

function completeUtf8Length(buffer: Uint8Array, length: number): number {
	for (let back = 1; back <= 3 && back <= length; back++) {
		const byte = buffer[length - back]!;
		if ((byte & 0xc0) === 0x80) continue;
		const needed = byte >= 0xf0 ? 4 : byte >= 0xe0 ? 3 : byte >= 0xc0 ? 2 : 1;
		return needed > back ? length - back : length;
	}
	return length;
}

function trimmedScreen(text: string): string {
	const lines = text.split("\n").map((line) => line.trimEnd());
	while (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
	return lines.length === 0 ? "" : `${lines.join("\n")}\n`;
}

class ByteSink {
	private buffer: Buffer = Buffer.alloc(0);
	private length = 0;

	reset(capacity: number): void {
		this.buffer = Buffer.allocUnsafe(capacity);
		this.length = 0;
	}

	bytes(source: Uint8Array, start: number, end: number): void {
		const count = end - start;
		if (count <= 0) return;
		this.reserve(count);
		this.buffer.set(source.subarray(start, end), this.length);
		this.length += count;
	}

	byte(value: number): void {
		this.reserve(1);
		this.buffer[this.length++] = value;
	}

	text(value: string): void {
		const encoded = Buffer.from(value);
		this.bytes(encoded, 0, encoded.length);
	}

	take(): Buffer {
		const taken =
			this.length * 2 >= this.buffer.length ? this.buffer.subarray(0, this.length) : Buffer.from(this.buffer.subarray(0, this.length));
		this.buffer = Buffer.alloc(0);
		this.length = 0;
		return taken;
	}

	private reserve(extra: number): void {
		const needed = this.length + extra;
		if (needed <= this.buffer.length) return;
		const grown = Buffer.allocUnsafe(Math.max(needed, this.buffer.length * 2));
		grown.set(this.buffer.subarray(0, this.length));
		this.buffer = grown;
	}
}

class LogSanitizer {
	epoch = 0;
	private readonly sink = new ByteSink();
	private mode: ScanMode = "text";
	private screen: ScreenMode = "main";
	private csiMarker: CsiMarker = "unset";
	private csiParam = 0;
	private csiAlternate = false;
	private carriageReturnPending = false;
	private line: Buffer = Buffer.allocUnsafe(256);
	private lineLength = 0;
	private lineWritten = false;
	private lineOverwritten = false;
	private offset = 0;

	constructor(private readonly visibleScreen: (point: ScreenPoint) => string | undefined) {}

	get idlePending(): boolean {
		return this.screen === "main" && !this.lineOverwritten && this.lineLength > 0;
	}

	feed(chunk: Uint8Array): Buffer {
		this.sink.reset(chunk.length);
		const length = chunk.length;
		let index = 0;
		while (index < length) {
			const mode = this.mode;
			if (mode === "text") {
				const start = index;
				while (index < length && PLAIN_BYTES[chunk[index]!] === 1) index++;
				if (index > start) this.text(chunk, start, index);
				else this.control(chunk[index++]!);
			} else {
				this.offset = index;
				if (this.sequenceByte(mode, chunk[index]!)) index++;
			}
		}
		return this.sink.take();
	}

	idleFlush(): Buffer {
		this.sink.reset(this.lineLength);
		if (this.idlePending && !this.carriageReturnPending) this.flushPartial();
		return this.sink.take();
	}

	finish(): Buffer {
		this.sink.reset(this.lineLength + 64);
		switch (this.screen) {
			case "alternate":
				this.screen = "main";
				this.emitSnapshot({ kind: "exit" });
				this.sink.text(NOTICE_ALTERNATE_LEFT_AT_EXIT);
				break;
			case "main":
				this.closeLine();
				break;
			default:
				assertNever(this.screen);
		}
		this.epoch++;
		return this.sink.take();
	}

	private control(byte: number): void {
		if (byte === ESC) this.mode = "esc";
		else this.executeControl(byte);
	}

	private executeControl(byte: number): void {
		switch (byte) {
			case 0x09:
				this.text(TAB_BYTE, 0, 1);
				return;
			case 0x0a:
				this.newline();
				return;
			case CARRIAGE_RETURN:
				if (this.screen === "main") this.carriageReturnPending = true;
				return;
			default:
		}
	}

	private newline(): void {
		if (this.screen === "alternate") return;
		this.sink.bytes(this.line, 0, this.lineLength);
		this.sink.byte(0x0a);
		this.lineLength = 0;
		this.lineWritten = false;
		this.lineOverwritten = false;
		this.carriageReturnPending = false;
		this.epoch++;
	}

	private closeLine(): void {
		if (this.lineWritten || this.lineLength > 0) {
			this.sink.bytes(this.line, 0, this.lineLength);
			this.sink.byte(0x0a);
		}
		this.lineLength = 0;
		this.lineWritten = false;
		this.lineOverwritten = false;
		this.carriageReturnPending = false;
	}

	private overwriteLine(): void {
		if (this.lineWritten) this.sink.byte(0x0a);
		this.lineLength = 0;
		this.lineWritten = false;
		this.lineOverwritten = true;
		this.carriageReturnPending = false;
		this.epoch++;
	}

	private text(chunk: Uint8Array, start: number, end: number): void {
		if (this.screen === "alternate") return;
		if (this.carriageReturnPending) this.overwriteLine();
		let at = start;
		while (at < end) {
			if (this.lineLength >= LINE_FLUSH_BYTES) this.flushPartial();
			const take = Math.min(end - at, LINE_FLUSH_BYTES - this.lineLength);
			this.reserveLine(take);
			this.line.set(chunk.subarray(at, at + take), this.lineLength);
			this.lineLength += take;
			at += take;
		}
	}

	private reserveLine(extra: number): void {
		const needed = this.lineLength + extra;
		if (needed <= this.line.length) return;
		const grown = Buffer.allocUnsafe(Math.max(needed, this.line.length * 2));
		grown.set(this.line.subarray(0, this.lineLength));
		this.line = grown;
	}

	private flushPartial(): void {
		const end = completeUtf8Length(this.line, this.lineLength);
		if (end === 0) return;
		this.sink.bytes(this.line, 0, end);
		this.line.copyWithin(0, end, this.lineLength);
		this.lineLength -= end;
		this.lineWritten = true;
	}

	private enterAlternate(): void {
		if (this.screen === "alternate") return;
		this.closeLine();
		this.sink.text(NOTICE_ALTERNATE_ENTERED);
		this.screen = "alternate";
		this.epoch++;
	}

	private leaveAlternate(): void {
		if (this.screen === "main") return;
		this.screen = "main";
		this.emitSnapshot({ kind: "leave", offset: this.offset });
		this.sink.text(NOTICE_ALTERNATE_LEFT);
		this.epoch++;
	}

	private emitSnapshot(point: ScreenPoint): void {
		const snapshot = this.visibleScreen(point);
		if (snapshot === undefined) return;
		const trimmed = trimmedScreen(snapshot);
		if (trimmed !== "") this.sink.text(trimmed);
	}

	private sequenceByte(mode: SequenceMode, byte: number): boolean {
		if (byte === CAN || byte === SUB) {
			this.mode = "text";
			return true;
		}
		switch (mode) {
			case "esc":
				return this.escByte(byte);
			case "escIntermediate":
				return this.escIntermediateByte(byte);
			case "csi":
				return this.csiByte(byte);
			case "csiIntermediate":
				return this.csiIntermediateByte(byte);
			case "oscBody":
				if (byte === BEL) this.mode = "text";
				else if (byte === ESC) this.mode = "stringEsc";
				return true;
			case "stringBody":
				if (byte === ESC) this.mode = "stringEsc";
				return true;
			case "stringEsc":
				if (byte === BACKSLASH) {
					this.mode = "text";
					return true;
				}
				this.mode = "esc";
				return false;
			default:
				return assertNever(mode);
		}
	}

	private escByte(byte: number): boolean {
		if (byte === ESC) return true;
		if (byte < 0x20) {
			this.executeControl(byte);
			return true;
		}
		if (byte === 0x63) {
			this.leaveAlternate();
			this.mode = "text";
			return true;
		}
		if (byte === 0x5b) {
			this.csiMarker = "unset";
			this.csiParam = 0;
			this.csiAlternate = false;
			this.mode = "csi";
			return true;
		}
		if (byte === 0x5d) {
			this.mode = "oscBody";
			return true;
		}
		if (byte === 0x50 || byte === 0x58 || byte === 0x5e || byte === 0x5f) {
			this.mode = "stringBody";
			return true;
		}
		if (byte >= 0x20 && byte <= 0x2f) {
			this.mode = "escIntermediate";
			return true;
		}
		if (byte >= 0x30 && byte <= 0x7e) {
			this.mode = "text";
			return true;
		}
		if (byte >= 0x80) {
			this.mode = "text";
			return false;
		}
		return true;
	}

	private escIntermediateByte(byte: number): boolean {
		if (byte === ESC) {
			this.mode = "esc";
			return true;
		}
		if (byte < 0x20) {
			this.executeControl(byte);
			return true;
		}
		if (byte >= 0x30 && byte <= 0x7e) {
			this.mode = "text";
			return true;
		}
		if (byte >= 0x80) {
			this.mode = "text";
			return false;
		}
		return true;
	}

	private csiByte(byte: number): boolean {
		if (byte === ESC) {
			this.mode = "esc";
			return true;
		}
		if (byte < 0x20) {
			this.executeControl(byte);
			return true;
		}
		if (byte >= 0x30 && byte <= 0x3f) {
			this.csiParamByte(byte);
			return true;
		}
		if (byte >= 0x20 && byte <= 0x2f) {
			this.mode = "csiIntermediate";
			return true;
		}
		if (byte >= 0x40 && byte <= 0x7e) {
			this.mode = "text";
			this.csiFinal(byte);
			return true;
		}
		if (byte >= 0x80) {
			this.mode = "text";
			return false;
		}
		return true;
	}

	private csiIntermediateByte(byte: number): boolean {
		if (byte === ESC) {
			this.mode = "esc";
			return true;
		}
		if (byte < 0x20) {
			this.executeControl(byte);
			return true;
		}
		if (byte >= 0x40 && byte <= 0x7e) {
			this.mode = "text";
			return true;
		}
		if (byte >= 0x80) {
			this.mode = "text";
			return false;
		}
		return true;
	}

	private csiParamByte(byte: number): void {
		if (this.csiMarker === "unset") {
			this.csiMarker = byte === 0x3f ? "private" : "plain";
			if (byte === 0x3f) return;
		}
		if (this.csiMarker !== "private") return;
		if (byte >= 0x30 && byte <= 0x39) this.csiParam = Math.min(this.csiParam * 10 + (byte - 0x30), PARAM_CLAMP);
		else if (byte === 0x3b) this.endCsiParam();
		else this.csiMarker = "plain";
	}

	private endCsiParam(): void {
		if (ALTERNATE_SCREEN_MODES.includes(this.csiParam)) this.csiAlternate = true;
		this.csiParam = 0;
	}

	private csiFinal(byte: number): void {
		if (this.csiMarker !== "private") return;
		this.endCsiParam();
		if (!this.csiAlternate) return;
		if (byte === 0x68) this.enterAlternate();
		else if (byte === 0x6c) this.leaveAlternate();
	}
}

export class SessionLog {
	private readonly sanitizer: LogSanitizer | undefined;
	private idleTimer: NodeJS.Timeout | undefined;
	private idleEpoch = 0;
	private pending: Uint8Array[] = [];
	private pendingBytes = 0;
	private writing = false;
	private ending: PromiseWithResolvers<void> | undefined;
	private closed = false;
	private size = 0;
	private noticeBytes = 0;
	private omittedBytes = 0;

	private constructor(
		readonly path: string,
		private readonly fd: number,
		private readonly onError: (error: Error) => void,
		options: SessionLogOptions,
	) {
		registry.openLogs.add(path);
		this.sanitizer = options.raw ? undefined : new LogSanitizer(options.visibleScreen);
	}

	static open(path: string, onError: (error: Error) => void, options: SessionLogOptions): SessionLog {
		closeSync(openSync(path, "w"));
		return new SessionLog(path, openSync(path, "r+"), onError, options);
	}

	get backlogBytes(): number {
		return this.pendingBytes;
	}

	write(chunk: Uint8Array): void {
		if (this.closed || this.ending) return;
		const sanitizer = this.sanitizer;
		if (sanitizer === undefined) {
			this.enqueue(chunk);
		} else {
			this.enqueue(sanitizer.feed(chunk));
			this.scheduleIdleFlush(sanitizer);
		}
		this.flush();
	}

	end(): Promise<void> {
		if (!this.ending) {
			this.ending = Promise.withResolvers<void>();
			this.clearIdleFlush();
			if (this.closed) {
				this.ending.resolve();
			} else {
				if (this.sanitizer !== undefined) this.enqueue(this.sanitizer.finish());
				this.flush();
			}
		}
		return this.ending.promise;
	}

	private scheduleIdleFlush(sanitizer: LogSanitizer): void {
		if (sanitizer.epoch !== this.idleEpoch) {
			this.idleEpoch = sanitizer.epoch;
			this.clearIdleFlush();
		}
		if (!sanitizer.idlePending) {
			this.clearIdleFlush();
			return;
		}
		if (this.idleTimer !== undefined) return;
		this.idleTimer = setTimeout(() => {
			this.idleTimer = undefined;
			if (this.closed || this.ending) return;
			this.enqueue(sanitizer.idleFlush());
			this.flush();
		}, IDLE_FLUSH_MS);
		this.idleTimer.unref();
	}

	private clearIdleFlush(): void {
		if (this.idleTimer === undefined) return;
		clearTimeout(this.idleTimer);
		this.idleTimer = undefined;
	}

	private enqueue(chunk: Uint8Array): void {
		if (chunk.length === 0) return;
		this.pending.push(chunk);
		this.pendingBytes += chunk.length;
	}

	private flush(): void {
		if (this.writing || this.closed) return;
		if (this.pending.length === 0) {
			if (this.ending) this.close();
			return;
		}
		const batch = this.pending.length <= WRITEV_MAX_BUFFERS ? this.pending : this.pending.slice(0, WRITEV_MAX_BUFFERS);
		this.pending = batch === this.pending ? [] : this.pending.slice(WRITEV_MAX_BUFFERS);
		const batchBytes = batch.reduce((bytes, chunk) => bytes + chunk.length, 0);
		this.writing = true;
		if (this.size + batchBytes > MAX_SESSION_LOG_BYTES) {
			this.compact(batch, batchBytes);
			return;
		}
		// `writev` may write fewer bytes than the batch holds — a short write at the
		// file-size limit, among others — and report no error for it.
		writev(this.fd, batch, this.size, (error, bytesWritten) => {
			this.writing = false;
			if (error) {
				this.fail(error);
				return;
			}
			const written = Math.min(bytesWritten, batchBytes);
			this.size += written;
			this.pendingBytes -= written;
			if (written < batchBytes) {
				// A write that reports no progress would retry forever and never let
				// `end` settle: report it once, like any other failed write.
				if (written === 0) {
					this.fail(new Error(`writev wrote 0 of ${batchBytes} log bytes to ${this.path}`));
					return;
				}
				this.pending = unwrittenTail(batch, written).concat(this.pending);
			}
			this.flush();
		});
	}

	private compact(batch: readonly Uint8Array[], batchBytes: number): void {
		const oldContentBytes = this.size - this.noticeBytes;
		const available = oldContentBytes + batchBytes;
		const keepBytes = Math.min(SESSION_LOG_TAIL_BYTES, available);
		const windowBytes = Math.min(available, keepBytes + 1);
		const fromFile = Math.max(0, windowBytes - batchBytes);
		const head = fromFile > 0 ? readAt(this.fd, fromFile, this.size - fromFile) : Promise.resolve(Buffer.alloc(0));
		head
			.then(async (fileTail) => {
				const window = Buffer.concat([fileTail, batchTail(batch, windowBytes - fromFile)]);
				const kept = lineAlignedTail(window, windowBytes > keepBytes);
				this.omittedBytes += oldContentBytes + batchBytes - kept.length;
				const notice = truncationNotice(this.omittedBytes);
				const content = Buffer.concat([notice, kept]);
				await writeAt(this.fd, content, 0);
				await truncateTo(this.fd, content.length);
				this.size = content.length;
				this.noticeBytes = notice.length;
				this.pendingBytes -= batchBytes;
				this.writing = false;
				this.flush();
			})
			.catch((error: unknown) => {
				this.writing = false;
				this.fail(error instanceof Error ? error : new Error(String(error)));
			});
	}

	private fail(error: Error): void {
		this.pending = [];
		this.pendingBytes = 0;
		this.close();
		this.onError(error);
	}

	private close(): void {
		this.closed = true;
		this.clearIdleFlush();
		try {
			const closedAt = new Date();
			futimesSync(this.fd, closedAt, closedAt);
		} finally {
			this.closeFd();
		}
	}

	private closeFd(): void {
		try {
			closeSync(this.fd);
		} finally {
			registry.openLogs.delete(this.path);
			this.ending?.resolve();
		}
	}
}

export function pidExists(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch (err) {
		return (err as NodeJS.ErrnoException).code !== "ESRCH";
	}
}

function writerGone(path: string, name: LogName, mtimeMs: number, policy: ArchivePolicy): boolean {
	if (mtimeMs < policy.bootTime) return true;
	return name.pid === policy.selfPid ? !policy.openLogs.has(path) : !policy.pidExists(name.pid);
}

function sameFile(a: Stats, b: Stats): boolean {
	return a.dev === b.dev && a.ino === b.ino && a.size === b.size && a.mtimeMs === b.mtimeMs;
}

async function removeQuietly(path: string): Promise<void> {
	await unlink(path).catch(() => undefined);
}

export async function archiveLog(dir: string, fileName: string, name: LogName, policy: ArchivePolicy): Promise<ArchiveResult> {
	const path = join(dir, fileName);
	const skip = (reason: SkipReason, detail?: string): ArchiveResult => ({ name: fileName, kind: "skipped", reason, detail });
	let source: FileHandle | undefined;
	let temp: string | undefined;
	try {
		const before = await lstat(path);
		if (!before.isFile()) return skip("not_regular");
		const uid = process.getuid?.();
		if (uid !== undefined && before.uid !== uid) return skip("foreign_owner");
		if (before.mtimeMs > policy.now || policy.now - before.mtimeMs < LOG_ARCHIVE_AGE_MS) return skip("recent");
		if (!writerGone(path, name, before.mtimeMs, policy)) return skip("writer_alive");

		source = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
		if (!sameFile(before, await source.stat())) return skip("changed");

		temp = join(dir, `${fileName}.gz.${randomBytes(6).toString("hex")}.tmp`);
		await pipeline(
			createReadStream("", { fd: source.fd, autoClose: false, start: 0 }),
			createGzip(),
			createWriteStream(temp, { flags: "wx", mode: 0o600 }),
		);
		const written = await open(temp, "r+");
		try {
			await written.sync();
		} finally {
			await written.close();
		}
		await utimes(temp, before.atime, before.mtime);
		if (!sameFile(before, await source.stat())) return skip("changed");
		await source.close();
		source = undefined;

		const archive = `${path}.gz`;
		try {
			await link(temp, archive);
		} catch (err) {
			if ((err as NodeJS.ErrnoException).code === "EEXIST") return skip("archive_exists");
			throw err;
		}
		const current = await lstat(path);
		if (!current.isFile() || !sameFile(before, current)) {
			await removeQuietly(archive);
			return skip("changed");
		}
		await unlink(path);
		return { name: fileName, kind: "archived" };
	} catch (err) {
		return skip("error", err instanceof Error ? err.message : String(err));
	} finally {
		await source?.close().catch(() => undefined);
		if (temp) await removeQuietly(temp);
	}
}

interface OwnedFile {
	readonly fileName: string;
	readonly path: string;
	readonly name: LogName;
	readonly stats: Stats;
}

async function ownedRegularFiles(dir: string): Promise<readonly OwnedFile[]> {
	const uid = process.getuid?.();
	const files: OwnedFile[] = [];
	for (const fileName of await readdir(dir)) {
		const name = parseLogName(fileName);
		if (!name) continue;
		const path = join(dir, fileName);
		const stats = await lstat(path).catch(() => undefined);
		if (stats?.isFile() && (uid === undefined || stats.uid === uid)) files.push({ fileName, path, name, stats });
	}
	return files;
}

async function deleteOwned(file: OwnedFile, reason: "expired" | "quota"): Promise<ArchiveResult> {
	try {
		const current = await lstat(file.path);
		if (!current.isFile() || !sameFile(file.stats, current)) return { name: file.fileName, kind: "skipped", reason: "changed" };
		await unlink(file.path);
		return { name: file.fileName, kind: "deleted", reason };
	} catch (err) {
		return { name: file.fileName, kind: "skipped", reason: "error", detail: err instanceof Error ? err.message : String(err) };
	}
}

async function expireArchives(dir: string, policy: ArchivePolicy): Promise<readonly ArchiveResult[]> {
	const results: ArchiveResult[] = [];
	for (const file of await ownedRegularFiles(dir)) {
		if (file.name.kind === "archive" && policy.now - file.stats.mtimeMs >= LOG_RETENTION_MS)
			results.push(await deleteOwned(file, "expired"));
	}
	return results;
}

async function enforceQuota(dir: string, policy: ArchivePolicy): Promise<readonly ArchiveResult[]> {
	const files = await ownedRegularFiles(dir);
	let total = files.reduce((sum, file) => sum + file.stats.size, 0);
	const victims = files
		.filter(
			(file) =>
				file.name.kind === "archive" ||
				(policy.now - file.stats.mtimeMs >= LOG_ARCHIVE_AGE_MS && writerGone(file.path, file.name, file.stats.mtimeMs, policy)),
		)
		.sort((a, b) => a.stats.mtimeMs - b.stats.mtimeMs || (a.fileName < b.fileName ? -1 : 1));
	const results: ArchiveResult[] = [];
	for (const file of victims) {
		if (total <= MAX_LOG_DIR_BYTES) break;
		const result = await deleteOwned(file, "quota");
		results.push(result);
		if (result.kind === "deleted") total -= file.stats.size;
	}
	return results;
}

export async function archiveLogs(dir: string, policy: ArchivePolicy): Promise<readonly ArchiveResult[]> {
	const results: ArchiveResult[] = [];
	for (const fileName of await readdir(dir)) {
		const name = parseLogName(fileName);
		if (name?.kind === "log") results.push(await archiveLog(dir, fileName, name, policy));
	}
	results.push(...(await expireArchives(dir, policy)));
	results.push(...(await enforceQuota(dir, policy)));
	return results;
}

function runScan(): void {
	if (registry.scan) return;
	const now = Date.now();
	const policy: ArchivePolicy = { now, bootTime: now - uptime() * 1000, selfPid: process.pid, openLogs: registry.openLogs, pidExists };
	registry.scan = archiveLogs(tmpdir(), policy)
		.catch((): readonly ArchiveResult[] => [])
		.finally(() => {
			registry.scan = undefined;
		});
}

export function scheduleLogArchive(): void {
	clearInterval(registry.timer);
	registry.timer = setInterval(runScan, SCAN_INTERVAL_MS);
	registry.timer.unref();
	runScan();
}
