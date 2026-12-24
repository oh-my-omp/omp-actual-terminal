import type * as Loader from "@oh-my-pi/pi-coding-agent/extensibility/plugins/loader";

export const PLUGIN_NAME = "omp-actual-terminal";

export type PluginSettingsReader = (cwd: string) => Promise<Readonly<Record<string, unknown>>>;

export const STOP_KEY = "stop";
export const JUDGE_PROMPT_KEY = "judgePrompt";
export const NOTICE_TEMPLATE_KEY = "noticeTemplate";

export async function loadPluginSettingsReader(): Promise<PluginSettingsReader> {
	const { getPluginSettings }: Partial<Pick<typeof Loader, "getPluginSettings">> = await import(
		"@oh-my-pi/pi-coding-agent/extensibility/plugins/loader"
	);
	if (typeof getPluginSettings !== "function") {
		throw new Error("omp-actual-terminal: extensibility/plugins/loader lacks getPluginSettings");
	}
	return async (cwd) => getPluginSettings(PLUGIN_NAME, cwd);
}
