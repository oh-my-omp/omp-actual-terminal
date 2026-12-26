import { setDefaultTimeout } from "bun:test";
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import type { MessageRenderer } from "@oh-my-pi/pi-coding-agent";
import { loadExtensions } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/loader";
import { createNoOpUIContext } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/noop-ui-context";
import { isUiNode, type UiNode } from "@oh-my-pi/pi-tui";
import { LANGUAGE_ENV } from "../src/omomp-shared/i18n.ts";
import { buildNoticeMessage, type TerminalNotice } from "../src/terminal-notice.ts";

setDefaultTimeout(60_000);

const NOTICE_TYPE = "omp-actual-terminal-notice";

async function noticeRenderer(): Promise<MessageRenderer> {
	const entry = fileURLToPath(new URL("../src/index.ts", import.meta.url));
	const loaded = await loadExtensions([entry], process.cwd());
	assert.deepEqual(loaded.errors, []);
	const renderer = loaded.extensions[0]?.messageRenderers.get(NOTICE_TYPE);
	assert.ok(renderer, `${NOTICE_TYPE} renderer registered`);
	return renderer;
}

const notices: TerminalNotice[] = [
	{
		identity: {
			terminalId: "0f3c9a5d7b21",
			title: "R5\tapply\u001b[31m",
			terminalUrl: "term://0f3c9a5d7b21",
			logPath: "/tmp/0f3c9a5d7b21.log",
		},
		body: { kind: "exit_wake", command: "make apply", cwd: "/tmp", elapsedMs: 2000, exitCode: 3, signal: null, failure: null },
	},
	{
		identity: { terminalId: "5e8d2b1c4a90", title: "watch logs", terminalUrl: undefined, logPath: undefined },
		body: { kind: "abnormal_return", command: "npm run watch", reason: "exit_code=1" },
	},
];

function rendered(renderer: MessageRenderer, details: unknown): unknown {
	const message = { role: "custom" as const, customType: NOTICE_TYPE, content: "model text", display: true, timestamp: 0, details };
	return renderer(message, { expanded: false }, createNoOpUIContext(() => false).theme);
}

function asNode(value: unknown): UiNode {
	assert.ok(isUiNode(value), "renderer returns a node");
	return value;
}

function withLanguage<T>(lang: string, run: () => T): T {
	const previous = process.env[LANGUAGE_ENV];
	process.env[LANGUAGE_ENV] = lang;
	try {
		return run();
	} finally {
		if (previous === undefined) delete process.env[LANGUAGE_ENV];
		else process.env[LANGUAGE_ENV] = previous;
	}
}

function isKv(node: UiNode | undefined): node is UiNode<"kv"> {
	return node?.kind === "kv";
}

function rows(root: UiNode): readonly { readonly k: unknown; readonly v: unknown }[] {
	assert.equal(root.kind, "section");
	const children = root.children();
	assert.equal(children.length, 1);
	const kv = children[0];
	assert.ok(isKv(kv), "section body is one kv");
	return kv.props().items;
}

describe("omp-actual-terminal-notice renderer", () => {
	it("draws a section with one kv row per notice: title, job_id and the reason", async () => {
		const renderer = await noticeRenderer();
		const details = JSON.parse(JSON.stringify(buildNoticeMessage(notices).details));
		const root = withLanguage("en", () => asNode(rendered(renderer, details)));
		assert.deepEqual(root.props(), { head: "2 terminal notices" });
		const items = rows(root);
		assert.equal(items.length, 2);
		assert.equal(items[0]!.k, "R5 apply");
		assert.deepEqual(items[0]!.v, [{ t: "0f3c9a5d7b21", s: "code" }, { t: "  " }, { t: "exited (exit_code=3) after 2s; on_exit wake" }]);
		assert.equal(items[1]!.k, "watch logs");
		assert.deepEqual(items[1]!.v, [{ t: "5e8d2b1c4a90", s: "code" }, { t: "  " }, { t: "returned abnormally: exit_code=1" }]);
	});

	it("follows the omomp language at render time", async () => {
		const renderer = await noticeRenderer();
		const details = JSON.parse(JSON.stringify(buildNoticeMessage(notices).details));
		const root = withLanguage("zh", () => asNode(rendered(renderer, details)));
		assert.deepEqual(root.props(), { head: "2 条终端通知" });
		const items = rows(root);
		assert.deepEqual(
			items.map((item) => (item.v as readonly { readonly t: string }[])[2]!.t),
			["已退出（退出码=3），耗时 2秒；on_exit 唤醒", "异常返回：exit_code=1"],
		);
	});

	it("keeps the host's default card when details do not parse", async () => {
		const renderer = await noticeRenderer();
		assert.equal(rendered(renderer, undefined), undefined);
		assert.equal(rendered(renderer, { notices: [] }), undefined);
		assert.equal(rendered(renderer, { notices: [{ job_id: "0f3c9a5d7b21", title: "t", body: { kind: "exit_wake" } }] }), undefined);
	});
});
