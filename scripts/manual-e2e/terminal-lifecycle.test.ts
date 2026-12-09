import { strict as assert } from "node:assert";
import { afterEach, describe, it } from "node:test";
import { Type } from "@oh-my-pi/omptype/typebox";
import { InternalUrlRouter } from "@oh-my-pi/pi-coding-agent/internal-urls";
import type { PluginSettingsReader } from "../../src/plugin-settings.ts";
import { type NoticeKind, parseNotices } from "../../src/terminal-notice.ts";
import { noteTerminalRead, readTerminal } from "../../src/terminal-resource.ts";
import { initializeTerminalUrls } from "../../src/terminal-url.ts";
import { createHarness, type Harness, type SentMessage, textOf, waitFor } from "../../tests/harness.ts";

const MINUTE = 60_000;
const live = new Set<Harness>();

async function started(pluginSettings?: PluginSettingsReader) {
	let now = Date.now();
	let sweep: (() => void) | undefined;
	const h = await createHarness({
		pluginSettings,
		endToolCalls: true,
		lifecycleClock: {
			nowFn: () => now,
			setIntervalFn: (cb) => {
				sweep = cb;
				return cb;
			},
			clearIntervalFn: () => {
				sweep = undefined;
			},
		},
	});
	live.add(h);
	await h.start();
	return {
		h,
		advance(ms: number) {
			now += ms;
			sweep?.();
		},
	};
}

afterEach(async () => {
	for (const h of live) await h.shutdown();
	live.clear();
});

async function listed(h: Harness, id: string) {
	return (await h.call("list_sessions", {})).details.sessions.find((s) => s.job_id === id);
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

async function readTerm(url: string): Promise<readonly string[]> {
	const key = url.slice("term://".length);
	const projection = readTerminal(key);
	noteTerminalRead(key);
	return projection.retainedLines;
}

function alive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
}

async function startBackground(h: Harness, cmd: string, title: string): Promise<{ sid: string; url: string }> {
	const started = await h.call("bash", { pty: true, command: cmd, title, shell: "/bin/sh", yield_time_ms: 250 });
	const { job_id: sid, terminal_url: url } = started.details;
	assert.ok(sid !== undefined && url !== undefined, JSON.stringify(started.details));
	return { sid, url };
}

async function startHeld(h: Harness, title: string): Promise<{ sid: string; url: string; bg: number }> {
	const { sid, url } = await startBackground(h, "(trap '' HUP; exec sleep 300) & echo bg=$!; sleep 0.5", title);
	assert.ok(await waitFor(async () => (await listed(h, sid))?.lifecycle !== undefined), "the shell returned");
	const lines = await readTerm(url);
	const bg = Number(/bg=(\d+)/.exec(lines.join("\n"))?.[1]);
	assert.ok(bg > 0 && alive(bg), lines.join("\n"));
	assert.equal((await listed(h, sid))?.lifecycle?.read, true);
	return { sid, url, bg };
}

describe("terminal title", { skip: process.platform === "win32" }, () => {
	it("names the terminal in list_sessions as one line", async () => {
		const { h } = await started();
		const { sid } = await startBackground(h, "sleep 30", "  long\nsleep  ");
		assert.equal((await listed(h, sid))?.title, "long sleep");
	});
});

