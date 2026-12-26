import type {
	AgentToolResult,
	AgentToolUpdateCallback,
	Extension,
	ExtensionAgentIdentity,
	ExtensionContext,
	ExtensionEvent,
	ExtensionUIContext,
	SendMessageHandler,
} from "@oh-my-pi/pi-coding-agent";
import { BUILTIN_TOOLS, Settings, type ToolSession } from "@oh-my-pi/pi-coding-agent";
import { AsyncJobManager } from "@oh-my-pi/pi-coding-agent/async/job-manager";
import { ExtensionRuntime, loadExtensionFromFactory } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/loader";
import { createNoOpUIContext } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/noop-ui-context";
import type { ExtensionRuntime as RuntimeActions } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/types";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { type NormalizedCustomMessagePayload, normalizeCustomMessagePayload } from "@oh-my-pi/pi-coding-agent/session/transcript/messages";
import { EventBus } from "@oh-my-pi/pi-coding-agent/utils/event-bus";
import type { BashParams } from "../src/bash-tool.ts";
import {
	activate,
	type KillSessionDetails,
	type KillSessionParams,
	type ListSessionsDetails,
	type ListSessionsParams,
	type MonitorParams,
	type SetOnExitDetails,
	type SetOnExitParams,
	type TerminalStepsParams,
} from "../src/index.ts";
import { stubExtensionContext } from "../src/omomp-shared/host-stub.ts";
import type { ActivatedExtension } from "../src/omp-presentation.ts";
import type { PluginSettingsReader } from "../src/plugin-settings.ts";
import type { MonitorScriptResult } from "../src/script-result.ts";
import type { ShellHost } from "../src/shell-host.ts";
import type { StopHost } from "../src/stop-gate.ts";
import type { TerminalHost } from "../src/terminal-host.ts";
import { type NoticeTimers, parseNotices, type RenderedNotice } from "../src/terminal-notice.ts";
import { type RecordPlace, recordPlace } from "../src/terminal-record.ts";
import { readTerminal } from "../src/terminal-resource.ts";
import type { TerminalProjection } from "../src/terminal-screen.ts";
import type { ProcessResultDetails, ProcessUpdateDetails } from "../src/tool-result.ts";
import { type SessionTools, stubBoundSession, stubShellHost, stubTerminalHost } from "./stub-shell.ts";

export interface ToolContract {
	readonly bash: { readonly params: BashParams; readonly details: ProcessResultDetails };
	readonly terminal_steps: { readonly params: TerminalStepsParams; readonly details: ProcessResultDetails };
	readonly set_on_exit: { readonly params: SetOnExitParams; readonly details: SetOnExitDetails };
	readonly monitor: { readonly params: MonitorParams; readonly details: MonitorScriptResult };
	readonly kill_session: { readonly params: KillSessionParams; readonly details: KillSessionDetails };
	readonly list_sessions: { readonly params: ListSessionsParams; readonly details: ListSessionsDetails };
}

export type ToolName = keyof ToolContract;

export interface CallOptions {
	readonly signal?: AbortSignal;
	readonly onUpdate?: AgentToolUpdateCallback<ProcessUpdateDetails>;
	readonly toolCallId?: string;
}

export type ToolResult<D> = AgentToolResult<D> & { readonly details: D };

export interface SentMessage {
	readonly message: NormalizedCustomMessagePayload;
	readonly options: Parameters<SendMessageHandler>[1];
}

export interface Notification {
	readonly message: string;
	readonly type: Parameters<ExtensionUIContext["notify"]>[1];
}

export const MAIN_AGENT: ExtensionAgentIdentity = { kind: "main", id: "Main", name: "main", depth: 0 };

export function subagent(id: string): ExtensionAgentIdentity {
	return { kind: "sub", id, name: "task", depth: 1, parentId: MAIN_AGENT.id };
}

export interface HarnessOptions {
	readonly host?: Partial<TerminalHost>;
	readonly bound?: boolean;
	readonly sessionTools?: SessionTools;
	readonly jobs?: AsyncJobManager;
	readonly timers?: NoticeTimers;
	readonly stopHost?: StopHost;
	readonly pluginSettings?: PluginSettingsReader;
	readonly shellHost?: ShellHost;
	readonly agent?: ExtensionAgentIdentity;
	readonly cwd?: string;
	readonly hasUI?: boolean;
	readonly ui?: Partial<ExtensionUIContext>;
	readonly sessionManager?: SessionManager;
	readonly invokeTool?: ExtensionContext["invokeTool"];
	readonly deliver?: (send: () => void) => void;
	readonly endToolCalls?: boolean;
}

