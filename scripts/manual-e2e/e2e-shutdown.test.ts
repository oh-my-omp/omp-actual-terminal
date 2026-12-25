import { strict as assert } from "node:assert";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, afterEach, it } from "node:test";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { IS_WINDOWS } from "../../src/shell.ts";
import { createHarness, type Harness, waitFor } from "../../tests/harness.ts";

const live = new Set<Harness>();
const sessions = mkdtempSync(join(tmpdir(), "oat-shutdown-"));

after(() => rmSync(sessions, { recursive: true, force: true }));

async function started(): Promise<Harness> {
	const h = await createHarness({ sessionManager: SessionManager.create(process.cwd(), sessions) });
	live.add(h);
	await h.start();
	return h;
}

afterEach(async () => {
	for (const h of live) await h.shutdown();
	live.clear();
});

it("session_shutdown counts only open terminals and does not notify when none remain", async () => {
	const h = await started();
	async function leaveExitedTerminal() {
		const { details } = await h.call("bash", { pty: true, title: "ShortBG", command: "sleep 0.4; echo done-short", yield_time_ms: 250 });
		assert.equal(details.status, "running");
		assert.ok(await waitFor(async () => (await h.call("list_sessions", {})).details.sessions.length === 0));
	}
	const notices = () => h.notifications.map((n) => n.message).filter((message) => /terminated \d+ live session/.test(message));
	await leaveExitedTerminal();
	h.notifications.length = 0;
	await h.shutdown();
	assert.deepEqual(notices(), []);

	await h.start();
	await leaveExitedTerminal();
	const running = await h.call("bash", { pty: true, title: "LiveBG", command: "sleep 10", yield_time_ms: 250 });
	assert.equal(running.details.status, "running");
	h.notifications.length = 0;
	await h.shutdown();
	const messages = notices();
	assert.equal(messages.length, 1);
	const [notice] = messages;
	assert.ok(notice);
	assert.match(notice, /terminated 1 live session\(s\) on shutdown/);
});

it("session_shutdown racing a terminal's creation leaves no open terminal in the next session", async () => {
	const h = await started();
	const inflight = h.call("bash", { pty: true, title: "Sleep", command: "sleep 30", yield_time_ms: 500 });
	await Bun.sleep(40);
	await h.shutdown();
	const { details } = await inflight;
	assert.equal(details.running, false);
	assert.ok(details.job_id !== undefined, JSON.stringify(details));
	await h.start();
	assert.deepEqual((await h.call("list_sessions", {})).details.sessions, []);
});

it("a terminal that ignores SIGTERM is killed at shutdown and is gone in the next session", { skip: IS_WINDOWS }, async () => {
	const marker = `30.${process.pid}${Date.now() % 1000}`;
	const dir = mkdtempSync(join(tmpdir(), "oat-trap-ready-"));
	const ready = join(dir, "ready");
	try {
		const h = await started();
		let returned = false;
		const inflight = h
			.call("bash", {
				pty: true,
				title: "Ignores SIGTERM",
				command: `trap '' TERM HUP; : > '${ready}'; sleep ${marker}`,
				shell: "/bin/bash",
				yield_time_ms: 500,
			})
			.finally(() => {
				returned = true;
			});
		while (!existsSync(ready) && !returned) await Bun.sleep(5);
		const pending = await h.call("list_sessions", {});
		assert.ok(!returned && pending.details.sessions.length === 1, "the terminal is listed while its call is in flight");
		await h.shutdown();
		const { details } = await inflight;
		assert.ok(details.job_id !== undefined, JSON.stringify(details));
		assert.equal(details.running, false);
		assert.equal(details.signal, "SIGKILL");
		assert.equal(details.shell, "/bin/bash");
		await h.start();
		assert.deepEqual((await h.call("list_sessions", {})).details.sessions, []);
		assert.equal(spawnSync("pgrep", ["-f", `slee[p] ${marker}`]).status, 1, "trapping child must be dead");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

async function listedPid(h: Harness, id: string) {
	const { details } = await h.call("list_sessions", {});
	const pid = details.sessions.find((session) => session.job_id === id)?.pid;
	assert.ok(typeof pid === "number", `no pid for ${id}`);
	return pid;
}

it("an in-flight terminal_steps released by shutdown before the child dies returns the screen", { skip: IS_WINDOWS }, async () => {
	const unhandled: unknown[] = [];
	const onUnhandled = (reason: unknown) => unhandled.push(reason);
	process.on("unhandledRejection", onUnhandled);
	try {
		const h = await started();
		const { details } = await h.call("bash", {
			pty: true,
			title: "Wait for input",
			command: "trap '' TERM HUP; echo trap-ready; read -r line; printf 'got:%s\\n' \"$line\"; sleep 30",
			yield_time_ms: 250,
		});
		const { job_id, log_path } = details;
		assert.ok(job_id && log_path);
		assert.ok(await waitFor(() => readFileSync(log_path, "utf8").includes("trap-ready")), "SIGTERM trap was not installed");
		const pid = await listedPid(h, job_id);
		const inflight = h.call("terminal_steps", { job_id, steps: "line go\nexpect never" });
		assert.ok(await waitFor(() => readFileSync(log_path, "utf8").includes("got:go")), "the in-flight call never sent its input");
		await h.shutdown();
		const result = await inflight;
		assert.equal(result.details.running, true);
		assert.match(result.details.output, /trap-ready/);
		assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
		assert.deepEqual(unhandled, []);
	} finally {
		process.off("unhandledRejection", onUnhandled);
	}
});

it("the next session_start admits a terminal after session_shutdown", async () => {
	const h = await started();
	await h.shutdown();
	await h.start();
	const { details } = await h.call("bash", { pty: true, title: "Back", command: "echo back" });
	assert.equal(details.exit_code, 0);
	assert.equal(details.output.trim(), "back");
});
