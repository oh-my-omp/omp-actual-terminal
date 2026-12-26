import { strict as assert } from "node:assert";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import type { Message, Context as ModelContext } from "@oh-my-pi/pi-ai";
import { registerCustomApi, unregisterCustomApis } from "@oh-my-pi/pi-ai/api-registry";
import { createMockModel, type MockResponse } from "@oh-my-pi/pi-ai/providers/mock";
import { Settings } from "@oh-my-pi/pi-coding-agent";
import { AsyncJobManager } from "@oh-my-pi/pi-coding-agent/async/job-manager";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { importExtensionModule } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/loader";
import type { PreparedExtension } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/types";
import { initializeExtensions } from "@oh-my-pi/pi-coding-agent/modes/runtime-init";
import { AgentLifecycleManager } from "@oh-my-pi/pi-coding-agent/registry/agent-lifecycle";
import { AgentRegistry, MAIN_AGENT_ID } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { createAgentSession } from "@oh-my-pi/pi-coding-agent/sdk";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { isLocalAgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session-handle";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { runSubagentFollowUpTurn, runSubprocess } from "@oh-my-pi/pi-coding-agent/task/executor";
import { createPersistedSubagentReviverFactory } from "@oh-my-pi/pi-coding-agent/task/persisted-revive";
import type { AgentDefinition } from "@oh-my-pi/pi-coding-agent/task/types";
import { presentationOrder } from "@oh-my-pi/pi-coding-agent/tools/builtin-names";
import { IS_WINDOWS } from "../src/shell.ts";
import { openerSightings } from "./opener-probe-extension.ts";

const PROVIDER = "hostproof";
const API = "hostproof-mock";
const MODEL_ID = "scripted";
const MODEL = `${PROVIDER}/${MODEL_ID}`;
const TERMINAL_TOOLS = ["kill_session", "list_sessions", "monitor", "set_on_exit", "terminal_steps"];
const OUTPUT_SCHEMA = { type: "object", properties: { ok: { type: "boolean" } }, required: ["ok"] };
const PLUGIN = fileURLToPath(new URL("./omp-host-extension.ts", import.meta.url));
const PROBE = fileURLToPath(new URL("./opener-probe-extension.ts", import.meta.url));

interface Request {
	readonly tools: readonly { readonly name: string; readonly description: string; readonly parameters: unknown }[];
	readonly registered: readonly string[];
	readonly answered: string | undefined;
}

function toolAnswer(message: Message | undefined): string | undefined {
	if (message?.role !== "toolResult") return undefined;
	const text = message.content.map((block) => (block.type === "text" ? block.text : "")).join("");
	return text.replace(/^\[took [\d.]+s\]\n/m, "");
}

interface Host {
	readonly root: string;
	readonly cwd: string;
	readonly settings: Settings;
	readonly authStorage: AuthStorage;
	readonly modelRegistry: ModelRegistry;
	readonly requests: Request[];
	readonly extensions: readonly PreparedExtension[];
	readonly agent: { id: string; finish: MockResponse };
}

function registeredTools(agentId: string): readonly string[] {
	const session = AgentRegistry.global().get(agentId)?.session;
	assert.ok(session && isLocalAgentSession(session));
	return session.getAllToolNames();
}

async function createHost(t: TestContext, plugin: boolean): Promise<Host> {
	const root = await mkdtemp(join(tmpdir(), "omp-actual-terminal-host-"));
	const cwd = join(root, "cwd");
	await mkdir(cwd);
	const settings = Settings.isolated({});
	const authStorage = await AuthStorage.create(":memory:");
	const modelRegistry = new ModelRegistry(authStorage, join(root, "models.yml"), {
		ignoreLocalModelConfig: true,
		cacheDbPath: join(root, "models.db"),
		settings,
	});
	const agent: Host["agent"] = { id: MAIN_AGENT_ID, finish: { content: ["done"] } };
	const requests: Request[] = [];
	const mock = createMockModel({
		id: MODEL_ID,
		provider: PROVIDER,
		handler: (context: ModelContext) => {
			const answered = toolAnswer(context.messages.at(-1));
			requests.push({
				tools: (context.tools ?? []).map(({ name, description, parameters }) => ({ name, description, parameters })),
				registered: registeredTools(agent.id),
				answered,
			});
			if (answered !== undefined) return agent.finish;
			return { content: [{ type: "toolCall", name: "bash", arguments: { command: "echo from-bash", pty: true } }] };
		},
	});
	const apiSource = `subagent-tools-${crypto.randomUUID()}`;
	registerCustomApi(API, (model, context, streamOptions) => mock.stream(model, context, streamOptions), apiSource);
	modelRegistry.registerProvider(PROVIDER, {
		api: API,
		baseUrl: "mock://",
		apiKey: "test-key",
		models: [
			{
				id: MODEL_ID,
				name: "Scripted Model",
				api: API,
				input: ["text"],
				supportsTools: true,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
				contextWindow: 200_000,
				maxTokens: 8192,
			},
		],
	});
	t.after(async () => {
		modelRegistry.dispose();
		unregisterCustomApis(apiSource);
		await rm(root, { recursive: true, force: true });
	});
	const extensions = await Promise.all((plugin ? [PLUGIN, PROBE] : [PROBE]).map((path) => importExtensionModule(path, cwd)));
	return { root, cwd, settings, authStorage, modelRegistry, requests, extensions, agent };
}

const BARE_SESSION = { enableLsp: false, enableMCP: false, contextFiles: [], skills: [], promptTemplates: [] };

async function mainSession(t: TestContext, host: Host): Promise<AgentSession> {
	const { session } = await createAgentSession({
		...BARE_SESSION,
		cwd: host.cwd,
		settings: host.settings,
		authStorage: host.authStorage,
		modelRegistry: host.modelRegistry,
		modelPattern: MODEL,
		sessionManager: SessionManager.create(host.cwd, join(host.root, "sessions")),
		preloadedPreparedExtensions: host.extensions,
		rules: [],
		slashCommands: [],
	});
	t.after(() => session.dispose());
	await initializeExtensions(session, {
		reportSendError: (_action, error) => assert.fail(error),
		reportRuntimeError: ({ error }) => assert.fail(error),
	});
	return session;
}

function definition(tools: AgentDefinition["tools"]): AgentDefinition {
	return {
		name: "scripted",
		description: "A scripted agent",
		systemPrompt: "Follow the script.",
		tools,
		model: [MODEL],
		source: "bundled",
	};
}

async function spawnSubagent(t: TestContext, host: Host, options: { tools?: string[]; isolated?: boolean } = {}) {
	const id = `Kid${crypto.randomUUID().slice(0, 8)}`;
	const agent = definition(options.tools);
	const jobs = new AsyncJobManager({ maxRunningJobs: 100 });
	const artifactsDir = join(host.root, "artifacts");
	const worktree = join(host.root, "worktree");
	await mkdir(artifactsDir);
	await mkdir(worktree);
	host.agent.id = id;
	host.agent.finish = { content: [{ type: "toolCall", name: "yield", arguments: { data: { ok: true } } }] };
	t.after(async () => {
		await AgentLifecycleManager.global().release(id);
		await jobs.dispose({ timeoutMs: 3000 });
	});
	const result = await runSubprocess({
		...BARE_SESSION,
		cwd: host.cwd,
		agent,
		task: "follow the script",
		index: 0,
		id,
		parentAgentId: MAIN_AGENT_ID,
		modelRegistry: host.modelRegistry,
		settings: host.settings,
		asyncJobManager: jobs,
		preloadedPreparedExtensions: host.extensions,
		artifactsDir,
		outputSchema: OUTPUT_SCHEMA,
		enableIrc: false,
		noContextFiles: true,
		keepAlive: options.isolated !== true,
		...(options.isolated ? { worktree } : {}),
	});
	assert.equal(result.exitCode, 0, result.stderr);
	const wake = async (): Promise<void> => {
		const followUp = await runSubagentFollowUpTurn({ id, agent, message: "again", outputSchema: OUTPUT_SCHEMA });
		assert.equal(followUp.exitCode, 0, followUp.stderr);
	};
	return { id, wake };
}

const SITUATIONS: Record<string, (t: TestContext, host: Host) => Promise<string>> = {
	"in its first run": async (t, host) => (await spawnSubagent(t, host, { tools: ["bash"] })).id,
	"without a tool list": async (t, host) => (await spawnSubagent(t, host)).id,
	"whose agent file names the terminal tools": async (t, host) => (await spawnSubagent(t, host, { tools: ["bash", ...TERMINAL_TOOLS] })).id,
	"in an isolated run": async (t, host) => (await spawnSubagent(t, host, { tools: ["bash"], isolated: true })).id,
	"parked and woken": async (t, host) => {
		const { id, wake } = await spawnSubagent(t, host, { tools: ["bash"] });
		await AgentLifecycleManager.global().park(id);
		assert.equal(AgentRegistry.global().get(id)?.status, "parked");
		await wake();
		return id;
	},
	"revived from its session file": async (t, host) => {
		const session = await mainSession(t, host);
		const { id, wake } = await spawnSubagent(t, host, { tools: ["bash", ...TERMINAL_TOOLS] });
		const registry = AgentRegistry.global();
		const lifecycle = AgentLifecycleManager.global();
		await lifecycle.park(id);
		const { sessionFile = null } = registry.get(id) ?? {};
		assert.ok(sessionFile !== null);
		await lifecycle.release(id);
		registry.unregister(id);
		registry.register({ id, displayName: id, kind: "sub", parentId: MAIN_AGENT_ID, session: null, sessionFile, status: "parked" });
		lifecycle.setPersistedSubagentReviverFactory(
			createPersistedSubagentReviverFactory({
				session,
				authStorage: host.authStorage,
				modelRegistry: host.modelRegistry,
				settings: host.settings,
				enableLsp: false,
			}),
			() => 0,
		);
		await wake();
		return id;
	},
};

describe("a subagent under omp's executor", { skip: IS_WINDOWS }, () => {
	for (const [situation, run] of Object.entries(SITUATIONS)) {
		it(`${situation} has the tools it has without the plugin, and no opener`, { timeout: 180_000 }, async (t) => {
			const without = await createHost(t, false);
			await run(t, without);
			const host = await createHost(t, true);
			const id = await run(t, host);
			assert.ok(host.requests.length >= 2);
			assert.ok(host.requests.some(({ answered }) => answered?.includes("from-bash")));
			for (const { tools, registered } of host.requests) {
				assert.ok(registered.includes("bash"));
				const offered = new Set([...registered, ...tools.map(({ name }) => name)]);
				assert.deepEqual(
					TERMINAL_TOOLS.filter((name) => offered.has(name)),
					[],
				);
			}
			assert.deepEqual(host.requests, without.requests);
			const sightings = openerSightings(id);
			assert.deepEqual(new Set(sightings.map(({ event }) => event)), new Set(["session_start", "tool_call"]));
			assert.deepEqual(
				sightings.filter(({ provided }) => provided),
				[],
			);
		});
	}
});

describe("the main agent without a UI", { skip: IS_WINDOWS }, () => {
	it("has the terminal tools from its first request on, in omp's order", { timeout: 180_000 }, async (t) => {
		const without = await createHost(t, false);
		await (await mainSession(t, without)).prompt("run it");
		const own = without.requests[0]?.tools.map(({ name }) => name) ?? [];
		assert.ok(own.includes("bash"));
		const expected = presentationOrder([...own, ...TERMINAL_TOOLS], new Set(own.filter((name) => name !== "bash")));

		const host = await createHost(t, true);
		const seen = openerSightings(MAIN_AGENT_ID).length;
		const session = await mainSession(t, host);
		const firstRequest = async (moment: string): Promise<void> => {
			host.requests.length = 0;
			await session.prompt("run it");
			const [first, second] = host.requests;
			assert.deepEqual(
				first?.tools.map(({ name }) => name),
				expected,
				moment,
			);
			assert.match(first?.tools.find(({ name }) => name === "bash")?.description ?? "", /pty: true/, moment);
			assert.match(second?.answered ?? "", /^job_id: [0-9a-f]{16}$[\s\S]*^from-bash$/m, moment);
		};
		await firstRequest("at the start");
		const [message] = session.getUserMessagesForBranching();
		assert.ok(message !== undefined);
		await session.branch(message.entryId);
		await firstRequest("after a branch");
		const { sessionFile } = session;
		assert.ok(sessionFile !== undefined);
		await session.newSession();
		await firstRequest("after /new");
		await session.switchSession(sessionFile);
		await firstRequest("after /resume");
		await session.foldHead(() => session.refreshSkillsAndCommands());
		await firstRequest("after /reload");

		const sightings = openerSightings(MAIN_AGENT_ID).slice(seen);
		assert.deepEqual(new Set(sightings.map(({ event }) => event)), new Set(["session_start", "tool_call"]));
		assert.ok(sightings.every(({ provided }) => provided));
	});
});
