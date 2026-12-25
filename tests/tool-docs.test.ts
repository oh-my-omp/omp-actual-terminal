import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import test from "node:test";
import { toolWireSchema } from "@oh-my-pi/pi-ai/utils/schema";
import { TOPIC_INDEX_HEADER } from "../src/tool-docs.ts";
import { createHarness } from "./harness.ts";

function topicsOf(tool: object): Record<string, string> {
	const read: unknown = Reflect.get(tool, "docTopics");
	if (typeof read !== "function") throw new Error("the definition has no docTopics()");
	const topics: unknown = read.call(tool);
	if (typeof topics !== "object" || topics === null) throw new Error("docTopics() returned no object");
	const bodies: Record<string, string> = {};
	for (const [name, body] of Object.entries(topics)) {
		if (typeof body !== "string") throw new Error(`topic ${name} is not a string`);
		bodies[name] = body;
	}
	return bodies;
}

async function registeredTools() {
	const h = await createHarness();
	await h.start();
	await h.shutdown();
	return h.extension.tools;
}

test("help://bash/shell carries omp's own bash description, which the description itself leaves out", async () => {
	const bash = (await registeredTools()).get("bash")?.definition;
	assert.ok(bash);
	assert.ok(!bash.description.includes("stub bash"));
	assert.match(topicsOf(bash).shell ?? "", /^# omp's own bash\n[\s\S]*stub bash$/);
});

test("waiting documents the plugin contract without the local polling policy", async () => {
	const bash = (await registeredTools()).get("bash")?.definition;
	assert.ok(bash);
	const { waiting, terminal } = topicsOf(bash);
	assert.ok(waiting);
	assert.ok(terminal);
	assert.match(waiting, /yield_time_ms/);
	assert.match(waiting, /without `condition`/);
	assert.match(waiting, /observes without consuming output/);
	assert.doesNotMatch(waiting, /seq 288|sleep 300|Do not loop|Never add a per-check marker/);
	assert.ok(terminal.includes("ssh host bash -s <<'EOF'"));
});

test("every tool's description indexes exactly its topics, and packaged topics ship from src/topics", async () => {
	const tools = await registeredTools();
	const definitions = [
		["bash", { terminal: "terminal", lifecycle: "lifecycle", waiting: "waiting" }, ["shell", "terminal", "lifecycle", "waiting"]],
		["terminal_steps", { operations: "terminal-steps-operations" }, ["operations"]],
		["set_on_exit", { wake: "set-on-exit-wake" }, ["wake"]],
		["monitor", { subscription: "monitor-subscription" }, ["subscription"]],
		["kill_session", { termination: "kill-session-termination" }, ["termination"]],
		["list_sessions", { inventory: "list-sessions-inventory" }, ["inventory"]],
	] as const;
	assert.equal(tools.size, definitions.length);
	for (const [name, files, indexed] of definitions) {
		const tool = tools.get(name)?.definition;
		assert.ok(tool, name);
		const [body, index] = tool.description.split(`\n\n${TOPIC_INDEX_HEADER}\n`);
		assert.ok(body && index, name);
		assert.ok([...body].length < 100, name);
		const listed = index.split("\n").map((line) => /^- `help:\/\/([^/]+)\/([^`]+)` — \S/.exec(line));
		assert.deepEqual(
			listed.map((match) => match?.[1]),
			indexed.map(() => name),
		);
		assert.deepEqual(
			listed.map((match) => match?.[2]),
			[...indexed],
		);
		const topics = topicsOf(tool);
		assert.deepEqual(Object.keys(topics), [...indexed]);
		for (const [topic, file] of Object.entries(files)) {
			const text = topics[topic];
			assert.equal(text, readFileSync(new URL(`../src/topics/${file}.md`, import.meta.url), "utf8"));
			assert.ok(text?.startsWith("# "));
			assert.ok(!text?.includes("tool://"));
			assert.ok(!text?.includes("xd://"));
		}
		assert.equal(Object.hasOwn(topics, "nope"), false);
	}
	const bash = tools.get("bash")?.definition;
	assert.ok(bash);
	assert.doesNotMatch(bash.description, /30 minutes|screen_changed|Notices name/);
	const { terminal, lifecycle } = topicsOf(bash);
	assert.ok(terminal);
	assert.ok(lifecycle);
	assert.match(terminal, /screen_changed:false/);
	assert.match(lifecycle, /Notices name a terminal by `job_id`/);
	for (const code of ["unknown_terminal", "terminal_closed", "not_terminal_owner"]) assert.ok(lifecycle.includes(`\`${code}\``), code);
});

test("no tool description, field or topic names a tool or an id the plugin does not have", async () => {
	const tools = await registeredTools();
	for (const { definition: tool } of tools.values()) {
		const schema = JSON.stringify(toolWireSchema({ name: tool.name, description: tool.description, parameters: tool.parameters }));
		assert.match(schema, /"properties":/, tool.name);
		const text = `${tool.description}\n${schema}`;
		assert.doesNotMatch(text, /exec_command|xd:\/\/|terminal_id/, tool.name);
	}
	for (const file of readdirSync(new URL("../src/topics/", import.meta.url))) {
		assert.doesNotMatch(readFileSync(new URL(`../src/topics/${file}`, import.meta.url), "utf8"), /exec_command|terminal_id/, file);
	}
});
