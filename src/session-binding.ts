import type { ExtensionContext, Settings } from "@oh-my-pi/pi-coding-agent";
import { type AgentRef, type BoundSession, jobManagerOf } from "./host-internals.ts";
import type { JobHost } from "./terminal-job.ts";

/** Settings scope of a bound session; the host's own class, so `Setting.get(scope)` accepts it by identity. */
export type HostSettings = Settings;

export type SessionManager = ExtensionContext["sessionManager"];

export interface RegisteredAgent {
	readonly parentId: AgentRef["parentId"];
	readonly session: BoundSession | undefined;
}

export interface SessionRegistry {
	readonly lookup: (agentId: string) => RegisteredAgent | undefined;
}

export type HostBindingState =
	| { readonly kind: "pending" }
	| { readonly kind: "unbound"; readonly reason: "no-registry-entry" | "identity-mismatch" }
	| {
			readonly kind: "bound";
			readonly session: BoundSession;
			readonly agentId: string;
			/** The root agent of the session's agent tree: it owns the session's terminal jobs. */
			readonly rootAgentId: string;
	  };

/** The part of the extension context the binding reads. */
export type BindingContext = {
	readonly agentId: AgentRef["id"] | undefined;
	readonly sessionManager: SessionManager;
};

/**
 * Terminals are jobs of the root agent: omp cancels a subagent's own jobs when its task ends, and a
 * subagent's terminal outlives that task.
 */
function rootAgentOf(host: SessionRegistry, agentId: string): string {
	let id = agentId;
	for (let parent = host.lookup(id)?.parentId; parent !== undefined; parent = host.lookup(id)?.parentId) id = parent;
	return id;
}

export function bindingContext(ctx: Pick<ExtensionContext, "agent" | "sessionManager">): BindingContext {
	// A partial host context may carry no agent; the binding then stays unbound until one does.
	const agent: Partial<ExtensionContext["agent"]> | undefined = ctx.agent;
	const id = agent?.id;
	return { agentId: typeof id === "string" ? id : undefined, sessionManager: ctx.sessionManager };
}

export function bindSession(host: SessionRegistry, ctx: BindingContext): HostBindingState {
	const { agentId } = ctx;
	if (agentId === undefined) return { kind: "unbound", reason: "no-registry-entry" };
	const session = host.lookup(agentId)?.session;
	if (session === undefined) return { kind: "unbound", reason: "no-registry-entry" };
	if (session.sessionManager !== ctx.sessionManager) return { kind: "unbound", reason: "identity-mismatch" };
	return { kind: "bound", session, agentId, rootAgentId: rootAgentOf(host, agentId) };
}

export function recheckBinding(binding: HostBindingState, ctx: BindingContext): HostBindingState {
	switch (binding.kind) {
		case "pending":
		case "unbound":
			return binding;
		case "bound":
			return binding.session.sessionManager === ctx.sessionManager ? binding : { kind: "unbound", reason: "identity-mismatch" };
	}
}

export function jobHostOf(binding: HostBindingState): JobHost | undefined {
	switch (binding.kind) {
		case "pending":
		case "unbound":
			return undefined;
		case "bound": {
			const manager = jobManagerOf(binding.session);
			return manager === undefined ? undefined : { manager, ownerId: binding.rootAgentId };
		}
	}
}
