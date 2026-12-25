import { createConnection } from "node:net";
import { endsWithStartupTitle, type SpawnedChild, spawnChild } from "./pty.ts";
import { IS_WINDOWS } from "./shell.ts";
import { type PanelSize, type PanelStart, readFrames, sendBytes, sendMessage } from "./tern-link.ts";

const KILL_GRACE_MS = 500;
const EXIT_FLUSH_MS = 50;

const endpoint = process.argv[2];
if (endpoint === undefined) throw new Error("tern-runner: missing endpoint");

const link = createConnection(endpoint);
let child: SpawnedChild | undefined;
let ended = false;
let ending = false;

function panelSize(): PanelSize {
	return { cols: process.stdout.columns || 80, rows: process.stdout.rows || 24 };
}

async function end(signal: NodeJS.Signals): Promise<void> {
	if (ending) return;
	ending = true;
	if (child !== undefined && !ended) {
		child.kill(signal);
		await Bun.sleep(KILL_GRACE_MS);
		child.kill("SIGKILL");
		await Bun.sleep(EXIT_FLUSH_MS);
	}
	process.exit(0);
}

function panelClosed(): void {
	if (!ended && !ending) sendMessage(link, { kind: "panel_closed" });
	void end("SIGHUP");
}

function start({ command, cwd, env, title }: PanelStart): void {
	const showTitle = (): boolean => process.stdout.write(`\x1b]0;${title}\x07`);
	showTitle();
	const size = panelSize();
	let spawned: SpawnedChild;
	try {
		spawned = spawnChild({ command, cwd, env, ...size });
	} catch (error) {
		sendMessage(link, { kind: "failed", message: error instanceof Error ? error.message : String(error) });
		link.end();
		return;
	}
	child = spawned;
	sendMessage(link, { kind: "started", pid: spawned.pid ?? 0, ...size });
	spawned.onData((chunk) => {
		process.stdout.write(chunk);
		if (IS_WINDOWS && endsWithStartupTitle(chunk, command[0] ?? "")) showTitle();
		sendBytes(link, chunk);
	});
	spawned.onExit((exitCode, signal, failureMessage) => {
		ended = true;
		sendMessage(link, { kind: "ended", exit: { exitCode, signal, failureMessage } });
	});
	process.stdin.on("data", (data: Buffer) => spawned.write(data));
	process.stdout.on("resize", () => {
		const next = panelSize();
		if (spawned.resize(next.cols, next.rows)) sendMessage(link, { kind: "resized", ...next });
	});
}

for (const signal of ["SIGHUP", "SIGTERM", "SIGINT"] as const) process.on(signal, panelClosed);
process.stdin.on("end", panelClosed);
process.stdin.on("error", panelClosed);
process.stdout.on("error", panelClosed);
process.stdin.setRawMode?.(true);
process.stdin.resume();
link.on("error", () => {});
link.on("close", () => void end("SIGTERM"));
readFrames<PanelStart>(link, { bytes: (bytes) => void child?.write(bytes), message: start });
