import { strict as assert } from "node:assert";
import { existsSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { Type } from "@oh-my-pi/omptype/typebox";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { type NoticeKind, parseNotices } from "../../src/terminal-notice.ts";
import { createHarness, type Harness, textOf, waitFor } from "../../tests/harness.ts";

let h: Harness;
let sessions: string;
const markers: string[] = [];

beforeEach(async () => {
	sessions = mkdtempSync(join(tmpdir(), "oat-protocol-"));
	h = await createHarness({ sessionManager: SessionManager.create(process.cwd(), sessions) });
	await h.start();
});

afterEach(async () => {
	try {
		await h.shutdown();
	} finally {
		for (const path of markers.splice(0)) rmSync(path, { force: true });
		rmSync(sessions, { recursive: true, force: true });
	}
});

const b64 = (text: string) => Buffer.from(text).toString("base64");

function osc(payload: string, terminator: "bel" | "st" = "bel"): string {
	return `printf '\\033]${payload}${terminator === "bel" ? "\\007" : "\\033\\\\"}'`;
}

const noticeEnvelope = Type.Object({
	notices: Type.Array(
		Type.Object({ kind: Type.String(), terminal_url: Type.Optional(Type.String()), log_path: Type.Optional(Type.String()) }),
	),
});

function noticesOf(h: Harness) {
	return h.sent.flatMap(({ message }) => {
		const notices = parseNotices(message.details);
		assert.ok(notices, "invalid notice body");
		const metadata = noticeEnvelope.safeParse(message.details);
		assert.ok(metadata.success, "invalid notice metadata");
		return notices.map((notice, index) => {
			const identity = metadata.data.notices[index];
			assert.ok(identity);
			assert.equal(identity.kind, notice.body.kind);
			return { ...notice, ...identity };
		});
	});
}

function noticesOfKind(h: Harness, kind: NoticeKind) {
	return noticesOf(h).filter((notice) => notice.kind === kind);
}

function marker(name: string): string {
	const path = join(tmpdir(), `oat-protocol-wake-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}-${name}`);
	markers.push(path);
	return path;
}

const waitMarker = (path: string) => `while [ ! -f "${path}" ]; do sleep 0.05; done`;

async function start(h: Harness, script: string) {
	const { details } = await h.call("bash", { pty: true, title: "Protocol notices", command: script, yield_time_ms: 250 });
	assert.ok(typeof details.job_id === "string", JSON.stringify(details));
	return { jobId: details.job_id, terminalUrl: details.terminal_url };
}

async function listing(h: Harness, jobId: string) {
	const result = await h.call("list_sessions", {});
	const session = result.details.sessions.find((s) => s.job_id === jobId);
	assert.ok(session, `missing session ${jobId}`);
	return { text: textOf(result), session };
}

describe("OSC protocol notices wake the agent", () => {
	it("an OSC 7501 blocked status wakes once with its structured body and terminal identity", async () => {
		const { jobId, terminalUrl } = await start(
			h,
			[
				"sleep 1",
				osc(`7501;state=blocked:kind=permission:id=gate:app=claude:title=${b64("Run")}:msg=${b64("Allow edit?")}`, "st"),
				"sleep 30",
			].join("; "),
		);
		assert.ok(await waitFor(() => h.sent.length === 1), "expected one wake");
		await Bun.sleep(1000);
		assert.equal(h.sent.length, 1);
		const first = h.sent[0];
		assert.ok(first);
		const { message } = first;
		const notices = noticesOf(h);
		assert.equal(notices.length, 1);
		const notice = notices[0];
		assert.ok(notice);
		assert.equal(notice.kind, "program_status");
		assert.equal(notice.job_id, jobId);
		assert.ok(typeof terminalUrl === "string");
		assert.match(terminalUrl, /^term:\/\/./);
		assert.equal(notice.terminal_url, terminalUrl);
		assert.ok(notice.log_path !== undefined, "log_path missing");
		assert.ok(existsSync(notice.log_path), notice.log_path);
		assert.ok(notice.body.kind === "program_status");
		assert.deepEqual(
			{
				state: notice.body.state,
				statusKind: notice.body.statusKind,
				statusId: notice.body.statusId,
				app: notice.body.app,
				title: notice.body.title,
				message: notice.body.message,
			},
			{ state: "blocked", statusKind: "permission", statusId: "gate", app: "claude", title: "Run", message: "Allow edit?" },
		);
		assert.ok(typeof message.content === "string");
		assert.ok(message.content.includes("claude reports blocked (permission)"), message.content);
	});

	it("OSC 7501 done and error statuses each wake with their state and message", async () => {
		await start(
			h,
			[
				"sleep 1",
				osc("7501;state=done:app=claude"),
				"sleep 1",
				osc(`7501;state=error:app=claude:msg=${b64("Build failed")}`),
				"sleep 30",
			].join("; "),
		);
		assert.ok(await waitFor(() => noticesOfKind(h, "program_status").length === 2), "expected done and error wakes");
		await Bun.sleep(1000);
		const bodies = noticesOfKind(h, "program_status").map((notice) => {
			assert.ok(notice.body.kind === "program_status");
			return { state: notice.body.state, app: notice.body.app, message: notice.body.message };
		});
		assert.deepEqual(bodies, [
			{ state: "done", app: "claude", message: "" },
			{ state: "error", app: "claude", message: "Build failed" },
		]);
	});

	it("non-empty OSC 9, OSC 777 and OSC 99 notifications wake as terminal_notification with their urgency, an empty OSC 9 does not", async () => {
		await start(
			h,
			[
				"sleep 1",
				osc("9;"),
				"sleep 0.5",
				osc("9;build finished"),
				"sleep 0.5",
				osc("777;notify;Deploy;Succeeded"),
				"sleep 0.5",
				osc("99;i=disk:u=2;Disk full", "st"),
				"sleep 30",
			].join("; "),
		);
		assert.ok(await waitFor(() => noticesOfKind(h, "terminal_notification").length === 3), "expected three notification wakes");
		await Bun.sleep(1000);
		assert.equal(noticesOf(h).length, 3);
		const bodies = noticesOfKind(h, "terminal_notification").map((notice) => {
			assert.ok(notice.body.kind === "terminal_notification");
			return { protocol: notice.body.protocol, title: notice.body.title, body: notice.body.body, urgency: notice.body.urgency };
		});
		assert.deepEqual(bodies, [
			{ protocol: "osc9", title: "", body: "build finished", urgency: null },
			{ protocol: "osc777", title: "Deploy", body: "Succeeded", urgency: null },
			{ protocol: "osc99", title: "Disk full", body: "", urgency: "critical" },
		]);
	});

	it("passive protocol output wakes nothing and shows only in list_sessions until a prompt clears it", async () => {
		const m1 = marker("m1");
		const m2 = marker("m2");
		const { jobId } = await start(
			h,
			[
				"sleep 1",
				osc("7501;state=working:id=sub:progress=40"),
				osc("7501;state=idle:id=sub"),
				osc("9;4;0"),
				osc("9;4;1;42"),
				osc("9;4;2;7"),
				osc("9;4;3"),
				osc("9;4;4;9"),
				osc("133;A"),
				osc("133;B"),
				osc("133;C"),
				osc("133;D;0"),
				osc("0;first title"),
				osc("2;second title"),
				osc("7;file:///tmp/work"),
				"printf '\\007'",
				waitMarker(m1),
				osc("7501;state=working:id=sub:progress=40"),
				osc("9;4;1;42"),
				osc("7;file:///tmp/work"),
				waitMarker(m2),
				osc("133;A"),
				"sleep 30",
			].join("; "),
		);
		assert.ok(await waitFor(async () => (await listing(h, jobId)).text.includes("cwd: /tmp/work")), "passive part never arrived");
		await Bun.sleep(1000);
		assert.equal(h.sent.length, 0, JSON.stringify(noticesOf(h)));

		writeFileSync(m1, "");
		assert.ok(await waitFor(async () => /^\s+progress: 42%$/m.test((await listing(h, jobId)).text)), "progress never shown");
		const shown = await listing(h, jobId);
		assert.match(shown.text, /^\s+status: program working 40% \[id=sub\]$/m);
		assert.match(shown.text, /^\s+cwd: \/tmp\/work$/m);
		assert.deepEqual(
			shown.session.protocol.statuses.map((s) => ({ id: s.statusId, state: s.state, progress: s.progress })),
			[{ id: "sub", state: "working", progress: 40 }],
		);
		assert.deepEqual(shown.session.protocol.progress, { state: "set", progress: 42 });
		assert.equal(shown.session.protocol.pwd, "/tmp/work");
		await Bun.sleep(1000);
		assert.equal(h.sent.length, 0);

		writeFileSync(m2, "");
		assert.ok(await waitFor(async () => !/^\s+status:/m.test((await listing(h, jobId)).text)), "working status never cleared");
		const cleared = await listing(h, jobId);
		assert.doesNotMatch(cleared.text, /^\s+progress:/m);
		assert.match(cleared.text, /^\s+cwd: \/tmp\/work$/m);
		assert.deepEqual(cleared.session.protocol.statuses, []);
		assert.equal(cleared.session.protocol.progress, null);
		assert.equal(cleared.session.protocol.pwd, "/tmp/work");
		await Bun.sleep(1000);
		assert.equal(h.sent.length, 0);
	});

	it("a blocked status disappears from list_sessions once its process exits", async () => {
		const exitMarker = marker("exit");
		const { jobId } = await start(h, ["sleep 1", osc("7501;state=blocked:app=claude"), waitMarker(exitMarker)].join("; "));
		assert.ok(await waitFor(async () => /^\s+status: claude blocked/m.test((await listing(h, jobId)).text)), "blocked never shown");
		writeFileSync(exitMarker, "");
		assert.ok(await waitFor(async () => (await listing(h, jobId)).session.running === false), "process should exit");
		const after = await listing(h, jobId);
		assert.doesNotMatch(after.text, /^\s+status:/m);
		assert.deepEqual(after.session.protocol.statuses, []);
	});

	it("the identical blocked payload printed twice wakes once", async () => {
		const payload = `7501;state=blocked:kind=question:app=claude:title=${b64("Pick")}:msg=${b64("Which one?")}`;
		await start(h, ["sleep 1", osc(payload), "sleep 1", osc(payload), "sleep 30"].join("; "));
		assert.ok(await waitFor(() => noticesOfKind(h, "program_status").length === 1), "expected the first wake");
		await Bun.sleep(2000);
		assert.equal(noticesOf(h).length, 1);
	});

	it("blocked then error with the same id printed back to back deliver one notice with state error", async () => {
		await start(
			h,
			[
				"sleep 1",
				`printf '\\033]7501;state=blocked:app=claude\\007\\033]7501;state=error:app=claude:msg=${b64("Crashed")}\\007'`,
				"sleep 30",
			].join("; "),
		);
		assert.ok(await waitFor(() => noticesOf(h).length >= 1), "expected a wake");
		await Bun.sleep(1000);
		const statuses = noticesOfKind(h, "program_status");
		assert.equal(statuses.length, 1);
		assert.equal(noticesOf(h).length, 1);
		const body = statuses[0]?.body;
		assert.ok(body);
		assert.ok(body.kind === "program_status");
		assert.equal(body.state, "error");
		assert.equal(body.message, "Crashed");
	});

	it("40 distinct notifications in a burst wake 5 times at once and the rest fold into one notice at exit", async () => {
		const exitMarker = marker("burst-exit");
		await start(h, ["sleep 1", "for i in $(seq 1 40); do printf '\\033]9;note %s\\007' $i; done", waitMarker(exitMarker)].join("; "));
		assert.ok(await waitFor(() => noticesOfKind(h, "terminal_notification").length === 5), "expected the burst of 5");
		await Bun.sleep(2000);
		const burst = noticesOfKind(h, "terminal_notification");
		assert.equal(burst.length, 5);
		assert.equal(noticesOf(h).length, 5);
		assert.deepEqual(
			burst.map((notice) => notice.body.kind === "terminal_notification" && notice.body.body),
			["note 1", "note 2", "note 3", "note 4", "note 5"],
		);
		assert.ok(burst.every((notice) => notice.body.kind === "terminal_notification" && notice.body.folded === 0));

		writeFileSync(exitMarker, "");
		assert.ok(await waitFor(() => noticesOfKind(h, "terminal_notification").length === 6), "expected the folded notice at exit");
		await Bun.sleep(1000);
		const all = noticesOfKind(h, "terminal_notification");
		assert.equal(all.length, 6);
		const folded = all[5]?.body;
		assert.ok(folded);
		assert.ok(folded.kind === "terminal_notification");
		assert.equal(folded.folded, 34);
		assert.equal(folded.body, "note 40");
	});

	it("a blocked status printed while write_stdin is collecting does not wake, before or after the call returns", async () => {
		const printed = marker("printed");
		const { jobId } = await start(
			h,
			["sleep 0.8", osc("7501;state=blocked:kind=permission:app=claude"), `touch "${printed}"`, "sleep 30"].join("; "),
		);
		const write = await h.call("write_stdin", { job_id: jobId, chars: "x", yield_time_ms: 3000 }, { toolCallId: "write" });
		const returnedAt = Date.now();
		assert.ok(existsSync(printed), "the OSC must have been printed while write_stdin was collecting");
		assert.ok(statSync(printed).mtimeMs <= returnedAt);
		await h.emit({
			type: "tool_execution_end",
			toolName: "write_stdin",
			toolCallId: "write",
			result: write,
			isError: write.isError === true,
		});
		await Bun.sleep(1000);
		assert.equal(h.sent.length, 0, JSON.stringify(noticesOf(h)));
		assert.match((await listing(h, jobId)).text, /^\s+status: claude blocked \(permission\)$/m);
	});

	it("notifications printed during the bash call that started the terminal never wake, and the same notification printed after the call does", {
		timeout: 15_000,
	}, async () => {
		const printed = marker("burst-printed");
		const again = marker("again");
		const exitMarker = marker("attached-exit");
		const r = await h.call(
			"bash",
			{
				pty: true,
				title: "Protocol notices",
				yield_time_ms: 3000,
				command: [
					"for i in $(seq 1 7); do printf '\\033]9;note %s\\007' $i; done",
					`touch "${printed}"`,
					waitMarker(again),
					osc("9;note 1"),
					waitMarker(exitMarker),
				].join("; "),
			},
			{ toolCallId: "launch" },
		);
		const returnedAt = Date.now();
		const jobId = r.details.job_id;
		assert.ok(typeof jobId === "string", JSON.stringify(r.details));
		assert.ok(existsSync(printed), "the burst must have been printed while bash was collecting");
		assert.ok(statSync(printed).mtimeMs <= returnedAt);
		await h.emit({ type: "tool_execution_end", toolName: "bash", toolCallId: "launch", result: r, isError: r.isError === true });
		await Bun.sleep(1000);
		assert.equal(h.sent.length, 0, JSON.stringify(noticesOf(h)));

		writeFileSync(again, "");
		assert.ok(await waitFor(() => noticesOf(h).length === 1), "the notification printed after the call should wake");
		const body = noticesOf(h)[0]?.body;
		assert.ok(body);
		assert.ok(body.kind === "terminal_notification");
		assert.deepEqual([body.body, body.folded], ["note 1", 0]);

		writeFileSync(exitMarker, "");
		assert.ok(await waitFor(async () => (await listing(h, jobId)).session.running === false), "process should exit");
		await Bun.sleep(1000);
		assert.equal(noticesOf(h).length, 1, JSON.stringify(noticesOf(h)));
	});

	it("a blocked status printed in reaction to write_stdin input does not wake, before or after the call returns", {
		timeout: 15_000,
	}, async () => {
		const { jobId } = await start(h, ["read -r line", osc("7501;state=blocked:kind=question:app=claude"), "sleep 30"].join("; "));
		const write = await h.call("write_stdin", { job_id: jobId, chars: "y\r", yield_time_ms: 1000 }, { toolCallId: "write" });
		await h.emit({
			type: "tool_execution_end",
			toolName: "write_stdin",
			toolCallId: "write",
			result: write,
			isError: write.isError === true,
		});
		await Bun.sleep(1000);
		assert.equal(h.sent.length, 0, JSON.stringify(noticesOf(h)));
		assert.match((await listing(h, jobId)).text, /^\s+status: claude blocked \(question\)$/m);
	});

	it("a fold of notifications printed before a write_stdin call is delivered after that call when the terminal exits during it", {
		timeout: 15_000,
	}, async () => {
		const { jobId } = await start(
			h,
			["sleep 1", "for i in $(seq 1 7); do printf '\\033]9;note %s\\007' $i; done", "read -r line", "exit 0"].join("; "),
		);
		assert.ok(await waitFor(() => noticesOfKind(h, "terminal_notification").length === 5), "expected the burst of 5");
		await Bun.sleep(500);
		assert.equal(noticesOf(h).length, 5);
		const write = await h.call("write_stdin", { job_id: jobId, chars: "go\r", yield_time_ms: 3000 }, { toolCallId: "write" });
		assert.equal(write.details.exit_code, 0, JSON.stringify(write.details));
		await h.emit({
			type: "tool_execution_end",
			toolName: "write_stdin",
			toolCallId: "write",
			result: write,
			isError: write.isError === true,
		});
		assert.ok(await waitFor(() => noticesOfKind(h, "terminal_notification").length === 6), "the fold should arrive after the call");
		const folded = noticesOfKind(h, "terminal_notification")[5]?.body;
		assert.ok(folded);
		assert.ok(folded.kind === "terminal_notification");
		assert.deepEqual([folded.body, folded.folded], ["note 7", 1]);
	});
});
