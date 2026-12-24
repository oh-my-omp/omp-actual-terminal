import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

import { ChildEvents, killChild, type SpawnedChild, signalChildGroup } from "./pty.ts";
import { IS_WINDOWS, isFile } from "./shell.ts";
import { type PanelSize, type PanelStart, type RunnerReport, readFrames, sendBytes, sendMessage } from "./tern-link.ts";

const OPEN_TIMEOUT_MS = 10_000;
const RUNNER = fileURLToPath(new URL("./tern-runner.ts", import.meta.url));

export interface TernPanels {
	split(launch: { readonly cwd: string; readonly command: readonly string[] }): Promise<number>;
	close(block: number): Promise<void>;
}

export function ternPanels(env: NodeJS.ProcessEnv = process.env): TernPanels | undefined {
	const owner = env.TERN_PANE?.trim();
	const exe = env.TERN_EXE?.trim();
	if (!env.TERN_PANE_SOCKET?.trim() || !owner || !/^\d+$/.test(owner) || !exe) return undefined;
	const console = exe.replace(/\.exe$/i, ".com");
	const tern = IS_WINDOWS && isFile(console) ? console : exe;
	const run = async (args: readonly string[]): Promise<string> => {
		const { stdout } = await promisify(execFile)(tern, [...args], { env, timeout: OPEN_TIMEOUT_MS, windowsHide: true });
		return stdout;
	};
	return {
		split: async ({ cwd, command }) => {
			const answer: unknown = JSON.parse(await run(["split", owner, "right", "--json", "--cwd", cwd, "--", ...command]));
			if (typeof answer === "object" && answer !== null && "block" in answer && typeof answer.block === "number") return answer.block;
			throw new Error("tern split answered without a block");
		},
		close: async (block) => {
			await run(["close", String(block)]);
		},
	};
}

function failureText(error: unknown): string {
	if (typeof error === "object" && error !== null && "stderr" in error && typeof error.stderr === "string" && error.stderr.trim()) {
		return error.stderr.trim();
	}
	return error instanceof Error ? error.message : String(error);
}

async function runnerCommand(dir: string, endpoint: string): Promise<readonly string[]> {
	if (!IS_WINDOWS) return ["/usr/bin/env", "BUN_BE_BUN=1", process.execPath, RUNNER, endpoint];
	const script = join(dir, "runner.cmd");
	await writeFile(script, `@set BUN_BE_BUN=1\r\n@"${process.execPath}" "${RUNNER}" "${endpoint}"\r\n`);
	return [script];
}

export interface OpenedPanel {
	readonly block: number;
	readonly child: SpawnedChild;
}

export async function openTernPanel(panels: TernPanels, start: PanelStart, signal?: AbortSignal): Promise<OpenedPanel> {
	signal?.throwIfAborted();
	const dir = await mkdtemp(join(tmpdir(), "oat-"));
	const endpoint = IS_WINDOWS ? `\\\\.\\pipe\\oat-${randomUUID()}` : join(dir, "link");
	const opened = Promise.withResolvers<SpawnedChild>();
	opened.promise.catch(() => {});
	let link: Socket | undefined;
	let block: number | undefined;
	const server = createServer((socket) => {
		if (link !== undefined) {
			socket.destroy();
			return;
		}
		link = socket;
		serveRunner(socket, opened);
		sendMessage(socket, start);
	});
	const listening = Promise.withResolvers<void>();
	server.on("error", listening.reject);
	const timer = setTimeout(() => opened.reject(new Error(`the panel did not start within ${OPEN_TIMEOUT_MS / 1000}s`)), OPEN_TIMEOUT_MS);
	const abort = (): void => opened.reject(signal?.reason);
	signal?.addEventListener("abort", abort, { once: true });
	try {
		server.listen(endpoint, listening.resolve);
		await listening.promise;
		block = await panels.split({ cwd: start.cwd, command: await runnerCommand(dir, endpoint) });
		return { block, child: await opened.promise };
	} catch (error) {
		link?.destroy();
		if (block !== undefined) await panels.close(block).catch(() => {});
		signal?.throwIfAborted();
		throw new Error(failureText(error));
	} finally {
		clearTimeout(timer);
		signal?.removeEventListener("abort", abort);
		server.close();
		await rm(dir, { recursive: true, force: true });
	}
}

function serveRunner(link: Socket, opened: { resolve(child: SpawnedChild): void; reject(error: Error): void }): void {
	const events = new ChildEvents();
	const resizeHandlers = new Set<(size: PanelSize) => void>();
	const closedHandlers = new Set<() => void>();
	let pid: number | undefined;
	let released = false;

	const panelClosed = (): void => {
		for (const handler of closedHandlers) handler();
		closedHandlers.clear();
	};
	const report = (message: RunnerReport): void => {
		switch (message.kind) {
			case "started":
				pid = message.pid;
				opened.resolve(childOf(message.pid, message));
				return;
			case "failed":
				opened.reject(new Error(message.message));
				return;
			case "resized":
				for (const handler of resizeHandlers) handler(message);
				return;
			case "panel_closed":
				panelClosed();
				return;
			case "process_exit":
				events.exited(message.exit);
				return;
			case "terminal_closed":
				events.closeTerminal();
				if (released) link.end();
				return;
		}
	};
	const childOf = (childPid: number, { cols, rows }: PanelSize): SpawnedChild => ({
		pid: childPid,
		get processExited() {
			return events.processExit !== undefined;
		},
		get processExit() {
			return events.processExit;
		},
		write: (data) => events.processExit === undefined && sendBytes(link, data),
		resize: () => false,
		onData: (handler) => events.onData(handler),
		onExit: (handler) => events.onExit(handler),
		onProcessExit: (handler) => events.onProcessExit(handler),
		kill: (signal = "SIGTERM") => {
			if (!events.finalized) killChild(childPid, events.processExit !== undefined, signal);
		},
		signalGroup: (signal) => signalChildGroup(childPid, signal),
		panel: {
			size: { cols, rows },
			onResize: (handler) => void resizeHandlers.add(handler),
			onClosed: (handler) => void closedHandlers.add(handler),
			release: () => {
				released = true;
				if (events.finalized) link.end();
			},
		},
	});

	readFrames<RunnerReport>(link, { bytes: (bytes) => events.data(bytes), message: report });
	link.on("error", () => {});
	link.on("close", () => {
		opened.reject(new Error("the panel closed before its command started"));
		if (pid === undefined || events.finalized) return;
		panelClosed();
		killChild(pid, events.processExit !== undefined, "SIGKILL");
		if (events.processExit === undefined) events.exited({ exitCode: null, signal: "SIGKILL" });
		events.closeTerminal();
	});
}