export interface Harness {
	readonly extension: Extension;
	readonly activated: ActivatedExtension;
	readonly jobs: AsyncJobManager;
	readonly events: EventBus;
	readonly context: ExtensionContext;
	readonly sessionManager: SessionManager;
	readonly sent: SentMessage[];
	readonly notifications: Notification[];
	readonly statuses: Map<string, string | undefined>;
	readonly widgets: string[];
	call<K extends ToolName>(
		name: K,
		params: ToolContract[K]["params"],
		options?: CallOptions,
	): Promise<ToolResult<ToolContract[K]["details"]>>;
	callUnchecked(name: ToolName, params: Readonly<Record<string, unknown>>, options?: CallOptions): Promise<AgentToolResult<unknown>>;
	emit(event: ExtensionEvent, context?: ExtensionContext): Promise<unknown[]>;
	contextFor(members: Partial<Pick<ExtensionContext, "sessionManager" | "agent" | "ui" | "hasUI" | "cwd">>): ExtensionContext;
	notices(): RenderedNotice[];
	readUrl(url: string): Promise<string>;
	writeUrl(url: string, content: string): Promise<AgentToolResult<unknown>>;
	start(): Promise<void>;
	shutdown(): Promise<void>;
}

function hasDetails<D>(result: AgentToolResult<D>): result is ToolResult<D> {
	return result.details !== undefined;
}

export function uiContext(overrides: Partial<ExtensionUIContext> = {}): ExtensionUIContext {
	const base = createNoOpUIContext(() => false);
	return {
		select: overrides.select ?? base.select,
		confirm: overrides.confirm ?? base.confirm,
		input: overrides.input ?? base.input,
		notify: overrides.notify ?? base.notify,
		onTerminalInput: overrides.onTerminalInput ?? base.onTerminalInput,
		rerenderMessage: overrides.rerenderMessage ?? base.rerenderMessage,
		refreshTranscript: overrides.refreshTranscript ?? base.refreshTranscript,
		getLinkClicksAvailable: overrides.getLinkClicksAvailable ?? base.getLinkClicksAvailable,
		setStatus: overrides.setStatus ?? base.setStatus,
		setWorkingMessage: overrides.setWorkingMessage ?? base.setWorkingMessage,
		setWidget: overrides.setWidget ?? base.setWidget,
		setFooter: overrides.setFooter ?? base.setFooter,
		setHeader: overrides.setHeader ?? base.setHeader,
		setTitle: overrides.setTitle ?? base.setTitle,
		custom: overrides.custom ?? base.custom,
		setEditorText: overrides.setEditorText ?? base.setEditorText,
		pasteToEditor: overrides.pasteToEditor ?? base.pasteToEditor,
		getEditorText: overrides.getEditorText ?? base.getEditorText,
		editor: overrides.editor ?? base.editor,
		addAutocompleteProvider: overrides.addAutocompleteProvider ?? base.addAutocompleteProvider,
		get theme() {
			return overrides.theme ?? base.theme;
		},
		getAllThemes: overrides.getAllThemes ?? base.getAllThemes,
		getTheme: overrides.getTheme ?? base.getTheme,
		setTheme: overrides.setTheme ?? base.setTheme,
		getToolsExpanded: overrides.getToolsExpanded ?? base.getToolsExpanded,
		setToolsExpanded: overrides.setToolsExpanded ?? base.setToolsExpanded,
	};
}

