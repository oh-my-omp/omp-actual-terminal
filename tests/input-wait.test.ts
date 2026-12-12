import { strict as assert } from "node:assert";
import { describe, it } from "node:test";
import { CompletionCoordinator } from "../src/completion.ts";
import { detectInputPrompt, type InputPrompt, inputWaitNotice } from "../src/input-wait.ts";
import { NoticeDispatcher, type NoticeMessage } from "../src/terminal-notice.ts";
import { TerminalScreen } from "../src/terminal-screen.ts";

const encoder = new TextEncoder();

async function detect(cols: number, rows: number, bytes: string): Promise<InputPrompt | undefined> {
	const screen = new TerminalScreen(cols, rows, () => {});
	try {
		screen.write(encoder.encode(bytes));
		screen.project();
		const probe = screen.inputProbe();
		assert.ok(probe);
		return detectInputPrompt(probe);
	} finally {
		screen.release();
	}
}

const WHIPTAIL = [
	"\x1b[?1049h\x1b[?25l\x1b[H\x1b[2J",
	"\x1b[1;1HPackage configuration",
	"\x1b[3;3H┌──────────┤ Modified configuration file ├──────────┐",
	"\x1b[4;3H│ What do you want to do about modified configuration file sshd_config? │",
	"\x1b[6;3H│      install the package maintainer's version      │",
	"\x1b[7;3H│      keep the local version currently installed    │",
	"\x1b[9;3H│                      <Ok>                          │",
	"\x1b[10;3H└───────────────────────────────────────────────────┘",
	"\x1b[7;10H",
].join("");

describe("input prompt detection", () => {
	it("recognizes a whiptail dialog anywhere on the screen and drops its frame", async () => {
		const prompt = await detect(100, 12, WHIPTAIL);
		assert.equal(prompt?.kind, "dialog");
		assert.ok(prompt.lines.includes("Modified configuration file"));
		assert.ok(prompt.lines.includes("What do you want to do about modified configuration file sshd_config?"));
		assert.ok(prompt.lines.includes("<Ok>"));
	});

	it("recognizes prompts that end at the cursor", async () => {
		for (const [bytes, line] of [
			["Need to get 10 MB.\r\nDo you want to continue? [Y/n] ", "Do you want to continue? [Y/n]"],
			["*** sshd_config (Y/I/N/O/D/Z) [default=N] ? ", "*** sshd_config (Y/I/N/O/D/Z) [default=N] ?"],
			["[sudo] password for ops: ", "[sudo] password for ops:"],
			[
				"Are you sure you want to continue connecting (yes/no/[fingerprint])? ",
				"Are you sure you want to continue connecting (yes/no/[fingerprint])?",
			],
			["Press ENTER to continue", "Press ENTER to continue"],
		] as const) {
			const prompt = await detect(120, 6, bytes);
			assert.equal(prompt?.kind, "inline", bytes);
			assert.equal(prompt.lines.at(-1), line);
		}
	});

	it("joins a prompt wrapped across rows", async () => {
		const prompt = await detect(20, 6, "Remove 12 packages and continue? [y/N] ");
		assert.equal(prompt?.kind, "inline");
		assert.equal(prompt.lines.at(-1), "Remove 12 packages and continue? [y/N]");
	});

	it("recognizes a pager waiting on the bottom row", async () => {
		const prompt = await detect(40, 4, "one\r\ntwo\r\nthree\r\n(END)");
		assert.equal(prompt?.kind, "pager");
		assert.deepEqual(prompt.lines, ["one", "two", "three", "(END)"]);
	});

	it("ignores shells, progress, answered prompts and prompts away from the cursor", async () => {
		for (const bytes of [
			"user@host:~$ ",
			"Downloading 45%",
			"Do you want to continue? [Y/n] y\r\nReading package lists...",
			"Overwrite (yes/no)? \r\n",
			"(END) mentioned in a log\r\nstill working",
			"three\r\n(END)\r\n\r\n",
		]) {
			assert.equal(await detect(80, 6, bytes), undefined, bytes);
		}
	});
});

describe("input-wait delivery", () => {
	it("retries a failed alert at the next flush and drops one whose screen is no longer current", async () => {
		const sent: NoticeMessage[] = [];
		let fail = true;
		const errors: unknown[] = [];
		let now = 0;
		const notices = new NoticeDispatcher({
			send: (message) => {
				if (fail) {
					fail = false;
					throw new Error("queue unavailable");
				}
				sent.push(message);
			},
			onSendError: (error) => errors.push(error),
			// Each flush happens in a millisecond of its own.
			nowFn: () => ++now,
		});
		const coordinator = new CompletionCoordinator({ notices });
		const notice = (id: number) =>
			inputWaitNotice({
				jobId: `bg_${id}`,
				title: `Prompt ${id}`,
				command: "ask",
				prompt: { kind: "inline", lines: [`alert ${id}`] },
				screen: "normal",
				quietMs: 5000,
				terminalUrl: `term://bg_${id}`,
				logPath: "/tmp/x.log",
			});
		let current = true;
		coordinator.alertNotice({ notice: notice(1), current: () => true });
		coordinator.flushPending();
		assert.equal(errors.length, 1);
		coordinator.flushPending();
		await Promise.resolve();
		assert.deepEqual(
			sent.flatMap((m) => m.details.notices).map((n) => n.job_id),
			["bg_1"],
		);
		const [message] = sent;
		assert.ok(message);
		assert.match(message.content, /alert 1/);
		coordinator.flushPending();
		assert.equal(sent.length, 1, "a delivered alert is not sent again");

		fail = true;
		coordinator.alertNotice({ notice: notice(2), current: () => current });
		coordinator.flushPending();
		assert.equal(errors.length, 2);
		current = false;
		coordinator.flushPending();
		assert.equal(sent.length, 1, "a stale alert is dropped");
		coordinator.shutdown();
	});
});
