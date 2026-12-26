import { setDefaultTimeout } from "bun:test";
import { strict as assert } from "node:assert";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, afterEach, describe, it } from "node:test";
import type { InitFile } from "../src/exec-init.ts";
import { IS_WINDOWS } from "../src/shell.ts";
import { loadTerminalHost } from "../src/terminal-host.ts";
import { type LaunchRequest, planLaunch } from "../src/terminal-launch.ts";
import { probePty } from "./pty-probe.ts";

setDefaultTimeout(60_000);

const host = await loadTerminalHost();
const root = realpathSync(mkdtempSync(join(tmpdir(), "omp-launch-test-")));
const home = join(root, "home");
const mounted = join(root, "mounted");
mkdirSync(home);
mkdirSync(join(mounted, "inner"), { recursive: true });
writeFileSync(join(mounted, "note.txt"), "MOUNTED_NOTE\n");

const cleanup = new Set<() => void>();

afterEach(() => {
	for (const undo of cleanup) undo();
	cleanup.clear();
});
after(() => rmSync(root, { recursive: true, force: true }));

interface Launched {
	readonly scratch: string | undefined;
	readonly exited: Promise<number | null>;
	output(): string;
}

function fileWith(name: string, text: string): InitFile {
	const path = join(root, name);
	writeFileSync(path, text);
	return { kind: "file", path };
}

async function open(request: Partial<LaunchRequest> & Pick<LaunchRequest, "shell" | "command">): Promise<Launched> {
	const plan = await planLaunch({ host, initFile: { kind: "none" }, mounts: "", seedScript: "", urlCwd: undefined, ...request });
	assert.equal(plan.kind, "ready", JSON.stringify(plan));
	const env = { PATH: process.env.PATH ?? "", HOME: home, TERM: "xterm-256color" };
	const probe = probePty({ command: plan.argv, cwd: root, env });
	const { scratch } = plan;
	cleanup.add(() => {
		probe.child.kill("SIGKILL");
		if (scratch !== undefined) rmSync(scratch, { recursive: true, force: true });
	});
	return { scratch, exited: probe.exit.then(({ exitCode }) => exitCode), output: probe.output };
}

describe("a command in the session's shell", { skip: IS_WINDOWS }, () => {
	it("runs in the URL directory after the mounts, the session's functions and exec.initFile", async () => {
		const shell = await open({
			shell: { kind: "session" },
			command: "seeded; once; cat ../note.txt local://note.txt",
			mounts: `urlmap 'local://' '${mounted}'\n`,
			seedScript: "seeded() { echo SEEDED; }\n",
			urlCwd: "local://inner",
			initFile: fileWith("once.sh", "alias once='echo ONCE'\n"),
		});
		assert.equal(await shell.exited, 0, shell.output());
		assert.equal(shell.output(), "SEEDED\r\nONCE\r\nMOUNTED_NOTE\r\nMOUNTED_NOTE\r\n");
		assert.ok(shell.scratch !== undefined && existsSync(shell.scratch));
		assert.equal((await open({ shell: { kind: "session" }, command: "true" })).scratch, undefined);
	});

	it("reads local://, skill:// and attachment:// through the session's mounts", async () => {
		const note = join(mounted, "note.txt");
		const shell = await open({
			shell: { kind: "session" },
			command: "cat local://note.txt skill://demo/note.txt attachment://one; cd local://inner && cat ../note.txt",
			mounts: `urlmap 'local://' '${mounted}'\nurlmap -r 'skill://demo' '${mounted}'\nurlmap -r -e 'attachment://one' '${note}'\n`,
		});
		assert.equal(await shell.exited, 0, shell.output());
		assert.equal(shell.output(), "MOUNTED_NOTE\r\n".repeat(4));
	});

	it("does not run when exec.initFile fails, and ends with its status", async () => {
		const shell = await open({
			shell: { kind: "session" },
			command: "echo must-not-run",
			initFile: fileWith("failing.sh", "return 9\n"),
		});
		assert.equal(await shell.exited, 9);
		assert.doesNotMatch(shell.output(), /must-not-run/);
	});
});

describe("a launch that cannot apply exec.initFile", () => {
	it("is unusable for a shell that is not POSIX", async () => {
		const initFile = fileWith("posix.sh", "true\n");
		for (const shell of ["/usr/bin/fish", "pwsh", "powershell.exe"]) {
			const plan = await planLaunch({
				host,
				shell: { kind: "explicit", shell },
				command: "echo hi",
				initFile,
				mounts: "",
				seedScript: "",
				urlCwd: undefined,
			});
			assert.equal(plan.kind, "unusable", shell);
		}
	});
});
