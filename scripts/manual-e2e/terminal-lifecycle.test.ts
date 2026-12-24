import { strict as assert } from "node:assert";
import { after, afterEach, before, describe, it } from "node:test";
import { Type } from "@oh-my-pi/omptype/typebox";
import { InternalUrlRouter } from "@oh-my-pi/pi-coding-agent/internal-urls";
import { type NoticeKind, parseNotices } from "../../src/terminal-notice.ts";
import { initializeTerminalUrls } from "../../src/terminal-url.ts";
import { createHarness, type Harness, type SentMessage, textOf, waitFor } from "../../tests/harness.ts";

const live = new Set<Harness>();

async function started() {
	const h = await createHarness({ endToolCalls: true });
	live.add(h);
	await h.start();
	return h;
}

before(async () => {
	InternalUrlRouter.resetForTests();
	await initializeTerminalUrls();
});

after(() => InternalUrlRouter.resetForTests());

afterEach(async () => {
	for (const h of live) await h.shutdown();
	live.clear();
});

async function listed(h: Harness, id: string) {
	return (await h.call("list_sessions", {})).details.sessions.find((s) => s.terminal_id === id);
}

function notices(h: Harness, kind: NoticeKind) {
	return h.notices().filter((n) => n.body.kind === kind);
}

const noticeReasons = Type.Object({ notices: Type.Array(Type.Object({ kind: Type.String(), reason: Type.String() })) });

function reasonFor(h: Harness, kind: NoticeKind): string {
	for (const { message } of h.sent) {
		const parsed = noticeReasons.safeParse(message.details);
		const notice = parsed.success && parsed.data.notices.find((n) => n.kind === kind);
		if (notice) return notice.reason;
	}
	assert.fail(`No ${kind} notice reason`);
}

function messageText(entry: SentMessage): string {
	const { content } = entry.message;
	assert.ok(typeof content === "string");
	return content;
}

const settle = () => Bun.sleep(400);

async function startBackground(h: Harness, cmd: string, title: string): Promise<{ sid: string; url: string }> {
	const started = await h.call("bash", { pty: true, command: cmd, title, shell: "/bin/sh", yield_time_ms: 250 });
	const { terminal_id: sid, terminal_url: url } = started.details;
	assert.ok(sid !== undefined && url !== undefined, JSON.stringify(started.details));
	return { sid, url };
}

describe("terminal title", { skip: process.platform === "win32" }, () => {
	it("names the terminal in list_sessions as one line", async () => {
		const h = await started();
		const { sid } = await startBackground(h, "sleep 30", "  long\nsleep  ");
		assert.equal((await listed(h, sid))?.title, "long sleep");
	});
});

