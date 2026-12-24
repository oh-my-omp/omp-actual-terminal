import { z } from "@oh-my-pi/omptype/zod";
import type { ExtensionAPI, ExtensionTheme, ToolDefinition, ToolRenderResultOptions, TruncationResult } from "@oh-my-pi/pi-coding-agent";
import type { BashToolDetails } from "@oh-my-pi/pi-coding-agent/tools";
import type * as GhCache from "@oh-my-pi/pi-coding-agent/tools/gh-cache-invalidation";
import type { JSXNode } from "@oh-my-pi/pi-tui";
import { nativeRendering } from "@oh-my-pi/pi-tui";
import type * as ThemeRuntime from "@oh-my-pi/pi-tui/theme/runtime";
import { type AgentHost, loadAgentHost } from "./agent-run.ts";
import { formatWallTime } from "./format-time.ts";
import { element, nodeText } from "./nodes.ts";
import { tr } from "./omomp-shared/i18n.ts";
import { omompTool } from "./omomp-shared/tool-entry.ts";
import { sanitizeOutputText } from "./output-safety.ts";
import { loadPluginSettingsReader, type PluginSettingsReader } from "./plugin-settings.ts";
import { requireBunRuntime } from "./pty.ts";
import type { SessionStore } from "./session-store.ts";
import { loadShellHost, type ShellHost } from "./shell-host.ts";
import { loadStopHost, type StopHost } from "./stop-gate.ts";
import { loadTerminalHost, type TerminalHost } from "./terminal-host.ts";
import type { NoticeTimers } from "./terminal-notice.ts";
import type { TerminalAppearance } from "./terminal-screen.ts";
import { initializeTerminalUrls } from "./terminal-url.ts";
import type * as TernPluginInstall from "./tern-plugin-install.ts";
import type * as TernPluginRemoval from "./tern-plugin-removal.ts";
import { mountTerminalHud } from "./tern-terminal-hud.ts";
import { returnedAbnormally, truncationMarker } from "./tool-result.ts";

const TERN_PLUGIN_INSTALL_MODULE = "./tern-plugin-install.ts";
const TERN_PLUGIN_REMOVAL_MODULE = "./tern-plugin-removal.ts";

export interface ShellArgs {
	readonly command?: string;
	readonly cwd?: string;
}

export type ShellDetails = Pick<BashToolDetails, "exitCode" | "wallTimeMs" | "async"> & { readonly terminalId?: string };

export interface ShellResult {
	readonly content: Array<{ type: "text"; text: string }>;
	readonly details: ShellDetails;
	readonly isError: boolean;
}

type StreamedArgs<K extends string> = { readonly [P in K]?: unknown } | undefined;

function streamedArgs<K extends string>(args: unknown): StreamedArgs<K> {
	return typeof args === "object" ? (args ?? undefined) : undefined;
}

type ToolRenderResult = Parameters<NonNullable<ToolDefinition["renderResult"]>>[0];

type ShellHeadline = "command" | "description";

export interface ShellTool {
	readonly label: () => string;
	readonly headline: ShellHeadline;
}

interface ShellToolHooks {
	readonly renderCall: (args: unknown, options: ToolRenderResultOptions, theme?: ExtensionTheme) => JSXNode | undefined;
	readonly renderResult: (
		result: ToolRenderResult,
		options: ToolRenderResultOptions,
		theme?: ExtensionTheme,
		args?: unknown,
	) => JSXNode | undefined;
	readonly mergeCallAndResult: true;
}

export type ResultView =
	| { readonly kind: "streaming"; readonly output: string }
	| {
			readonly kind: "open";
			readonly output: string;
			readonly terminalId: string;
			readonly wallTimeMs: number | undefined;
			readonly marker: string | null;
	  }
	| {
			readonly kind: "exited";
			readonly output: string;
			readonly abnormal: boolean;
			readonly exitCode: number | undefined;
			readonly signal: string | undefined;
			readonly failure: string | undefined;
			readonly wallTimeMs: number | undefined;
			readonly marker: string | null;
	  }
	| {
			readonly kind: "killed";
			readonly output: string;
			readonly escalated: boolean;
			readonly failure: string | undefined;
			readonly wallTimeMs: number | undefined;
			readonly marker: string | null;
	  }
	| {
			readonly kind: "kill_failed";
			readonly output: string;
			readonly failure: string | undefined;
			readonly wallTimeMs: number | undefined;
			readonly marker: string | null;
	  }
	| { readonly kind: "message"; readonly text: string; readonly isError: boolean };

