import { strict as assert } from "node:assert";
import { describe, it } from "node:test";
import { BUILTIN_TOOLS, Settings, type ToolSession } from "@oh-my-pi/pi-coding-agent";
import { loadTerminalHost } from "../src/terminal-host.ts";
import { createHarness, type HarnessOptions, textOf } from "./harness.ts";
import type { SessionTools } from "./stub-shell.ts";

async function ompBash(overrides: Parameters<typeof Settings.isolated>[0]): Promise<SessionTools> {
	const settings = Settings.isolated(overrides);
	const session: ToolSession = {
		cwd: process.cwd(),
		hasUI: true,
		getSessionFile: () => null,
		getSessionSpawns: () => null,
		settings,
		isToolActive: () => true,
	};
	const bash = await BUILTIN_TOOLS.bash(session);
	if (bash === null) throw new Error("omp built no bash tool");
	return { settings, bash };
}

async function registeredBash(options: HarnessOptions) {
	const h = await createHarness(options);
	await h.start();
	const bash = h.extension.tools.get("bash")?.definition;
	assert.ok(bash);
	return { h, bash };
}

function ask(tool: object, member: "approval" | "formatApprovalDetails", command: string): unknown {
	const answer: unknown = Reflect.get(tool, member);
	if (typeof answer !== "function") throw new Error(`bash has no ${member}()`);
	return answer.call(tool, { command });
}

function declaredFields(schema: unknown): string[] {
	const convert: unknown = Reflect.get(Object(schema), "toJsonSchema");
	if (typeof convert !== "function") throw new Error("the schema has no toJsonSchema()");
	return Object.keys(Object(Reflect.get(Object(convert.call(schema)), "properties")));
}

describe("the plugin's bash over omp's own", () => {
	it("judges and describes a call for approval as the session's own bash does", async () => {
		const sessionTools = await ompBash({
			"bash.patterns": [
				{ match: "git push", approval: "deny" },
				{ match: "git status", approval: "allow" },
			],
		});
		const { h, bash } = await registeredBash({ sessionTools });
		assert.deepEqual(ask(bash, "approval", "git push"), {
			tier: "exec",
			override: true,
			policy: "deny",
			reason: "Blocked by bash pattern: git push",
		});
		for (const command of ["git push", "git status", "rm -rf /", "echo ok"]) {
			assert.deepEqual(ask(bash, "approval", command), ask(sessionTools.bash, "approval", command), command);
			assert.deepEqual(ask(bash, "formatApprovalDetails", command), ask(sessionTools.bash, "formatApprovalDetails", command), command);
		}
		await h.shutdown();
	});

	it("hands a finite, a background and a service call to omp's bash and returns its result", async () => {
		const passed: unknown[] = [];
		const { h } = await registeredBash({
			sessionTools: await ompBash({}),
			invokeTool: async (params) => {
				passed.push(params);
				return { content: [{ type: "text", text: `omp ran ${params.command}` }] };
			},
		});
		const calls = [
			{ command: "echo finite" },
			{ command: "sleep 1", async: true },
			{ command: "serve", name: "svc", ready: { port: 80 }, pty: true },
		];
		for (const params of calls) {
			assert.equal(textOf(await h.callUnchecked("bash", params)), `omp ran ${params.command}`);
		}
		assert.deepEqual(passed, calls);
		await h.shutdown();
	});

	it("declares the service fields only while the session's launch.enabled is on", async () => {
		const { servicesEnabled } = await loadTerminalHost();
		for (const enabled of [true, false]) {
			const { h, bash } = await registeredBash({
				sessionTools: await ompBash({ "launch.enabled": enabled }),
				host: { servicesEnabled },
			});
			const fields = declaredFields(bash.parameters);
			assert.equal(fields.includes("name"), enabled);
			assert.equal(fields.includes("ready"), enabled);
			assert.ok(fields.includes("pty"));
			await h.shutdown();
		}
	});
});
