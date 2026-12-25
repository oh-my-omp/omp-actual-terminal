import { strict as assert } from "node:assert";
import { BUILTIN_TOOLS, Settings, type ToolSession } from "@oh-my-pi/pi-coding-agent";

export interface Reading {
	readonly content: string;
	readonly notes: string;
}

export async function readIn(artifactsDir: string | null, url: string): Promise<Reading> {
	const session: ToolSession = {
		cwd: process.cwd(),
		hasUI: false,
		getSessionFile: () => null,
		getSessionSpawns: () => null,
		getArtifactsDir: () => artifactsDir,
		settings: Settings.isolated({}),
	};
	const read = await BUILTIN_TOOLS.read(session);
	assert.ok(read !== null);
	const result = await read.execute("read-term", { path: url });
	const [content = "", ...notes] = result.content.flatMap((block) => (block.type === "text" ? [block.text] : []));
	return { content, notes: notes.join("\n") };
}
