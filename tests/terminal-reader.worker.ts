import { initializeTerminalUrls } from "../src/terminal-url.ts";
import { readIn } from "./terminal-reading.ts";

export interface ReadRequest {
	readonly artifactsDir: string | null;
	readonly url: string;
}

declare const self: Worker;

const ready = initializeTerminalUrls();

self.onmessage = async ({ data }: MessageEvent<ReadRequest>) => {
	await ready;
	self.postMessage(await readIn(data.artifactsDir, data.url));
};
