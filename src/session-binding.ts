import type { ExtensionContext, Settings } from "@oh-my-pi/pi-coding-agent";
import { type AgentRef, type AsyncJobManagerApi, type BoundSession, jobManagerOf } from "./host-internals.ts";

/** Settings scope of a bound session; the host's own class, so `Setting.get(scope)` accepts it by identity. */
export type HostSettings = Settings;

export type SessionManager = ExtensionContext["sessionManager"];

export interface SessionRegistry {
	readonly lookup: (agentId: string) => BoundSession | undefined;
}

export type HostBindingState =
	| { readonly kind: "pending" }
	| { readonly kind: "unbound"; readonly reason: "no-registry-entry" | "identity-mismatch" }
	| { readonly kind: "bound"; readonly session: BoundSession; readonly agentId: string };

/** The part of the extension context the binding reads. */
export type BindingContext = {
	readonly agentId: AgentRef["id"] | undefined;
	readonly sessionManager: SessionManager;
};

export function bindingContext(ctx: Pick<ExtensionContext, "agent" | "sessionManager">): BindingContext {
	// A partial host context may carry no agent; the binding then stays unbound until one does.
	const agent: Partial<ExtensionContext["agent"]> | undefined = ctx.agent;
	const id = agent?.id;
	return { agentId: typeof id === "string" ? id : undefined, sessionManager: ctx.sessionManager };
}

export function bindSession(host: SessionRegistry, ctx: BindingContext): HostBindingState {
	const { agentId } = ctx;
	if (agentId === undefined) return { kind: "unbound", reason: "no-registry-entry" };
	const session = host.lookup(agentId);
	if (session === undefined) return { kind: "unbound", reason: "no-registry-entry" };
	if (session.sessionManager !== ctx.sessionManager) return { kind: "unbound", reason: "identity-mismatch" };
	return { kind: "bound", session, agentId };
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

export function jobsOf(binding: HostBindingState): AsyncJobManagerApi | undefined {
	switch (binding.kind) {
		case "pending":
		case "unbound":
			return undefined;
		case "bound":
			return jobManagerOf(binding.session);
	}
}
