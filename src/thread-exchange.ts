import { randomUUID } from "node:crypto";

import type { HeldRecord, TerminalRecord } from "./terminal-record.ts";

export type ThreadQuestion =
	| { readonly kind: "presence"; readonly id: string }
	| { readonly kind: "screen"; readonly id: string }
	| { readonly kind: "hold"; readonly conversation: string; readonly held: HeldRecord }
	| { readonly kind: "record"; readonly conversation: string; readonly id: string }
	| { readonly kind: "records"; readonly conversation: string };

export type ThreadAnswer =
	| { readonly kind: "presence" }
	| { readonly kind: "screen"; readonly screen: string }
	| { readonly kind: "hold" }
	| { readonly kind: "record"; readonly held: HeldRecord | undefined }
	| { readonly kind: "records"; readonly records: readonly TerminalRecord[] };

type ThreadMessage =
	| { readonly kind: "ask"; readonly request: string; readonly question: ThreadQuestion }
	| { readonly kind: "answer"; readonly request: string; readonly answer: ThreadAnswer };

type Answerer = (question: ThreadQuestion) => ThreadAnswer | undefined;

interface Exchange {
	readonly channel: BroadcastChannel;
	readonly answerers: Map<string, Answerer>;
	readonly waiting: Map<string, (answer: ThreadAnswer) => void>;
}

const ANSWER_MS = 1_000;
const exchangeSymbol = Symbol.for("omp-actual-terminal.thread-exchange");
const threadGlobal = globalThis as typeof globalThis & { [exchangeSymbol]?: Exchange };

function connect(): Exchange {
	const answerers = new Map<string, Answerer>();
	const waiting = new Map<string, (answer: ThreadAnswer) => void>();
	const channel = new BroadcastChannel("omp-actual-terminal.threads");
	const post = (message: ThreadMessage): void => channel.postMessage(message);
	channel.onmessage = (event) => {
		const message: ThreadMessage = event.data;
		switch (message.kind) {
			case "ask":
				for (const answerer of answerers.values()) {
					const answer = answerer(message.question);
					if (answer !== undefined) post({ kind: "answer", request: message.request, answer });
				}
				return;
			case "answer":
				waiting.get(message.request)?.(message.answer);
				return;
		}
	};
	channel.unref();
	return { channel, answerers, waiting };
}

threadGlobal[exchangeSymbol] ??= connect();
const exchange: Exchange = threadGlobal[exchangeSymbol];

export function answerThreads(topic: string, answerer: Answerer): void {
	exchange.answerers.set(topic, answerer);
}

export async function askThreads(question: ThreadQuestion): Promise<ThreadAnswer | undefined> {
	const request = randomUUID();
	const answered = Promise.withResolvers<ThreadAnswer | undefined>();
	const timer = setTimeout(() => answered.resolve(undefined), ANSWER_MS);
	exchange.waiting.set(request, answered.resolve);
	exchange.channel.postMessage({ kind: "ask", request, question } satisfies ThreadMessage);
	try {
		return await answered.promise;
	} finally {
		clearTimeout(timer);
		exchange.waiting.delete(request);
	}
}
