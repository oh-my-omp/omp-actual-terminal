import { strict as assert } from "node:assert";
import { describe, it } from "node:test";
import { AsyncJobManager } from "@oh-my-pi/pi-coding-agent/async/job-manager";
import { MAIN_AGENT_ID } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { TerminalJob, type TerminalJobSpec } from "../src/terminal-job.ts";

function openJob(manager: AsyncJobManager, label: string, cancelled: () => void): TerminalJob {
	const spec: TerminalJobSpec = {
		label,
		command: "sleep 30",
		cwd: process.cwd(),
		pids: () => [],
		cancelled,
		screen: () => undefined,
		status: () => [],
	};
	return TerminalJob.open(manager, spec);
}

describe("terminals as omp jobs", () => {
	it("keeps the job running while a terminal survives the plugin's end, and cancels it once it returns", async () => {
		const jobs = new AsyncJobManager({ maxRunningJobs: 100 });
		let reentered = 0;
		const job = openJob(jobs, "survivor", () => {
			reentered++;
		});
		job.cancel();
		job.killFailed();
		assert.equal(jobs.getJob(job.id)?.status, "running");
		job.cancel();
		job.returned({ exitCode: null, signal: "SIGTERM" }, null);
		await jobs.getJob(job.id)?.promise;
		assert.equal(jobs.getJob(job.id)?.status, "cancelled");
		assert.equal(reentered, 0, "the plugin's own end never comes back through the job's abort");
	});

	it("never delivers a backgrounded terminal's row to Main, and suppresses it once it returns", async () => {
		const jobs = new AsyncJobManager({ maxRunningJobs: 100 });
		const delivered: string[] = [];
		const unregister = jobs.registerDeliverySink(MAIN_AGENT_ID, (jobId) => {
			delivered.push(jobId);
		});
		try {
			const job = openJob(jobs, "backgrounded", () => {});
			job.background();
			job.returned({ exitCode: 0, signal: null }, null);
			await jobs.getJob(job.id)?.promise;
			assert.equal(jobs.getJob(job.id)?.status, "completed");
			await jobs.drainDeliveries({ timeoutMs: 200 });
			assert.equal(jobs.isDeliverySuppressed(job.id), true);
			assert.deepEqual(delivered, []);
		} finally {
			unregister();
		}
	});
});
