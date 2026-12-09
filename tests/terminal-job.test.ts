import { strict as assert } from "node:assert";
import { describe, it } from "node:test";
import { TerminalJob, type TerminalJobs } from "../src/terminal-job.ts";
import { stubJobManager } from "./stub-shell.ts";

const ownerId = "root";

function openJob(manager: TerminalJobs, label: string, cancelled: () => void): TerminalJob {
	return TerminalJob.open(
		{ manager, ownerId },
		{ label, command: "sleep 30", cwd: process.cwd(), pids: () => [], cancelled, screen: () => undefined, status: () => [] },
	);
}

describe("terminals as omp jobs", () => {
	it("keeps the job running while a terminal survives the plugin's end, and cancels it once it returns", async () => {
		const jobs = stubJobManager();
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

	it("suppresses job delivery when promoting a held-open terminal whose shell exited during the yield window", async () => {
		const jobs = stubJobManager();
		const delivered: string[] = [];
		const unregister = jobs.registerDeliverySink(ownerId, (jobId) => {
			delivered.push(jobId);
		});
		try {
			const job = openJob(jobs, "held-open", () => {});
			job.returned({ exitCode: 0, signal: null }, null);
			await jobs.getJob(job.id)?.promise;
			assert.equal(jobs.getJob(job.id)?.status, "completed");
			job.background();
			await jobs.drainDeliveries({ timeoutMs: 200 });
			assert.equal(jobs.isDeliverySuppressed(job.id), true);
			assert.deepEqual(delivered, []);
		} finally {
			unregister();
		}
	});
});
