import type * as Loader from "@oh-my-pi/pi-coding-agent/extensibility/plugins/loader";

export const PLUGIN_NAME = "omp-actual-terminal";

export type PluginSettingsReader = (cwd: string) => Promise<Readonly<Record<string, unknown>>>;

export const BACKEND_KEY = "backend";
export const STOP_KEY = "stop";
export const JUDGE_PROMPT_KEY = "judgePrompt";
export const NOTICE_TEMPLATE_KEY = "noticeTemplate";

export type SettingRead<T> =
	| { readonly kind: "ok"; readonly value: T }
	| { readonly kind: "invalid"; readonly key: string; readonly fallback: T };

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
