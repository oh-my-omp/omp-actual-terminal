import { strict as assert } from "node:assert";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import type { Message, Context as ModelContext, ToolResultMessage } from "@oh-my-pi/pi-ai";
import { registerCustomApi, unregisterCustomApis } from "@oh-my-pi/pi-ai/api-registry";
import { createMockModel, type MockResponse } from "@oh-my-pi/pi-ai/providers/mock";
import { Settings } from "@oh-my-pi/pi-coding-agent";
import { AsyncJobManager } from "@oh-my-pi/pi-coding-agent/async/job-manager";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { importExtensionModule } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/loader";
import { InternalUrlRouter } from "@oh-my-pi/pi-coding-agent/internal-urls";
import { AgentLifecycleManager } from "@oh-my-pi/pi-coding-agent/registry/agent-lifecycle";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { type ExecutorOptions, runSubagentFollowUpTurn, runSubprocess } from "@oh-my-pi/pi-coding-agent/task/executor";
import type { SingleResult } from "@oh-my-pi/pi-coding-agent/task/task-details";
import type { AgentDefinition } from "@oh-my-pi/pi-coding-agent/task/types";
import { IS_WINDOWS } from "../src/shell.ts";
import { readRecord, recordPlace } from "../src/terminal-record.ts";
import { initializeTerminalUrls } from "../src/terminal-url.ts";
import { waitFor } from "./harness.ts";

const EXTENSION_PATH = fileURLToPath(new URL("./agent-run-host-extension.ts", import.meta.url));
const MODEL_PROVIDER = "hostproof";
const MODEL_API = "hostproof-mock";
const MODEL_ID = "scripted";
const MODEL = `${MODEL_PROVIDER}/${MODEL_ID}`;
const OUTPUT_SCHEMA = {
	type: "object",
	properties: { ok: { type: "boolean" } },
	required: ["ok"],
};
const YIELD_DONE: MockResponse = {
	content: [{ type: "toolCall", name: "yield", arguments: { data: { ok: true } } }],
};

interface ScriptState {
	calls: number;
	terminalId: string | undefined;
	terminalCwd: string | undefined;
	pids: readonly number[];
	writeOutput: string;
	reminders: string[];
	ready: PromiseWithResolvers<void>;
	readonly jobs: AsyncJobManager;
}

interface HostRun {
	readonly agentId: string;
	readonly artifactsDir: string;
	readonly isolatedDir: string;
	readonly jobs: AsyncJobManager;
	readonly state: ScriptState;
	readonly result: Promise<SingleResult>;
	readonly abort: () => void;
}

function alive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
}

const gone = (pid: number): Promise<boolean> => waitFor(() => !alive(pid), 5000);

function textOfMessage(message: Message): string {
	if (message.role === "assistant") return "";
	const content = message.content;
	if (typeof content === "string") return content;
	return content
		.filter((block): block is Extract<(typeof content)[number], { type: "text" }> => block.type === "text")
		.map((block) => block.text)
		.join("\n");
}

function toolResults(context: ModelContext, toolName: string): ToolResultMessage[] {
	return context.messages.filter((message): message is ToolResultMessage => message.role === "toolResult" && message.toolName === toolName);
}

function bashField(context: ModelContext, field: "job_id" | "cwd"): string | undefined {
	const results = toolResults(context, "bash");
	const last = results[results.length - 1];
	if (last === undefined) return undefined;
	const text = textOfMessage(last);
	return new RegExp(`^${field}: (.+)$`, "m").exec(text)?.[1];
}

function lastReminderText(context: ModelContext): string {
	for (let index = context.messages.length - 1; index >= 0; index--) {
		const message = context.messages[index];
		if (message?.role === "developer") return textOfMessage(message);
	}
	return "";
}

function livePids(jobs: AsyncJobManager): number[] {
	return jobs
		.getAllJobs()
		.flatMap((job) => job.process?.pids() ?? [])
		.filter((pid) => pid > 0);
}

