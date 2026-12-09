import { strict as assert } from "node:assert";
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { lstat, lutimes, mkdtemp, readdir, readFile, rm, stat, symlink, truncate, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { gunzipSync } from "node:zlib";

import {
	type ArchivePolicy,
	type ArchiveResult,
	archiveLogs,
	LOG_ARCHIVE_AGE_MS,
	LOG_RETENTION_MS,
	MAX_LOG_DIR_BYTES,
	openSessionLogs,
	pidExists,
	SessionLog,
} from "../src/log-archive.ts";

const MIB = 1024 * 1024;
const HOUR = 60 * 60 * 1000;
const DAY = 24 * 60 * 60 * 1000;
const NOW = Date.UTC(2026, 9, 24, 12);
const BOOT = NOW - 3 * DAY;
const SELF = 4242;
const OTHER = 777;

let dir: string;

function policy(overrides: Partial<ArchivePolicy> = {}): ArchivePolicy {
	return { now: NOW, bootTime: BOOT, selfPid: SELF, openLogs: new Set(), pidExists: () => false, ...overrides };
}

async function writeLog(name: string, content: Buffer | string, mtime: number): Promise<string> {
	const path = join(dir, name);
	await writeFile(path, content);
	await utimes(path, new Date(mtime), new Date(mtime));
	return path;
}

async function writeSparse(name: string, size: number, mtime: number): Promise<string> {
	const path = join(dir, name);
	await writeFile(path, "");
	await truncate(path, size);
	await utimes(path, new Date(mtime), new Date(mtime));
	return path;
}

async function exists(path: string): Promise<boolean> {
	return lstat(path).then(() => true, () => false);
}

function outcomes(results: readonly ArchiveResult[]): Record<string, string> {
	return Object.fromEntries(results.map((r) => [r.name, r.kind === "skipped" ? r.reason : r.kind === "deleted" ? `deleted:${r.reason}` : r.kind]));
}

beforeEach(async () => {
	dir = await mkdtemp(join(tmpdir(), "log-archive-test-"));
});

afterEach(async () => {
	await rm(dir, { recursive: true, force: true });
});

describe("log archive", () => {
	it("replaces a dead owner's log older than 24 hours with a byte-identical gzip carrying its mtime", async () => {
		const content = Buffer.concat([randomBytes(256 * 1024), Buffer.from("\x1b[31mtail\x1b[0m\r\n")]);
		const mtime = NOW - LOG_ARCHIVE_AGE_MS - 1000;
		const path = await writeLog(`omp-actual-terminal-${OTHER}-bg_3-0a1b2c3d.log`, content, mtime);

		const results = await archiveLogs(dir, policy({ bootTime: mtime - DAY }));

		assert.deepEqual(results, [{ name: `omp-actual-terminal-${OTHER}-bg_3-0a1b2c3d.log`, kind: "archived" }]);
		assert.equal(await exists(path), false);
		assert.deepEqual(gunzipSync(await readFile(`${path}.gz`)), content);
		assert.equal(Math.round((await stat(`${path}.gz`)).mtimeMs / 1000), Math.round(mtime / 1000));
		assert.deepEqual(await readdir(dir), [`omp-actual-terminal-${OTHER}-bg_3-0a1b2c3d.log.gz`]);
	});

	it("archives a dead writer's log just past 24 hours and keeps one just inside it", async () => {
		const older = await writeLog(`omp-actual-terminal-${OTHER}-bg_1-00000003.log`, "older", NOW - LOG_ARCHIVE_AGE_MS - 1000);
		const younger = await writeLog(`omp-actual-terminal-${OTHER}-bg_2-00000004.log`, "younger", NOW - LOG_ARCHIVE_AGE_MS + 1000);
		const alive = await writeLog(`omp-actual-terminal-${SELF}-bg_3-00000005.log`, "alive", NOW - 2 * LOG_ARCHIVE_AGE_MS);

		const results = await archiveLogs(dir, policy({ bootTime: NOW - 3 * DAY, openLogs: new Set([alive]) }));

		assert.deepEqual(outcomes(results), {
			[`omp-actual-terminal-${OTHER}-bg_1-00000003.log`]: "archived",
			[`omp-actual-terminal-${OTHER}-bg_2-00000004.log`]: "recent",
			[`omp-actual-terminal-${SELF}-bg_3-00000005.log`]: "writer_alive",
		});
		assert.equal(await exists(older), false);
		assert.equal(gunzipSync(await readFile(`${older}.gz`)).toString(), "older");
		assert.equal(await readFile(younger, "utf8"), "younger");
		assert.equal(await readFile(alive, "utf8"), "alive");
	});

	it("leaves logs written within 24 hours, or in the future, untouched", async () => {
		const recent = await writeLog(`omp-actual-terminal-${OTHER}-bg_1-00000001.log`, "recent", NOW - LOG_ARCHIVE_AGE_MS + HOUR);
		const future = await writeLog(`omp-actual-terminal-${OTHER}-bg_2-00000002.log`, "future", NOW + DAY);

		const results = await archiveLogs(dir, policy({ bootTime: NOW + 2 * DAY }));

		assert.deepEqual(outcomes(results), {
			[`omp-actual-terminal-${OTHER}-bg_1-00000001.log`]: "recent",
			[`omp-actual-terminal-${OTHER}-bg_2-00000002.log`]: "recent",
		});
		assert.equal(await readFile(recent, "utf8"), "recent");
		assert.equal(await readFile(future, "utf8"), "future");
	});

	it("starts a log's 24 hours when its writer closes it, also after more than a day of silence", async () => {
		const name = `omp-actual-terminal-${OTHER}-bg_1-0000000e.log`;
		const path = join(dir, name);
		const errors: Error[] = [];
		const log = SessionLog.open(path, (error) => errors.push(error), { raw: false, visibleScreen: () => undefined });
		log.write(Buffer.from("before a long silence\n"));
		while (log.backlogBytes > 0) await new Promise((resolve) => setImmediate(resolve));
		const silentSince = Date.now() - 2 * DAY;
		await utimes(path, new Date(silentSince), new Date(silentSince));
		await log.end();
		const pressure = await writeSparse(`omp-actual-terminal-${OTHER}-bg_2-0000000f.log.gz`, MAX_LOG_DIR_BYTES, Date.now() - 3 * DAY);

		const results = await archiveLogs(dir, policy({ now: Date.now(), bootTime: silentSince - DAY }));

		assert.deepEqual(errors, []);
		assert.equal(outcomes(results)[name], "recent");
		assert.equal(await readFile(path, "utf8"), "before a long silence\n");
		assert.equal(await exists(pressure), false, "the quota was over and removed the old archive instead");
	});

	it("keeps this process's open logs and archives its closed ones", async () => {
		const old = NOW - 3 * DAY;
		const open = await writeLog(`omp-actual-terminal-${SELF}-bg_1-0000000a.log`, "open", old);
		const closed = await writeLog(`omp-actual-terminal-${SELF}-bg_2-0000000b.log`, "closed", old);

		const results = await archiveLogs(dir, policy({ bootTime: old - DAY, openLogs: new Set([open]), pidExists: () => true }));

		assert.deepEqual(outcomes(results), {
			[`omp-actual-terminal-${SELF}-bg_1-0000000a.log`]: "writer_alive",
			[`omp-actual-terminal-${SELF}-bg_2-0000000b.log`]: "archived",
		});
		assert.equal(await readFile(open, "utf8"), "open");
		assert.equal(gunzipSync(await readFile(`${closed}.gz`)).toString(), "closed");
	});

	it("keeps another live process's log unless it predates the last boot", async () => {
		const sinceBoot = await writeLog(`omp-actual-terminal-${OTHER}-bg_1-0000000c.log`, "live", NOW - 2 * DAY);
		const beforeBoot = await writeLog(`omp-actual-terminal-${OTHER}-bg_2-0000000d.log`, "stale", NOW - 3 * DAY);

		const results = await archiveLogs(dir, policy({ bootTime: NOW - 2.5 * DAY, pidExists: (pid) => pid === OTHER }));

		assert.deepEqual(outcomes(results), {
			[`omp-actual-terminal-${OTHER}-bg_1-0000000c.log`]: "writer_alive",
			[`omp-actual-terminal-${OTHER}-bg_2-0000000d.log`]: "archived",
		});
		assert.equal(await readFile(sinceBoot, "utf8"), "live");
		assert.equal(gunzipSync(await readFile(`${beforeBoot}.gz`)).toString(), "stale");
	});

	it("never overwrites an existing archive and then keeps the source", async () => {
		const path = await writeLog(`omp-actual-terminal-${OTHER}-bg_1-00000010.log`, "source", NOW - 3 * DAY);
		await writeFile(`${path}.gz`, "earlier archive");

		const [result] = await archiveLogs(dir, policy());

		assert.equal(result.kind === "skipped" && result.reason, "archive_exists");
		assert.equal(await readFile(path, "utf8"), "source");
		assert.equal(await readFile(`${path}.gz`, "utf8"), "earlier archive");
		assert.deepEqual((await readdir(dir)).sort(), [`omp-actual-terminal-${OTHER}-bg_1-00000010.log`, `omp-actual-terminal-${OTHER}-bg_1-00000010.log.gz`]);
	});

	it("does not follow a symlink that carries a log name", { skip: process.platform === "win32" }, async () => {
		const target = await writeLog("elsewhere.txt", "not a log", NOW - 10 * DAY);
		const link = join(dir, `omp-actual-terminal-${OTHER}-bg_1-00000011.log`);
		await symlink(target, link);

		const [result] = await archiveLogs(dir, policy());

		assert.equal(result.kind === "skipped" && result.reason, "not_regular");
		assert.equal(await readFile(target, "utf8"), "not a log");
		assert.equal(await exists(`${link}.gz`), false);
	});

	it("deletes owned archives only once they are 7 days old, never foreign names or symlinks", { skip: process.platform === "win32" }, async () => {
		const expired = await writeLog(`omp-actual-terminal-${OTHER}-bg_1-00000020.log.gz`, "expired", NOW - LOG_RETENTION_MS - 1000);
		const boundary = await writeLog(`omp-actual-terminal-${OTHER}-bg_2-00000021.log.gz`, "boundary", NOW - LOG_RETENTION_MS);
		const young = await writeLog(`omp-actual-terminal-${OTHER}-bg_3-00000022.log.gz`, "young", NOW - LOG_RETENTION_MS + 1000);
		const future = await writeLog(`omp-actual-terminal-${OTHER}-bg_4-00000023.log.gz`, "future", NOW + DAY);
		const foreign = await writeLog("notes-bg_5-00000024.log.gz", "foreign", NOW - 30 * DAY);
		const temp = await writeLog(`omp-actual-terminal-${OTHER}-bg_6-00000025.log.gz.0a1b2c3d4e5f.tmp`, "temp", NOW - 30 * DAY);
		const target = await writeLog("elsewhere.gz", "target", NOW - 30 * DAY);
		const link = join(dir, `omp-actual-terminal-${OTHER}-bg_7-00000026.log.gz`);
		await symlink(target, link);
		await lutimes(link, new Date(NOW - 30 * DAY), new Date(NOW - 30 * DAY));

		const results = await archiveLogs(dir, policy());

		assert.deepEqual(outcomes(results), {
			[`omp-actual-terminal-${OTHER}-bg_1-00000020.log.gz`]: "deleted:expired",
			[`omp-actual-terminal-${OTHER}-bg_2-00000021.log.gz`]: "deleted:expired",
		});
		assert.equal(await exists(expired), false);
		assert.equal(await exists(boundary), false);
		for (const kept of [young, future, foreign, temp, target]) assert.equal(await exists(kept), true);
		assert.equal((await lstat(link)).isSymbolicLink(), true);
		assert.equal(await readFile(target, "utf8"), "target");
	});

	it("deletes the oldest archives and finished logs first until owned files fit the quota", { skip: process.platform === "win32" }, async () => {
		const FINISHED = 888;
		const openLog = await writeSparse(`omp-actual-terminal-${SELF}-bg_1-00000030.log`, 90 * MIB, NOW - 6 * DAY);
		const liveLog = await writeSparse(`omp-actual-terminal-${OTHER}-bg_2-00000031.log`, 60 * MIB, NOW - 5 * DAY);
		const newest = await writeSparse(`omp-actual-terminal-${OTHER}-bg_3-00000032.log.gz`, 50 * MIB, NOW - 1.5 * DAY);
		const middle = await writeSparse(`omp-actual-terminal-${OTHER}-bg_4-0000003b.log.gz`, 50 * MIB, NOW - 2 * DAY);
		const oldest = await writeSparse(`omp-actual-terminal-${OTHER}-bg_5-0000003c.log.gz`, 50 * MIB, NOW - 3 * DAY);
		const finishedLog = await writeSparse(`omp-actual-terminal-${FINISHED}-bg_6-00000033.log`, 20 * MIB, NOW - 2 * HOUR);
		const foreign = await writeSparse("other-bg_7-00000034.log", 200 * MIB, NOW - 6.5 * DAY);
		const target = await writeSparse("elsewhere.bin", 200 * MIB, NOW - 6.5 * DAY);
		const link = join(dir, `omp-actual-terminal-${OTHER}-bg_8-00000035.log.gz`);
		await symlink(target, link);
		await lutimes(link, new Date(NOW - 6.9 * DAY), new Date(NOW - 6.9 * DAY));

		const results = await archiveLogs(dir, policy({ bootTime: NOW - 10 * DAY, openLogs: new Set([openLog]), pidExists: (pid) => pid === OTHER }));

		assert.deepEqual(
			results.filter((result) => result.kind === "deleted"),
			[
				{ name: `omp-actual-terminal-${OTHER}-bg_5-0000003c.log.gz`, kind: "deleted", reason: "quota" },
				{ name: `omp-actual-terminal-${OTHER}-bg_4-0000003b.log.gz`, kind: "deleted", reason: "quota" },
			],
		);
		assert.equal(await exists(oldest), false);
		assert.equal(await exists(middle), false);
		for (const kept of [openLog, liveLog, newest, finishedLog, foreign, target]) assert.equal(await exists(kept), true);
		assert.equal((await lstat(link)).isSymbolicLink(), true);
	});

	it("never deletes a gone writer's log inside its 24-hour window to meet the quota", { skip: process.platform === "win32" }, async () => {
		const recent = await writeSparse(`omp-actual-terminal-${OTHER}-bg_1-00000050.log`, MAX_LOG_DIR_BYTES + MIB, NOW - 2 * HOUR);
		const old = await writeSparse(`omp-actual-terminal-${OTHER}-bg_2-00000051.log.gz`, 10 * MIB, NOW - 2 * DAY);

		const results = await archiveLogs(dir, policy());

		assert.deepEqual(outcomes(results), {
			[`omp-actual-terminal-${OTHER}-bg_1-00000050.log`]: "recent",
			[`omp-actual-terminal-${OTHER}-bg_2-00000051.log.gz`]: "deleted:quota",
		});
		assert.equal(await exists(recent), true);
		assert.equal(await exists(old), false);
	});

	it("keeps every owned file while their total is exactly the quota", { skip: process.platform === "win32" }, async () => {
		const first = await writeSparse(`omp-actual-terminal-${OTHER}-bg_1-00000040.log.gz`, MAX_LOG_DIR_BYTES / 2, NOW - 3 * DAY);
		const second = await writeSparse(`omp-actual-terminal-${OTHER}-bg_2-00000041.log.gz`, MAX_LOG_DIR_BYTES / 2, NOW - 2 * DAY);

		const results = await archiveLogs(dir, policy());

		assert.deepEqual(results, []);
		assert.equal(await exists(first), true);
		assert.equal(await exists(second), true);
	});

	it("tracks a session log as open until it ends, writing every chunk in order", async () => {
		const path = join(dir, `omp-actual-terminal-${process.pid}-bg_1-00000012.log`);
		const errors: Error[] = [];
		const log = SessionLog.open(path, (error) => errors.push(error), { raw: false, visibleScreen: () => undefined });
		const encoder = new TextEncoder();
		const lines = Array.from({ length: 3000 }, (_, index) => `line ${index}\n`);
		for (const line of lines) log.write(encoder.encode(line));
		assert.ok(log.backlogBytes > 0, "chunks wait while a write is in flight");
		while (log.backlogBytes > 0) await new Promise((resolve) => setTimeout(resolve, 1));
		const old = new Date(Date.now() - LOG_ARCHIVE_AGE_MS - DAY);
		const live: ArchivePolicy = { now: Date.now(), bootTime: old.getTime() - DAY, selfPid: process.pid, openLogs: openSessionLogs, pidExists };
		assert.equal(openSessionLogs.has(path), true);
		await utimes(path, old, old);
		const [whileOpen] = await archiveLogs(dir, live);
		assert.equal(whileOpen.kind === "skipped" && whileOpen.reason, "writer_alive");

		await log.end();
		assert.equal(openSessionLogs.has(path), false);
		assert.equal(log.backlogBytes, 0);
		log.write(encoder.encode("after end\n"));
		assert.equal(await readFile(path, "utf8"), lines.join(""), "every chunk, in order, nothing after end");
		await utimes(path, old, old);
		const [afterClose] = await archiveLogs(dir, live);

		assert.equal(afterClose.kind, "archived");
		assert.equal(gunzipSync(await readFile(`${path}.gz`)).toString(), lines.join(""));
		assert.deepEqual(errors, []);
	});

	it("counts only the bytes a short write wrote, then reports the failure once", { skip: process.platform === "win32" }, async () => {
		const logPath = join(dir, "short.log");
		const driver = join(dir, "driver.ts");
		const modulePath = fileURLToPath(new URL("../src/log-archive.ts", import.meta.url));
		await writeFile(driver, [
			`import { readFileSync } from "node:fs";`,
			`import { SessionLog } from ${JSON.stringify(modulePath)};`,
			`const chunks = Array.from({ length: 300 }, (_, index) => new Uint8Array(1000).fill(65 + (index % 26)));`,
			`const queued = Buffer.concat(chunks);`,
			`const errors: string[] = [];`,
			`const log = SessionLog.open(${JSON.stringify(logPath)}, (error: Error & { code?: string }) => errors.push(error.code ?? error.message), { raw: true, visibleScreen: () => undefined });`,
			`for (const chunk of chunks) log.write(chunk);`,
			`await log.end();`,
			`const file = readFileSync(${JSON.stringify(logPath)});`,
			`console.log(JSON.stringify({ fileBytes: file.length, queuedBytes: queued.length, prefixOfQueued: queued.subarray(0, file.length).equals(file), errors, backlog: log.backlogBytes }));`,
		].join("\n"));
		const result = spawnSync("bash", ["-c", `trap '' XFSZ; ulimit -f 100; exec "$0" "$1"`, process.execPath, driver], { encoding: "utf8", timeout: 60_000 });
		assert.equal(result.status, 0, result.stderr);
		const reading = JSON.parse(result.stdout) as { fileBytes: number; queuedBytes: number; prefixOfQueued: boolean; errors: string[]; backlog: number };
		assert.ok(reading.fileBytes > 0 && reading.fileBytes < reading.queuedBytes, `truncated at the limit: ${reading.fileBytes}/${reading.queuedBytes}`);
		assert.equal(reading.prefixOfQueued, true, "the file holds the first bytes received");
		assert.deepEqual(reading.errors, ["EFBIG"], "the bytes the file could not take are reported once");
		assert.equal(reading.backlog, 0);
	});

	it("treats a chunk with no bytes as written instead of stalled", async () => {
		const path = join(dir, `omp-actual-terminal-${process.pid}-bg_2-00000013.log`);
		const errors: Error[] = [];
		const log = SessionLog.open(path, (error) => errors.push(error), { raw: false, visibleScreen: () => undefined });
		log.write(new Uint8Array(0));
		await log.end();
		assert.deepEqual(errors, []);
		assert.equal(log.backlogBytes, 0);
		assert.equal((await stat(path)).size, 0);
	});
});
