import type { ExtensionAPI, ExtensionContext } from "@oh-my-pi/pi-coding-agent";

import { terminalOpener } from "../src/terminal-opener.ts";

export interface OpenerSighting {
	readonly agentId: string;
	readonly event: "session_start" | "tool_call";
	readonly provided: boolean;
}

const sightingsSymbol = Symbol.for("omp-actual-terminal.test-opener-sightings");
const processGlobal = globalThis as typeof globalThis & { [sightingsSymbol]?: OpenerSighting[] };
processGlobal[sightingsSymbol] ??= [];
const sightings: OpenerSighting[] = processGlobal[sightingsSymbol];

export function openerSightings(agentId: string): readonly OpenerSighting[] {
	return sightings.filter((sighting) => sighting.agentId === agentId);
}

export default function (pi: ExtensionAPI): void {
	const look = (event: OpenerSighting["event"], ctx: ExtensionContext): void => {
		sightings.push({ agentId: ctx.agent.id, event, provided: terminalOpener(ctx) !== undefined });
	};
	pi.on("session_start", async (_event, ctx) => look("session_start", ctx));
	pi.on("tool_call", async (_event, ctx) => look("tool_call", ctx));
}
