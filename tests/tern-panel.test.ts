import { afterEach, describe, expect, setDefaultTimeout, spyOn, test } from "bun:test";
import { tmpdir } from "node:os";
import { parseBackend } from "../src/plugin-settings.ts";
import { endsWithStartupTitle, type SpawnedChild } from "../src/pty.ts";
import { ExecSession } from "../src/session.ts";
import { sessionGroups } from "../src/session-processes.ts";
import { IS_WINDOWS } from "../src/shell.ts";
import { recordPlace } from "../src/terminal-record.ts";
import type { PanelStart } from "../src/tern-link.ts";
import { type OpenedPanel, openTernPanel, type TernPanels, ternPanels } from "../src/tern-panel.ts";

setDefaultTimeout(60_000);

interface FakePanel {
	readonly panels: TernPanels;
	readonly shown: () => string;
	readonly runner: () => Bun.Subprocess;
	readonly terminal: () => Bun.Terminal;
}

const started: Bun.Subprocess[] = [];

function fakePanel(cols = 91, rows = 33): FakePanel {
	let output = "";
	let runner: Bun.Subprocess | undefined;
	const running = (): Bun.Subprocess => {
		if (!runner) throw new Error("no panel was opened");
		return runner;
	};
	return {
		panels: {
			split: async ({ cwd, command }) => {
				runner = Bun.spawn([...command], {
					cwd,
					terminal: {
						cols,
						rows,
						data(_terminal, chunk) {
							output += Buffer.from(chunk).toString();
						},
					},
				});
				started.push(runner);
				return 7;
			},
			close: async () => running().kill("SIGHUP"),
		},
		shown: () => output,
		runner: running,
		terminal: () => {
			const { terminal } = running();
			if (!terminal) throw new Error("the panel has no terminal");
			return terminal;
		},
	};
}

async function openWithoutStartLimit(panels: TernPanels, start: PanelStart): Promise<OpenedPanel> {
	const schedule = globalThis.setTimeout;
	const stretched = Object.assign((run: () => void, ms = 0) => schedule(run, ms * 6), schedule);
	const timers = spyOn(globalThis, "setTimeout").mockImplementation(stretched);
	try {
		return await openTernPanel(panels, start);
	} finally {
		timers.mockRestore();
	}
}

async function until(done: () => boolean): Promise<void> {
	const deadline = Date.now() + 30_000;
	while (!done()) {
		if (Date.now() > deadline) throw new Error("condition not met in time");
		await Bun.sleep(10);
	}
}

function alive(pid: number | undefined): boolean {
	try {
		process.kill(pid ?? 0, 0);
		return true;
	} catch {
		return false;
	}
}

async function open(fake: FakePanel, script: string): Promise<{ child: SpawnedChild; session: ExecSession; screen: () => string }> {
	const command = ["bash", "-c", script];
	const { child, block } = await openWithoutStartLimit(fake.panels, { command, cwd: tmpdir(), env: process.env, title: "panel test" });
	expect(block).toBe(7);
	const session = ExecSession.spawn({
		command,
		shell: "bash",
		cwd: tmpdir(),
		env: process.env,
		title: "panel test",
		agentId: "Main",
		records: () => recordPlace(null, "tern-panel-test"),
		child,
	});
	return { child, session, screen: () => session.liveSnapshot()?.text ?? "" };
}

afterEach(() => {
	for (const runner of started.splice(0)) runner.kill("SIGKILL");
});

