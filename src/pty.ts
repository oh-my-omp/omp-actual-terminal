import { spawn as cpSpawn } from "node:child_process";
import { constants as osConstants } from "node:os";
import { resolve as resolvePath, win32 } from "node:path";

import { sessionGroups } from "./session-processes.ts";
import { findOnPath, IS_WINDOWS, isFile, resolveBinary } from "./shell.ts";

export const DEFAULT_PTY_COLS = 120;
export const DEFAULT_PTY_ROWS = 80;

export const LEFTOVER_TERM_GRACE_MS = 500;
const LEFTOVER_KILL_GRACE_MS = 500;
const EXIT_POLL_MS = 20;
const DRAINED_AFTER_QUIET_POLLS = 10;
const DRAIN_LIMIT_MS = 2000;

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
}

export interface SpawnedChild {
	readonly panel?: ChildPanel;
	readonly pid: number | undefined;
	write(data: Uint8Array): boolean;
	/** Changes the terminal's size the child sees; false once the terminal is gone. */
	resize(cols: number, rows: number): boolean;
	onData(handler: (chunk: Uint8Array) => void): () => void;
	onExit(handler: ExitCallback): void;
	kill(signal?: NodeJS.Signals): void;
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

function signalSession(leader: number, signal: NodeJS.Signals): void {
	for (const group of sessionGroups(leader)) {
		try {
			process.kill(-group, signal);
		} catch {}
	}
}

async function sessionGone(leader: number, withinMs: number, beforeWait: () => void): Promise<boolean> {
	const deadline = performance.now() + withinMs;
	while (sessionGroups(leader).size > 0) {
		if (performance.now() >= deadline) return false;
		beforeWait();
		await Bun.sleep(EXIT_POLL_MS);
	}
	return true;
}

async function endLeftovers(leader: number): Promise<void> {
	signalSession(leader, "SIGTERM");
	signalSession(leader, "SIGCONT");
	if (await sessionGone(leader, LEFTOVER_TERM_GRACE_MS, () => {})) return;
	await sessionGone(leader, LEFTOVER_KILL_GRACE_MS, () => signalSession(leader, "SIGKILL"));
}

function notifyEach<A extends unknown[]>(handlers: Iterable<(...args: A) => void>, ...args: A): void {
	for (const handler of handlers) {
		try {
			handler(...args);
		} catch {}
	}
}

export interface ProcessExit {
	readonly exitCode: number | null;
	readonly signal: NodeJS.Signals | null;
	readonly failureMessage?: string;
}

export function signalTerminal(leader: number, leaderExited: boolean, signal: NodeJS.Signals): void {
	if (!IS_WINDOWS) signalSession(leader, signal);
	else if (!leaderExited) killWindowsTree(leader);
}

export class ChildEvents {
	private readonly dataHandlers = new Set<(chunk: Uint8Array) => void>();
	private readonly exitHandlers = new Set<ExitCallback>();
	private pendingData: Uint8Array[] | undefined = [];
	private exit: ProcessExit | undefined;

	get ended(): boolean {
		return this.exit !== undefined;
	}

	data(chunk: Uint8Array): void {
		if (this.ended) return;
		if (this.pendingData) this.pendingData.push(chunk.slice());
		else notifyEach(this.dataHandlers, chunk);
	}

	end(exit: ProcessExit): void {
		if (this.ended) return;
		this.exit = exit;
		notifyEach(this.exitHandlers, exit.exitCode, exit.signal, exit.failureMessage);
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
		const { exit } = this;
		if (exit === undefined) this.exitHandlers.add(handler);
		else notifyEach([handler], exit.exitCode, exit.signal, exit.failureMessage);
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
	let leftoversEnded = false;
	let terminalClosed = false;
	let chunksSeen = 0;
	let processExit: ProcessExit | undefined;
	let terminal: Bun.Terminal | undefined;

	const finalize = () => {
		if (terminalClosed && leftoversEnded && processExit) events.end(processExit);
	};

	const drained = async (): Promise<void> => {
		const deadline = performance.now() + DRAIN_LIMIT_MS;
		let seen = chunksSeen;
		let quietPolls = 0;
		while (!terminalClosed && quietPolls < DRAINED_AFTER_QUIET_POLLS && performance.now() < deadline) {
			await Bun.sleep(EXIT_POLL_MS);
			quietPolls = chunksSeen === seen ? quietPolls + 1 : 0;
			seen = chunksSeen;
		}
	};

	const closeAfterExit = async (leader: number): Promise<void> => {
		if (sessionGroups(leader).size > 0) await endLeftovers(leader);
		leftoversEnded = true;
		terminalClosed ||= terminal?.closed === true;
		finalize();
		if (events.ended) return;
		await drained();
		if (terminalClosed) return;
		terminal?.close();
		terminalClosed = true;
		finalize();
	};

	const child = runtime.spawn([file, ...args], {
		cwd: opts.cwd,
		env: { ...opts.env, TERM: "xterm-256color" },
		terminal: {
			name: "xterm-256color",
			cols: opts.cols ?? DEFAULT_PTY_COLS,
			rows: opts.rows ?? DEFAULT_PTY_ROWS,
			data(activeTerminal, chunk) {
				terminal = activeTerminal;
				chunksSeen++;
				events.data(chunk);
			},
			exit(activeTerminal) {
				terminal = activeTerminal;
				terminalClosed = true;
				finalize();
			},
		},
		onExit(subprocess, exitCode, signalCode, error) {
			terminal = subprocess.terminal ?? terminal;
			const signal = bunSignalName(signalCode);
			processExit = {
				exitCode: signal ? null : exitCode,
				signal,
				...(error ? { failureMessage: `process error: ${error.message}` } : {}),
			};
			void closeAfterExit(subprocess.pid);
		},
	});
	terminal = child.terminal;
	if (!terminal) throw new Error("Bun.spawn did not return a terminal");

	return {
		pid: child.pid,
		write(data) {
			const activeTerminal = terminal;
			if (processExit || !activeTerminal || activeTerminal.closed) return false;
			try {
				activeTerminal.write(data);
				return true;
			} catch {
				return false;
			}
		},
		resize(cols, rows) {
			const activeTerminal = terminal;
			if (processExit || !activeTerminal || activeTerminal.closed) return false;
			try {
				activeTerminal.resize(cols, rows);
				return true;
			} catch {
				return false;
			}
		},
		onData: (handler) => events.onData(handler),
		onExit: (handler) => events.onExit(handler),
		kill(signal = "SIGTERM") {
			if (!events.ended) signalTerminal(child.pid, processExit !== undefined, signal);
		},
	};
}
