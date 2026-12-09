import assert from "node:assert/strict";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import {
	ensureTernPlugin,
	type InstallOutcome,
	installTernPlugin,
	TERN_PLUGIN_ID,
	TernPluginInstallError,
} from "../src/tern-plugin-install.ts";
import { type TernDoubleOptions, ternDouble } from "./tern-cli-double.ts";

const packageDir = fileURLToPath(new URL("../tern-plugin", import.meta.url));

function makeTern(t: TestContext, options: TernDoubleOptions = {}) {
	const root = mkdtempSync(join(tmpdir(), "tern-plugin-install-"));
	t.after(() => {
		rmSync(root, { recursive: true, force: true });
	});
	const pluginRoot = join(root, "Tern plugins with spaces");
	mkdirSync(pluginRoot);
	const tern = ternDouble(pluginRoot, options);
	return {
		root,
		copy: join(pluginRoot, TERN_PLUGIN_ID),
		link: join(pluginRoot, `${TERN_PLUGIN_ID}.path`),
		tern,
		locate: () => tern.found,
	};
}

function failed(outcome: InstallOutcome) {
	assert.equal(outcome.kind, "failed");
	assert.ok(outcome.kind === "failed");
	return outcome.failure;
}

describe("installing the Tern plugin this package ships", () => {
	it("installs the packaged plugin when Tern lists no such plugin", async (t) => {
		const h = makeTern(t);
		assert.deepEqual(await installTernPlugin({ locate: h.locate }), { kind: "installed" });
		assert.deepEqual(h.tern.calls, [["dir"], ["list"], ["install", packageDir]]);
		assert.deepEqual(readFileSync(join(h.copy, "plugin.toml")), readFileSync(join(packageDir, "plugin.toml")));
		assert.deepEqual(readFileSync(join(h.copy, "window.luau")), readFileSync(join(packageDir, "window.luau")));
	});

	it("replaces an installed copy that differs from the packaged plugin", async (t) => {
		const h = makeTern(t);
		cpSync(packageDir, h.copy, { recursive: true });
		writeFileSync(join(h.copy, "plugin.toml"), 'schema = 1\nid = "omp-actual-terminal"\nversion = "0.0.0"\nwindow = "window.luau"\n');
		assert.deepEqual(await installTernPlugin({ locate: h.locate }), { kind: "installed" });
		assert.deepEqual(h.tern.calls.slice(2), [["install", packageDir]]);
		assert.deepEqual(readFileSync(join(h.copy, "plugin.toml")), readFileSync(join(packageDir, "plugin.toml")));
	});

	it("changes nothing when Tern lists a matching copy", async (t) => {
		const h = makeTern(t);
		cpSync(packageDir, h.copy, { recursive: true });
		assert.deepEqual(await installTernPlugin({ locate: h.locate }), { kind: "current" });
		assert.deepEqual(h.tern.calls, [["dir"], ["list"]]);
		await ensureTernPlugin({ locate: h.locate });
		assert.deepEqual(h.tern.calls, [["dir"], ["list"], ["dir"], ["list"]]);
	});

	it("leaves a linked copy untouched", async (t) => {
		const h = makeTern(t);
		const checkout = join(h.root, "developer checkout");
		cpSync(packageDir, checkout, { recursive: true });
		writeFileSync(h.link, `${checkout}\n`);
		assert.deepEqual(await installTernPlugin({ locate: h.locate }), { kind: "linked" });
		assert.deepEqual(h.tern.calls, [["dir"]]);
		assert.equal(readFileSync(h.link, "utf8"), `${checkout}\n`);
		assert.equal(existsSync(join(checkout, "window.luau")), true);
		assert.equal(existsSync(h.copy), false);
	});

	it("does nothing without a tern executable", async (t) => {
		const h = makeTern(t);
		const locate = () => ({ kind: "not_installed" }) as const;
		assert.deepEqual(await installTernPlugin({ locate }), { kind: "unavailable" });
		await ensureTernPlugin({ locate });
		assert.equal(existsSync(h.copy), false);
	});

	it("rejects loading with Tern's diagnostics when the plugin directory or catalog fails", async (t) => {
		for (const failure of ["dir", "list"] as const) {
			const h = makeTern(t, { failure });
			assert.equal(failed(await installTernPlugin({ locate: h.locate })).stage, "inspect");
			assert.equal(
				h.tern.calls.some(([verb]) => verb === "install"),
				false,
			);
			await assert.rejects(
				ensureTernPlugin({ locate: h.locate }),
				(error: unknown) => error instanceof TernPluginInstallError && /failed at inspect/.test(error.message),
			);
		}
	});

	it("rejects loading with Tern's diagnostics when install fails, leaving no copy", async (t) => {
		const h = makeTern(t, { failure: "install", failureMessage: "tern plugin: permission denied" });
		const failure = failed(await installTernPlugin({ locate: h.locate }));
		assert.equal(failure.stage, "install");
		assert.match(failure.message, /permission denied/);
		assert.equal(existsSync(h.copy), false);
		await assert.rejects(
			ensureTernPlugin({ locate: h.locate }),
			(error: unknown) =>
				error instanceof TernPluginInstallError && /failed at install/.test(error.message) && /permission denied/.test(error.message),
		);
	});
});

describe("the packaged Tern plugin manifest", () => {
	it("declares this package's id and version, and ships with the package", () => {
		const manifest: unknown = Bun.TOML.parse(readFileSync(join(packageDir, "plugin.toml"), "utf8"));
		const pkg: unknown = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
		assert.ok(typeof manifest === "object" && manifest !== null);
		assert.ok(typeof pkg === "object" && pkg !== null && "version" in pkg && "files" in pkg);
		assert.deepEqual(
			{
				schema: Reflect.get(manifest, "schema"),
				id: Reflect.get(manifest, "id"),
				name: Reflect.get(manifest, "name"),
				version: Reflect.get(manifest, "version"),
				window: Reflect.get(manifest, "window"),
			},
			{ schema: 1, id: "omp-actual-terminal", name: "omp actual terminal", version: pkg.version, window: "window.luau" },
		);
		assert.equal(existsSync(join(packageDir, "window.luau")), true);
		assert.ok(Array.isArray(pkg.files) && pkg.files.includes("tern-plugin"));
	});
});
