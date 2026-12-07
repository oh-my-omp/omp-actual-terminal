import { describe, expect, test } from "bun:test";
import { BASH_PARAMETERS, parseBashCall } from "../src/bash-tool.ts";
import { omompTool } from "../src/omomp-shared/tool-entry.ts";

describe("parseBashCall strict-schema non-PTY defaults", () => {
	const wrapped = omompTool({
		name: "bash",
		parameters: BASH_PARAMETERS,
		execute(_id: string, params: unknown) {
			return parseBashCall(params);
		},
	});

	test("accepts explicit pty: false with passive sizing defaults and blank optional strings", () => {
		const call = wrapped.execute("c1", {
			command: "echo ok",
			timeout: 30,
			cwd: "",
			pty: false,
			async: false,
			notify: "",
			title: "",
			shell: "",
			cols: 120,
			rows: 40,
			yield_time_ms: 1000,
			on_exit: "none",
		});
		expect(call.kind).toBe("native");
		if (call.kind === "native") {
			expect(call.params).toEqual({ command: "echo ok", timeout: 30, pty: false, async: false });
		}
	});

	test("still rejects omitted pty with terminal fields", () => {
		expect(() => wrapped.execute("c2", { command: "echo ok", title: "t", yield_time_ms: 10 })).toThrow(
			/`title`, `yield_time_ms` only apply with `pty: true`/,
		);
		expect(() => wrapped.execute("c3", { command: "echo ok", cols: 120 })).toThrow(/`cols` only applies with `pty: true`/);
	});

	test("still rejects explicit pty: false with terminal-intent fields (cwd, title, shell, on_exit: wake)", () => {
		expect(() => wrapped.execute("c4", { command: "echo ok", pty: false, cwd: "/tmp", cols: 120 })).toThrow(
			/`cwd` only applies with `pty: true`/,
		);
		expect(() => wrapped.execute("c5", { command: "echo ok", pty: false, title: "server", cols: 120 })).toThrow(
			/`title` only applies with `pty: true`/,
		);
		expect(() => wrapped.execute("c6", { command: "echo ok", pty: false, shell: "/bin/zsh", cols: 120 })).toThrow(
			/`shell` only applies with `pty: true`/,
		);
		expect(() => wrapped.execute("c7", { command: "echo ok", pty: false, on_exit: "wake", cols: 120 })).toThrow(
			/`on_exit` only applies with `pty: true`/,
		);
	});

	test("still rejects named services carrying passive terminal fields even when pty: false", () => {
		expect(() => wrapped.execute("c8", { command: "echo ok", name: "svc", pty: false, cols: 120 })).toThrow(
			/`cols` only applies to a terminal/,
		);
	});
});
