import type * as PiAi from "@oh-my-pi/pi-ai";
import type { ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import type * as PiUtils from "@oh-my-pi/pi-utils";
import type * as SharedJudge from "./omomp-shared/shared-judge.ts";
import type * as SharedLlm from "./omomp-shared/shared-llm.ts";
import type { TodoReadResult } from "./omomp-shared/todo-read.ts";
import { fillTemplate, type JudgePromptField, type StopConfig } from "./stop-config.ts";
import type { ModelFailure } from "./stop-reasons.ts";
import type { StopInput, StopVerdict } from "./terminal-notice.ts";

const DETECT_DEADLINE_MS = 30_000;

const JUDGE_INSTRUCTIONS =
	"The state holds a coding agent's final response before it stopped, its todo list and the terminal notices waiting for it. Decide whether the response shows the task it was given is completely finished, so nothing in the notices needs the agent.";
const DONE_CRITERION = "The response reports the work finished and delivered, with nothing left to do, verify or wait for.";
const NOT_DONE_CRITERION =
	"The response says work remains, plans further steps, waits for a terminal, background job or the user, reports a failure it has not resolved, or is cut off.";
const LLM_SYSTEM_PROMPT = [
	"You decide whether a coding agent has completely finished its task, from its final response before it stopped.",
	`DONE: ${DONE_CRITERION}`,
	`NOT_DONE: ${NOT_DONE_CRITERION}`,
	"Answer with exactly DONE or NOT_DONE on the first line; one short reason may follow on the next line.",
].join("\n");

export interface StopHost {
	readonly getAgentDir: typeof PiUtils.getAgentDir;
	readonly openSharedJudge: typeof SharedJudge.openSharedJudge;
	readonly runSharedCompletion: typeof SharedLlm.runSharedCompletion;
	readonly lowEffort: PiAi.Effort;
}

function hostFunction<T>(value: T | undefined, name: string, from: string): T {
	if (typeof value !== "function") throw new Error(`omp-actual-terminal: ${from} lacks ${name}`);
	return value;
}

export async function loadStopHost(): Promise<StopHost> {
	const [utils, agentCore, sharedJudge, sharedLlm] = await Promise.all([
		import("@oh-my-pi/pi-utils"),
		import("@oh-my-pi/pi-agent-core"),
		import("./omomp-shared/shared-judge.ts"),
		import("./omomp-shared/shared-llm.ts"),
	]);
	const lowEffort = agentCore.ThinkingLevel.Low;
	return {
		getAgentDir: hostFunction(utils.getAgentDir, "getAgentDir", "@oh-my-pi/pi-utils"),
		openSharedJudge: hostFunction(sharedJudge.openSharedJudge, "openSharedJudge", "omomp-shared/shared-judge"),
		runSharedCompletion: hostFunction(sharedLlm.runSharedCompletion, "runSharedCompletion", "omomp-shared/shared-llm"),
		lowEffort,
	};
}

export function todoVerdict(todo: TodoReadResult): StopVerdict {
	switch (todo.kind) {
		case "unavailable":
		case "no_reply":
			return { kind: "undecided", cause: "unavailable", reason: { kind: "todo_unavailable" } };
		case "malformed":
			return { kind: "undecided", cause: "unavailable", reason: { kind: "todo_malformed", detail: todo.reason } };
		case "ok": {
			const { pending, in_progress, completed, abandoned } = todo.counts;
			if (pending + in_progress + completed + abandoned === 0) {
				return { kind: "undecided", cause: "unavailable", reason: { kind: "todo_empty" } };
			}
			return { kind: pending + in_progress === 0 ? "done" : "not_done", detector: "todo" };
		}
	}
}

function todoText(todo: TodoReadResult): string {
	switch (todo.kind) {
		case "unavailable":
		case "no_reply":
			return "(unavailable)";
		case "malformed":
			return `(malformed reply: ${todo.reason})`;
		case "ok": {
			const lines: string[] = [];
			if (todo.goal !== null) {
				lines.push(`objective: ${todo.goal.objective}`);
				lines.push(`measure: ${todo.goal.measure}`);
				lines.push(`done when: ${todo.goal.doneWhen}`);
			}
			const c = todo.counts;
			lines.push(`items: ${c.completed} completed, ${c.abandoned} abandoned, ${c.in_progress} in progress, ${c.pending} pending`);
			for (const item of todo.openItems) {
				lines.push(`open: ${item.phase}: ${item.title}${item.explanation === null ? "" : ` — ${item.explanation}`}`);
			}
			return lines.join("\n");
		}
	}
}

export function parseLlmAnswer(text: string): "done" | "not_done" | undefined {
	const head = (text.trim().split("\n")[0] ?? "").replace(/^[`*\s]+|[`*\s.]+$/g, "").toUpperCase();
	if (head === "DONE") return "done";
	if (head === "NOT_DONE" || head === "NOT DONE") return "not_done";
	return undefined;
}

async function runJudge(judge: PiAi.Judge, prompt: string, signal: AbortSignal): Promise<StopVerdict> {
	const result = await judge.judge(
		{
			state: prompt,
			questions: {
				finished: { type: "choice", instructions: JUDGE_INSTRUCTIONS, criteria: { done: DONE_CRITERION, not_done: NOT_DONE_CRITERION } },
			},
		},
		{ signal },
	);
	const finished = result.answers.finished;
	if (finished.choice === "done" || finished.choice === "not_done") return { kind: finished.choice, detector: "judge" };
	return { kind: "undecided", cause: "failed", reason: { kind: "judge_no_choice", payload: JSON.stringify(finished) } };
}

function toModelFailure(failure: SharedLlm.SharedCompletionFailure): ModelFailure {
	if (failure.reason === "unparseable answer") return { kind: "unparseable_answer", model: failure.model };
	return { kind: "external_error", model: failure.model, detail: failure.reason };
}

export interface StopDetectorDeps {
	readonly host: StopHost;
	readonly extensionCtx: () => ExtensionContext | undefined;
	readonly readTodo: () => TodoReadResult;
}

export async function detectStop(deps: StopDetectorDeps, config: StopConfig, input: StopInput, signal: AbortSignal): Promise<StopVerdict> {
	if (config.mode === "off") return { kind: "undecided", cause: "unavailable", reason: { kind: "off" } };
	const todo = deps.readTodo();
	const prompt = fillTemplate<JudgePromptField>(config.judgePrompt, {
		last_response: input.lastResponse,
		notices: input.notices,
		todo: todoText(todo),
	});
	if (config.mode === "todo") return todoVerdict(todo);
	const extensionCtx = deps.extensionCtx();
	if (extensionCtx === undefined) return { kind: "undecided", cause: "unavailable", reason: { kind: "no_session" } };
	const deadline = AbortSignal.any([signal, AbortSignal.timeout(DETECT_DEADLINE_MS)]);
	if (config.mode !== "llm") {
		const opened = deps.host.openSharedJudge(extensionCtx, { purpose: "omp-actual-terminal-stop", fallbackToSmol: false });
		if (opened.kind === "ready") return runJudge(opened.judge, prompt, deadline);
		if (config.mode === "judge") return { kind: "undecided", cause: "unavailable", reason: { kind: "no_judge" } };
	}
	const completion = await deps.host.runSharedCompletion(extensionCtx, {
		slot: { kind: "smol" },
		systemPrompt: LLM_SYSTEM_PROMPT,
		prompt,
		signal: deadline,
		defaultEffort: deps.host.lowEffort,
		parse: parseLlmAnswer,
	});
	switch (completion.kind) {
		case "ok":
			return { kind: completion.value, detector: "llm" };
		case "no-model":
			return config.mode === "llm" ? { kind: "undecided", cause: "unavailable", reason: { kind: "no_smol" } } : todoVerdict(todo);
		case "cancelled":
		case "deadline":
			return { kind: "undecided", cause: "failed", reason: { kind: "aborted" } };
		case "all-failed":
			return { kind: "undecided", cause: "failed", reason: { kind: "models_failed", failures: completion.failures.map(toModelFailure) } };
		case "error":
			return { kind: "undecided", cause: "failed", reason: { kind: "external_error", detail: completion.error } };
		default: {
			const unreachable: never = completion;
			return unreachable;
		}
	}
}
