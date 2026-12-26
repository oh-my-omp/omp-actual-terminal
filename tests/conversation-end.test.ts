import { setDefaultTimeout } from "bun:test";
import { strict as assert } from "node:assert";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it, type TestContext } from "node:test";
import type { ExtensionEvent } from "@oh-my-pi/pi-coding-agent";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";

import { IS_WINDOWS } from "../src/shell.ts";
import { createHarness, type Harness, type HarnessOptions } from "./harness.ts";

setDefaultTimeout(60_000);

const NEW_CONVERSATION: ExtensionEvent = { type: "session_switch", reason: "new", previousSessionFile: undefined };

async function started(t: TestContext, options: HarnessOptions = {}): Promise<Harness> {
	const harness = await createHarness({ endToolCalls: true, ...options });
	t.after(() => harness.shutdown());
	await harness.start();
	return harness;
}

async function open(harness: Harness, command = "sleep 600"): Promise<{ readonly id: string; readonly pid: number }> {
	const { details } = await harness.call("bash", { command, pty: true, yield_time_ms: 300 });
	assert.equal(details.running, true, details.output);
	const id = details.job_id;
	const session = (await harness.call("list_sessions", {})).details.sessions.find((entry) => entry.job_id === id);
	assert.ok(id !== undefined && session?.pid !== undefined);
	return { id, pid: session.pid };
}

function alive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
}

describe("the terminals of a conversation", { skip: IS_WINDOWS }, () => {
	const ends: readonly ExtensionEvent[] = [
		NEW_CONVERSATION,
		{ type: "session_switch", reason: "fork", previousSessionFile: undefined },
		{ type: "session_branch", reason: "branch", previousSessionFile: undefined },
		{ type: "session_shutdown" },
	];
	for (const event of ends) {
		it(`end on ${event.type}${"reason" in event ? ` (${event.reason})` : ""}`, async (t) => {
			const main = await started(t);
			const { pid } = await open(main);
			await main.emit(event);
			assert.equal(alive(pid), false);
		});
	}

	it("survive a resume of the same session file and end on a resume of another", async (t) => {
		const dir = mkdtempSync(join(tmpdir(), "terminal-resume-"));
		t.after(() => rmSync(dir, { recursive: true, force: true }));
		const sessionManager = SessionManager.create(process.cwd(), dir);
		await sessionManager.ensureOnDisk();
		const previousSessionFile = sessionManager.getSessionFile();
		assert.ok(previousSessionFile !== undefined);
		const main = await started(t, { sessionManager });
		const { id, pid } = await open(main, "cat");
		const resume: ExtensionEvent = { type: "session_switch", reason: "resume", previousSessionFile };

		await main.emit(resume);
		const { details } = await main.call("terminal_steps", { job_id: id, steps: "line still here" });
		assert.match(details.output, /still here/);

		await sessionManager.newSession();
		assert.notEqual(sessionManager.getSessionFile(), previousSessionFile);
		await main.emit(resume);
		assert.equal(alive(pid), false);
		assert.deepEqual((await main.call("list_sessions", {})).details.sessions, []);
	});

	it("do not outlive a call that was still preparing one when the conversation was switched", async (t) => {
		const seeding = Promise.withResolvers<void>();
		const seeded = Promise.withResolvers<{ env: Record<string, string>; script: string }>();
		const main = await started(t, {
			host: {
				seed: () => {
					seeding.resolve();
					return seeded.promise;
				},
			},
		});
		const refused = assert.rejects(main.call("bash", { command: "sleep 600", pty: true }), /this conversation has ended/);
		await seeding.promise;
		await main.emit(NEW_CONVERSATION);
		seeded.resolve({ env: { PATH: process.env.PATH ?? "" }, script: "" });
		await refused;
		assert.equal(main.activated.store().size, 0);
		assert.deepEqual(main.jobs.getRunningJobs(), []);
	});
});
