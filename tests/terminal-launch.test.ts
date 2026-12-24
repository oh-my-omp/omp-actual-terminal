import { strict as assert } from "node:assert";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, afterEach, describe, it } from "node:test";
import type { InitFile } from "../src/exec-init.ts";
import { findOnPath, IS_WINDOWS, type TerminalShell } from "../src/shell.ts";
import { loadTerminalHost } from "../src/terminal-host.ts";
import { type LaunchRequest, planLaunch } from "../src/terminal-launch.ts";
import { probePty } from "./pty-probe.ts";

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

interface Shell {
	readonly scratch: string | undefined;
	run(command: string): Promise<string>;
	exit(): Promise<number | null>;
	readonly exited: Promise<number | null>;
	output(): string;
}

function fileWith(name: string, text: string): InitFile {
	const path = join(root, name);
	writeFileSync(path, text);
	return { kind: "file", path };
}

async function open(request: Partial<LaunchRequest> & { readonly shell: TerminalShell }): Promise<Shell> {
	const env = { PATH: process.env.PATH ?? "", HOME: home, TERM: "xterm-256color", ...request.env };
	const plan = await planLaunch({
		host,
		command: undefined,
		initFile: { kind: "none" },
		mounts: "",
		seedScript: "",
		urlCwd: undefined,
		...request,
		env,
	});
	assert.equal(plan.kind, "ready", JSON.stringify(plan));
	const probe = probePty({ command: plan.argv, cwd: root, env: { ...env, ...plan.env } });
	const { scratch } = plan;
	cleanup.add(() => {
		probe.child.kill("SIGKILL");
		if (scratch !== undefined) rmSync(scratch, { recursive: true, force: true });
	});
	const exited = probe.exit.then(({ exitCode }) => exitCode);
	let calls = 0;
	return {
		scratch,
		exited,
		output: probe.output,
		run: async (command) => {
			const mark = `${++calls}`;
			probe.send(`printf '<%s:' ${mark}; ${command}; printf ':%s>' ${mark}`);
			const [, output = ""] = await probe.prints(new RegExp(`<${mark}:([^]*?):${mark}>`));
			return output.trim();
		},
		exit: () => {
			probe.send("exit 5");
			return exited;
		},
	};
}

describe("the session's shell without a command", { skip: IS_WINDOWS }, () => {
	it("keeps variables, the directory, aliases and functions from one command to the next", async () => {
		const shell = await open({ shell: { kind: "session" } });
		await shell.run("kept=one");
		await shell.run(`cd '${mounted}/inner'`);
		await shell.run("alias greet='echo ALIAS'");
		await shell.run("twice() { echo $1$1; }");
		assert.equal(await shell.run("echo $kept"), "one");
		assert.equal(await shell.run("pwd"), join(mounted, "inner"));
		assert.equal(await shell.run("greet"), "ALIAS");
		assert.equal(await shell.run("twice ab"), "abab");
		assert.equal(await shell.exit(), 5);
	});

	it("starts with the session's functions and aliases, then exec.initFile", async () => {
		const shell = await open({
			shell: { kind: "session" },
			mounts: `urlmap 'local://' '${mounted}'\n`,
			seedScript: "seeded() { echo SEEDED; }\nalias short='echo SHORT'\n",
			initFile: fileWith("init.sh", "from_init=yes\nalias initial='echo INITIAL'\n"),
		});
		assert.equal(await shell.run("seeded"), "SEEDED");
		assert.equal(await shell.run("short"), "SHORT");
		assert.equal(await shell.run("echo $from_init"), "yes");
		assert.equal(await shell.run("initial"), "INITIAL");
		assert.doesNotMatch(shell.output(), /not found/);
		assert.equal(await shell.exit(), 5);
	});

	it("is refused in a URL directory", async () => {
		const plan = await planLaunch({
			host,
			shell: { kind: "session" },
			command: undefined,
			initFile: { kind: "none" },
			mounts: `urlmap 'local://' '${mounted}'\n`,
			seedScript: "",
			urlCwd: "local://inner",
			env: {},
		});
		assert.equal(plan.kind, "unusable");
		assert.match(plan.reason, /Use a host directory, or pass `command`/);
	});

	it("ends with the init file's status when it fails", async () => {
		const shell = await open({ shell: { kind: "session" }, initFile: fileWith("failing.sh", "return 9\n") });
		assert.equal(await shell.exited, 9);
	});
});