describe.skipIf(IS_WINDOWS)("a terminal in a Tern panel", () => {
	test("has the panel's size, follows it, and takes input from omp and from the panel", async () => {
		const fake = fakePanel();
		const { session, screen } = await open(
			fake,
			'stty size; while read -r line; do echo "got:$line $(stty size)"; [ "$line" = done ] && exit 7; done',
		);
		await until(() => screen().includes("33 91"));
		await until(() => fake.shown().includes("33 91"));
		expect(session.size).toEqual({ cols: 91, rows: 33 });

		fake.terminal().resize(70, 20);
		await until(() => session.liveSnapshot()?.view.cols === 70);
		expect(session.liveSnapshot()?.view.rows).toBe(20);

		session.write(Buffer.from("omp\r"));
		await until(() => screen().includes("got:omp 20 70"));
		fake.terminal().write("person\r");
		await until(() => screen().includes("got:person"));

		session.write(Buffer.from("done\r"));
		await until(() => session.hasExited);
		expect(session.exitCode).toBe(7);
		expect(await fake.runner().exited).toBe(0);
	});

	test("closes the panel of a command that ends at once, with its output, exit code and leftovers settled", async () => {
		const fake = fakePanel();
		const { child, session } = await open(fake, 'trap "" HUP; sleep 300 & echo "left:$!:"; exit 3');
		const final = await session.collect({ deadlineMs: Date.now() + 30_000 });
		expect(sessionGroups(child.pid ?? 0).size).toBe(0);
		expect(session.exitCode).toBe(3);
		expect(await fake.runner().exited).toBe(0);
		if (final.kind !== "final-screen") throw new Error(`no final screen: ${final.kind}`);
		const left = /left:(\d+):/.exec(final.projection.retainedLines.join("\n"))?.[1];
		expect(left).toBeDefined();
		await until(() => !alive(Number(left)));
	});

	test("leaves terminal queries to the panel's terminal", async () => {
		const fake = fakePanel();
		const { session, screen } = await open(
			fake,
			'stty -echo; printf "\\033[c"; echo asked; IFS= read -r answer; echo "answer=[$(printf %s "$answer" | wc -c | tr -d " ")]"; sleep 600',
		);
		await until(() => screen().includes("asked"));
		session.write(Buffer.from("end\r"));
		await until(() => /answer=\[\d+\]/.test(screen()));
		expect(screen()).toContain(`answer=[${"end".length}]`);
		session.kill("SIGKILL");
		await until(() => session.hasExited);
	});

	test("reports the signal that ended it", async () => {
		const { session } = await open(fakePanel(), "sleep 600");
		session.kill("SIGKILL");
		await until(() => session.hasExited);
		expect(session.signal).toBe("SIGKILL");
	});

	test("closing the panel ends processes that ignore SIGHUP and SIGTERM", async () => {
		const fake = fakePanel();
		const { child, session, screen } = await open(fake, 'trap "" HUP TERM; echo up; while true; do sleep 1; done');
		await until(() => screen().includes("up"));
		let closed = 0;
		session.onPanelClosed(() => closed++);
		await fake.panels.close(7);
		await until(() => session.hasExited);
		expect(closed).toBe(1);
		await until(() => !alive(child.pid));
	});

	test("a killed runner leaves no process behind", async () => {
		const fake = fakePanel();
		const { child, session, screen } = await open(fake, 'trap "" HUP TERM; echo up; while true; do sleep 1; done');
		await until(() => screen().includes("up"));
		fake.runner().kill("SIGKILL");
		await until(() => session.hasExited);
		expect(session.signal).toBe("SIGKILL");
		await until(() => !alive(child.pid));
	});

	test("says why it did not open", async () => {
		const start = { command: ["/nonexistent/shell"], cwd: tmpdir(), env: process.env, title: "x" };
		await expect(openWithoutStartLimit(fakePanel().panels, start)).rejects.toThrow("/nonexistent/shell");
		const refusing: TernPanels = {
			split: async () => {
				throw Object.assign(new Error("Command failed"), { stderr: "tern split: no window\n" });
			},
			close: async () => {},
		};
		await expect(openTernPanel(refusing, start)).rejects.toThrow("tern split: no window");
	});
});

test("only the title Windows gives a starting program counts as its startup title", () => {
	const shown = (title: string, program: string): boolean =>
		endsWithStartupTitle(Buffer.from(`\x1b[Hhi\x1b]0;${title}\x07\x1b[?25h`), program);
	expect(shown("C:\\Windows\\system32\\cmd.exe", "cmd")).toBe(true);
	expect(shown("D:\\工具\\omp.exe", "D:\\工具\\OMP.EXE")).toBe(true);
	expect(shown("Administrator: D:\\apps\\omp.exe", "D:\\apps\\omp.exe")).toBe(true);
	expect(shown("管理员: \\\\server\\apps\\omp.exe", "\\\\server\\apps\\omp.exe")).toBe(true);
	expect(shown("Administrator: Windows PowerShell", "powershell.exe")).toBe(true);
	expect(shown("Windows PowerShell", "cmd.exe")).toBe(false);
	expect(shown("ps-own", "powershell.exe")).toBe(false);
	expect(shown("Administrator:  my-own-title ", "cmd.exe")).toBe(false);
	expect(shown("C:\\Windows\\system32\\more.com", "cmd.exe")).toBe(false);
	expect(shown("cmd", "cmd.exe")).toBe(false);
	expect(shown("C:\\cmd.exe\x07\x1b]0;vim", "cmd.exe")).toBe(false);
	expect(endsWithStartupTitle(Buffer.from("plain output"), "cmd.exe")).toBe(false);
});

test("Tern panels need a Tern pane", () => {
	expect(ternPanels({})).toBeUndefined();
	expect(ternPanels({ TERN_PANE: "5", TERN_EXE: "/x/tern", TERN_PANE_SOCKET: "" })).toBeUndefined();
	expect(ternPanels({ TERN_PANE: "5", TERN_EXE: "/x/tern", TERN_PANE_SOCKET: "/x/daemon.sock" })).toBeDefined();
});

test("the backend setting defaults to ghostty and rejects unknown names", () => {
	expect(parseBackend({})).toEqual({ kind: "ok", value: "ghostty" });
	expect(parseBackend({ backend: "tern" })).toEqual({ kind: "ok", value: "tern" });
	expect(parseBackend({ backend: "kitty" })).toEqual({ kind: "invalid", key: "backend", fallback: "ghostty" });
});
