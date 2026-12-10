import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import { after, describe, it, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { type Static, Type } from "@oh-my-pi/omptype/typebox";
import { type LuauFunction, LuauState, type LuauTable } from "luau-web";
import { findTern } from "../src/omomp-shared/tern-plugin.ts";
import { TERN_PLUGIN_ID } from "../src/tern-plugin-install.ts";

const PACKAGE_DIR = fileURLToPath(new URL("../tern-plugin", import.meta.url));
const PLUGIN_ID = "^[a-z][a-z0-9-]{0,31}$";
const STYLES_CAP_BYTES = 256 * 1024;

const MANIFEST = Type.Object(
	{
		schema: Type.Literal(1),
		id: Type.String({ pattern: PLUGIN_ID }),
		name: Type.String(),
		version: Type.String(),
		description: Type.Optional(Type.String()),
		icon: Type.Optional(Type.String()),
		host: Type.Optional(Type.String()),
		window: Type.Optional(Type.String()),
		styles: Type.Optional(Type.Array(Type.String())),
		locales: Type.Optional(Type.String()),
		default_locale: Type.Optional(Type.String()),
		l10n: Type.Optional(
			Type.Record(
				Type.String(),
				Type.Object({
					name: Type.Optional(Type.String()),
					description: Type.Optional(Type.String()),
					blocks: Type.Optional(Type.Record(Type.String(), Type.Object({ title: Type.Optional(Type.String()) }))),
				}),
			),
		),
		blocks: Type.Optional(
			Type.Array(
				Type.Object(
					{
						id: Type.String({ pattern: PLUGIN_ID }),
						title: Type.String(),
						icon: Type.Optional(Type.String()),
						files: Type.Optional(Type.Array(Type.String())),
						palette: Type.Optional(Type.Boolean()),
						fullscreen: Type.Optional(Type.Boolean()),
					},
					{ additionalProperties: false },
				),
			),
		),
		lenses: Type.Optional(
			Type.Array(
				Type.Object(
					{ id: Type.String({ pattern: PLUGIN_ID }), match: Type.Array(Type.String(), { minItems: 1 }) },
					{ additionalProperties: false },
				),
			),
		),
	},
	{ additionalProperties: false },
);
const PACKAGE_JSON = Type.Object({ version: Type.String(), files: Type.Array(Type.String()) });

type Manifest = Static<typeof MANIFEST>;
type ManifestCheck = { readonly kind: "valid"; readonly manifest: Manifest } | { readonly kind: "problem"; readonly problem: string };

function insidePackage(path: string): boolean {
	if (path === "" || isAbsolute(path) || /^[A-Za-z]:|^[\\/]/.test(path)) return false;
	return path.split(/[\\/]/).every((part) => part !== "..");
}

function fileSize(path: string): number | undefined {
	const stat = statSync(path, { throwIfNoEntry: false });
	return stat?.isFile() ? stat.size : undefined;
}

function checkManifest(value: unknown, dir: string): ManifestCheck {
	const parsed = MANIFEST.safeParse(value);
	if (!parsed.success) return { kind: "problem", problem: parsed.error.message };
	const manifest = parsed.data;
	const nameLength = [...manifest.name].length;
	if (nameLength < 1 || nameLength > 64) return { kind: "problem", problem: "name must be 1-64 characters" };
	const entries = [
		["host", manifest.host],
		["window", manifest.window],
	] as const;
	if (entries.every(([, entry]) => entry === undefined)) return { kind: "problem", problem: "needs a host or window entry" };
	for (const [key, entry] of entries) {
		if (entry === undefined) continue;
		if (!insidePackage(entry)) return { kind: "problem", problem: `${key} "${entry}" must be a relative path inside the plugin` };
		if (!/\.luau?$/.test(entry)) return { kind: "problem", problem: `${key} "${entry}" must be a .luau or .lua file` };
	}
	const styles = manifest.styles ?? [];
	const outside = styles.find((style) => !insidePackage(style));
	if (outside !== undefined) return { kind: "problem", problem: `style "${outside}" must be a relative path inside the plugin` };
	if (manifest.blocks !== undefined && manifest.host === undefined) return { kind: "problem", problem: "blocks need a host entry" };
	if (manifest.lenses !== undefined && manifest.host === undefined) return { kind: "problem", problem: "lenses need a host entry" };
	for (const [, entry] of entries) {
		if (entry !== undefined && fileSize(join(dir, entry)) === undefined) return { kind: "problem", problem: `missing entry ${entry}` };
	}
	let stylesBytes = 0;
	for (const style of styles) {
		const size = fileSize(join(dir, style));
		if (size === undefined) return { kind: "problem", problem: `cannot read style ${style}` };
		stylesBytes += size;
	}
	if (stylesBytes > STYLES_CAP_BYTES) return { kind: "problem", problem: "styles are larger than 256 KiB" };
	return { kind: "valid", manifest };
}

function packagedManifestValue(): unknown {
	return Bun.TOML.parse(readFileSync(join(PACKAGE_DIR, "plugin.toml"), "utf8"));
}

function packagedManifest(): Manifest {
	const check = checkManifest(packagedManifestValue(), PACKAGE_DIR);
	assert.ok(check.kind === "valid", check.kind === "problem" ? check.problem : "");
	return check.manifest;
}

function windowSource(): string {
	const entry = packagedManifest().window;
	assert.ok(entry !== undefined, "the manifest names no window entry");
	return readFileSync(join(PACKAGE_DIR, entry), "utf8");
}

const COMMAND_DEF_FIELDS = ["available", "group", "icon", "id", "keys", "run", "title"] as const;
const SURFACE_OPTS_FIELDS = ["as", "depth", "max_chars", "nodes", "root"] as const;
const TOAST_LEVELS = ["error", "info", "success"] as const;
const STUBBED_API: Readonly<Record<string, readonly string[]>> = {
	AgentBlock: ["pane"],
	AgentsCx: ["ask", "list"],
	SessionCx: ["focused", "surface"],
	SurfaceTree: ["surface"],
	"SurfaceTree.surface": ["role"],
	WindowCx: ["agents", "session", "toast"],
	tern: ["command", "getenv"],
};

const STUB_SOURCE = `
local commandFields, surfaceFields, toastLevels = ...
local stubbed = {}

local function set(csv)
	local members = {}
	for item in string.gmatch(csv, "[^,]+") do
		members[item] = true
	end
	return members
end

local allowedCommand, allowedSurface, allowedToast = set(commandFields), set(surfaceFields), set(toastLevels)

local function strict(name, members)
	local keys = {}
	for key in pairs(members) do
		table.insert(keys, key)
	end
	table.sort(keys)
	stubbed[name] = table.concat(keys, ",")
	return setmetatable(members, {
		__index = function(_, key)
			error(name .. "." .. tostring(key) .. " is not part of the stubbed Tern API", 2)
		end,
		__newindex = function(_, key)
			error(name .. "." .. tostring(key) .. " is read-only", 2)
		end,
	})
end

local function only(kind, value, allowed)
	if type(value) ~= "table" then
		error(kind .. " must be a table", 3)
	end
	for key in pairs(value) do
		if not allowed[key] then
			error(kind .. " has no field " .. tostring(key), 3)
		end
	end
end

local function window(getenv, command)
	return strict("tern", {
		getenv = function(name)
			return getenv(name)
		end,
		command = function(def)
			only("CommandDef", def, allowedCommand)
			command(def)
		end,
	})
end

local function context(focused, agentPane, surface, refusal, record)
	return strict("WindowCx", {
		session = strict("SessionCx", {
			focused = function(_self)
				return focused
			end,
			surface = function(_self, pane, opts)
				if opts ~= nil then
					only("SurfaceOpts", opts, allowedSurface)
				end
				if pane ~= focused or surface == "none" then
					return nil
				end
				if surface == "text" then
					return "omp session"
				end
				local role = if surface == "omp" then "omp.session" else "shell"
				return strict("SurfaceTree", { surface = strict("SurfaceTree.surface", { role = role }) })
			end,
		}),
		agents = strict("AgentsCx", {
			list = function(_self)
				if agentPane == nil then
					return {}
				end
				return { strict("AgentBlock", { pane = agentPane }) }
			end,
			ask = function(_self, pane, text)
				if refusal ~= nil then
					error(refusal, 0)
				end
				record("ask", pane, text)
			end,
		}),
		toast = function(_self, level, ...)
			if not allowedToast[level] then
				error("ToastLevel has no value " .. tostring(level), 2)
			end
			record("toast", level, ...)
		end,
	})
end

local function members()
	local names = {}
	for name, keys in pairs(stubbed) do
		table.insert(names, name .. ":" .. keys)
	end
	table.sort(names)
	return table.concat(names, ";")
end

return window, context, members
`;

const LANGUAGE_ENV = ["OMOMP_LANG", "LC_ALL", "LC_MESSAGES", "LANG"];
const TITLE = { zh: "omp：打开终端控制台", en: "omp: Open terminal Console" } as const;

type Language = keyof typeof TITLE;
type Environment = Readonly<Record<string, string>>;
type Command = { readonly id: string; readonly title: string; readonly run: LuauFunction };
type Loaded = {
	readonly commands: readonly Command[];
	readonly reads: readonly string[];
	readonly context: LuauFunction;
	readonly members: LuauFunction;
};
type Surface = "omp" | "other" | "text" | "none";
type Scenario = {
	readonly name: string;
	readonly language: Language;
	readonly focused?: number;
	readonly agentPane?: number;
	readonly surface: Surface;
	readonly refusal?: string;
};
type Outcome = { readonly asked: readonly (readonly unknown[])[]; readonly toasts: readonly (readonly unknown[])[] };

function commandOf(def: LuauTable): Command {
	const id: unknown = def.get("id");
	const title: unknown = def.get("title");
	const run: LuauFunction = def.get("run");
	assert.ok(typeof id === "string" && typeof title === "string" && typeof run === "function");
	return { id, title, run };
}

async function loadWindow(t: TestContext, env: Environment, source = windowSource()): Promise<Loaded> {
	const state = await LuauState.createAsync({});
	t.after(() => state.destroy());
	const [window, context, members] = await state.loadstring(STUB_SOURCE, "tern-stub", true)(
		COMMAND_DEF_FIELDS.join(","),
		SURFACE_OPTS_FIELDS.join(","),
		TOAST_LEVELS.join(","),
	);
	const commands: Command[] = [];
	const reads: string[] = [];
	const [tern] = await window(
		(name: string) => {
			reads.push(name);
			return env[name];
		},
		(def: LuauTable) => {
			commands.push(commandOf(def));
		},
	);
	state.env.global.set("tern", tern, true);
	await state.loadstring(source, "window.luau", true)();
	return { commands, reads, context, members };
}

async function runConsole(loaded: Loaded, scenario: Scenario): Promise<Outcome> {
	const asked: (readonly unknown[])[] = [];
	const toasts: (readonly unknown[])[] = [];
	const record = (kind: string, ...parts: unknown[]) => {
		(kind === "ask" ? asked : toasts).push(parts);
	};
	const [cx] = await loaded.context(scenario.focused, scenario.agentPane, scenario.surface, scenario.refusal, record);
	const [command] = loaded.commands;
	assert.ok(command);
	await command.run(cx);
	return { asked, toasts };
}

const AGENT_DIR = mkdtempSync(join(tmpdir(), "omp-actual-terminal-omomp-"));
writeFileSync(join(AGENT_DIR, "omomp.yml"), "omomp-lang:\n  language: zh\n");
after(() => rmSync(AGENT_DIR, { recursive: true, force: true }));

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

const NO_OMP_PANE = { en: ["error", "No omp pane is focused"], zh: ["error", "没有聚焦的 omp 窗格"] } as const;
const REFUSED = { en: "omp did not take /terminals", zh: "omp 没有接收 /terminals" } as const;
const NOT_ASKED: readonly Scenario[] = [
	{ name: "a focused agent pane whose surface is not omp's", language: "en", focused: 7, agentPane: 7, surface: "other" },
	{ name: "no focused pane", language: "en", agentPane: 7, surface: "omp" },
	{ name: "a focused omp surface with no agent block", language: "en", focused: 7, surface: "omp" },
	{ name: "an agent block in another pane", language: "en", focused: 7, agentPane: 8, surface: "omp" },
	{ name: "a focused agent pane whose surface reads as text", language: "en", focused: 7, agentPane: 7, surface: "text" },
	{ name: "a focused agent pane the surface read no longer finds", language: "en", focused: 7, agentPane: 7, surface: "none" },
	{ name: "no focused pane, in Chinese", language: "zh", agentPane: 7, surface: "omp" },
];

describe("the packaged Tern plugin manifest", () => {
	it("passes Tern's schema 1 text and package rules", () => {
		assert.deepEqual(checkManifest(packagedManifestValue(), PACKAGE_DIR).kind, "valid");
	});

	it("carries this package's id and version, and ships inside the package", () => {
		const manifest = packagedManifest();
		const pkg = PACKAGE_JSON.safeParse(JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")));
		assert.ok(pkg.success, pkg.success ? "" : pkg.error.message);
		assert.deepEqual(
			{ id: manifest.id, version: manifest.version, shipped: pkg.data.files.includes("tern-plugin") },
			{ id: TERN_PLUGIN_ID, version: pkg.data.version, shipped: true },
		);
	});

	it("reports the first rule a manifest breaks, as Tern's loader does", () => {
		const value = packagedManifestValue();
		assert.ok(typeof value === "object" && value !== null);
		const broken = (change: Readonly<Record<string, unknown>>, ...drop: string[]) => {
			const tampered: Record<string, unknown> = { ...value, ...change };
			for (const key of drop) delete tampered[key];
			const check = checkManifest(tampered, PACKAGE_DIR);
			return check.kind === "problem" ? check.problem : "valid";
		};
		assert.match(broken({ entry: "window.luau" }), /entry must be removed/);
		assert.match(broken({ schema: "1" }), /^schema /);
		assert.match(broken({ id: "Omp" }), /^id must be a string matching/);
		assert.equal(broken({ name: "" }), "name must be 1-64 characters");
		assert.equal(broken({}, "window"), "needs a host or window entry");
		assert.equal(broken({ window: "../window.luau" }), 'window "../window.luau" must be a relative path inside the plugin');
		assert.equal(broken({ window: "window.js" }), 'window "window.js" must be a .luau or .lua file');
		assert.equal(broken({ lenses: [{ id: "get", match: ["kubectl get *"] }] }), "lenses need a host entry");
		assert.equal(broken({ window: "absent.luau" }), "missing entry absent.luau");
	});
});

describe("the Tern plugin's window entry", () => {
	it("registers only the Console command, bound as action plugin.omp-actual-terminal.console", async (t) => {
		const loaded = await loadWindow(t, { OMOMP_LANG: "en" });
		assert.deepEqual(
			loaded.commands.map((command) => `plugin.${packagedManifest().id}.${command.id}`),
			["plugin.omp-actual-terminal.console"],
		);
	});

	it("asks the focused omp agent pane for /terminals, using only the stubbed Tern API", async (t) => {
		const loaded = await loadWindow(t, { OMOMP_LANG: "en" });
		assert.deepEqual(await runConsole(loaded, { name: "omp agent", language: "en", focused: 7, agentPane: 7, surface: "omp" }), {
			asked: [[7, "/terminals"]],
			toasts: [],
		});
		const [members] = await loaded.members();
		assert.equal(
			members,
			Object.entries(STUBBED_API)
				.map(([name, keys]) => `${name}:${keys.join(",")}`)
				.sort()
				.join(";"),
		);
	});

	for (const scenario of NOT_ASKED) {
		it(`toasts instead of asking for ${scenario.name}`, async (t) => {
			const loaded = await loadWindow(t, { OMOMP_LANG: scenario.language });
			assert.deepEqual(await runConsole(loaded, scenario), { asked: [], toasts: [NO_OMP_PANE[scenario.language]] });
		});
	}

	for (const language of ["en", "zh"] as const) {
		it(`toasts omp's refusal of /terminals in ${language}`, async (t) => {
			const loaded = await loadWindow(t, { OMOMP_LANG: language });
			const scenario: Scenario = { name: "refusal", language, focused: 7, agentPane: 7, surface: "omp", refusal: "composer is busy" };
			assert.deepEqual(await runConsole(loaded, scenario), {
				asked: [],
				toasts: [["error", REFUSED[language], "composer is busy"]],
			});
		});
	}

	for (const vector of VECTORS) {
		it(`titles the command in ${vector.language} for ${vector.name}, reading only the language variables`, async (t) => {
			const { commands, reads } = await loadWindow(t, vector.env);
			assert.deepEqual(
				commands.map((command) => command.title),
				[TITLE[vector.language]],
			);
			assert.deepEqual(
				reads.filter((name) => !LANGUAGE_ENV.includes(name)),
				[],
			);
		});
	}
});

describe("the stubbed Tern API", () => {
	it("rejects a window entry that reaches past it", async (t) => {
		const source = windowSource();
		await assert.rejects(
			loadWindow(t, {}, `${source}\ntern.on("theme", function() end)\n`),
			/tern\.on is not part of the stubbed Tern API/,
		);
		const extraField = source.replace('id = "console",', 'id = "console",\n\thidden = true,');
		assert.notEqual(extraField, source);
		await assert.rejects(loadWindow(t, {}, extraField), /CommandDef has no field hidden/);
		const warning = source.replace('cx:toast("error", chinese and "没有聚焦', 'cx:toast("warning", chinese and "没有聚焦');
		assert.notEqual(warning, source);
		const loaded = await loadWindow(t, {}, warning);
		await assert.rejects(runConsole(loaded, { name: "no pane", language: "en", surface: "omp" }), /ToastLevel has no value warning/);
	});
});

function declarationBlock(declarations: string, header: string, end: string): string {
	const lines = declarations.split(/\r?\n/);
	const start = lines.indexOf(header);
	assert.notEqual(start, -1, `tern.d.luau has no line ${header}`);
	const stop = lines.indexOf(end, start + 1);
	assert.notEqual(stop, -1, `tern.d.luau never closes ${header}`);
	return lines
		.slice(start + 1, stop)
		.filter((line) => !line.trimStart().startsWith("--"))
		.join("\n");
}

function fieldsOf(body: string): Map<string, string> {
	const text = body.trim().replace(/^\{([\s\S]*)\}\??$/, "$1");
	const parts: string[] = [];
	let depth = 0;
	let start = 0;
	for (let index = 0; index < text.length; index++) {
		const char = text.charAt(index);
		if ("({[".includes(char)) depth++;
		else if (")}]".includes(char)) depth--;
		else if (depth === 0 && (char === "," || char === "\n")) {
			parts.push(text.slice(start, index));
			start = index + 1;
		}
	}
	parts.push(text.slice(start));
	const fields = new Map<string, string>();
	for (const part of parts) {
		const match = /^\s*(\w+)\s*:([\s\S]*)$/.exec(part);
		if (match?.[1] !== undefined && match[2] !== undefined) fields.set(match[1], match[2].trim());
	}
	return fields;
}

function externMembers(body: string): Set<string> {
	return new Set([...body.matchAll(/^\t(?:function (\w+)\(|(\w+):)/gm)].map((match) => match[1] ?? match[2] ?? ""));
}

const TERN = findTern();

describe("the Tern API the stub stands in for", { skip: TERN.kind === "not_installed" }, () => {
	it("is declared by the installed Tern's tern.d.luau", { timeout: 30_000 }, (t) => {
		assert.ok(TERN.kind === "found");
		const dir = mkdtempSync(join(tmpdir(), "omp-actual-terminal-tern-types-"));
		t.after(() => rmSync(dir, { recursive: true, force: true }));
		const generated = Bun.spawnSync([TERN.path, "plugin", "types", dir], { stdout: "pipe", stderr: "pipe", timeout: 25_000 });
		assert.equal(generated.exitCode, 0, generated.stderr.toString());
		const declarations = readFileSync(join(dir, "tern.d.luau"), "utf8");
		const record = (name: string) => fieldsOf(declarationBlock(declarations, `export type ${name} = {`, "}"));
		const surfaceTree = record("SurfaceTree");
		const toastLevel = declarations.split(/\r?\n/).find((line) => line.startsWith("export type ToastLevel = "));
		assert.ok(toastLevel !== undefined, "tern.d.luau declares no ToastLevel");
		const declared: Readonly<Record<string, ReadonlySet<string>>> = {
			tern: new Set(fieldsOf(declarationBlock(declarations, "declare tern: {", "}")).keys()),
			WindowCx: externMembers(declarationBlock(declarations, "declare extern type WindowCx with", "end")),
			SessionCx: externMembers(declarationBlock(declarations, "declare extern type SessionCx with", "end")),
			AgentsCx: externMembers(declarationBlock(declarations, "declare extern type AgentsCx with", "end")),
			AgentBlock: new Set(record("AgentBlock").keys()),
			SurfaceTree: new Set(surfaceTree.keys()),
			"SurfaceTree.surface": new Set(fieldsOf(surfaceTree.get("surface") ?? "").keys()),
			CommandDef: new Set(record("CommandDef").keys()),
			SurfaceOpts: new Set(record("SurfaceOpts").keys()),
			ToastLevel: new Set([...toastLevel.matchAll(/"([^"]+)"/g)].map((match) => match[1] ?? "")),
		};
		const stubbed: Readonly<Record<string, readonly string[]>> = {
			...STUBBED_API,
			CommandDef: COMMAND_DEF_FIELDS,
			SurfaceOpts: SURFACE_OPTS_FIELDS,
			ToastLevel: TOAST_LEVELS,
		};
		const undeclared = Object.entries(stubbed).flatMap(([name, members]) =>
			members.filter((member) => !declared[name]?.has(member)).map((member) => `${name}.${member}`),
		);
		assert.deepEqual(undeclared, []);
	});
});
