import { spawn as cpSpawn } from "node:child_process";
import { constants as osConstants } from "node:os";
import { resolve as resolvePath, win32 } from "node:path";

import { findOnPath, IS_WINDOWS, isFile, resolveBinary } from "./shell.ts";

export const DEFAULT_PTY_COLS = 120;
export const DEFAULT_PTY_ROWS = 80;

export interface SpawnOptions {
	command: readonly string[];
	cwd: string;
	env: NodeJS.ProcessEnv;
	cols?: number;
	rows?: number;
}

export type ExitCallback = (exitCode: number | null, signal: NodeJS.Signals | null, failureMessage?: string) => void;

export interface ChildPanel {
	readonly size: { readonly cols: number; readonly rows: number };
	onResize(handler: (size: { readonly cols: number; readonly rows: number }) => void): void;
	onClosed(handler: () => void): void;
	release(): void;
}

export interface SpawnedChild {
	readonly panel?: ChildPanel;
	readonly pid: number | undefined;
	readonly processExited: boolean;
	readonly processExit: ProcessExit | undefined;
	write(data: Uint8Array): boolean;
	/** Changes the terminal's size the child sees; false once the terminal is gone. */
	resize(cols: number, rows: number): boolean;
	onData(handler: (chunk: Uint8Array) => void): () => void;
	onExit(handler: ExitCallback): void;
	onProcessExit(handler: (exit: ProcessExit) => void): () => void;
	kill(signal?: NodeJS.Signals): void;
	signalGroup(signal: NodeJS.Signals | 0): boolean;
}

type BunPtyProcess = Pick<Bun.Subprocess, "pid" | "terminal">;

type BunPtySpawnOptions = Pick<Bun.SpawnOptions.SpawnOptions<"ignore", "pipe", "inherit">, "cwd" | "env"> & {
	terminal: Required<Pick<Bun.TerminalOptions, "name" | "cols" | "rows" | "data" | "exit">>;
	onExit(subprocess: BunPtyProcess, exitCode: number | null, signalCode: NodeJS.Signals | number | null, error?: Bun.ErrorLike): void;
};

export type BunPtyRuntime = {
	spawn(command: string[], options: BunPtySpawnOptions): BunPtyProcess;
};

type BunHost = Pick<typeof Bun, "spawn" | "Terminal">;

function providesBunPty(candidate: object): candidate is BunHost {
	return typeof Reflect.get(candidate, "spawn") === "function" && typeof Reflect.get(candidate, "Terminal") === "function";
}

export function requireBunRuntime(candidate: unknown = Reflect.get(globalThis, "Bun")): BunPtyRuntime {
	const requirement = "omp-actual-terminal requires a Bun host with Bun.Terminal";
	if ((typeof candidate !== "object" || candidate === null) && typeof candidate !== "function") {
		throw new Error(`${requirement}; the current runtime is not Bun. Load this plugin in omp.`);
	}
	if (!providesBunPty(candidate)) {
		const version = Reflect.get(candidate, "version");
		throw new Error(
			`${requirement}; Bun ${typeof version === "string" ? version : "unknown"} does not provide Bun.spawn with Bun.Terminal support. Upgrade the omp/Bun host.`,
		);
	}
	return candidate;
}

const SIGNAL_NAMES: Record<number, NodeJS.Signals> = {};
for (const [name, num] of Object.entries(osConstants.signals)) {
	if (SIGNAL_NAMES[num] === undefined) SIGNAL_NAMES[num] = name as NodeJS.Signals;
}

export function signalNameFromNumber(num: number): NodeJS.Signals | null {
	return SIGNAL_NAMES[num] ?? null;
}

function taskkillPath(): string {
	const root = process.env.SystemRoot ?? process.env.windir ?? "C:\\Windows";
	return `${root}\\System32\\taskkill.exe`;
}

function killWindowsTree(pid: number): void {
	try {
		const tk = cpSpawn(taskkillPath(), ["/pid", String(pid), "/T", "/F"], {
			stdio: "ignore",
			windowsHide: true,
		});
		tk.on("error", () => {});
	} catch {
		return;
	}
}

function sendSignal(pid: number, signal: NodeJS.Signals | 0): boolean {
	try {
		process.kill(pid, signal);
		return true;
	} catch {
		return false;
	}
}

function notifyEach<A extends unknown[]>(handlers: Iterable<(...args: A) => void>, ...args: A): void {
	for (const handler of handlers) {
		try {
			handler(...args);
		} catch {}
	}
}

export function killChild(pid: number, processExited: boolean, signal: NodeJS.Signals): void {
	if (IS_WINDOWS) {
		if (!processExited) killWindowsTree(pid);
		return;
	}
	if (!sendSignal(-pid, signal) && !processExited) sendSignal(pid, signal);
}

export function signalChildGroup(pid: number, signal: NodeJS.Signals | 0): boolean {
	return !IS_WINDOWS && sendSignal(-pid, signal);
}

export class ChildEvents {
	private readonly dataHandlers = new Set<(chunk: Uint8Array) => void>();
	private readonly exitHandlers = new Set<ExitCallback>();
	private readonly processExitHandlers = new Set<(exit: ProcessExit) => void>();
	private pendingData: Uint8Array[] | undefined = [];
	private terminalClosed = false;
	private exit: ProcessExit | undefined;
	private ended = false;

	get finalized(): boolean {
		return this.ended;
	}

	get processExit(): ProcessExit | undefined {
		return this.exit;
	}

	data(chunk: Uint8Array): void {
		if (this.ended) return;
		if (this.pendingData) this.pendingData.push(chunk.slice());
		else notifyEach(this.dataHandlers, chunk);
	}

