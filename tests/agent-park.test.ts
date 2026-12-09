import { strict as assert } from "node:assert";
import { describe, it } from "node:test";
import type { AgentRef, AgentStatus, RegistryEvent } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import type { AgentSessionHandle } from "@oh-my-pi/pi-coding-agent/session/agent-session-handle";
import { type AgentGeneration, parseAgentHost } from "../src/agent-park.ts";

const AGENT = "0-Worker";

function agentRef(status: AgentStatus): AgentRef {
	return {
		id: AGENT,
		generation: 1,
		displayName: AGENT,
		kind: "sub",
		status,
		session: null,
		sessionFile: null,
		createdAt: 0,
		lastActivity: 0,
	};
}

describe("omp's agent registry and lifecycle exports", () => {
	it("are read as omp exports them: classes with a static global()", async () => {
		const ref = agentRef("idle");
		const listeners = new Set<(event: RegistryEvent) => void>();
		const calls: string[] = [];
		class AgentRegistry {
			static global() {
				return new AgentRegistry();
			}
			get(id: string) {
				return id === AGENT ? ref : undefined;
			}
			onChange(listener: (event: RegistryEvent) => void) {
				listeners.add(listener);
				return () => listeners.delete(listener);
			}
		}
		class AgentLifecycleManager {
			static global() {
				return new AgentLifecycleManager();
			}
			isParking(id: string, expected?: AgentRef) {
				return id === AGENT && expected === ref;
			}
			has() {
				return false;
			}
			async ensureLive(id: string): Promise<AgentSessionHandle> {
				calls.push(id);
				throw new Error("the test has no live session");
			}
		}
		const host = parseAgentHost({ AgentRegistry }, { AgentLifecycleManager });
		const agent = host.identify(AGENT);
		assert.ok(agent);
		assert.equal(host.identify("other"), undefined);
		assert.equal(host.isParking(agent), true);
		assert.equal(host.isAdopted(agent), false);
		await assert.rejects(() => host.revive(AGENT), /the test has no live session/);
		assert.deepEqual(calls, [AGENT]);
		const ended: AgentGeneration[] = [];
		const unsubscribe = host.onEnded((generation) => ended.push(generation));
		for (const listener of listeners) {
			listener({ type: "status_changed", ref: agentRef("parked") });
			listener({ type: "status_changed", ref: agentRef("aborted") });
			listener({ type: "removed", ref });
		}
		assert.equal(ended.length, 2, "aborted and removed end a generation; parked does not");
		assert.strictEqual(ended[1], ref);
		unsubscribe();
		assert.equal(listeners.size, 0);
		assert.throws(
			() =>
				parseAgentHost(
					{ AgentRegistry },
					{
						AgentLifecycleManager: {
							global() {
								return {};
							},
						},
					},
				),
			/AgentLifecycleManager lacks isParking\(\)/,
		);
	});
});
