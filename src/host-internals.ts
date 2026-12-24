import type { AsyncJobManagerApi } from "@oh-my-pi/pi-coding-agent/async/job-manager";
import type * as AgentLifecycleModule from "@oh-my-pi/pi-coding-agent/registry/agent-lifecycle";
import type { AgentLifecycleApi } from "@oh-my-pi/pi-coding-agent/registry/agent-lifecycle";
import type * as AgentRegistryModule from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import type { AgentRef, AgentRegistryApi } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import type * as AgentSessionModule from "@oh-my-pi/pi-coding-agent/session/agent-session";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { isLocalAgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session-handle";

export type { AgentLifecycleApi, AgentRef, AgentRegistryApi, AgentRegistryModule, AsyncJobManagerApi };

export type BoundSession = Pick<
	AgentSession,
	"settings" | "skills" | "getImageAttachments" | "asyncJobManager" | "sessionManager" | "getToolByName"
>;

const BOUND_SESSION_ACCESSORS = [
	"skills",
	"getImageAttachments",
	"asyncJobManager",
	"getToolByName",
] as const satisfies readonly (keyof BoundSession)[];

export function isBoundSession(session: AgentRef["session"] | null): session is AgentSession {
	return (
		typeof session === "object" &&
		session !== null &&
		isLocalAgentSession(session) &&
		"settings" in session &&
		"sessionManager" in session &&
		"skills" in session &&
		"getImageAttachments" in session &&
		"asyncJobManager" in session &&
		"getToolByName" in session
	);
}

export function jobManagerOf(session: BoundSession): AsyncJobManagerApi | undefined {
	return session.asyncJobManager;
}

export function importAgentRegistry(): Promise<typeof AgentRegistryModule> {
	return import("@oh-my-pi/pi-coding-agent/registry/agent-registry");
}

export function importAgentLifecycle(): Promise<typeof AgentLifecycleModule> {
	return import("@oh-my-pi/pi-coding-agent/registry/agent-lifecycle");
}

function importAgentSession(): Promise<typeof AgentSessionModule> {
	return import("@oh-my-pi/pi-coding-agent/session/agent-session");
}

export type HostConsole = {
	readonly keyBytes: (...args: unknown[]) => unknown;
	readonly gridFor: (...args: unknown[]) => unknown;
};

function hasFunction<K extends string>(value: unknown, key: K): value is Record<K, (...args: unknown[]) => unknown> {
	return (
		(typeof value === "object" || typeof value === "function") &&
		value !== null &&
		key in value &&
		typeof Reflect.get(value, key) === "function"
	);
}

export async function importHostConsole(): Promise<HostConsole | string> {
	const url = new URL("../ui/overlays/panels/pty-console.tsx", import.meta.resolve("@oh-my-pi/pi-coding-agent/session/agent-session"));
	const module: unknown = await import(url.href);
	if (!hasFunction(module, "ptyKeyBytes")) return "ui/overlays/panels/pty-console.tsx lacks ptyKeyBytes()";
	const model: unknown = Reflect.get(module, "PtyConsoleModel");
	if (!hasFunction(model, "gridFor")) return "ui/overlays/panels/pty-console.tsx lacks PtyConsoleModel.gridFor()";
	const keyBytes = module.ptyKeyBytes;
	const gridFor = model.gridFor;
	return {
		keyBytes: (...args) => Reflect.apply(keyBytes, undefined, args),
		gridFor: (...args) => Reflect.apply(gridFor, model, args),
	};
}

function globalOf(Class: unknown): unknown {
	return hasFunction(Class, "global") ? Class.global() : undefined;
}

function missingMembers(where: string, value: unknown, members: readonly string[]): string[] {
	return members.filter((member) => !hasFunction(value, member)).map((member) => `${where} lacks ${member}()`);
}

export async function missingHostInternals(): Promise<readonly string[]> {
	const [registryModule, lifecycleModule, sessionModule, hostConsole] = await Promise.all([
		importAgentRegistry(),
		importAgentLifecycle(),
		importAgentSession(),
		importHostConsole(),
	]);
	const registry = globalOf(registryModule.AgentRegistry);
	const lifecycle = globalOf(lifecycleModule.AgentLifecycleManager);
	const prototype: unknown = sessionModule.AgentSession.prototype;
	const missing: string[] = [];
	if (registry === undefined) missing.push("registry/agent-registry lacks AgentRegistry.global()");
	else missing.push(...missingMembers("AgentRegistry.global()", registry, ["get", "onChange"]));
	if (lifecycle === undefined) missing.push("registry/agent-lifecycle lacks AgentLifecycleManager.global()");
	else missing.push(...missingMembers("AgentLifecycleManager.global()", lifecycle, ["has", "isParking", "ensureLive"]));
	for (const accessor of BOUND_SESSION_ACCESSORS) {
		if (typeof prototype !== "object" || prototype === null || !(accessor in prototype)) missing.push(`AgentSession lacks ${accessor}`);
	}
	if (typeof hostConsole === "string") missing.push(hostConsole);
	return missing;
}