describe("terminal lifecycle", { skip: process.platform === "win32" }, () => {
	it("reclaims a read terminal after the TTL and an unread grace, killing what still holds it, silently by default", async () => {
		const { h, advance } = await started();
		const { sid, bg, url } = await startHeld(h, "held job");
		advance(30 * MINUTE - 1);
		await settle();
		assert.equal(notices(h, "reclaim_due").length, 0, "not before the TTL");
		advance(1);
		assert.ok(await waitFor(() => notices(h, "reclaim_due").length === 1));
		const [due] = notices(h, "reclaim_due");
		assert.ok(due);
		assert.equal(due.job_id, sid);
		assert.equal(due.title, "held job");
		const last = h.sent.at(-1);
		assert.ok(last);
		assert.match(messageText(last), new RegExp(`job_id=${sid} title="held job"`));
		assert.deepEqual(last.options, { deliverAs: "aside" });
		assert.equal((await listed(h, sid))?.lifecycle?.phase, "grace");

		const before = h.sent.length;
		advance(5 * MINUTE);
		assert.ok(await waitFor(async () => (await listed(h, sid)) === undefined), "reclaimed");
		assert.ok(await waitFor(() => !alive(bg)), "the job holding the terminal is killed");
		await settle();
		assert.equal(h.sent.length, before, "notice.graceReclaim defaults to off: the reclaim sends nothing");
		assert.ok(readTerminal(url.slice(7)).retainedLines.some((line) => line.startsWith("bg=")));
	});

	it("a read during the grace period keeps the terminal for another TTL", async () => {
		const { h, advance } = await started();
		const { sid, bg, url } = await startHeld(h, "kept");
		advance(30 * MINUTE);
		assert.ok(await waitFor(() => notices(h, "reclaim_due").length === 1));
		advance(2 * MINUTE);
		await readTerm(url);
		advance(3 * MINUTE);
		advance(10 * MINUTE);
		await settle();
		assert.equal(notices(h, "reclaimed").length, 0);
		assert.ok(alive(bg));
		assert.equal((await listed(h, sid))?.lifecycle?.phase, "ttl");
		advance(17 * MINUTE);
		assert.ok(await waitFor(() => notices(h, "reclaim_due").length === 2), "a new TTL counted from the read");
	});

	it("a normal return with no process left lingers 5 minutes, read or not, and goes silently", async () => {
		const { h, advance } = await started();
		const { sid, url } = await startBackground(h, "sleep 0.5; echo finished-line", "quiet job");
		assert.ok(await waitFor(async () => (await listed(h, sid))?.lifecycle?.phase === "linger"));
		assert.equal((await listed(h, sid))?.lifecycle?.read, false);
		advance(4 * MINUTE);
		await readTerm(url);
		advance(MINUTE - 1);
		await settle();
		assert.equal((await listed(h, sid))?.lifecycle?.phase, "linger", "not before the linger ends");
		advance(1);
		assert.ok(await waitFor(async () => (await listed(h, sid)) === undefined), "reclaimed");
		advance(40 * MINUTE);
		await settle();
		assert.deepEqual(h.sent, [], "no unread, reclaim-due or reclaimed notice");
		assert.ok(readTerminal(url.slice(7)).retainedLines.includes("finished-line"), "the terminal stays readable");
		await assert.rejects(h.call("write_stdin", { job_id: sid, chars: "x" }), (error: Error) =>
			error.message.includes(`unknown job_id: ${sid}; it returned normally and was reclaimed: read ${url} or log_path `),
		);
		const killed = await h.call("kill_session", { job_id: sid });
		assert.ok(textOf(killed).startsWith(`No such terminal: ${sid}; it returned normally and was reclaimed: read ${url}`), textOf(killed));
	});

	it("a normal return lingers from the sweep that finds its last process gone", async () => {
		const { h, advance } = await started();
		const { sid, bg } = await startHeld(h, "job ends later");
		assert.notEqual((await listed(h, sid))?.lifecycle?.phase, "linger", "a process still remains");
		process.kill(bg, "SIGKILL");
		assert.ok(await waitFor(() => !alive(bg)));
		advance(MINUTE);
		assert.ok(await waitFor(async () => (await listed(h, sid))?.lifecycle?.phase === "linger"));
		advance(5 * MINUTE);
		assert.ok(await waitFor(async () => (await listed(h, sid)) === undefined));
		await settle();
		assert.deepEqual(h.sent, []);
	});

	it("a never-read abnormal terminal gets one read reminder and is kept until read", async () => {
		const { h, advance } = await started();
		const { sid, url } = await startBackground(h, "sleep 0.5; echo done; exit 4", "unread");
		assert.ok(await waitFor(async () => (await listed(h, sid))?.running === false));
		advance(30 * MINUTE);
		assert.ok(await waitFor(() => notices(h, "unread").length === 1));
		assert.match(reasonFor(h, "unread"), /returned abnormally \(exit_code=4\) .* has not been read/);
		advance(35 * MINUTE);
		advance(35 * MINUTE);
		await settle();
		assert.equal(notices(h, "unread").length, 1, "not repeated");
		assert.equal(notices(h, "reclaimed").length, 0);
		assert.equal((await listed(h, sid))?.lifecycle?.read, false);

		await readTerm(url);
		advance(30 * MINUTE - 1);
		await settle();
		assert.equal(notices(h, "reclaim_due").length, 0, "the TTL counts from the read, not the return");
		advance(1);
		assert.ok(await waitFor(() => notices(h, "reclaim_due").length === 1));
		advance(5 * MINUTE);
		assert.ok(await waitFor(async () => (await listed(h, sid)) === undefined));
		await settle();
		assert.equal(notices(h, "reclaimed").length, 0);
	});

	it("an abnormal return is reported at once, then follows the same reclaim regime", async () => {
		const { h, advance } = await started();
		const { sid, url } = await startBackground(h, "sleep 0.5; exit 3", "failing build");
		assert.ok(await waitFor(() => notices(h, "abnormal_return").length === 1), "no sweep needed");
		const [notice] = notices(h, "abnormal_return");
		assert.ok(notice);
		assert.equal(notice.job_id, sid);
		assert.equal(notice.title, "failing build");
		assert.match(reasonFor(h, "abnormal_return"), /exit_code=3/);
		await readTerm(url);
		advance(30 * MINUTE);
		assert.ok(await waitFor(() => notices(h, "reclaim_due").length === 1));
		assert.match(reasonFor(h, "reclaim_due"), /abnormally \(exit_code=3\)/);
	});

	it("kills are normal endings; the killed terminal lingers and goes silently", async () => {
		const { h, advance } = await started();
		const { sid } = await startBackground(h, "sleep 300", "killed");
		const killed = await h.call("kill_session", { job_id: sid });
		assert.ok(killed.details.found);
		assert.equal(killed.details.killed, true);
		await settle();
		assert.equal(notices(h, "abnormal_return").length, 0);
		const entry = await listed(h, sid);
		assert.equal(entry?.running, false);
		assert.deepEqual(entry?.lifecycle, { returned: "normally", read: true, phase: "linger" });
		advance(5 * MINUTE);
		assert.ok(await waitFor(async () => (await listed(h, sid)) === undefined));
		await settle();
		assert.deepEqual(h.sent, []);
	});

	it("a return after the agent's own Ctrl-C is a normal ending, not an abnormal return", async () => {
		const { h } = await started();
		const { sid } = await startBackground(h, "sleep 300", "interrupted");
		await h.call("write_stdin", { job_id: sid, chars: "\u0003", yield_time_ms: 250 });
		assert.ok(await waitFor(async () => (await listed(h, sid))?.running === false), "Ctrl-C ended the command");
		await settle();
		assert.equal(notices(h, "abnormal_return").length, 0);
		assert.equal((await listed(h, sid))?.lifecycle?.returned, "normally");
	});

	it("input after an interrupt the program survived lets a later failure count as abnormal", async () => {
		const { h } = await started();
		const { sid } = await startBackground(h, "trap '' INT; read line; exit 3", "survives interrupt");
		await h.call("write_stdin", { job_id: sid, chars: "\u0003", yield_time_ms: 250 });
		assert.equal((await listed(h, sid))?.running, true, "the program ignored the interrupt");
		await h.call("write_stdin", { job_id: sid, chars: "go\r", yield_time_ms: 250 });
		assert.ok(await waitFor(() => notices(h, "abnormal_return").length === 1));
		assert.match(reasonFor(h, "abnormal_return"), /exit_code=3/);
	});

	it("with notice.graceReclaim on, one sweep's reclaims share one reclaimed follow-up; the setting is read live", async () => {
		let value = false;
		const cwds: string[] = [];
		const { h, advance } = await started(async (cwd) => {
			cwds.push(cwd);
			return { "notice.graceReclaim": value };
		});
		const sweepReads = async (sweep: () => Promise<void>): Promise<number> => {
			const before = cwds.length;
			await sweep();
			return cwds.length - before;
		};
		const off = await startHeld(h, "off");
		advance(30 * MINUTE);
		assert.ok(await waitFor(() => notices(h, "reclaim_due").length === 1));
		assert.equal(
			await sweepReads(async () => {
				advance(5 * MINUTE);
				assert.ok(await waitFor(async () => (await listed(h, off.sid)) === undefined));
				await settle();
			}),
			1,
			"read once per reclaiming sweep",
		);
		assert.equal(notices(h, "reclaimed").length, 0, "off: reclaimed without a notice");

		value = true;
		const a = await startHeld(h, "first");
		const b = await startHeld(h, "second");
		advance(30 * MINUTE);
		assert.ok(await waitFor(() => notices(h, "reclaim_due").length === 3));
		const before = h.sent.length;
		assert.equal(
			await sweepReads(async () => {
				advance(5 * MINUTE);
				assert.ok(await waitFor(() => notices(h, "reclaimed").length === 2));
			}),
			1,
			"read once per reclaiming sweep",
		);
		const reclaimedMessages = h.sent.slice(before).filter((s) => parseNotices(s.message.details)?.some((n) => n.body.kind === "reclaimed"));
		assert.equal(reclaimedMessages.length, 1);
		const [batch] = reclaimedMessages;
		assert.ok(batch);
		const items = parseNotices(batch.message.details);
		assert.ok(items);
		assert.deepEqual(items.map((n) => n.title).sort(), ["first", "second"]);
		assert.match(messageText(batch), /reclaimed: returned normally; not read again during the grace period/);
		assert.ok(await waitFor(() => !alive(a.bg) && !alive(b.bg)));
		assert.ok(
			cwds.every((cwd) => cwd === process.cwd()),
			"every read uses the session's cwd",
		);
	});

	it("an invalid or unreadable notice.graceReclaim falls back to no notice and warns once", async () => {
		let stored: PluginSettingsReader = async () => ({ "notice.graceReclaim": "yes" });
		const { h, advance } = await started((cwd) => stored(cwd));
		const reclaimOne = async (title: string, dueCount: number, afterStart?: () => void): Promise<void> => {
			const { sid } = await startHeld(h, title);
			afterStart?.();
			advance(30 * MINUTE);
			assert.ok(await waitFor(() => notices(h, "reclaim_due").length === dueCount));
			advance(5 * MINUTE);
			assert.ok(await waitFor(async () => (await listed(h, sid)) === undefined), `${title} reclaimed`);
			await settle();
		};
		await reclaimOne("invalid one", 1);
		await reclaimOne("invalid two", 2);
		await reclaimOne("unreadable", 3, () => {
			stored = async () => {
				throw new Error("broken overrides");
			};
		});
		assert.equal(notices(h, "reclaimed").length, 0);
		const warnings = h.notifications.filter((n) => n.type === "warning").map((n) => n.message);
		assert.equal(warnings.filter((w) => /notice\.graceReclaim must be true or false; using false/.test(w)).length, 1);
		assert.equal(warnings.filter((w) => /could not read plugin settings, using defaults: broken overrides/.test(w)).length, 1);
	});

	it("monitor notices go through the same notice abstraction", async () => {
		const { h } = await started();
		const { sid } = await startBackground(h, "sleep 0.5; echo needle-line; sleep 30", "watched");
		const monitor = await h.call("monitor", { job_id: sid, condition: "needle" });
		assert.equal(monitor.details.status, "started");
		assert.ok(await waitFor(() => notices(h, "monitor_match").length === 1));
		const message = h.sent.find((s) => parseNotices(s.message.details)?.some((n) => n.body.kind === "monitor_match"));
		assert.ok(message);
		assert.equal(message.message.customType, "omp-actual-terminal-notice");
		assert.match(messageText(message), new RegExp(`job_id=${sid} title="watched"`));
		assert.match(messageText(message), /needle-line/);
	});

	it("a write_stdin result that shows the returned terminal counts as a read", async () => {
		const { h } = await started();
		const { sid } = await startBackground(h, "read line; echo got=$line", "answered");
		const answered = await h.call("write_stdin", { job_id: sid, chars: "yes\r", yield_time_ms: 2000 });
		assert.equal(answered.details.job_id, undefined, "the result reports the exit");
		assert.deepEqual((await listed(h, sid))?.lifecycle, { returned: "normally", read: true, phase: "linger" });
	});

	it("a write_stdin result that shows an abnormal return is an error result and still counts as a read", async () => {
		const { h } = await started();
		const { sid } = await startBackground(h, "read line; exit 5", "refused");
		const answered = await h.call("write_stdin", { job_id: sid, chars: "no\r", yield_time_ms: 2000 });
		assert.equal(answered.details.exit_code, 5);
		assert.equal(answered.isError, true);
		assert.equal((await listed(h, sid))?.lifecycle?.read, true);
	});

	it("writes verbatim stdin and terminates via term://<job_id> CRUD", async () => {
		await initializeTerminalUrls();
		const { h } = await started();
		const { sid } = await startBackground(h, 'while IFS= read -r line; do echo "term_echo=$line"; done', "term stdin");
		const listing = await InternalUrlRouter.instance().resolve("term://");
		assert.match(String(listing.content), new RegExp(`job_id=${sid}`));
		const res = await InternalUrlRouter.instance().write(`term://${sid}`, "hello-from-url");
		assert.equal(res?.isError, undefined);
		const text = res?.content[0]?.type === "text" ? res.content[0].text : "";
		assert.match(text, /term_echo=hello-from-url/);
		const killed = await InternalUrlRouter.instance().write(`term://${sid}/kill`, "");
		assert.equal(killed?.isError, undefined);
	});

	it("session shutdown ends the lifecycle without notices", async () => {
		const { h, advance } = await started();
		await startHeld(h, "shut down");
		await startBackground(h, "sleep 300", "still running");
		const before = h.sent.length;
		await h.shutdown();
		live.delete(h);
		advance(40 * MINUTE);
		await settle();
		assert.equal(h.sent.length, before, "shutdown's kills and later checks send nothing");
	});
});
