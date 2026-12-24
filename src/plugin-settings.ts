import type * as Loader from "@oh-my-pi/pi-coding-agent/extensibility/plugins/loader";
import manifest from "../package.json";

export const PLUGIN_NAME = "omp-actual-terminal";

export type PluginSettingsReader = (cwd: string) => Promise<Readonly<Record<string, unknown>>>;

export const BACKEND_KEY = "backend";
export const GRACE_RECLAIM_KEY = "notice.graceReclaim";
export const STOP_KEY = "stop";
export const JUDGE_PROMPT_KEY = "judgePrompt";
export const NOTICE_TEMPLATE_KEY = "noticeTemplate";

export type SettingRead<T> =
	| { readonly kind: "ok"; readonly value: T }
	| { readonly kind: "invalid"; readonly key: string; readonly fallback: T };

export function parseGraceReclaim(settings: Readonly<Record<string, unknown>>): SettingRead<boolean> {
	const fallback = manifest.omp.settings[GRACE_RECLAIM_KEY].default;
	const raw = settings[GRACE_RECLAIM_KEY];
	if (raw === undefined) return { kind: "ok", value: fallback };
	return typeof raw === "boolean" ? { kind: "ok", value: raw } : { kind: "invalid", key: GRACE_RECLAIM_KEY, fallback };
}

export type TerminalBackend = "ghostty" | "tern";

export function parseBackend(settings: Readonly<Record<string, unknown>>): SettingRead<TerminalBackend> {
	const raw = settings[BACKEND_KEY];
	if (raw === undefined) return { kind: "ok", value: "ghostty" };
	return raw === "ghostty" || raw === "tern" ? { kind: "ok", value: raw } : { kind: "invalid", key: BACKEND_KEY, fallback: "ghostty" };
}

export async function loadPluginSettingsReader(): Promise<PluginSettingsReader> {
	const { getPluginSettings }: Partial<Pick<typeof Loader, "getPluginSettings">> = await import(
		"@oh-my-pi/pi-coding-agent/extensibility/plugins/loader"
	);
	if (typeof getPluginSettings !== "function") {
		throw new Error("omp-actual-terminal: extensibility/plugins/loader lacks getPluginSettings");
	}
	return async (cwd) => getPluginSettings(PLUGIN_NAME, cwd);
}
