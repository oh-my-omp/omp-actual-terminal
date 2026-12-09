import type * as PiUtils from "@oh-my-pi/pi-utils";

export interface ShellHost {
	readonly isCmdShell: (shell: string) => boolean;
}

export const noShellHost: ShellHost = {
	isCmdShell: () => {
		throw new Error(
			"omp-actual-terminal: the activating host supplies no cmd.exe test; pass a ShellHost whose isCmdShell classifies an explicit shell",
		);
	},
};

export async function loadShellHost(): Promise<ShellHost> {
	const { procmgr }: Partial<Pick<typeof PiUtils, "procmgr">> = await import("@oh-my-pi/pi-utils");
	const isCmdShell = procmgr?.isCmdShell;
	if (typeof isCmdShell !== "function") {
		throw new Error("omp-actual-terminal: @oh-my-pi/pi-utils procmgr lacks isCmdShell(); requalify src/shell-host.ts for this omp version");
	}
	return { isCmdShell };
}
