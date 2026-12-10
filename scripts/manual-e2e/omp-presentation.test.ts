import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

describe("host presentation activation", () => {
	it("rejects an omp-shaped Node host before touching another host member, loading modules or registering tools", (t) => {
		const temporary = mkdtempSync(join(tmpdir(), "omp-bun-admission-"));
		t.after(() => rmSync(temporary, { recursive: true, force: true }));
		const root = fileURLToPath(new URL("../../", import.meta.url));
		const compiled = join(temporary, "plugin.mjs");
		const build = spawnSync(
			process.execPath,
			["build", join(root, "src/index.ts"), "--target=node", "--external=@oh-my-pi/pi-*", "--outfile", compiled],
			{ cwd: root, encoding: "utf8" },
		);
		assert.equal(build.status, 0, `${build.stdout}\n${build.stderr}`);
		const writeStubModules = (modules: string): void => {
			const bundle = readFileSync(compiled, "utf8");
			const specifiers = new Map<string, Set<string>>();
			for (const match of bundle.matchAll(/^(?:import|export)\s+[^"']*?from\s*["']([^"']+)["']/gm)) {
				const specifier = match[1];
				assert.ok(specifier);
				if (specifier.startsWith("node:")) continue;
				const names = specifiers.get(specifier) ?? new Set<string>();
				const clause = match[0].slice(0, match[0].lastIndexOf("from"));
				const namespace = /\*\s+as\s+(\w+)/.exec(clause)?.[1];
				if (namespace) {
					for (const use of bundle.matchAll(new RegExp(`\\b${namespace}\\.(\\w+)`, "g"))) {
						assert.ok(use[1]);
						names.add(use[1]);
					}
				}
				const named = /\{([\s\S]*)\}/.exec(clause)?.[1];
				if (named) {
					for (const part of named.split(",")) {
						const member = part.trim().replace(/^type\s+/, "");
						if (!member) continue;
						const name = /\bas\s+(\w+)\s*$/.exec(member)?.[1] ?? member;
						if (name !== "default") names.add(name);
					}
				}
				specifiers.set(specifier, names);
			}
			const stubSource =
				"const base = function () {};\n" +
				"const stub = new Proxy(base, {\n" +
				'\tget: (target, prop) => prop === Symbol.toPrimitive ? () => 0 : prop === "then" ? undefined : stub,\n' +
				"\tapply: () => stub,\n" +
				"\tconstruct: () => stub,\n" +
				"});\nexport default stub;\n";
			const packages = new Map<string, Map<string, string>>();
			for (const [specifier, names] of specifiers) {
				const segments = specifier.split("/");
				const packageName = specifier.startsWith("@") ? segments.slice(0, 2).join("/") : (segments[0] ?? specifier);
				const subpath = specifier.startsWith("@") ? segments.slice(2).join("/") : segments.slice(1).join("/");
				const file = subpath === "" ? "index.mjs" : `${subpath}.mjs`;
				const target = join(modules, packageName, file);
				mkdirSync(dirname(target), { recursive: true });
				const declarations = [...names].map((name) => `export const ${name} = stub;`).join("\n");
				writeFileSync(target, `${stubSource}${declarations}\n`);
				const exportsMap = packages.get(packageName) ?? new Map<string, string>();
				exportsMap.set(subpath === "" ? "." : `./${subpath}`, `./${file}`);
				packages.set(packageName, exportsMap);
			}
			for (const [packageName, exportsMap] of packages) {
				writeFileSync(
					join(modules, packageName, "package.json"),
					JSON.stringify({
						name: packageName,
						type: "module",
						exports: Object.fromEntries(exportsMap),
					}),
				);
			}
		};
		const modules = join(dirname(compiled), "node_modules");
		writeStubModules(modules);
		const hostStub = pathToFileURL(join(root, "src/omomp-shared/host-stub.ts")).href;
		const result = spawnSync(
			"node",
			[
				"--input-type=module",
				"--eval",
				`
			import assert from "node:assert/strict";
			import factory from ${JSON.stringify(pathToFileURL(compiled).href)};
			import { stubExtensionApi } from ${JSON.stringify(hostStub)};
			let registrations = 0;
			assert.throws(
				() => factory(stubExtensionApi({ arktype: {}, registerTool() { registrations++; } })),
				/requires a Bun host with Bun\\.Terminal; the current runtime is not Bun/,
			);
			assert.equal(registrations, 0);
			console.log("NODE_HOST_REJECTED");
		`,
			],
			{ encoding: "utf8" },
		);
		assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
		assert.match(result.stdout, /NODE_HOST_REJECTED/);
	});
});