describe("terminal lifecycle", { skip: process.platform === "win32" }, () => {
	it("an abnormal return is reported once", async () => {
		const h = await started();
		const { sid, url } = await startBackground(h, "sleep 0.5; exit 3", "failing build");
		assert.ok(await waitFor(() => notices(h, "abnormal_return").length === 1), "reported on return");
		const [notice] = notices(h, "abnormal_return");
		assert.ok(notice);
		assert.equal(notice.terminal_id, sid);
		assert.equal(notice.title, "failing build");
		assert.match(reasonFor(h, "abnormal_return"), /exit_code=3/);
		assert.ok(h.sent.some((entry) => messageText(entry).includes(`terminal_id=${sid}`)));
		assert.ok(url.startsWith("term://"));
		await settle();
		assert.equal(notices(h, "abnormal_return").length, 1, "not repeated");
	});

	it("kills are normal endings", async () => {
		const h = await started();
		const { sid } = await startBackground(h, "sleep 300", "killed");
		const killed = await h.call("kill_session", { terminal_id: sid });
		assert.equal(killed.details.terminal_id, sid);
		assert.equal(killed.details.status, "killed");
		assert.equal(killed.details.running, false);
		assert.equal(killed.details.killed, true);
		await settle();
		assert.deepEqual(h.notices(), []);
		assert.equal(await listed(h, sid), undefined);
	});

	it("a return after the agent's own Ctrl-C is a normal ending, not an abnormal return", async () => {
		const h = await started();
		const { sid } = await startBackground(h, "sleep 300", "interrupted");
		await h.call("write_stdin", { terminal_id: sid, chars: "\u0003", yield_time_ms: 250 });
		assert.ok(await waitFor(async () => (await listed(h, sid)) === undefined), "Ctrl-C ended the terminal");
		await settle();
		assert.equal(notices(h, "abnormal_return").length, 0);
		assert.deepEqual(h.notices(), []);
	});

	it("input after an interrupt the program survived lets a later failure count as abnormal", async () => {
		const h = await started();
		const { sid } = await startBackground(h, "trap '' INT; read line; exit 3", "survives interrupt");
		await h.call("write_stdin", { terminal_id: sid, chars: "\u0003", yield_time_ms: 250 });
		assert.ok((await listed(h, sid)) !== undefined, "the program ignored the interrupt");
		await h.call("write_stdin", { terminal_id: sid, chars: "go\r", yield_time_ms: 250 });
		assert.ok(await waitFor(() => notices(h, "abnormal_return").length === 1));
		assert.match(reasonFor(h, "abnormal_return"), /exit_code=3/);
	});

	it("monitor notices go through the same notice abstraction", async () => {
		const h = await started();
		const { sid } = await startBackground(h, "sleep 0.5; echo needle-line; sleep 30", "watched");
		const monitor = await h.call("monitor", { terminal_id: sid, condition: "needle" });
		assert.equal(monitor.details.status, "started");
		assert.ok(await waitFor(() => notices(h, "monitor_match").length === 1));
		const message = h.sent.find((s) => parseNotices(s.message.details)?.some((n) => n.body.kind === "monitor_match"));
		assert.ok(message);
		assert.equal(message.message.customType, "omp-actual-terminal-notice");
		assert.match(messageText(message), new RegExp(`terminal_id=${sid} title="watched"`));
		assert.match(messageText(message), /needle-line/);
	});

	it("a write_stdin result that shows an abnormal return is an error result", async () => {
		const h = await started();
		const { sid } = await startBackground(h, "read line; exit 5", "refused");
		const answered = await h.call("write_stdin", { terminal_id: sid, chars: "no\r", yield_time_ms: 2000 });
		assert.equal(answered.details.terminal_id, sid);
		assert.equal(answered.details.exit_code, 5);
		assert.equal(answered.details.running, false);
		assert.equal(answered.isError, true);
		assert.equal(await listed(h, sid), undefined);
	});

	it("writes verbatim stdin and terminates via term://<terminal_id> CRUD", async () => {
		const h = await started();
		const { sid } = await startBackground(h, 'while IFS= read -r line; do echo "term_echo=$line"; done', "term stdin");
		const listing = await h.readUrl("term://");
		assert.match(listing, new RegExp(`term://${sid} "term stdin" agent=Main \\[open\\]`));
		const res = await h.writeUrl(`term://${sid}`, "hello-from-url");
		assert.equal(res.isError, undefined);
		assert.match(textOf(res), /term_echo=hello-from-url/);
		const killed = await h.writeUrl(`term://${sid}/kill`, "");
		assert.equal(killed.isError, undefined);
		assert.ok(await waitFor(async () => (await listed(h, sid)) === undefined));
	});

	it("session shutdown ends the terminals without notices", async () => {
		const h = await started();
		await startBackground(h, "sleep 300", "shut down");
		await startBackground(h, "sleep 301", "still running");
		const before = h.sent.length;
		await h.shutdown();
		live.delete(h);
		await settle();
		assert.equal(h.sent.length, before, "shutdown's kills send nothing");
		assert.deepEqual(h.notices(), []);
		assert.equal(h.activated.store().size, 0);
	});

	it("timeout ends the terminal and is an abnormal return", async () => {
		const h = await started();
		const opened = await h.call("bash", {
			pty: true,
			title: "deadline",
			command: "sleep 30",
			shell: "/bin/sh",
			timeout: 1,
			yield_time_ms: 250,
		});
		const sid = opened.details.terminal_id;
		assert.ok(sid !== undefined, JSON.stringify(opened.details));
		assert.equal(opened.details.running, true);
		assert.ok(await waitFor(() => notices(h, "abnormal_return").length === 1), "the deadline ended the terminal");
		const [notice] = notices(h, "abnormal_return");
		assert.ok(notice);
		assert.equal(notice.terminal_id, sid);
		assert.equal(notice.title, "deadline");
		assert.match(reasonFor(h, "abnormal_return"), /timeout=1s/);
		assert.equal(await listed(h, sid), undefined);
	});
});