type UnknownRecord = Readonly<Record<string, unknown>>;

function recordOf(value: unknown): UnknownRecord | undefined {
	return typeof value === "object" && value !== null ? (value as UnknownRecord) : undefined;
}

function contentText(result: ToolRenderResult): string {
	return result.content
		.map((block) => (block.type === "text" ? block.text : ""))
		.filter((text) => text.length > 0)
		.join("\n");
}

function messageView(result: ToolRenderResult, isError: boolean): ResultView {
	return { kind: "message", text: sanitizeOutputText(contentText(result)), isError };
}

function optionalString(value: unknown): string | undefined {
	return typeof value === "string" && value.length > 0 ? sanitizeOutputText(value) : undefined;
}

function optionalNumber(value: unknown): number | undefined {
	return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

/**
 * A `details.truncation` value persisted by this plugin's own tool results,
 * parsed at the boundary against the host's `TruncationResult` contract
 * (required fields only; optional fields are read through the interface).
 */
function isTruncationResult(value: unknown): value is TruncationResult {
	return (
		typeof value === "object" &&
		value !== null &&
		"content" in value &&
		typeof value.content === "string" &&
		"totalLines" in value &&
		typeof value.totalLines === "number" &&
		"totalBytes" in value &&
		typeof value.totalBytes === "number"
	);
}

export function parseResultView(result: ToolRenderResult, isPartial: boolean): ResultView {
	const details = recordOf(result.details);
	if (details === undefined || typeof details.output !== "string") return messageView(result, result.isError === true);
	const output = sanitizeOutputText(details.output);
	if (isPartial) return { kind: "streaming", output };

	const wallSeconds = optionalNumber(details.wall_time_seconds);
	const wallTimeMs = wallSeconds === undefined ? undefined : wallSeconds * 1000;
	const marker = truncationMarker(
		isTruncationResult(details.truncation) ? details.truncation : undefined,
		typeof details.log_path === "string" ? details.log_path : undefined,
	);
	const failure = optionalString(details.failure_message);

	switch (details.operation) {
		case "bash":
		case "write_stdin": {
			const terminalId = optionalString(details.terminal_id);
			if (details.status === "running" && terminalId !== undefined) {
				return { kind: "open", output, terminalId, wallTimeMs, marker };
			}
			if (details.status === "exited") {
				const exitCode = optionalNumber(details.exit_code);
				const signal = optionalString(details.signal);
				return {
					kind: "exited",
					output,
					abnormal: returnedAbnormally({ status: "exited", exit_code: exitCode, signal, failure_message: failure }),
					exitCode,
					signal,
					failure,
					wallTimeMs,
					marker,
				};
			}
			break;
		}
		case "kill_session":
			if (details.status === "killed") {
				return { kind: "killed", output, escalated: details.escalated === true, failure, wallTimeMs, marker };
			}
			if (details.status === "kill_failed") {
				return { kind: "kill_failed", output, failure, wallTimeMs, marker };
			}
			break;
	}
	return messageView(result, result.isError === true);
}

function withNotices(output: string, notices: ReadonlyArray<string | null | undefined>): string {
	const present = notices.filter((notice): notice is string => Boolean(notice));
	if (present.length === 0) return output;
	const body = output.replace(/\n+$/, "");
	return body ? `${body}\n\n${present.join("\n")}` : present.join("\n");
}

function shellResult(text: string, details: ShellDetails, isError: boolean): ShellResult {
	return { content: [{ type: "text", text }], details, isError };
}

export function toShellResult(view: ResultView): ShellResult {
	switch (view.kind) {
		case "streaming":
			return shellResult(view.output, {}, false);
		case "open":
			return shellResult(withNotices(view.output, [view.marker]), { wallTimeMs: view.wallTimeMs, terminalId: view.terminalId }, false);
		case "exited":
			return shellResult(
				withNotices(view.output, [
					view.signal && tr(`[signal: ${view.signal}]`, `[信号：${view.signal}]`),
					view.failure && tr(`[failure: ${view.failure}]`, `[失败：${view.failure}]`),
					view.marker,
				]),
				{ exitCode: view.exitCode, wallTimeMs: view.wallTimeMs },
				view.abnormal,
			);
		case "killed":
			return shellResult(
				withNotices(view.output, [
					view.escalated ? tr("[escalated to SIGKILL]", "[已升级为 SIGKILL]") : null,
					view.failure && tr(`[failure: ${view.failure}]`, `[失败：${view.failure}]`),
					view.marker,
				]),
				{ wallTimeMs: view.wallTimeMs },
				false,
			);
		case "kill_failed":
			return shellResult(
				withNotices(view.output, [
					tr(`[kill failed: ${view.failure ?? "process still running"}]`, `[结束失败：${view.failure ?? "进程仍在运行"}]`),
					view.marker,
				]),
				{ wallTimeMs: view.wallTimeMs },
				true,
			);
		case "message":
			return shellResult(view.text, {}, view.isError);
	}
}

function base64ByteLength(b64: string): number {
	const compact = b64.replace(/\s+/g, "");
	const padding = compact.endsWith("==") ? 2 : compact.endsWith("=") ? 1 : 0;
	return Math.max(0, Math.floor((compact.length * 3) / 4) - padding);
}

function stringifyChars(chars: string): string {
	const escaped = chars
		// biome-ignore lint/suspicious/noControlCharactersInRegex: shows ETX as caret notation.
		.replace(/\x03/g, "^C")
		// biome-ignore lint/suspicious/noControlCharactersInRegex: shows EOT as caret notation.
		.replace(/\x04/g, "^D")
		// biome-ignore lint/suspicious/noControlCharactersInRegex: shows ESC as caret notation.
		.replace(/\x1b/g, "^[")
		.replace(/\n/g, "\\n")
		.replace(/\r/g, "\\r")
		.replace(/\t/g, "\\t");
	const safe = sanitizeOutputText(escaped);
	return safe.length > 40 ? `${safe.slice(0, 37)}…` : safe;
}

export function writeStdinShellArgs(args: StreamedArgs<"terminal_id" | "chars" | "chars_b64">): ShellArgs {
	const target = optionalString(args?.terminal_id) ?? "?";
	if (typeof args?.chars === "string" && args.chars.length > 0) {
		return { command: tr(`# stdin → ${target}: "${stringifyChars(args.chars)}"`, `# 输入 → ${target}：“${stringifyChars(args.chars)}”`) };
	}
	if (typeof args?.chars_b64 === "string" && args.chars_b64.length > 0) {
		const bytes = base64ByteLength(args.chars_b64);
		return { command: tr(`# stdin → ${target}: ${bytes} bytes`, `# 输入 → ${target}：${bytes} 字节`) };
	}
	return { command: tr(`# stdin → ${target}: (input required)`, `# 输入 → ${target}：（需要输入）`) };
}

export function killShellArgs(args: StreamedArgs<"terminal_id" | "signal">): ShellArgs {
	const target = optionalString(args?.terminal_id) ?? "?";
	const signal = optionalString(args?.signal) ?? "SIGTERM";
	return { command: tr(`# kill ${target} (${signal})`, `# 结束 ${target}（${signal}）`) };
}

const COLLAPSED_OUTPUT_LINES = 10;

function shellArgsOf(args: unknown): ShellArgs {
	const value = streamedArgs<"command" | "cwd">(args);
	return { command: optionalString(value?.command), cwd: optionalString(value?.cwd) };
}

function collapsedOutput(text: string, expanded: boolean): string {
	const body = text.replace(/\n+$/, "");
	if (expanded) return body;
	const lines = body.split("\n");
	return lines.length <= COLLAPSED_OUTPUT_LINES ? body : lines.slice(-COLLAPSED_OUTPUT_LINES).join("\n");
}

type CardOutcome =
	| { readonly kind: "running" }
	| { readonly kind: "terminal"; readonly terminalId: string }
	| { readonly kind: "background"; readonly jobId: string }
	| { readonly kind: "exited"; readonly exitCode: number; readonly failed: boolean }
	| { readonly kind: "failed" }
	| { readonly kind: "killed" };

function cardOutcome(result: ShellResult | undefined, options: ToolRenderResultOptions): CardOutcome {
	const terminalId = result?.details.terminalId;
	if (terminalId !== undefined) return { kind: "terminal", terminalId };
	const job = result?.details.async;
	if (job?.state === "running") return { kind: "background", jobId: job.jobId };
	if (result === undefined || options.isPartial) return { kind: "running" };
	const exitCode = result.details.exitCode;
	if (exitCode !== undefined) return { kind: "exited", exitCode, failed: exitCode !== 0 || result.isError };
	return result.isError ? { kind: "failed" } : { kind: "killed" };
}

interface StateWord {
	readonly word: string;
	readonly token: string;
}

function stateWord(outcome: CardOutcome): StateWord {
	switch (outcome.kind) {
		case "running":
			return { word: tr("running", "运行中"), token: "warning" };
		case "terminal":
			return { word: tr(`background · terminal ${outcome.terminalId}`, `后台 · 终端 ${outcome.terminalId}`), token: "warning" };
		case "background":
			return { word: tr(`background · job ${outcome.jobId}`, `后台 · 作业 ${outcome.jobId}`), token: "warning" };
		case "exited":
			return { word: tr(`exit ${outcome.exitCode}`, `退出 ${outcome.exitCode}`), token: outcome.failed ? "error" : "success" };
		case "failed":
			return { word: tr("failed", "失败"), token: "error" };
		case "killed":
			return { word: tr("killed", "已结束"), token: "muted" };
	}
}

function statusGlyph(outcome: CardOutcome): JSXNode | undefined {
	switch (outcome.kind) {
		case "running":
			return element("spinner", {});
		case "exited":
			return outcome.failed
				? element("icon", { name: "status.error", tone: "error" })
				: element("icon", { name: "status.success", tone: "success" });
		case "failed":
			return element("icon", { name: "status.error", tone: "error" });
		case "terminal":
		case "background":
		case "killed":
			return undefined;
	}
}

function summaryText(command: string | undefined): string {
	return command === undefined
		? "…"
		: nodeText(command)
				.replace(/\s*\n\s*/g, " ")
				.trim();
}

function headRow(tool: ShellTool, args: ShellArgs, outcome: CardOutcome): JSXNode {
	const glyph = statusGlyph(outcome);
	const label = element("text", { spans: [{ t: nodeText(tool.label()), s: "strong" }], wrap: "none" });
	const summary = element("text", { spans: [{ t: summaryText(args.command), s: "muted" }], wrap: "none", truncate: "end" });
	return element("row", { gap: "xs", children: glyph === undefined ? [label, summary] : [glyph, label, summary] });
}

function headlineNode(command: string | undefined, headline: ShellHeadline): JSXNode {
	const text = command === undefined ? "…" : nodeText(command);
	switch (headline) {
		case "command":
			return element("code", { lang: "bash", text: `$ ${text}` });
		case "description":
			return element("text", { spans: [{ t: text, s: "muted" }] });
	}
}

function footerNode(outcome: CardOutcome, wallTimeMs: number | undefined): JSXNode {
	const state = stateWord(outcome);
	const spans: Array<{ readonly t: string; readonly s?: string }> = [{ t: state.word, s: state.token }];
	if (wallTimeMs !== undefined) spans.push({ t: " · ", s: "muted" }, { t: formatWallTime(wallTimeMs), s: "muted" });
	return element("text", { spans });
}

export function shellCard(tool: ShellTool, args: ShellArgs, result: ShellResult | undefined, options: ToolRenderResultOptions): JSXNode {
	const outcome = cardOutcome(result, options);
	const output = result === undefined ? "" : collapsedOutput(contentText(result), options.expanded);
	const body: JSXNode[] = [];
	if (output.length > 0) body.push(element("ansi", { text: output }));
	body.push(footerNode(outcome, result?.details.wallTimeMs));
	if (nativeRendering()) {
		return element("col", { gap: "xs", children: [headlineNode(args.command, tool.headline), ...body] });
	}
	const unfolded = options.expanded && tool.headline === "command" ? [headlineNode(args.command, tool.headline)] : [];
	return element("col", { gap: "xs", children: [headRow(tool, args, outcome), ...unfolded, ...body] });
}

export function shellToolHooks(tool: ShellTool, adaptArgs: (args: unknown) => ShellArgs): ShellToolHooks {
	return {
		mergeCallAndResult: true,
		renderCall: (args, options) => shellCard(tool, adaptArgs(args), undefined, options),
		renderResult: (result, options, _theme, args) =>
			shellCard(tool, adaptArgs(args), toShellResult(parseResultView(result, options.isPartial)), options),
	};
}

function terminalArgsOf(args: unknown, result: ToolRenderResult): ShellArgs {
	const shown = shellArgsOf(args);
	return { ...shown, command: shown.command ?? optionalString(recordOf(result.details)?.command) };
}

function isTerminalResult(result: ToolRenderResult): boolean {
	return recordOf(result.details)?.operation === "bash";
}

function isTerminalCall(args: unknown): boolean {
	return streamedArgs<"pty">(args)?.pty === true;
}

const hostBashDetails = z.object({
	exitCode: z.number().optional(),
	wallTimeMs: z.number().optional(),
	async: z
		.object({
			state: z.enum(["running", "completed", "failed", "cancelled"]),
			jobId: z.string(),
			type: z.literal("bash"),
		})
		.optional(),
});

function hostDetails(value: unknown): ShellDetails {
	const parsed = hostBashDetails.safeParse(value);
	if (!parsed.success) return {};
	const details: ShellDetails = parsed.data;
	return details;
}

function ompShellResult(result: ToolRenderResult): ShellResult {
	const details = hostDetails(result.details);
	const isError = result.isError === true;
	const exitCode = details.exitCode ?? (isError ? undefined : 0);
	const job = details.async?.state === "running" ? details.async : undefined;
	return shellResult(
		sanitizeOutputText(contentText(result)),
		job === undefined ? { exitCode, wallTimeMs: details.wallTimeMs } : { exitCode, wallTimeMs: details.wallTimeMs, async: job },
		isError,
	);
}

export function bashToolHooks(label: () => string): ShellToolHooks {
	const tool: ShellTool = { label, headline: "command" };
	return {
		mergeCallAndResult: true,
		renderCall: (args, options) => {
			if (!isTerminalCall(args) && nativeRendering()) return undefined;
			return shellCard(tool, shellArgsOf(args), undefined, options);
		},
		renderResult: (result, options, _theme, args) => {
			if (isTerminalResult(result)) {
				return shellCard(tool, terminalArgsOf(args, result), toShellResult(parseResultView(result, options.isPartial)), options);
			}
			if (nativeRendering()) return undefined;
			return shellCard(tool, shellArgsOf(args), ompShellResult(result), options);
		},
	};
}

export const SHELL_PRESENTED_TOOLS = ["write_stdin", "kill_session"] as const;
type ShellPresentedTool = (typeof SHELL_PRESENTED_TOOLS)[number];

function isShellPresented(name: string): name is ShellPresentedTool {
	return (SHELL_PRESENTED_TOOLS as readonly string[]).includes(name);
}

export async function presentOnOmp(pi: ExtensionAPI): Promise<ExtensionAPI> {
	const presenters: Record<ShellPresentedTool, (label: () => string) => ShellToolHooks> = {
		write_stdin: (label) => shellToolHooks({ label, headline: "description" }, (args) => writeStdinShellArgs(streamedArgs(args))),
		kill_session: (label) => shellToolHooks({ label, headline: "description" }, (args) => killShellArgs(streamedArgs(args))),
	};
	const registerTool: ExtensionAPI["registerTool"] = (definition) => {
		const overrides = isShellPresented(definition.name)
			? { loadMode: "essential" as const, ...presenters[definition.name](() => definition.label) }
			: { loadMode: "essential" as const };
		const presented = Object.defineProperties(
			{},
			{ ...Object.getOwnPropertyDescriptors(definition), ...Object.getOwnPropertyDescriptors(overrides) },
		) as typeof definition & typeof overrides;
		pi.registerTool(omompTool(presented));
	};
	const wrapped: ExtensionAPI = Object.create(pi, { registerTool: { value: registerTool } });
	return wrapped;
}

export interface ActivateOptions {
	readonly invalidateGithubCache?: (command: string) => void;
	readonly timers?: NoticeTimers;
	readonly stopHost?: StopHost;
	readonly pluginSettings?: PluginSettingsReader;
	readonly shellHost?: ShellHost;
	readonly nativeToolHost?: ExtensionAPI;
}

export interface ActivatedExtension {
	readonly store: () => SessionStore;
	readonly kill: (id: string) => Promise<boolean>;
}

async function loadOmpAppearance(): Promise<() => TerminalAppearance> {
	const { currentTheme }: Partial<Pick<typeof ThemeRuntime, "currentTheme">> = await import("@oh-my-pi/pi-tui/theme/runtime");
	if (typeof currentTheme !== "function") {
		throw new Error("omp-actual-terminal: @oh-my-pi/pi-tui/theme/runtime lacks currentTheme");
	}
	return () => (currentTheme().dark ? "dark" : "light");
}

async function loadGithubCacheInvalidation(): Promise<(command: string) => void> {
	const { invalidateGithubCacheForBashCommand }: Partial<Pick<typeof GhCache, "invalidateGithubCacheForBashCommand">> = await import(
		"@oh-my-pi/pi-coding-agent/tools/gh-cache-invalidation"
	);
	if (typeof invalidateGithubCacheForBashCommand !== "function") {
		throw new Error("omp-actual-terminal: tools/gh-cache-invalidation lacks invalidateGithubCacheForBashCommand");
	}
	return invalidateGithubCacheForBashCommand;
}

export function withHostPresentation(
	activate: (
		pi: ExtensionAPI,
		appearance: () => TerminalAppearance,
		terminalHost: TerminalHost,
		agentHost: AgentHost,
		options: ActivateOptions,
	) => ActivatedExtension,
): (host: ExtensionAPI) => void | Promise<void> {
	return (host) => {
		if (!("arktype" in host)) {
			throw new Error("omp-actual-terminal only supports omp (oh-my-pi); the current host is not omp (missing arktype).");
		}
		requireBunRuntime();
		return Promise.all([
			presentOnOmp(host),
			loadOmpAppearance(),
			loadTerminalHost(),
			loadGithubCacheInvalidation(),
			loadStopHost(),
			loadPluginSettingsReader(),
			loadAgentHost(),
			loadShellHost(),
		]).then(async ([pi, appearance, terminalHost, invalidateGithubCache, stopHost, pluginSettings, agentHost, shellHost]) => {
			// The specifier
			// is non-literal so bundlers leave it deferred: inlining it would hoist
			// those imports into the bundle and fail module loading before the
			// host-admission checks above can reject a foreign host.
			const removal: typeof TernPluginRemoval = await import(TERN_PLUGIN_REMOVAL_MODULE);
			await removal.retireTernPlugin();
			const install: typeof TernPluginInstall = await import(TERN_PLUGIN_INSTALL_MODULE);
			await install.ensureTernPlugin();
			await initializeTerminalUrls();
			const activated = activate(pi, appearance, terminalHost, agentHost, {
				invalidateGithubCache,
				stopHost,
				pluginSettings,
				shellHost,
				nativeToolHost: host,
			});
			mountTerminalHud(pi, activated.store, activated.kill);
		});
	};
}
