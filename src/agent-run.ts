import type { AgentLifecycleApi, AgentRef, AgentRegistryApi, AsyncJobManagerApi } from "./host-internals.ts";
import { importAgentLifecycle, importAgentRegistry } from "./host-internals.ts";

export interface AgentHost extends Pick<AgentRegistryApi, "get" | "onChange"> {
	finishedFirstRun(ref: AgentRef): boolean;
}

export function agentHostOf(
	registry: Pick<AgentRegistryApi, "get" | "onChange">,
	lifecycle: () => Pick<AgentLifecycleApi, "has">,
): AgentHost {
	return {
		get: (agentId) => registry.get(agentId),
		onChange: (listener) => registry.onChange(listener),
		finishedFirstRun: (ref) => lifecycle().has(ref.id, ref),
	};
}

export async function loadAgentHost(): Promise<AgentHost> {
	const [{ AgentRegistry }, { AgentLifecycleManager }] = await Promise.all([importAgentRegistry(), importAgentLifecycle()]);
	return agentHostOf(AgentRegistry.global(), () => AgentLifecycleManager.global());
}

export function runOpen(host: AgentHost, agentId: string): boolean {
	return host.get(agentId)?.status === "running";
}

export type RunJobs = Pick<AsyncJobManagerApi, "getRunningJobs" | "onJobsChanged">;

export function watchRun(host: AgentHost, jobs: RunJobs | undefined, agentId: string, onEnd: () => void): () => void {
	const initial = host.get(agentId);
	const generation = initial?.generation;
	let handledAcceptance = initial?.lifecycle?.acceptedAt;
	let watched: { readonly rows: string; readonly unwatch: () => void } | undefined;
	const watchRows = (ids: readonly string[]): boolean => {
		const rows = ids.join("\n");
		if (rows === (watched?.rows ?? "")) return false;
		watched?.unwatch();
		watched = jobs === undefined || ids.length === 0 ? undefined : { rows, unwatch: jobs.onJobsChanged(check, ids) };
		return true;
	};
	const check = (): void => {
		const ref = host.get(agentId);
		const acceptance = ref?.lifecycle?.acceptedAt;
		const accepted = acceptance !== undefined && acceptance !== handledAcceptance;
		if (ref === undefined || ref.generation !== generation || ref.status === "aborted" || accepted) {
			handledAcceptance = acceptance;
			watchRows([]);
			onEnd();
			return;
		}
		if (ref.status === "running" || !host.finishedFirstRun(ref)) {
			watchRows([]);
			return;
		}
		const rows = (jobs?.getRunningJobs() ?? []).filter((job) => job.type === "task" && job.agentId === agentId).map((job) => job.id);
		const replaced = watchRows(rows);
		if (rows.length === 0) onEnd();
		else if (replaced) check();
	};
	const unwatchRef = host.onChange(({ ref }) => {
		if (ref.id === agentId) check();
	});
	return () => {
		unwatchRef();
		watchRows([]);
	};
}

export type AnchorJobs = Pick<AsyncJobManagerApi, "register" | "releaseForegroundJob">;

export class RunAnchor {
	private row: { readonly jobId: string; readonly close: () => void } | undefined;

	constructor(
		private readonly jobs: AnchorJobs,
		private readonly agentId: string,
		private readonly onAbort: () => void,
	) {}

	hold(): void {
		if (this.row !== undefined) return;
		const closed = Promise.withResolvers<void>();
		const jobId = this.jobs.register(
			"extension",
			`open terminals of ${this.agentId}`,
			async ({ signal }) => {
				if (signal.aborted) this.onAbort();
				else signal.addEventListener("abort", this.onAbort, { once: true });
				await closed.promise;
				return "terminals closed";
			},
			{ ownerId: this.agentId, foreground: true, queued: true },
		);
		this.row = { jobId, close: closed.resolve };
	}

	release(): void {
		const row = this.row;
		if (row === undefined) return;
		this.row = undefined;
		this.jobs.releaseForegroundJob(row.jobId);
		row.close();
	}
}
