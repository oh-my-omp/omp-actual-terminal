import { strict as assert } from "node:assert";
import { describe, it } from "node:test";
import { Gate, Notify, sleep } from "../src/notify.ts";

async function settlesWithoutTimer(promise: Promise<unknown>): Promise<boolean> {
	let settled = false;
	void promise.then(() => {
		settled = true;
	});
	const turn = Promise.withResolvers<void>();
	setImmediate(turn.resolve);
	await turn.promise;
	return settled;
}

describe("Notify", () => {
	it("resolves pending waiters on notifyAll", async () => {
		const n = new Notify();
		const a = n.notified();
		const b = n.notified();
		n.notifyAll();
		await a;
		await b;
	});

	it("does not backlog: notify without waiter is lost", async () => {
		const n = new Notify();
		n.notifyAll(); // nobody waiting
		const a = n.notified();
		let resolved = false;
		a.then(() => {
			resolved = true;
		});
		await sleep(20);
		assert.equal(resolved, false, "waiter should still be parked");
		n.notifyAll();
		await a;
		assert.equal(resolved, true);
	});

	it("only wakes waiters created before notifyAll", async () => {
		const n = new Notify();
		const pre = n.notified();
		n.notifyAll();
		await pre;
		const post = n.notified();
		let resolved = false;
		post.then(() => {
			resolved = true;
		});
		await sleep(10);
		assert.equal(resolved, false);
		n.notifyAll();
		await post;
	});
});

describe("Gate", () => {
	it("starts open and closes idempotently", async () => {
		const g = new Gate();
		assert.equal(g.isClosed, false);
		g.close();
		assert.equal(g.isClosed, true);
		g.close();
		assert.equal(g.isClosed, true);
	});

	it("releases all waiters on close", async () => {
		const g = new Gate();
		const a = g.closed();
		const b = g.closed();
		g.close();
		await a;
		await b;
	});

	it("closed() after close resolves immediately", async () => {
		const g = new Gate();
		g.close();
		assert.equal(await settlesWithoutTimer(g.closed()), true);
	});
	it("physically cancels closure subscriptions and preserves Promise notification ordering", async () => {
		const gate = new Gate();
		const events: string[] = [];
		const frozen = gate.closed().then(() => {
			events.push("freeze");
		});
		const unsubscribe = gate.subscribe(() => {
			events.push("cancelled");
		});
		gate.subscribe(() => {
			events.push("monitor");
		});
		unsubscribe();
		unsubscribe();
		gate.close();
		assert.deepEqual(events, [], "closure notifications are not synchronous source callbacks");
		await frozen;
		await Promise.resolve();
		assert.deepEqual(events, ["freeze", "monitor"]);
		gate.close();
		await Promise.resolve();
		assert.deepEqual(events, ["freeze", "monitor"], "closure is one-shot");
	});
});

describe("sleep", () => {
	it("waits for the requested duration", async () => {
		const later = Promise.withResolvers<"later timer">();
		const t0 = Date.now();
		const timer = setTimeout(() => later.resolve("later timer"), 1000);
		const first = await Promise.race([sleep(50).then(() => "sleep" as const), later.promise]);
		const dt = Date.now() - t0;
		clearTimeout(timer);
		assert.equal(first, "sleep");
		assert.ok(dt >= 40, `dt=${dt}`);
	});

	it("resolves immediately on <=0", async () => {
		assert.equal(await settlesWithoutTimer(sleep(0)), true);
		assert.equal(await settlesWithoutTimer(sleep(-1)), true);
	});

	it("honors abort signal mid-sleep", async () => {
		const ac = new AbortController();
		setTimeout(() => ac.abort(), 20);
		await sleep(3_600_000, ac.signal);
		assert.equal(ac.signal.aborted, true);
	});

	it("resolves immediately if already aborted", async () => {
		const ac = new AbortController();
		ac.abort();
		assert.equal(await settlesWithoutTimer(sleep(3_600_000, ac.signal)), true);
	});
});
