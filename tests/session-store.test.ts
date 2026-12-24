import { strict as assert } from "node:assert";
import { describe, it } from "node:test";
import { SessionStore, type StoredSession } from "../src/session-store.ts";

class StubSession implements StoredSession {
	readonly actions: "release"[] = [];
	private readonly listeners = new Set<() => void>();

	constructor(readonly id: string) {}

	onExit(listener: () => void): () => void {
		this.listeners.add(listener);
		return () => this.listeners.delete(listener);
	}

	exit(): void {
		for (const listener of this.listeners) listener();
	}

	release(): Promise<void> {
		this.actions.push("release");
		return Promise.resolve();
	}
}

describe("SessionStore", () => {
	it("holds an inserted session until it is looked up by its id", () => {
		const store = new SessionStore<StubSession>();
		const session = new StubSession("0f3c9a5d7b21");
		store.insert(session);
		assert.equal(store.get("0f3c9a5d7b21"), session);
		assert.deepEqual(store.values(), [session]);
		assert.equal(store.size, 1);
		assert.equal(store.get("5e8d2b1c4a90"), undefined);
	});

	it("keeps a live session however long it runs, and drops it at its exit with its release", () => {
		const store = new SessionStore<StubSession>();
		const session = new StubSession("0f3c9a5d7b21");
		store.insert(session);
		assert.equal(store.size, 1);
		assert.deepEqual(session.actions, []);
		session.exit();
		assert.equal(store.get("0f3c9a5d7b21"), undefined);
		assert.equal(store.size, 0);
		assert.deepEqual(session.actions, ["release"]);
	});

	it("drops only the session that exits", () => {
		const store = new SessionStore<StubSession>();
		const first = new StubSession("0f3c9a5d7b21");
		const second = new StubSession("5e8d2b1c4a90");
		store.insert(first);
		store.insert(second);
		first.exit();
		assert.deepEqual(store.values(), [second]);
		assert.deepEqual(second.actions, []);
	});

	it("notifies once per insert and per exit, and not after unsubscribing", () => {
		const store = new SessionStore<StubSession>();
		const snapshots: string[][] = [];
		const unsubscribe = store.subscribe(() => {
			snapshots.push(store.values().map((session) => session.id));
		});

		const session = new StubSession("0f3c9a5d7b21");
		store.insert(session);
		assert.deepEqual(snapshots, [["0f3c9a5d7b21"]]);

		session.exit();
		assert.deepEqual(snapshots, [["0f3c9a5d7b21"], []]);

		unsubscribe();
		store.insert(new StubSession("5e8d2b1c4a90"));
		assert.deepEqual(snapshots, [["0f3c9a5d7b21"], []], "unsubscribed listeners must not be called");
	});
});
