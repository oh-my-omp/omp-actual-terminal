import { strict as assert } from "node:assert";
import { type SpawnedChild, type SpawnOptions, spawnChild } from "../src/pty.ts";

const PRINT_LIMIT_MS = 4000;

export interface ProbeExit {
	readonly exitCode: number | null;
	readonly signal: NodeJS.Signals | null;
	readonly ms: number;
}

export interface PtyProbe {
	readonly child: SpawnedChild;
	readonly exit: Promise<ProbeExit>;
	output(): string;
	prints(pattern: RegExp): Promise<RegExpExecArray>;
	send(line: string): void;
}

export function probePty(options: SpawnOptions): PtyProbe {
	const started = performance.now();
	const child = spawnChild(options);
	const decoder = new TextDecoder();
	const checks = new Set<() => void>();
	let text = "";
	child.onData((chunk) => {
		text += decoder.decode(chunk, { stream: true });
		for (const check of checks) check();
	});
	const exit = Promise.withResolvers<ProbeExit>();
	child.onExit((exitCode, signal) => exit.resolve({ exitCode, signal, ms: performance.now() - started }));
	return {
		child,
		exit: exit.promise,
		output: () => text,
		prints: async (pattern) => {
			const found = Promise.withResolvers<RegExpExecArray>();
			const check = () => {
				const match = pattern.exec(text);
				if (match !== null) found.resolve(match);
			};
			const limit = setTimeout(() => found.reject(new Error(`no ${pattern} in ${JSON.stringify(text)}`)), PRINT_LIMIT_MS);
			checks.add(check);
			check();
			try {
				return await found.promise;
			} finally {
				clearTimeout(limit);
				checks.delete(check);
			}
		},
		send: (line) => assert.equal(child.write(new TextEncoder().encode(`${line}\r`)), true, text),
	};
}