function agentDefinition(): AgentDefinition {
	return {
		name: "scripted",
		description: "A scripted subagent",
		systemPrompt: "Execute the assigned steps and call yield when finished.",
		tools: ["bash", "write_stdin"],
		model: [MODEL],
		source: "bundled",
	};
}

async function startOnHost(
	t: TestContext,
	script: (state: ScriptState, context: ModelContext) => MockResponse | Promise<MockResponse>,
	options: { isolated?: boolean; keepAlive?: boolean } = {},
): Promise<HostRun> {
	const root = await mkdtemp(join(tmpdir(), "omp-actual-terminal-host-"));
	const cwd = join(root, "cwd");
	const isolatedDir = join(root, "isolated");
	const artifactsDir = join(root, "artifacts");
	await mkdir(cwd);
	await mkdir(isolatedDir);
	await mkdir(artifactsDir);
	const settings = Settings.isolated({});
	const authStorage = await AuthStorage.create(":memory:");
	const registry = new ModelRegistry(authStorage, join(root, "models.yml"), {
		ignoreLocalModelConfig: true,
		cacheDbPath: join(root, "models.db"),
		settings,
	});
	const jobs = new AsyncJobManager({ maxRunningJobs: 100 });
	const agentId = `HostKid${crypto.randomUUID().slice(0, 8)}`;
	const state: ScriptState = {
		calls: 0,
		terminalId: undefined,
		terminalCwd: undefined,
		pids: [],
		writeOutput: "",
		reminders: [],
		ready: Promise.withResolvers<void>(),
		jobs,
	};
	const abortController = new AbortController();
	const mock = createMockModel({
		id: MODEL_ID,
		provider: MODEL_PROVIDER,
		handler: (context: ModelContext) => {
			state.calls++;
			return script(state, context);
		},
	});
	const apiSource = `agent-run-host-${crypto.randomUUID()}`;
	registerCustomApi(MODEL_API, (model, context, streamOptions) => mock.stream(model, context, streamOptions), apiSource);
	registry.registerProvider(MODEL_PROVIDER, {
		api: MODEL_API,
		baseUrl: "mock://",
		apiKey: "test-key",
		models: [
			{
				id: MODEL_ID,
				name: "Scripted Model",
				api: MODEL_API,
				input: ["text"],
				supportsTools: true,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
				contextWindow: 200_000,
				maxTokens: 8192,
			},
		],
	});
	const prepared = await importExtensionModule(EXTENSION_PATH, cwd);
	const runOptions: ExecutorOptions = {
		cwd,
		agent: agentDefinition(),
		task: "follow the script",
		index: 0,
		id: agentId,
		parentAgentId: "Main",
		modelRegistry: registry,
		settings,
		asyncJobManager: jobs,
		preloadedPreparedExtensions: [prepared],
		artifactsDir,
		outputSchema: OUTPUT_SCHEMA,
		signal: abortController.signal,
		enableIrc: false,
		enableLsp: false,
		enableMCP: false,
		noContextFiles: true,
		contextFiles: [],
		skills: [],
		promptTemplates: [],
		keepAlive: options.keepAlive ?? false,
		...(options.isolated ? { worktree: isolatedDir } : {}),
	};
	const run = runSubprocess(runOptions);
	t.after(async () => {
		abortController.abort();
		if (options.keepAlive) await AgentLifecycleManager.global().release(agentId);
		await jobs.dispose({ timeoutMs: 3000 });
		await Promise.race([run.catch(() => {}), Bun.sleep(3000)]);
		await rm(root, { recursive: true, force: true });
		registry.dispose();
		unregisterCustomApis(apiSource);
		const ref = AgentRegistry.global().get(agentId);
		if (ref !== undefined) AgentRegistry.global().unregister(agentId, ref);
	});
	return { agentId, artifactsDir, isolatedDir, jobs, state, result: run, abort: () => abortController.abort() };
}