export async function createHarness(options: HarnessOptions = {}): Promise<Harness> {
	const cwd = options.cwd ?? process.cwd();
	const sessionManager = options.sessionManager ?? SessionManager.inMemory(cwd);
	const jobs = options.jobs ?? new AsyncJobManager({ maxRunningJobs: 100 });
	const agent = options.agent ?? MAIN_AGENT;
	const terminalHost = stubTerminalHost(
		options.host,
		options.bound === false ? undefined : stubBoundSession(sessionManager, jobs, options.sessionTools),
	);
	const sent: SentMessage[] = [];
	const notifications: Notification[] = [];
	const statuses = new Map<string, string | undefined>();
	const widgets: string[] = [];
	const ui = uiContext({
		notify: (message, type) => notifications.push({ message, type }),
		setStatus: (key, text) => statuses.set(key, text),
		setWidget: (key) => widgets.push(key),
		...options.ui,
	});
	const deliver = options.deliver ?? ((send) => send());
	const contextFor: Harness["contextFor"] = (members) =>
		stubExtensionContext({
			ui: members.ui ?? ui,
			hasUI: members.hasUI ?? options.hasUI ?? false,
			cwd: members.cwd ?? cwd,
			sessionManager: members.sessionManager ?? sessionManager,
			agent: members.agent ?? agent,
			model: undefined,
			invokeTool: options.invokeTool,
		});
	const context = contextFor({});
	const runtime: RuntimeActions = new ExtensionRuntime();
	runtime.sendMessage = (message, sendOptions) =>
		deliver(() => sent.push({ message: normalizeCustomMessagePayload(message), options: sendOptions }));
	runtime.getActiveTools = () => ["bash"];
	runtime.setActiveTools = async () => {};
	const events = new EventBus();
	let activated: ActivatedExtension | undefined;
	const extension = await loadExtensionFromFactory(
		(api) => {
			activated = activate(api, () => "dark", terminalHost, {
				timers: options.timers,
				stopHost: options.stopHost,
				pluginSettings: options.pluginSettings,
				shellHost: options.shellHost ?? stubShellHost,
			});
		},
		cwd,
		events,
		runtime,
		"omp-actual-terminal",
	);
	if (activated === undefined) throw new Error("omp-actual-terminal did not activate");
	let calls = 0;
	const registered = (name: ToolName) => {
		const tool = extension.tools.get(name);
		if (tool === undefined) throw new Error(`omp-actual-terminal registered no ${name} tool`);
		return tool.definition;
	};
	const emit: Harness["emit"] = async (event, eventContext = context) => {
		const results: unknown[] = [];
		for (const handler of extension.handlers.get(event.type) ?? []) results.push(await handler(event, eventContext));
		return results;
	};
	const execute = async (name: ToolName, params: unknown, callOptions: CallOptions) => {
		const toolCallId = callOptions.toolCallId ?? `call-${++calls}`;
		const definition = registered(name);
		try {
			const result = await definition.execute(toolCallId, params, callOptions.signal, callOptions.onUpdate, context);
			if (options.endToolCalls === true) {
				await emit({ type: "tool_execution_end", toolCallId, toolName: name, result, isError: result.isError === true });
			}
			return result;
		} catch (error) {
			if (options.endToolCalls === true) {
				const text = error instanceof Error ? error.message : String(error);
				await emit({
					type: "tool_execution_end",
					toolCallId,
					toolName: name,
					result: { content: [{ type: "text", text }] },
					isError: true,
				});
			}
			throw error;
		}
	};
	const call = async <K extends ToolName>(
		name: K,
		params: ToolContract[K]["params"],
		callOptions: CallOptions = {},
	): Promise<ToolResult<ToolContract[K]["details"]>> => {
		const result: AgentToolResult<ToolContract[K]["details"]> = await execute(name, params, callOptions);
		if (!hasDetails(result)) throw new Error(`${name} returned no details`);
		return result;
	};
	const toolSession: ToolSession = {
		cwd,
		hasUI: false,
		getSessionFile: () => null,
		getSessionSpawns: () => null,
		getArtifactsDir: () => sessionManager.getArtifactsDir(),
		getAgentId: () => agent.id,
		settings: Settings.isolated({}),
	};
	return {
		extension,
		activated,
		jobs,
		events,
		context,
		sessionManager,
		sent,
		notifications,
		statuses,
		widgets,
		call,
		callUnchecked: (name, params, callOptions = {}) => execute(name, params, callOptions),
		emit,
		contextFor,
		notices: () => sent.flatMap((entry) => parseNotices(entry.message.details) ?? []),
		readUrl: async (url) => {
			const read = await BUILTIN_TOOLS.read(toolSession);
			if (read === null) throw new Error("omp has no read tool");
			return textOf(await read.execute(`read-${++calls}`, { path: url }));
		},
		writeUrl: async (url, content) => {
			const write = await BUILTIN_TOOLS.write(toolSession);
			if (write === null) throw new Error("omp has no write tool");
			return write.execute(`write-${++calls}`, { path: url, content });
		},
		start: async () => {
			await emit({ type: "session_start" });
		},
		shutdown: async () => {
			await emit({ type: "session_shutdown" });
		},
	};
}

export const memoryRecords = (): RecordPlace => recordPlace(null, "");

export async function projectionAt(url: string): Promise<TerminalProjection> {
	const reading = await readTerminal(memoryRecords(), url.slice("term://".length));
	if (reading.kind === "cut_off") throw new Error(`${url} has no saved screen`);
	return reading.projection;
}

export async function waitFor(condition: () => boolean | Promise<boolean>, timeoutMs = 30_000): Promise<boolean> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (await condition()) return true;
		await Bun.sleep(25);
	}
	return condition();
}

export function textOf(result: AgentToolResult<unknown>): string {
	return result.content.map((block) => (block.type === "text" ? block.text : "")).join("");
}
