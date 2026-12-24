import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { type InitFile, initLines } from "./exec-init.ts";
import { buildShellCommand, isPosixShell, isPowerShell, posixQuote, shellBase, type TerminalShell } from "./shell.ts";
import type { TerminalHost } from "./terminal-host.ts";

export type LaunchPlan =
	| {
			readonly kind: "ready";
			readonly argv: readonly string[];
			readonly env: Readonly<Record<string, string>>;
			readonly scratch: string | undefined;
	  }
	| { readonly kind: "unusable"; readonly reason: string };

export interface LaunchRequest {
	readonly host: Pick<TerminalHost, "shellProcess" | "interactiveShell">;
	readonly shell: TerminalShell;
	readonly command: string | undefined;
	readonly initFile: InitFile;
	readonly mounts: string;
	readonly seedScript: string;
	readonly urlCwd: string | undefined;
	readonly env: Readonly<Record<string, string>>;
}

function script(lines: readonly string[]): string {
	return `${lines.join("\n")}\n`;
}

async function scratchFiles(files: Readonly<Record<string, string>>): Promise<string> {
	const dir = await mkdtemp(join(tmpdir(), "omp-actual-terminal-launch-"));
	try {
		for (const [name, text] of Object.entries(files)) await writeFile(join(dir, name), text, { mode: 0o600 });
	} catch (error) {
		await rm(dir, { recursive: true, force: true });
		throw error;
	}
	return dir;
}

function ready(argv: readonly string[], scratch?: string, env: Readonly<Record<string, string>> = {}): LaunchPlan {
	return { kind: "ready", argv, env, scratch };
}

async function sessionShell(request: LaunchRequest, init: readonly string[]): Promise<LaunchPlan> {
	const { host, command, mounts, seedScript, urlCwd } = request;
	if (command === undefined) {
		if (urlCwd !== undefined) {
			return {
				kind: "unusable",
				reason: `Working directory ${urlCwd} is a URL directory, which a shell opened without \`command\` cannot enter. Use a host directory, or pass \`command\`.`,
			};
		}
		const scratch = await scratchFiles({ rc: script([seedScript, ...init]) });
		return ready(host.interactiveShell(join(scratch, "rc")), scratch);
	}
	const prelude = mounts + seedScript;
	const run = init.length === 0 ? command : [...init, `eval ${posixQuote(command)}`].join("\n");
	const scratch = prelude === "" ? undefined : await scratchFiles({ prelude });
	const source = scratch === undefined ? undefined : join(scratch, "prelude");
	return ready(host.shellProcess({ command: run, source, cwd: urlCwd }), scratch);
}

function restored(name: string, value: string | undefined): string {
	return value === undefined ? `unset ${name}` : `export ${name}=${posixQuote(value)}`;
}

function sourceIfPresent(path: string): string {
	return `if [ -r ${path} ]; then . ${path}; fi`;
}

async function interactiveWithInit(shell: string, init: readonly string[], env: Readonly<Record<string, string>>): Promise<LaunchPlan> {
	const home = env.HOME ?? homedir();
	switch (shellBase(shell)) {
		case "bash": {
			const scratch = await scratchFiles({ rc: script([sourceIfPresent(posixQuote(join(home, ".bashrc"))), ...init]) });
			return ready([shell, "--rcfile", join(scratch, "rc")], scratch);
		}
		case "zsh": {
			const own = "__omp_actual_terminal_zdotdir";
			const user = "__omp_actual_terminal_user_zdotdir";
			const rcFile = (name: string) => sourceIfPresent(`"\${ZDOTDIR:-$HOME}/${name}"`);
			const scratch = await scratchFiles({
				".zshenv": script([
					`${own}=$ZDOTDIR`,
					restored("ZDOTDIR", env.ZDOTDIR),
					rcFile(".zshenv"),
					`${user}=\${ZDOTDIR-}`,
					`export ZDOTDIR=$${own}`,
				]),
				".zshrc": script([
					`if [ -n "$${user}" ]; then export ZDOTDIR=$${user}; else unset ZDOTDIR; fi`,
					`if [ "\${HISTFILE-}" = "$${own}/.zsh_history" ]; then HISTFILE="\${ZDOTDIR:-$HOME}/.zsh_history"; fi`,
					`unset ${own} ${user}`,
					rcFile(".zshrc"),
					...init,
				]),
			});
			return ready([shell], scratch, { ZDOTDIR: scratch });
		}
		default: {
			const userFile = env.ENV ?? (shellBase(shell) === "ksh" ? join(home, ".kshrc") : undefined);
			const scratch = await scratchFiles({
				rc: script([restored("ENV", env.ENV), ...(userFile === undefined ? [] : [sourceIfPresent(posixQuote(userFile))]), ...init]),
			});
			return ready([shell], scratch, { ENV: join(scratch, "rc") });
		}
	}
}

async function explicitShell(shell: string, request: LaunchRequest, init: readonly string[]): Promise<LaunchPlan> {
	const { command, env } = request;
	if (command !== undefined) {
		return ready(buildShellCommand(shell, init.length === 0 ? command : [...init, `eval ${posixQuote(command)}`].join("\n")));
	}
	if (isPowerShell(shell)) return ready([shell, "-NoProfile", "-NoLogo"]);
	if (init.length === 0) return ready(isPosixShell(shell) ? [shell, "-i"] : [shell]);
	return interactiveWithInit(shell, init, env);
}

export async function planLaunch(request: LaunchRequest): Promise<LaunchPlan> {
	const init = initLines(request.initFile, request.shell);
	if (init.kind === "unusable") return init;
	switch (request.shell.kind) {
		case "session":
			return sessionShell(request, init.lines);
		case "explicit":
			return explicitShell(request.shell.shell, request, init.lines);
	}
}
