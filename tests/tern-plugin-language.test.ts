import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { LuauState } from "luau-web";

const WINDOW_SOURCE = readFileSync(fileURLToPath(new URL("../tern-plugin/window.luau", import.meta.url)), "utf8");
const LANGUAGE_ENV = ["OMOMP_LANG", "LC_ALL", "LC_MESSAGES", "LANG"];
const TITLE = { zh: "omp：打开终端控制台", en: "omp: Open terminal Console" } as const;

type Language = keyof typeof TITLE;
type Environment = Readonly<Record<string, string>>;
type Command = { readonly id: string; readonly title: string; readonly run: (cx: object) => Promise<unknown> };
type Loaded = { readonly state: LuauState; readonly commands: readonly Command[]; readonly reads: readonly string[] };
type Pane = { readonly id: string; readonly role: string };
type Outcome = { readonly asked: readonly (readonly string[])[]; readonly toasts: readonly (readonly string[])[] };

const CONTEXT_SOURCE = `
local focused, role, record = ...
return {
	session = {
		focused = function(_self) return focused end,
		surface = function(_self, pane) return { surface = { role = if pane == focused then role else "shell" } } end,
	},
	agents = {
		list = function(_self) if focused == nil then return {} end return { { pane = focused } } end,
		ask = function(_self, pane, text) record("ask", pane, text) end,
	},
	toast = function(_self, ...) record("toast", ...) end,
}
`;

async function loadWindow(env: Environment): Promise<Loaded> {
	const commands: Command[] = [];
	const reads: string[] = [];
	const state = await LuauState.createAsync({
		tern: {
			getenv: (name: string) => {
				reads.push(name);
				return env[name];
			},
			command: (spec: Command) => {
				commands.push(spec);
			},
		},
	});
	await state.loadstring(WINDOW_SOURCE, "window.luau", true)();
	return { state, commands, reads };
}

async function runConsole(state: LuauState, command: Command, focused: Pane): Promise<Outcome> {
	const asked: (readonly string[])[] = [];
	const toasts: (readonly string[])[] = [];
	const record = (kind: string, ...parts: string[]) => {
		(kind === "ask" ? asked : toasts).push(parts);
	};
	const [cx] = await state.loadstring(CONTEXT_SOURCE, "cx", true)(focused.id, focused.role, record);
	await command.run(cx);
	return { asked, toasts };
}

const AGENT_DIR = mkdtempSync(join(tmpdir(), "omp-actual-terminal-omomp-"));
writeFileSync(join(AGENT_DIR, "omomp.yml"), "omomp-lang:\n  language: zh\n");

const VECTORS: readonly { readonly name: string; readonly env: Environment; readonly language: Language }[] = [
	{ name: 'OMOMP_LANG=" ZH "', env: { OMOMP_LANG: " ZH " }, language: "zh" },
	{ name: "OMOMP_LANG=zh-CN, LANG=en_US.UTF-8", env: { OMOMP_LANG: "zh-CN", LANG: "en_US.UTF-8" }, language: "en" },
	{ name: 'LC_ALL="", LC_MESSAGES=zh_CN.UTF-8', env: { LC_ALL: "", LC_MESSAGES: "zh_CN.UTF-8" }, language: "zh" },
	{ name: "LC_ALL=C, LANG=zh_CN.UTF-8", env: { LC_ALL: "C", LANG: "zh_CN.UTF-8" }, language: "en" },
	{ name: "nothing set", env: {}, language: "en" },
	{
		name: "no OMOMP_LANG, agent-dir omomp.yml says zh, LANG=en_US.UTF-8",
		env: { PI_CODING_AGENT_DIR: AGENT_DIR, LANG: "en_US.UTF-8" },
		language: "en",
	},
];

describe("the Tern plugin's Luau language resolution", () => {
	for (const vector of VECTORS) {
		it(`resolves ${vector.language} for ${vector.name}`, async () => {
			const { state, commands, reads } = await loadWindow(vector.env);
			assert.deepEqual(
				commands.map((command) => command.title),
				[TITLE[vector.language]],
			);
			assert.deepEqual(
				reads.filter((name) => !LANGUAGE_ENV.includes(name)),
				[],
			);
			state.destroy();
		});
	}
});

describe("the Tern plugin's palette command", () => {
	it("registers only the Console command, which asks the focused omp pane for /terminals", async () => {
		const { state, commands } = await loadWindow({ OMOMP_LANG: "en" });
		assert.deepEqual(
			commands.map((command) => command.id),
			["console"],
		);
		const [command] = commands;
		assert.ok(command);
		assert.deepEqual(await runConsole(state, command, { id: "pane-1", role: "omp.session" }), {
			asked: [["pane-1", "/terminals"]],
			toasts: [],
		});
		assert.deepEqual(await runConsole(state, command, { id: "pane-2", role: "shell" }), {
			asked: [],
			toasts: [["error", "No omp pane is focused"]],
		});
		state.destroy();
	});
});
