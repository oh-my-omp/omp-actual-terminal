import { strict as assert } from "node:assert";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, it } from "node:test";
import { IS_WINDOWS } from "../../src/shell.ts";
import { createHarness, type Harness, waitFor } from "../../tests/harness.ts";

const live = new Set<Harness>();

async function started(): Promise<Harness> {
	const h = await createHarness();
	live.add(h);
	await h.start();
	return h;
}

afterEach(async () => {
	for (const h of live) await h.shutdown();
	live.clear();
});

it("session_shutdown terminates all live sessions", async () => {
	const h = await started();
	for (const command of ["sleep 10", "sleep 11"]) {
		const { details } = await h.call("bash", { pty: true, title: command, command, yield_time_ms: 200 });
		assert.ok(details.job_id);
	}
	assert.equal((await h.call("list_sessions", {})).details.running_count, 2);
	await h.shutdown();
	assert.equal((await h.call("list_sessions", {})).details.running_count, 0);
});

it("session_shutdown closes the log of a silent terminal at shutdown", { skip: IS_WINDOWS }, async () => {
	const h = await started();
	const { details } = await h.call("bash", { pty: true, title: "Silent", command: "echo before-silence; sleep 30", yield_time_ms: 300 });
	const path = details.log_path;
	assert.ok(path);
	await Bun.sleep(1500);
	const shutdownAt = Date.now();
	await h.shutdown();
	assert.match(readFileSync(path, "utf8"), /before-silence/);
	const { mtimeMs } = statSync(path);
	assert.ok(mtimeMs >= shutdownAt, `mtime ${mtimeMs} is before shutdown at ${shutdownAt}`);
});

it("session_shutdown counts only live terminals and does not notify when none remain", async () => {
	const h = await started();
	async function leaveExitedTerminal() {
		const { details } = await h.call("bash", { pty: true, title: "ShortBG", command: "sleep 0.4; echo done-short", yield_time_ms: 250 });
		assert.equal(details.status, "running");
		assert.ok(
			await waitFor(async () => {
				const list = await h.call("list_sessions", {});
				return list.details.running_count === 0 && list.details.returned_count === 1;
			}),
		);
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

it("session_shutdown racing a terminal's creation returns no job and lists nothing in the next session", async () => {
	const h = await started();
	const inflight = h.call("bash", { pty: true, title: "Sleep", command: "sleep 30", yield_time_ms: 500 });
	await Bun.sleep(40);
	await h.shutdown();
	const { details } = await inflight;
	assert.equal(details.job_id, undefined);
	const reportedExit = details.exit_code !== undefined || Boolean(details.signal);
	const unconfirmed = details.running && /exit not confirmed/.test(details.failure_message ?? "");
	assert.ok(reportedExit || unconfirmed, JSON.stringify(details));
	await h.start();
	assert.deepEqual((await h.call("list_sessions", {})).details.sessions, []);
});

it("a session in the grace window at shutdown never reaches the next session period", { skip: IS_WINDOWS }, async () => {
	const marker = `30.${process.pid}${Date.now() % 1000}`;
	const dir = mkdtempSync(join(tmpdir(), "oat-trap-ready-"));
	const ready = join(dir, "ready");
	try {
		const h = await started();
		let returned = false;
		const inflight = h
			.call("bash", {
				pty: true,
				title: "Grace window",
				command: `trap '' TERM HUP; : > '${ready}'; sleep ${marker}`,
				shell: "/bin/bash",
				yield_time_ms: 500,
			})
			.finally(() => {
				returned = true;
			});
		while (!existsSync(ready) && !returned) await Bun.sleep(5);
		const pending = await h.call("list_sessions", {});
		const inGraceWindow = !returned && pending.details.sessions.length === 0;
		await h.shutdown();
		const { details } = await inflight;
		assert.ok(inGraceWindow, "the session left its grace window before the shell ignored SIGTERM");
		assert.equal(details.job_id, undefined);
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
	const pid = details.sessions.find((s) => s.job_id === id)?.pid;
	assert.ok(typeof pid === "number", `no pid for ${id}`);
	return pid;
}

it("an in-flight write_stdin released by shutdown before the child dies returns empty output", { skip: IS_WINDOWS }, async () => {
	const unhandled: unknown[] = [];
	const onUnhandled = (reason: unknown) => unhandled.push(reason);
	process.on("unhandledRejection", onUnhandled);
	try {
		const h = await started();
		const { details } = await h.call("bash", {
			pty: true,
			title: "Wait for input",
			command: "trap '' TERM HUP; echo trap-ready; sleep 30",
			yield_time_ms: 250,
		});
		const { job_id, log_path } = details;
		assert.ok(job_id && log_path);
		assert.ok(await waitFor(() => readFileSync(log_path, "utf8").includes("trap-ready")), "SIGTERM trap was not installed");
		const pid = await listedPid(h, job_id);
		const inflight = h.call("write_stdin", { job_id, chars: "x", yield_time_ms: 500 });
		await h.shutdown();
		const result = await inflight;
		assert.equal(result.details.running, true);
		assert.equal(result.details.output, "");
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

it("session_shutdown SIGKILLs children that trap SIGTERM", async () => {
	const h = await started();
	const { details } = await h.call("bash", {
		pty: true,
		title: "Ignore TERM",
		command: "trap '' TERM HUP; echo trap-ready; sleep 30",
		shell: "bash",
		yield_time_ms: 300,
	});
	assert.ok(details.job_id);
	assert.match(details.output, /trap-ready/, "the shell ignores SIGTERM and SIGHUP before shutdown");
	const pid = await listedPid(h, details.job_id);
	await h.shutdown();
	await Bun.sleep(200);
	assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
});
