import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type InitFile, initLines } from "./exec-init.ts";
import { buildShellCommand, posixQuote, type TerminalShell } from "./shell.ts";
import type { TerminalHost } from "./terminal-host.ts";

export type LaunchPlan =
	| { readonly kind: "ready"; readonly argv: readonly string[]; readonly scratch: string | undefined }
	| { readonly kind: "unusable"; readonly reason: string };

export interface LaunchRequest {
	readonly host: Pick<TerminalHost, "shellProcess">;
	readonly shell: TerminalShell;
	readonly command: string;
	readonly initFile: InitFile;
	readonly mounts: string;
	readonly seedScript: string;
	readonly urlCwd: string | undefined;
}

async function scratchWith(prelude: string): Promise<string> {
	const dir = await mkdtemp(join(tmpdir(), "omp-actual-terminal-launch-"));
	try {
		await writeFile(join(dir, "prelude"), prelude, { mode: 0o600 });
	} catch (error) {
		await rm(dir, { recursive: true, force: true });
		throw error;
	}
	return dir;
}

export async function planLaunch(request: LaunchRequest): Promise<LaunchPlan> {
	const { host, shell, command, mounts, seedScript, urlCwd } = request;
	const init = initLines(request.initFile, shell);
	if (init.kind === "unusable") return init;
	const run = init.lines.length === 0 ? command : [...init.lines, `eval ${posixQuote(command)}`].join("\n");
	switch (shell.kind) {
		case "session": {
			const prelude = mounts + seedScript;
			const scratch = prelude === "" ? undefined : await scratchWith(prelude);
			const source = scratch === undefined ? undefined : join(scratch, "prelude");
			return { kind: "ready", argv: host.shellProcess({ command: run, source, cwd: urlCwd }), scratch };
		}
		case "explicit":
			return { kind: "ready", argv: buildShellCommand(shell.shell, run), scratch: undefined };
	}
}
