import type { AgentToolResult, AgentToolUpdateCallback, ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import type { ProcessResultDetails, ProcessUpdateDetails } from "./tool-result.ts";

export interface TerminalLaunch {
	readonly command: readonly string[];
	readonly displayCommand: string;
	readonly title: string;
	readonly shell: string;
	readonly cwd: string;
	readonly env: NodeJS.ProcessEnv;
	readonly cols?: number;
	readonly rows?: number;
}

export interface TerminalObservation {
	readonly input?: string;
	readonly yieldTimeMs?: number;
	readonly signal: AbortSignal | undefined;
	readonly onUpdate: AgentToolUpdateCallback<ProcessUpdateDetails> | undefined;
}

export interface LaunchedTerminal {
	readonly id: string;
	observe(observation: TerminalObservation): Promise<AgentToolResult<ProcessResultDetails>>;
}

export interface TerminalOpener {
	open(launch: TerminalLaunch, signal: AbortSignal | undefined): Promise<LaunchedTerminal>;
}

type OpenerOf = (eventCtx: ExtensionContext) => TerminalOpener;

const openersSymbol = Symbol.for("omp-actual-terminal.openers");
const threadGlobal = globalThis as typeof globalThis & { [openersSymbol]?: Map<string, OpenerOf> };
threadGlobal[openersSymbol] ??= new Map();
const openers: Map<string, OpenerOf> = threadGlobal[openersSymbol];

export function provideOpener(agentId: string, openerOf: OpenerOf): () => void {
	openers.set(agentId, openerOf);
	return () => {
		if (openers.get(agentId) === openerOf) openers.delete(agentId);
	};
}

export function terminalOpener(eventCtx: ExtensionContext): TerminalOpener | undefined {
	return openers.get(eventCtx.agent.id)?.(eventCtx);
}
