import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import test from "node:test";
import {
	bashDocumentation,
	bashTerminalSection,
	bashTopicPointers,
	killSessionDocumentation,
	killSessionTopicPointers,
	listSessionsDocumentation,
	listSessionsTopicPointers,
	monitorDocumentation,
	monitorTopicPointers,
	setOnExitDocumentation,
	setOnExitTopicPointers,
	writeStdinDocumentation,
	writeStdinTopicPointers,
} from "../src/tool-docs.ts";
import { createHarness } from "./harness.ts";

async function registeredTools() {
	const { extension } = await createHarness({
		host: { bash: () => ({ approval: () => "exec", formatApprovalDetails: () => [], description: "omp's own bash description" }) },
	});
	return extension.tools;
}

test("bash describes omp's own bash, then the plugin's terminal, then its topics", async () => {
	const bash = (await registeredTools()).get("bash")?.definition;
	assert.ok(bash);
	assert.equal(bash.description, `omp's own bash description${bashTerminalSection}${bashTopicPointers}`);
});

test("waiting documents the plugin contract without the local polling policy", () => {
	const { waiting, terminal } = bashDocumentation.docTopics();
	assert.ok(waiting);
	assert.ok(terminal);
	assert.match(waiting, /yield_time_ms/);
	assert.match(waiting, /without `condition`/);
	assert.match(waiting, /observes without consuming output/);
	assert.doesNotMatch(waiting, /seq 288|sleep 300|Do not loop|Never add a per-check marker/);
	assert.ok(terminal.includes("ssh host bash -s <<'EOF'"));
});

test("all six registrations own packaged providers and end with full topic pointers", async () => {
	const tools = await registeredTools();
	const definitions = [
		["bash", bashDocumentation, bashTopicPointers, ["terminal", "lifecycle", "waiting"]],
		["write_stdin", writeStdinDocumentation, writeStdinTopicPointers, ["write-stdin-input"]],
		["set_on_exit", setOnExitDocumentation, setOnExitTopicPointers, ["set-on-exit-wake"]],
		["monitor", monitorDocumentation, monitorTopicPointers, ["monitor-subscription"]],
		["kill_session", killSessionDocumentation, killSessionTopicPointers, ["kill-session-termination"]],
		["list_sessions", listSessionsDocumentation, listSessionsTopicPointers, ["list-sessions-inventory"]],
	] as const;
	assert.equal(tools.size, definitions.length);
	for (const [name, documentation, pointers, files] of definitions) {
		const tool = tools.get(name)?.definition;
		assert.ok(tool);
		assert.ok("docTopics" in tool);
		assert.equal(tool.docTopics, documentation.docTopics);
		assert.ok(tool.description.endsWith(pointers));
		assert.ok(pointers.startsWith("\n\nTopics — read the one a call needs before making it:\n"));
		const topics = documentation.docTopics();
		assert.equal(pointers.split("\n").filter((line) => line.startsWith("- ")).length, Object.keys(topics).length);
		for (const [index, [topic, body]] of Object.entries(topics).entries()) {
			assert.equal(body, readFileSync(new URL(`../src/topics/${files[index]}.md`, import.meta.url), "utf8"));
			assert.ok(body.startsWith("# "));
			assert.ok(!body.startsWith("---"));
			assert.ok(!body.includes("tool://"));
			assert.ok(!body.includes("xd://"));
			assert.ok(pointers.includes(`- \`help://${name}/${topic}\` — `));
		}
		assert.equal(Object.hasOwn(topics, "nope"), false);
	}
	const bash = tools.get("bash")?.definition;
	assert.ok(bash);
	assert.doesNotMatch(bash.description, /30 minutes|screen_changed|Notices name/);
	const { terminal, lifecycle } = bashDocumentation.docTopics();
	assert.ok(terminal);
	assert.ok(lifecycle);
	assert.match(terminal, /screen_changed:false/);
	assert.match(lifecycle, /notices name a terminal by `job_id` and `title`/);
});

test("no tool description, field or topic names a tool the plugin no longer registers", async () => {
	const tools = await registeredTools();
	for (const { definition: tool } of tools.values()) {
		const text = `${tool.description}\n${JSON.stringify(tool.parameters)}`;
		assert.doesNotMatch(text, /exec_command|xd:\/\//, tool.name);
	}
	for (const file of readdirSync(new URL("../src/topics/", import.meta.url))) {
		assert.doesNotMatch(readFileSync(new URL(`../src/topics/${file}`, import.meta.url), "utf8"), /exec_command/, file);
	}
});