function assertTerminalRunning(state: ScriptState): void {
	assert.ok(state.terminalId !== undefined, "bash returned a job_id");
	assert.ok(state.pids.length > 0, "the terminal's job lists a live process");
	assert.ok(state.pids.every(alive), `terminal processes alive: ${state.pids.join(", ")}`);
}

describe("a subagent running under omp's executor", { skip: IS_WINDOWS }, () => {
	before(async () => {
		InternalUrlRouter.resetForTests();
		await initializeTerminalUrls();
	});
	after(() => InternalUrlRouter.resetForTests());

	it("ends its terminal by the time the executor returns, with no handed-over job", { timeout: 20_000 }, async (t) => {
		const run = await startOnHost(t, (state, context) => {
			if (state.calls === 1) {
				return {
					content: [{ type: "toolCall", name: "bash", arguments: { command: "sleep 600", pty: true, yield_time_ms: 300 } }],
				};
			}
			state.terminalId = bashField(context, "job_id");
			state.pids = livePids(state.jobs);
			return YIELD_DONE;
		});
		const result = await run.result;
		assert.equal(result.exitCode, 0, result.stderr);
		assert.deepEqual(result.handedOffJobs ?? [], []);
		assert.ok(run.state.terminalId !== undefined);
		assert.ok(run.state.pids.length > 0);
		for (const pid of run.state.pids) assert.ok(await gone(pid), `terminal process ${pid} is gone`);
		assert.equal(run.jobs.getRunningJobs().length, 0, "the parent job manager holds no running terminal job");
		assert.equal(run.jobs.getAllJobs({ ownerId: run.agentId }).length, 0);
	});

	it("does not wait for the terminal in an isolated run", { timeout: 25_000 }, async (t) => {
		const run = await startOnHost(
			t,
			(state, context) => {
				if (state.calls === 1) {
					return {
						content: [{ type: "toolCall", name: "bash", arguments: { command: "sleep 600", pty: true, yield_time_ms: 300 } }],
					};
				}
				state.terminalId = bashField(context, "job_id");
				state.terminalCwd = bashField(context, "cwd");
				state.pids = livePids(state.jobs);
				return YIELD_DONE;
			},
			{ isolated: true },
		);
		const result = await run.result;
		assert.equal(result.exitCode, 0, result.stderr);
		assert.equal(run.state.terminalCwd, run.isolatedDir);
		const terminalId = run.state.terminalId;
		assert.ok(terminalId !== undefined);
		assert.ok(run.state.pids.length > 0);
		const records = recordPlace(join(run.artifactsDir, run.agentId), "");
		const closed = await waitFor(async () => (await readRecord(records, terminalId))?.state.kind === "closed", 5000);
		assert.ok(closed, "the terminal record reports its ending");
		const record = await readRecord(records, terminalId);
		assert.equal(record?.state.kind, "closed");
		assert.deepEqual(record?.state.kind === "closed" ? record.state.ending.cause : undefined, { kind: "run_ended" });
		const terminalRows = run.jobs
			.getAllJobs()
			.filter((job) => job.type === "extension" && job.process?.command === "sleep 600" && job.process.cwd === run.isolatedDir);
		assert.equal(terminalRows.length, 1);
		assert.equal(terminalRows[0]?.status, "cancelled");
		assert.match(terminalRows[0]?.resultText ?? "", /returned normally/);
		for (const pid of run.state.pids) assert.ok(await gone(pid), `terminal process ${pid} is gone`);
		assert.equal(run.jobs.getRunningJobs().length, 0);
	});

	it("keeps the same terminal usable after the host's reminder for a missing yield", { timeout: 25_000 }, async (t) => {
		const run = await startOnHost(t, (state, context) => {
			if (state.calls === 1) {
				return {
					content: [{ type: "toolCall", name: "bash", arguments: { command: "cat", pty: true, yield_time_ms: 300 } }],
				};
			}
			if (state.calls === 2) {
				state.terminalId = bashField(context, "job_id");
				state.pids = livePids(state.jobs);
				return { content: ["stopped without yielding"] };
			}
			if (state.calls === 3) {
				state.reminders.push(lastReminderText(context));
				return {
					content: [
						{
							type: "toolCall",
							name: "write_stdin",
							arguments: { job_id: state.terminalId, chars: "still here\r", yield_time_ms: 500 },
						},
					],
				};
			}
			const written = toolResults(context, "write_stdin");
			state.writeOutput = textOfMessage(written[written.length - 1]!);
			return YIELD_DONE;
		});
		const result = await run.result;
		assert.equal(result.exitCode, 0, result.stderr);
		assert.ok(run.state.terminalId !== undefined);
		assert.match(run.state.reminders[0] ?? "", /Reminder 1 of 3/);
		assert.match(run.state.writeOutput, /still here/);
		assert.ok(run.state.pids.length > 0);
		for (const pid of run.state.pids) assert.ok(await gone(pid), `terminal process ${pid} is gone`);
	});

	it("closes the terminal opened by a parked agent's follow-up turn", { timeout: 30_000 }, async (t) => {
		let firstTerminalId: string | undefined;
		let firstPids: readonly number[] = [];
		let followUpTerminalId: string | undefined;
		let followUpPids: readonly number[] = [];
		const run = await startOnHost(
			t,
			(state, context) => {
				if (state.calls === 1 || state.calls === 3) {
					return {
						content: [{ type: "toolCall", name: "bash", arguments: { command: "sleep 600", pty: true, yield_time_ms: 300 } }],
					};
				}
				if (state.calls === 2) {
					firstTerminalId = bashField(context, "job_id");
					firstPids = livePids(state.jobs);
					return YIELD_DONE;
				}
				followUpTerminalId = bashField(context, "job_id");
				followUpPids = livePids(state.jobs);
				return YIELD_DONE;
			},
			{ keepAlive: true },
		);
		const first = await run.result;
		assert.equal(first.exitCode, 0, first.stderr);
		assert.ok(firstTerminalId !== undefined);
		assert.ok(firstPids.length > 0);
		for (const pid of firstPids) assert.ok(await gone(pid), `initial terminal process ${pid} is gone`);
		await AgentLifecycleManager.global().park(run.agentId);
		assert.equal(AgentRegistry.global().get(run.agentId)?.status, "parked");
		const followUp = await runSubagentFollowUpTurn({
			id: run.agentId,
			agent: agentDefinition(),
			message: "open another terminal and yield",
			outputSchema: OUTPUT_SCHEMA,
		});
		assert.equal(followUp.exitCode, 0, followUp.stderr);
		assert.ok(followUpTerminalId !== undefined);
		assert.notEqual(followUpTerminalId, firstTerminalId);
		assert.ok(followUpPids.length > 0);
		for (const pid of followUpPids) assert.ok(await gone(pid), `follow-up terminal process ${pid} is gone`);
	});

	it("opens a terminal for a message that arrives after a hand-over while the agent's own job still runs", {
		timeout: 40_000,
	}, async (t) => {
		const terminal = (command: string): MockResponse => ({
			content: [{ type: "toolCall", name: "bash", arguments: { command, pty: true, yield_time_ms: 300 } }],
		});
		const outputs: string[] = [];
		const pidsOf = (jobs: AsyncJobManager, command: string): readonly number[] =>
			jobs.getAllJobs().flatMap((job) => (job.process?.command === command ? job.process.pids() : []));
		let firstPids: readonly number[] = [];
		let secondPids: readonly number[] = [];
		const run = await startOnHost(
			t,
			(state, context) => {
				switch (state.calls) {
					case 2:
						return terminal("sleep 601");
					case 3:
						firstPids = pidsOf(state.jobs, "sleep 601");
						return YIELD_DONE;
					case 4:
						return terminal("sleep 602");
					case 5:
						outputs.push(textOfMessage(toolResults(context, "bash").at(-1)!));
						secondPids = pidsOf(state.jobs, "sleep 602");
						return YIELD_DONE;
					default:
						return YIELD_DONE;
				}
			},
			{ keepAlive: true },
		);
		const first = await run.result;
		assert.equal(first.exitCode, 0, first.stderr);
		const refOf = () => AgentRegistry.global().get(run.agentId);
		const send = async (body: string): Promise<void> => {
			const session = refOf()?.session;
			assert.ok(session);
			assert.equal(
				await session.deliverIrcMessage({ id: crypto.randomUUID(), from: "Main", to: run.agentId, body, ts: Date.now() }),
				"woken",
			);
		};
		const ownJob = Promise.withResolvers<string>();
		run.jobs.register("bash", "long command", () => ownJob.promise, { ownerId: run.agentId });
		await send("open a terminal and yield");
		assert.ok(await waitFor(() => run.state.calls === 3 && refOf()?.session?.isStreaming === false, 10_000), `calls: ${run.state.calls}`);
		assert.equal(refOf()?.status, "running", "the job keeps the run open");
		assert.ok(firstPids.length > 0);

		await send("open another terminal and yield");
		assert.ok(await waitFor(() => outputs.length === 1, 10_000), `calls: ${run.state.calls}`);
		assert.match(outputs[0] ?? "", /^\[still running\]/);
		assert.ok(secondPids.length > 0);
		for (const pid of firstPids) assert.ok(await gone(pid), "the first terminal ended when the host accepted the first result");

		ownJob.resolve("done");
		for (const pid of secondPids) assert.ok(await gone(pid), "the second terminal ended with its run");
		assert.ok(await waitFor(() => refOf()?.status === "idle", 10_000), "the run closes once the job is done");
	});

	it("leaves no process when the run fails without yielding", { timeout: 25_000 }, async (t) => {
		const run = await startOnHost(t, (state, context) => {
			if (state.calls === 1) {
				return {
					content: [{ type: "toolCall", name: "bash", arguments: { command: "sleep 600", pty: true, yield_time_ms: 300 } }],
				};
			}
			state.terminalId = bashField(context, "job_id");
			state.pids = livePids(state.jobs);
			return { content: [], stopReason: "error", errorMessage: "scripted model failure" };
		});
		const result = await run.result;
		assert.notEqual(result.exitCode, 0, "the failed run reports a failure");
		assert.ok(run.state.terminalId !== undefined);
		assert.ok(run.state.pids.length > 0);
		for (const pid of run.state.pids) assert.ok(await gone(pid), `terminal process ${pid} is gone after the run failed`);
		assert.equal(run.jobs.getAllJobs({ ownerId: run.agentId }).length, 0);
	});

	it("leaves no process when the run is cancelled through its abort signal", { timeout: 20_000 }, async (t) => {
		const run = await startOnHost(t, (state, context) => {
			if (state.calls === 1) {
				return {
					content: [{ type: "toolCall", name: "bash", arguments: { command: "sleep 600", pty: true, yield_time_ms: 300 } }],
				};
			}
			state.terminalId = bashField(context, "job_id");
			state.pids = livePids(state.jobs);
			state.ready.resolve();
			return { content: ["waiting"], delayMs: 60_000 };
		});
		await Promise.race([
			run.state.ready.promise,
			Bun.sleep(15_000).then(() => {
				throw new Error("the run never reached the waiting turn");
			}),
		]);
		assertTerminalRunning(run.state);
		run.abort();
		const result = await run.result;
		assert.equal(result.aborted, true, result.stderr);
		for (const pid of run.state.pids) assert.ok(await gone(pid), `terminal process ${pid} is gone after abort`);
		assert.equal(run.jobs.getRunningJobs().length, 0);
	});
});
