import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it, type TestContext } from "node:test";
import {
	type RemovalOutcome,
	removeTernPlugin,
	retireTernPlugin,
	TERN_PLUGIN_ID,
	TernPluginRemovalError,
} from "../src/tern-plugin-removal.ts";
import { type TernDoubleOptions, ternDouble } from "./tern-cli-double.ts";

type Installed = "none" | "copy" | "link";

function makeTern(t: TestContext, installed: Installed, options: TernDoubleOptions = {}) {
	const root = mkdtempSync(join(tmpdir(), "tern-plugin-removal-"));
	t.after(() => {
		rmSync(root, { recursive: true, force: true });
	});
	const pluginRoot = join(root, "Tern plugins with spaces");
	const copy = join(pluginRoot, TERN_PLUGIN_ID);
	const link = join(pluginRoot, `${TERN_PLUGIN_ID}.path`);
	const linkTarget = join(root, "developer checkout");
	mkdirSync(pluginRoot);
	mkdirSync(linkTarget);
	writeFileSync(join(linkTarget, "terminals.css"), "/* checkout */");
	if (installed === "copy") {
		mkdirSync(copy);
		writeFileSync(join(copy, "terminals.css"), "/* copy */");
	}
	if (installed === "link") writeFileSync(link, `${linkTarget}\n`);
	const tern = ternDouble(pluginRoot, options);
	return { copy, link, linkTarget, tern, locate: () => tern.found };
}

function failed(outcome: RemovalOutcome) {
	assert.equal(outcome.kind, "failed");
	assert.ok(outcome.kind === "failed");
	return outcome.failure;
}

describe("removing the Tern plugin earlier versions installed", () => {
	it("removes an installed copy through Tern and confirms Tern no longer lists it", async (t) => {
		const h = makeTern(t, "copy");
		assert.deepEqual(await removeTernPlugin({ locate: h.locate }), { kind: "removed", via: "remove" });
		assert.equal(existsSync(h.copy), false);
		assert.deepEqual(h.tern.calls, [["list"], ["remove", TERN_PLUGIN_ID], ["list"]]);
	});

	it("unlinks a developer link only after Tern answers that the plugin is linked, leaving the linked checkout", async (t) => {
		const h = makeTern(t, "link");
		assert.deepEqual(await removeTernPlugin({ locate: h.locate }), { kind: "removed", via: "unlink" });
		assert.equal(existsSync(h.link), false);
		assert.equal(readFileSync(join(h.linkTarget, "terminals.css"), "utf8"), "/* checkout */");
		assert.deepEqual(
			h.tern.calls.map(([verb]) => verb),
			["list", "remove", "unlink", "list"],
		);
	});

	it("changes nothing when Tern lists no such plugin, and is idempotent after a removal", async (t) => {
		const h = makeTern(t, "copy");
		await retireTernPlugin({ locate: h.locate });
		assert.deepEqual(await removeTernPlugin({ locate: h.locate }), { kind: "absent" });
		assert.deepEqual(h.tern.calls.slice(3), [["list"]]);
	});

	it("does nothing without a tern executable", async (t) => {
		const h = makeTern(t, "copy");
		const locate = () => ({ kind: "not_installed" }) as const;
		assert.deepEqual(await removeTernPlugin({ locate }), { kind: "unavailable" });
		await retireTernPlugin({ locate });
		assert.equal(existsSync(h.copy), true);
	});

	it("rejects loading with Tern's diagnostics when remove fails for another reason, without unlinking", async (t) => {
		const h = makeTern(t, "copy", { failure: "remove", failureMessage: "tern plugin: permission denied" });
		const failure = failed(await removeTernPlugin({ locate: h.locate }));
		assert.ok(failure.kind === "tern");
		assert.equal(failure.stage, "remove");
		assert.match(failure.message, /permission denied/);
		assert.equal(
			h.tern.calls.some(([verb]) => verb === "unlink"),
			false,
		);
		assert.equal(existsSync(h.copy), true);
		await assert.rejects(
			retireTernPlugin({ locate: h.locate }),
			(error: unknown) =>
				error instanceof TernPluginRemovalError && /failed at remove/.test(error.message) && /permission denied/.test(error.message),
		);
	});

	it("reports a failed unlink at its stage", async (t) => {
		const h = makeTern(t, "link", { failure: "unlink" });
		const failure = failed(await removeTernPlugin({ locate: h.locate }));
		assert.ok(failure.kind === "tern");
		assert.equal(failure.stage, "unlink");
		assert.equal(existsSync(h.link), true);
	});

	it("fails inspection on an unreadable catalog and never removes", async (t) => {
		const h = makeTern(t, "copy", { failure: "list" });
		const failure = failed(await removeTernPlugin({ locate: h.locate }));
		assert.ok(failure.kind === "tern");
		assert.equal(failure.stage, "inspect");
		assert.equal(
			h.tern.calls.some(([verb]) => verb === "remove"),
			false,
		);
		assert.equal(existsSync(h.copy), true);
	});

	it("fails verification when Tern still lists the plugin after removing it", async (t) => {
		const h = makeTern(t, "copy", { stuck: true });
		const failure = failed(await removeTernPlugin({ locate: h.locate }));
		assert.equal(failure.kind, "verification");
		await assert.rejects(retireTernPlugin({ locate: h.locate }), TernPluginRemovalError);
	});
});
