import { Type } from "@oh-my-pi/omptype/typebox";
import { AsyncJobManager } from "@oh-my-pi/pi-coding-agent/async/job-manager";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import type { BoundSession } from "../src/host-internals.ts";
import type { ShellHost } from "../src/shell-host.ts";
import { type TerminalHost, terminalEnvFrom } from "../src/terminal-host.ts";

export const stubShellHost: ShellHost = {
	isCmdShell: (shell: string): boolean => /(^|[\\/])cmd(\.exe)?$/i.test(shell),
};

export function processEnv(): Record<string, string> {
	return Object.fromEntries(Object.entries(process.env).filter((entry): entry is [string, string] => entry[1] !== undefined));
}

function posixQuote(text: string): string {
	return `'${text.replaceAll("'", `'\\''`)}'`;
}

export function stubJobManager(maxRunningJobs = 100): AsyncJobManager {
	return new AsyncJobManager({ maxRunningJobs });
}

export function stubNativeBash(): NonNullable<ReturnType<BoundSession["getToolByName"]>> {
	return {
		name: "bash",
		label: "Bash",
		description: "stub bash",
		parameters: Type.Object({ command: Type.String() }),
		approval: () => "exec",
		formatApprovalDetails: () => [],
		execute: async () => {
			throw new Error("the stub bash runs nothing; the plugin reaches omp's bash through ctx.invokeTool");
		},
	};
}

export interface SessionTools {
	readonly settings: Settings;
	readonly bash: NonNullable<ReturnType<BoundSession["getToolByName"]>>;
}

export function stubBoundSession(
	sessionManager: SessionManager,
	jobs: AsyncJobManager = stubJobManager(),
	{ settings, bash }: SessionTools = { settings: Settings.isolated(), bash: stubNativeBash() },
): BoundSession {
	return {
		getToolByName: (name) => (name === "bash" ? bash : undefined),
		settings,
		sessionManager,
		skills: [],
		getImageAttachments: () => [],
		asyncJobManager: jobs,
	};
}

export function stubTerminalHost(overrides: Partial<TerminalHost> = {}, session?: BoundSession): TerminalHost {
	return {
		lookup: () => (session === undefined ? undefined : { parentId: undefined, session }),
		settings: session?.settings ?? Settings.isolated(),
		servicesEnabled: () => true,
		seed: async () => ({ env: processEnv(), script: "" }),
		mounts: async () => "",
		shellProcess: (spec) => ["bash", "-c", spec.source === undefined ? spec.command : `. ${posixQuote(spec.source)}\n${spec.command}`],
		terminalEnv: (exports) => terminalEnvFrom(exports, {}),
		urlPath: () => undefined,
		urlDirectory: async () => ({ kind: "unavailable", reason: "the stub host has no internal URLs" }),
		...overrides,
	};
}
