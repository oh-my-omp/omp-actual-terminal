import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";

import { activate } from "../src/index.ts";
import { presentOnOmp } from "../src/omp-presentation.ts";
import { loadShellHost } from "../src/shell-host.ts";
import { loadTerminalHost, type TerminalHost } from "../src/terminal-host.ts";

const SEED_TIMED_OUT = /^\[timed out after \d+s\]\n$/;

function seedOnSlowMachine(seed: TerminalHost["seed"]): TerminalHost["seed"] {
	return async (request) => {
		for (;;) {
			try {
				return await seed(request);
			} catch (error) {
				if (!(error instanceof Error && SEED_TIMED_OUT.test(error.message))) throw error;
			}
		}
	};
}

export default async function (host: ExtensionAPI): Promise<void> {
	const [pi, terminalHost, shellHost] = await Promise.all([presentOnOmp(host), loadTerminalHost(), loadShellHost()]);
	activate(pi, () => "dark", { ...terminalHost, seed: seedOnSlowMachine(terminalHost.seed) }, { shellHost, nativeToolHost: host });
}
