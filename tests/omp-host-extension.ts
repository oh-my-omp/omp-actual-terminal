import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";

import { activate } from "../src/index.ts";
import { presentOnOmp } from "../src/omp-presentation.ts";
import { loadShellHost } from "../src/shell-host.ts";
import { loadTerminalHost } from "../src/terminal-host.ts";

export default async function (host: ExtensionAPI): Promise<void> {
	const [pi, terminalHost, shellHost] = await Promise.all([presentOnOmp(host), loadTerminalHost(), loadShellHost()]);
	activate(pi, () => "dark", terminalHost, { shellHost, nativeToolHost: host });
}