	exited(exit: ProcessExit): void {
		this.exit = exit;
		notifyEach(this.processExitHandlers, exit);
		this.processExitHandlers.clear();
		this.finalize();
	}

	closeTerminal(): void {
		this.terminalClosed = true;
		this.finalize();
	}

	private finalize(): void {
		if (this.ended || !this.terminalClosed || !this.exit) return;
		this.ended = true;
		notifyEach(this.exitHandlers, this.exit.exitCode, this.exit.signal, this.exit.failureMessage);
		this.exitHandlers.clear();
		this.dataHandlers.clear();
	}

	onData(handler: (chunk: Uint8Array) => void): () => void {
		const pending = this.pendingData ?? [];
		this.pendingData = undefined;
		for (const chunk of pending) notifyEach([handler], chunk);
		if (this.ended) return () => {};
		this.dataHandlers.add(handler);
		return () => this.dataHandlers.delete(handler);
	}

	onExit(handler: ExitCallback): void {
		if (this.ended && this.exit) notifyEach([handler], this.exit.exitCode, this.exit.signal, this.exit.failureMessage);
		else this.exitHandlers.add(handler);
	}

	onProcessExit(handler: (exit: ProcessExit) => void): () => void {
		const exit = this.exit;
		if (exit) {
			let active = true;
			queueMicrotask(() => {
				if (active) handler(exit);
			});
			return () => {
				active = false;
			};
		}
		this.processExitHandlers.add(handler);
		return () => this.processExitHandlers.delete(handler);
	}
}

function assertSpawnable(opts: SpawnOptions): void {
	const file = opts.command[0];
	if (!file) throw new Error("spawnChild: empty command");
	const found = /[\\/]/.test(file) ? isFile(resolvePath(opts.cwd, file)) : findOnPath(file, opts.env) !== undefined;
	if (!found) throw new Error(`spawn ${file} ENOENT: shell binary not found (check shell binary and workdir: ${opts.cwd})`);
}

export function spawnChild(opts: SpawnOptions): SpawnedChild {
	assertSpawnable(opts);
	return spawnBunPty(requireBunRuntime(), opts);
}

export function endsWithStartupTitle(chunk: Uint8Array, program: string): boolean {
	const bytes = Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength);
	const start = bytes.lastIndexOf("\x1b]0;");
	const end = start < 0 ? -1 : bytes.indexOf(7, start);
	if (end < 0) return false;
	const title = bytes.toString("utf8", start + 4, end);
	const name = (path: string): string => win32.basename(path.toLowerCase(), ".exe");
	const path = /(?:[A-Za-z]:|\\)\\[^:]*$/.exec(title)?.[0];
	if (path !== undefined) return name(path) === name(program);
	return name(program) === "powershell" && title.endsWith("Windows PowerShell");
}

export type ProcessExit = {
	exitCode: number | null;
	signal: NodeJS.Signals | null;
	failureMessage?: string;
};

function bunSignalName(signalCode: number | string | null): NodeJS.Signals | null {
	if (typeof signalCode === "number") return signalCode === 0 ? null : signalNameFromNumber(signalCode);
	if (typeof signalCode === "string" && Object.hasOwn(osConstants.signals, signalCode)) {
		return signalCode as NodeJS.Signals;
	}
	return null;
}

export function spawnBunPty(runtime: BunPtyRuntime, opts: SpawnOptions): SpawnedChild {
	let [file, ...args] = opts.command;
	if (!file) throw new Error("spawnChild: empty command");
	if (IS_WINDOWS) file = resolveBinary(file);

	const events = new ChildEvents();
	let terminal: Bun.Terminal | undefined;

	const child = runtime.spawn([file, ...args], {
		cwd: opts.cwd,
		env: { ...opts.env, TERM: "xterm-256color" },
		terminal: {
			name: "xterm-256color",
			cols: opts.cols ?? DEFAULT_PTY_COLS,
			rows: opts.rows ?? DEFAULT_PTY_ROWS,
			data(activeTerminal, chunk) {
				terminal = activeTerminal;
				events.data(chunk);
			},
			exit(activeTerminal) {
				terminal = activeTerminal;
				events.closeTerminal();
			},
		},
		onExit(subprocess, exitCode, signalCode, error) {
			terminal = subprocess.terminal ?? terminal;
			const signal = bunSignalName(signalCode);
			events.exited({
				exitCode: signal ? null : exitCode,
				signal,
				...(error ? { failureMessage: `process error: ${error.message}` } : {}),
			});
			if (terminal?.closed) events.closeTerminal();
		},
	});
	terminal = child.terminal;
	if (!terminal) throw new Error("Bun.spawn did not return a terminal");

	return {
		pid: child.pid,
		get processExited() {
			return events.processExit !== undefined;
		},
		get processExit() {
			return events.processExit;
		},
		write(data) {
			const activeTerminal = terminal;
			if (events.processExit || !activeTerminal || activeTerminal.closed) return false;
			try {
				activeTerminal.write(data);
				return true;
			} catch {
				return false;
			}
		},
		resize(cols, rows) {
			const activeTerminal = terminal;
			if (events.processExit || !activeTerminal || activeTerminal.closed) return false;
			try {
				activeTerminal.resize(cols, rows);
				return true;
			} catch {
				return false;
			}
		},
		onData: (handler) => events.onData(handler),
		onExit: (handler) => events.onExit(handler),
		onProcessExit: (handler) => events.onProcessExit(handler),
		kill(signal = "SIGTERM") {
			if (!events.finalized) killChild(child.pid, events.processExit !== undefined, signal);
		},
		signalGroup: (signal) => signalChildGroup(child.pid, signal),
	};
}
