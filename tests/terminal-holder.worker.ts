import { ExecSession } from "../src/session.ts";
import { recordPlace } from "../src/terminal-record.ts";

export type HolderRequest = { readonly kind: "open"; readonly artifactsDir: string | null } | { readonly kind: "close" };

declare const self: Worker;

let held: ExecSession | undefined;

self.onmessage = async (event: MessageEvent<HolderRequest>) => {
	const request = event.data;
	switch (request.kind) {
		case "open": {
			const session = ExecSession.spawn("holder", {
				command: ["/bin/sh", "-c", "printf 'held elsewhere'; sleep 600"],
				shell: "/bin/sh",
				displayCommand: "holder",
				title: "holder",
				cwd: "/",
				env: process.env,
				agentId: "Kid",
				records: () => recordPlace(request.artifactsDir, ""),
			});
			held = session;
			while (session.liveSnapshot()?.text.includes("held elsewhere") !== true) await Bun.sleep(20);
			self.postMessage(session.terminalUrl);
			return;
		}
		case "close":
			held?.terminate();
			await held?.release();
			self.postMessage("closed");
			return;
	}
};
