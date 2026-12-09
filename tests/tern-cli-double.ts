import { cpSync, existsSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import type { TernFindResult, TernPluginCli, TernPluginEntry, TernPluginStage, TernResult } from "../src/omomp-shared/tern-plugin.ts";

export interface TernDoubleOptions {
	readonly failure?: TernPluginStage;
	readonly failureMessage?: string;
	readonly stuck?: boolean;
}

export interface TernDouble {
	readonly found: TernFindResult;
	readonly calls: readonly (readonly string[])[];
}

const DEFAULT_VERSION = "0.14.7";

function manifestField(dir: string, field: "id" | "version"): string | undefined {
	const manifest = join(dir, "plugin.toml");
	if (!existsSync(manifest)) return undefined;
	return new RegExp(`^${field}\\s*=\\s*"([^"]*)"`, "m").exec(readFileSync(manifest, "utf8"))?.[1];
}

function entry(id: string, dir: string): TernPluginEntry {
	return { id, version: manifestField(dir, "version") ?? DEFAULT_VERSION, css: "", status: { kind: "ready" } };
}

function ok<T>(value: T): TernResult<T> {
	return { ok: true, value };
}

function refused<T>(stage: TernPluginStage, message: string): TernResult<T> {
	return { ok: false, error: { stage, message } };
}

export function ternDouble(root: string, options: TernDoubleOptions = {}): TernDouble {
	const calls: string[][] = [];
	const removed = new Set<string>();
	const failure = <T>(stage: TernPluginStage): TernResult<T> | undefined =>
		options.failure === stage ? refused(stage, options.failureMessage ?? `tern plugin: ${stage} unavailable`) : undefined;
	const copyOf = (id: string) => join(root, id);
	const linkOf = (id: string) => join(root, `${id}.path`);
	const catalog = (): TernPluginEntry[] => {
		const plugins: TernPluginEntry[] = [{ id: "another-plugin", version: "1.0.0", css: "", status: { kind: "ready" } }];
		for (const name of readdirSync(root)) {
			if (name.endsWith(".path")) plugins.push(entry(name.slice(0, -".path".length), readFileSync(join(root, name), "utf8").trim()));
			else plugins.push(entry(name, join(root, name)));
		}
		if (options.stuck === true) {
			for (const id of removed) if (!plugins.some((plugin) => plugin.id === id)) plugins.push(entry(id, copyOf(id)));
		}
		return plugins;
	};
	const cli: TernPluginCli = {
		path: join(root, "tern"),
		dir: async () => {
			calls.push(["dir"]);
			return failure("dir") ?? ok(root);
		},
		list: async () => {
			calls.push(["list"]);
			return failure("list") ?? ok(catalog());
		},
		install: async (source) => {
			calls.push(["install", source]);
			const id = manifestField(source, "id") ?? "";
			const refusal = failure<{ id: string; version: string; dir: string }>("install");
			if (refusal !== undefined) return refusal;
			if (existsSync(linkOf(id))) return refused("install", `tern plugin: ${id} is linked; unlink it first`);
			rmSync(copyOf(id), { recursive: true, force: true });
			cpSync(source, copyOf(id), { recursive: true });
			return ok({ id, version: manifestField(source, "version") ?? DEFAULT_VERSION, dir: copyOf(id) });
		},
		link: async (dir) => {
			calls.push(["link", dir]);
			return refused("link", "the Tern double does not model link");
		},
		reload: async (id) => {
			calls.push(["reload", id]);
			return refused("reload", "the Tern double does not model reload");
		},
		remove: async (id) => {
			calls.push(["remove", id]);
			const refusal = failure<void>("remove");
			if (refusal !== undefined) return refusal;
			if (existsSync(linkOf(id))) return refused("remove", `tern plugin: ${id} is linked; use unlink`);
			if (!existsSync(copyOf(id))) return refused("remove", `tern plugin: no plugin ${id} in ${root}`);
			rmSync(copyOf(id), { recursive: true });
			removed.add(id);
			return ok(undefined);
		},
		unlink: async (id) => {
			calls.push(["unlink", id]);
			const refusal = failure<void>("unlink");
			if (refusal !== undefined) return refusal;
			if (!existsSync(linkOf(id))) return refused("unlink", `tern plugin: ${id} is not linked`);
			rmSync(linkOf(id));
			removed.add(id);
			return ok(undefined);
		},
	};
	return { found: { kind: "found", path: cli.path, cli }, calls };
}
