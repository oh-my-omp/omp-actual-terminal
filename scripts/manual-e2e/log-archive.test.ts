import { strict as assert } from "node:assert";
import { spawnSync } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it } from "node:test";
import { fileURLToPath } from "node:url";

it("counts only the bytes a short write wrote, then reports the failure once", { skip: process.platform === "win32" }, async (t) => {
	const dir = await mkdtemp(join(tmpdir(), "log-archive-test-"));
	t.after(() => rm(dir, { recursive: true, force: true }));
	const logPath = join(dir, "short.log");
	const driver = join(dir, "driver.ts");
	const modulePath = fileURLToPath(new URL("../../src/log-archive.ts", import.meta.url));
	await writeFile(
		driver,
		[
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
		].join("\n"),
	);
	const result = spawnSync("bash", ["-c", `trap '' XFSZ; ulimit -f 100; exec "$0" "$1"`, process.execPath, driver], {
		encoding: "utf8",
		timeout: 60_000,
	});
	assert.equal(result.status, 0, result.stderr);
	const reading = JSON.parse(result.stdout) as {
		fileBytes: number;
		queuedBytes: number;
		prefixOfQueued: boolean;
		errors: string[];
		backlog: number;
	};
	assert.ok(
		reading.fileBytes > 0 && reading.fileBytes < reading.queuedBytes,
		`truncated at the limit: ${reading.fileBytes}/${reading.queuedBytes}`,
	);
	assert.equal(reading.prefixOfQueued, true, "the file holds the first bytes received");
	assert.deepEqual(reading.errors, ["EFBIG"], "the bytes the file could not take are reported once");
	assert.equal(reading.backlog, 0);
});
