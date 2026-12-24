import { newTerminalId, openRecord, prepareRecords, recordPlace } from "../src/terminal-record.ts";
import { holdOpen } from "../src/terminal-resource.ts";
import { TerminalScreen } from "../src/terminal-screen.ts";

declare const self: Worker;

self.onmessage = (event: MessageEvent<string>) => {
	const place = recordPlace(event.data, "");
	const id = newTerminalId();
	const screen = new TerminalScreen(40, 5, () => {});
	screen.write(new TextEncoder().encode("held elsewhere"));
	prepareRecords(place);
	openRecord(place, {
		id,
		agentId: "Kid",
		title: "holder",
		command: "holder",
		cwd: "/",
		shell: "bash",
		ompPid: process.pid,
		startedAt: Date.now(),
		state: { kind: "open" },
	});
	holdOpen({ id, agentId: "Kid", project: () => screen.project(), onRead: () => {}, operations: undefined });
	self.postMessage(`term://${id}`);
};
