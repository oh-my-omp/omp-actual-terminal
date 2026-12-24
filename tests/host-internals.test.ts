import { strict as assert } from "node:assert";
import { describe, it } from "node:test";
import { missingHostInternals } from "../src/host-internals.ts";
import { describeProbeGaps, type MemberKind, probeMembers } from "../src/omomp-shared/host-probe.ts";

type Expected = Readonly<Record<string, MemberKind>>;

function gaps(owner: string, target: unknown, expected: Expected): string[] {
	if ((typeof target !== "object" && typeof target !== "function") || target === null) {
		return [`${owner}: expected an object, found ${target === null ? "null" : typeof target}`];
	}
	const found = describeProbeGaps(owner, probeMembers(target, expected));
	return found === "" ? [] : [found];
}

const DYNAMIC_IMPORTS: readonly (readonly [string, () => Promise<string[]>])[] = [
	[
		"@oh-my-pi/pi-coding-agent/registry/agent-registry",
		async () => {
			const module = await import("@oh-my-pi/pi-coding-agent/registry/agent-registry");
			return [
				...gaps("registry/agent-registry", module, { AgentRegistry: "function" }),
				...gaps("AgentRegistry", module.AgentRegistry, { global: "function" }),
			];
		},
	],
	[
		"@oh-my-pi/pi-coding-agent/registry/agent-lifecycle",
		async () => {
			const module = await import("@oh-my-pi/pi-coding-agent/registry/agent-lifecycle");
			return [
				...gaps("registry/agent-lifecycle", module, { AgentLifecycleManager: "function" }),
				...gaps("AgentLifecycleManager", module.AgentLifecycleManager, { global: "function" }),
			];
		},
	],
	[
		"@oh-my-pi/pi-coding-agent/session/agent-session",
		async () =>
			gaps("session/agent-session", await import("@oh-my-pi/pi-coding-agent/session/agent-session"), { AgentSession: "function" }),
	],
	[
		"@oh-my-pi/pi-tui/theme/runtime",
		async () => gaps("pi-tui/theme/runtime", await import("@oh-my-pi/pi-tui/theme/runtime"), { currentTheme: "function" }),
	],
	[
		"@oh-my-pi/pi-coding-agent/tools/gh-cache-invalidation",
		async () =>
			gaps("tools/gh-cache-invalidation", await import("@oh-my-pi/pi-coding-agent/tools/gh-cache-invalidation"), {
				invalidateGithubCacheForBashCommand: "function",
			}),
	],
	[
		"@oh-my-pi/pi-coding-agent/extensibility/plugins/loader",
		async () =>
			gaps("extensibility/plugins/loader", await import("@oh-my-pi/pi-coding-agent/extensibility/plugins/loader"), {
				getPluginSettings: "function",
			}),
	],
	[
		"@oh-my-pi/pi-utils",
		async () => {
			const module = await import("@oh-my-pi/pi-utils");
			return [
				...gaps("pi-utils", module, { getAgentDir: "function", procmgr: "object" }),
				...gaps("procmgr", module.procmgr, { isCmdShell: "function" }),
			];
		},
	],
	[
		"@oh-my-pi/pi-coding-agent/judgment",
		async () =>
			gaps("judgment", await import("@oh-my-pi/pi-coding-agent/judgment"), {
				resolveJudge: "function",
				journalJudgmentUsage: "function",
				sharedJudgmentCache: "function",
				kindOf: "function",
			}),
	],
	[
		"@oh-my-pi/pi-coding-agent/config/model-resolver",
		async () =>
			gaps("config/model-resolver", await import("@oh-my-pi/pi-coding-agent/config/model-resolver"), { resolveRoleChain: "function" }),
	],
	[
		"@oh-my-pi/pi-coding-agent/config/model-roles",
		async () => gaps("config/model-roles", await import("@oh-my-pi/pi-coding-agent/config/model-roles"), { roleCandidatePool: "function" }),
	],
	[
		"@oh-my-pi/pi-ai",
		async () => {
			const module = await import("@oh-my-pi/pi-ai");
			const levels = Array.isArray(module.THINKING_EFFORTS) ? [] : ["pi-ai.THINKING_EFFORTS: expected an array"];
			return [...gaps("pi-ai", module, { completeSimple: "function", THINKING_EFFORTS: "object" }), ...levels];
		},
	],
	[
		"@oh-my-pi/pi-coding-agent/config/settings",
		async () => gaps("config/settings", await import("@oh-my-pi/pi-coding-agent/config/settings"), { settings: "object" }),
	],
	[
		"@oh-my-pi/pi-coding-agent/exec/bash-executor",
		async () => gaps("exec/bash-executor", await import("@oh-my-pi/pi-coding-agent/exec/bash-executor"), { executeBash: "function" }),
	],
	[
		"@oh-my-pi/pi-coding-agent/exec/settings",
		async () => {
			const module = await import("@oh-my-pi/pi-coding-agent/exec/settings");
			return [
				...gaps("exec/settings", module, { cfgBashGitGuard: "object" }),
				...gaps("cfgBashGitGuard", module.cfgBashGitGuard, { get: "function" }),
			];
		},
	],
	[
		"@oh-my-pi/pi-coding-agent/exec/non-interactive-env",
		async () =>
			gaps("exec/non-interactive-env", await import("@oh-my-pi/pi-coding-agent/exec/non-interactive-env"), {
				buildNonInteractiveEnv: "function",
			}),
	],
	[
		"@oh-my-pi/pi-coding-agent/exec/shell-process",
		async () =>
			gaps("exec/shell-process", await import("@oh-my-pi/pi-coding-agent/exec/shell-process"), {
				shellProcessCommand: "function",
				shellMounts: "function",
			}),
	],
	[
		"@oh-my-pi/pi-coding-agent/internal-urls/router",
		async () => {
			const module = await import("@oh-my-pi/pi-coding-agent/internal-urls/router");
			return [
				...gaps("internal-urls/router", module, { InternalUrlRouter: "function" }),
				...gaps("InternalUrlRouter", module.InternalUrlRouter, { instance: "function" }),
			];
		},
	],
	[
		"@oh-my-pi/pi-coding-agent/internal-urls/url-filesystem",
		async () =>
			gaps("internal-urls/url-filesystem", await import("@oh-my-pi/pi-coding-agent/internal-urls/url-filesystem"), {
				InternalUrlFilesystem: "function",
				UrlFsError: "function",
			}),
	],
	[
		"@oh-my-pi/pi-coding-agent/subprocess/worker-client",
		async () =>
			gaps("subprocess/worker-client", await import("@oh-my-pi/pi-coding-agent/subprocess/worker-client"), {
				resolveCliEntryCmd: "function",
			}),
	],
	[
		"@oh-my-pi/pi-coding-agent/task/settings",
		async () => gaps("task/settings", await import("@oh-my-pi/pi-coding-agent/task/settings"), { ovnfsCommand: "function" }),
	],
	[
		"@oh-my-pi/pi-coding-agent/tools/settings",
		async () => {
			const module = await import("@oh-my-pi/pi-coding-agent/tools/settings");
			return [
				...gaps("tools/settings", module, { cfgLaunchEnabled: "object" }),
				...gaps("cfgLaunchEnabled", module.cfgLaunchEnabled, { get: "function" }),
			];
		},
	],
	[
		"@oh-my-pi/pi-coding-agent/config/registry",
		async () => {
			const module = await import("@oh-my-pi/pi-coding-agent/config/registry");
			const found = gaps("config/registry", module, { lookup: "function" });
			if (found.length > 0) return found;
			return module.lookup("spotlight.experiment.enabled") === undefined
				? ["config/registry has no spotlight.experiment.enabled setting"]
				: [];
		},
	],
	["@oh-my-pi/pi-natives", async () => gaps("pi-natives", await import("@oh-my-pi/pi-natives"), { rasterizeSvg: "function" })],
	[
		"@oh-my-pi/pi-coding-agent/internal-urls",
		async () => {
			const module = await import("@oh-my-pi/pi-coding-agent/internal-urls");
			return [
				...gaps("internal-urls", module, { InternalUrlRouter: "function" }),
				...gaps("InternalUrlRouter", module.InternalUrlRouter, { instance: "function" }),
			];
		},
	],
];

describe("dynamic @oh-my-pi imports", () => {
	for (const [specifier, probe] of DYNAMIC_IMPORTS) {
		it(`${specifier} still exports every member the plugin loads from it`, async () => {
			assert.deepEqual(await probe(), []);
		});
	}
});

describe("host-internal references", () => {
	it("each module, instance and member the plugin reaches past the extension API still exists in the installed omp", async () => {
		assert.deepEqual(await missingHostInternals(), []);
	});
});
