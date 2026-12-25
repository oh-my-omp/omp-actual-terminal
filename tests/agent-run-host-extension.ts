import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";

import { loadAgentHost } from "../src/agent-run.ts";
import { activate } from "../src/index.ts";
import { presentOnOmp } from "../src/omp-presentation.ts";
import { loadShellHost } from "../src/shell-host.ts";
import { loadTerminalHost } from "../src/terminal-host.ts";

export default async function (host: ExtensionAPI): Promise<void> {
	const [pi, terminalHost, agentHost, shellHost] = await Promise.all([
		presentOnOmp(host),
		loadTerminalHost(),
		loadAgentHost(),
		loadShellHost(),
	]);
	activate(pi, () => "dark", terminalHost, agentHost, { shellHost, nativeToolHost: host });
}