describe("the session's shell with a command", { skip: IS_WINDOWS }, () => {
	it("runs it in the URL directory after the mounts, the session's functions and exec.initFile", async () => {
		const initFile = fileWith("once.sh", "alias once='echo ONCE'\n");
		const shell = await open({
			shell: { kind: "session" },
			command: "seeded; once; cat ../note.txt local://note.txt",
			mounts: `urlmap 'local://' '${mounted}'\n`,
			seedScript: "seeded() { echo SEEDED; }\n",
			urlCwd: "local://inner",
			initFile,
		});
		assert.equal(await shell.exited, 0, shell.output());
		assert.equal(shell.output(), "SEEDED\r\nONCE\r\nMOUNTED_NOTE\r\nMOUNTED_NOTE\r\n");
		assert.ok(shell.scratch !== undefined && existsSync(shell.scratch));
		assert.equal((await open({ shell: { kind: "session" }, command: "true" })).scratch, undefined);
	});
});

describe("internal URLs in the session's shell with a command", { skip: IS_WINDOWS }, () => {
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
});

describe("a named shell without a command", { skip: IS_WINDOWS }, () => {
	const rcFiles: Readonly<Record<string, { readonly file: string; readonly env?: Readonly<Record<string, string>> }>> = {
		bash: { file: ".bashrc" },
		zsh: { file: ".zshrc" },
		sh: { file: ".shrc", env: { ENV: join(home, ".shrc") } },
		dash: { file: ".shrc", env: { ENV: join(home, ".shrc") } },
		ksh: { file: ".kshrc" },
	};
	for (const [name, { file, env }] of Object.entries(rcFiles)) {
		const path = findOnPath(name);
		it(`${name} applies exec.initFile after the user's own file and keeps its state`, { skip: path === undefined }, async () => {
			writeFileSync(join(home, file), "from_user=user\norder=user\n");
			const shell = await open({
				shell: { kind: "explicit", shell: path ?? name },
				initFile: fileWith("named.sh", "order=$order-init\nfrom_init() { echo INIT; }\n"),
				env,
			});
			assert.equal(await shell.run("echo $from_user"), "user");
			assert.equal(await shell.run("echo $order"), "user-init");
			assert.equal(await shell.run("from_init"), "INIT");
			assert.equal(await shell.run('echo "zdotdir=$ZDOTDIR env=$ENV"'), `zdotdir= env=${env?.ENV ?? ""}`);
			await shell.run("cd home; kept=two");
			assert.equal(await shell.run("echo $kept $PWD"), `two ${home}`);
			assert.equal(await shell.exit(), 5);
		});

		it(`${name} opens without exec.initFile`, { skip: path === undefined }, async () => {
			const shell = await open({ shell: { kind: "explicit", shell: path ?? name } });
			assert.equal(shell.scratch, undefined);
			await shell.run("kept=three");
			assert.equal(await shell.run("echo $kept"), "three");
			assert.equal(await shell.exit(), 5);
		});
	}

	it("restores the user's ZDOTDIR for zsh", { skip: findOnPath("zsh") === undefined }, async () => {
		const dotfiles = join(root, "dotfiles");
		mkdirSync(dotfiles);
		writeFileSync(join(dotfiles, ".zshenv"), "from_env=env\n");
		writeFileSync(join(dotfiles, ".zshrc"), "from_rc=rc\n");
		const shell = await open({
			shell: { kind: "explicit", shell: findOnPath("zsh") ?? "zsh" },
			initFile: fileWith("zdot.sh", "from_init=init\n"),
			env: { ZDOTDIR: dotfiles },
		});
		assert.equal(await shell.run("echo $from_env $from_rc $from_init"), "env rc init");
		assert.equal(await shell.run("echo $ZDOTDIR"), dotfiles);
		assert.doesNotMatch(await shell.run('echo "$HISTFILE"'), /omp-actual-terminal-launch-/);
	});
});

describe("a launch that cannot apply exec.initFile", () => {
	const request = { host, mounts: "", seedScript: "", urlCwd: undefined, env: {} };
	it("is unusable for a shell that is not POSIX, with and without a command", async () => {
		const initFile = fileWith("posix.sh", "true\n");
		for (const shell of ["/usr/bin/fish", "pwsh", "powershell.exe"]) {
			for (const command of ["echo hi", undefined]) {
				const plan = await planLaunch({ ...request, shell: { kind: "explicit", shell }, command, initFile });
				assert.equal(plan.kind, "unusable", `${shell} ${command}`);
			}
		}
	});

	it("opens PowerShell interactively when none is set", async () => {
		const plan = await planLaunch({
			...request,
			shell: { kind: "explicit", shell: "pwsh" },
			command: undefined,
			initFile: { kind: "none" },
		});
		assert.deepEqual(plan, { kind: "ready", argv: ["pwsh", "-NoProfile", "-NoLogo"], env: {}, scratch: undefined });
	});
});
