import type { Socket } from "node:net";
import type { ProcessExit } from "./pty.ts";

export interface PanelSize {
	readonly cols: number;
	readonly rows: number;
}

export interface PanelStart {
	readonly command: readonly string[];
	readonly cwd: string;
	readonly env: NodeJS.ProcessEnv;
	readonly title: string;
}

export type RunnerReport =
	| ({ readonly kind: "started"; readonly pid: number } & PanelSize)
	| { readonly kind: "failed"; readonly message: string }
	| ({ readonly kind: "resized" } & PanelSize)
	| { readonly kind: "panel_closed" }
	| { readonly kind: "process_exit"; readonly exit: ProcessExit }
	| { readonly kind: "terminal_closed" };

const BYTES = 0;
const MESSAGE = 1;
const HEADER_BYTES = 5;

function sendFrame(socket: Socket, type: number, body: Uint8Array): boolean {
	if (!socket.writable) return false;
	const frame = Buffer.allocUnsafe(HEADER_BYTES + body.length);
	frame[0] = type;
	frame.writeUInt32LE(body.length, 1);
	frame.set(body, HEADER_BYTES);
	socket.write(frame);
	return true;
}

export function sendBytes(socket: Socket, bytes: Uint8Array): boolean {
	return sendFrame(socket, BYTES, bytes);
}

export function sendMessage(socket: Socket, message: PanelStart | RunnerReport): boolean {
	return sendFrame(socket, MESSAGE, Buffer.from(JSON.stringify(message)));
}

export function readFrames<M extends PanelStart | RunnerReport>(
	socket: Socket,
	handlers: { readonly bytes: (bytes: Uint8Array) => void; readonly message: (message: M) => void },
): void {
	let chunks: Buffer[] = [];
	let buffered = 0;
	let needed = HEADER_BYTES;
	socket.on("data", (data) => {
		const chunk = typeof data === "string" ? Buffer.from(data) : data;
		chunks.push(chunk);
		buffered += chunk.length;
		if (buffered < needed) return;
		let rest = chunks.length === 1 ? chunk : Buffer.concat(chunks);
		needed = HEADER_BYTES;
		while (rest.length >= HEADER_BYTES) {
			const end = HEADER_BYTES + rest.readUInt32LE(1);
			if (rest.length < end) {
				needed = end;
				break;
			}
			const body = rest.subarray(HEADER_BYTES, end);
			if (rest[0] === BYTES) handlers.bytes(body);
			else handlers.message(JSON.parse(body.toString()) as M);
			rest = rest.subarray(end);
		}
		chunks = rest.length > 0 ? [rest] : [];
		buffered = rest.length;
	});
}
