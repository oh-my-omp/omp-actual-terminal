export type ProgramStatusState = "idle" | "working" | "done" | "blocked" | "error" | "clear";
export type ProgramStatusKind = "permission" | "question" | "auth";
export type ProgressState = "remove" | "set" | "error" | "indeterminate" | "pause";
export type SemanticPromptAction = "prompt_start" | "input_start" | "output_start" | "command_end";
export type NotificationProtocol = "osc9" | "osc777" | "osc99";
export type NotificationUrgency = "low" | "normal" | "critical";

/** One OSC 7501 report as the program sent it; text fields are decoded but untrusted. */
export interface ProgramStatusReport {
	readonly state: ProgramStatusState;
	readonly statusKind: ProgramStatusKind | undefined;
	readonly progress: number | undefined;
	readonly id: string;
	readonly app: string;
	readonly title: string;
	readonly message: string;
}

/** What the program inside a terminal reported through OSC/mode sequences, in stream order. */
export type TerminalProtocolEvent =
	| ({ readonly kind: "program_status" } & ProgramStatusReport)
	| {
			readonly kind: "desktop_notification";
			readonly protocol: NotificationProtocol;
			readonly title: string;
			readonly body: string;
			readonly urgency: NotificationUrgency | undefined;
	  }
	| { readonly kind: "progress"; readonly state: ProgressState; readonly progress: number | undefined }
	| { readonly kind: "semantic_prompt"; readonly action: SemanticPromptAction; readonly exitCode: number | undefined }
	| { readonly kind: "title_changed"; readonly title: string }
	| { readonly kind: "pwd_changed"; readonly pwd: string }
	| { readonly kind: "render_hold"; readonly held: boolean };

export const OSC99_MAX_PENDING = 16;
export const OSC99_MAX_BYTES = 4096;
export const OSC99_CAPABILITIES = "p=title,body,?:u=0,1,2:o=always";

type Osc99Part = "title" | "body";

interface PendingNotification {
	title: string;
	body: string;
	urgency: NotificationUrgency | undefined;
	bytes: number;
}

export type Osc99Result =
	| { readonly kind: "none" }
	| { readonly kind: "query"; readonly reply: string }
	| { readonly kind: "notification"; readonly title: string; readonly body: string; readonly urgency: NotificationUrgency | undefined };

const NONE: Osc99Result = Object.freeze({ kind: "none" });
const URGENCY: Readonly<Record<string, NotificationUrgency>> = { "0": "low", "1": "normal", "2": "critical" };
const IDENTIFIER = /^[A-Za-z0-9_+.-]{1,64}$/;
const BASE64 = /^[A-Za-z0-9+/]*={0,2}$/;

/**
 * Kitty desktop notifications (OSC 99): chunks with `d=0` wait under their identifier
 * until the closing chunk; open notifications and their text are bounded.
 */
export class Osc99Assembler {
	private readonly pending = new Map<string, PendingNotification>();

	/** `content` is everything after `99;`. */
	accept(content: string): Osc99Result {
		const separator = content.indexOf(";");
		const metadata = separator < 0 ? content : content.slice(0, separator);
		const payload = separator < 0 ? "" : content.slice(separator + 1);
		const keys = new Map<string, string>();
		for (const pair of metadata.split(":")) {
			const equals = pair.indexOf("=");
			if (equals > 0) keys.set(pair.slice(0, equals), pair.slice(equals + 1));
		}
		const rawId = keys.get("i") ?? "";
		const id = IDENTIFIER.test(rawId) ? rawId : "";
		const type = keys.get("p") ?? "title";
		if (type === "?") return { kind: "query", reply: `\x1b]99;${id === "" ? "" : `i=${id}:`}p=?;${OSC99_CAPABILITIES}\x1b\\` };
		if (type !== "title" && type !== "body") return NONE;
		const base64 = keys.get("e") === "1";
		if (base64 && !BASE64.test(payload)) return NONE;
		const text = base64 ? Buffer.from(payload, "base64").toString("utf8") : payload;
		const entry = this.take(id);
		const urgency = URGENCY[keys.get("u") ?? ""];
		if (urgency) entry.urgency = urgency;
		append(entry, type, text);
		if (keys.get("d") === "0") {
			this.pending.set(id, entry);
			while (this.pending.size > OSC99_MAX_PENDING) this.pending.delete(this.pending.keys().next().value!);
			return NONE;
		}
		return { kind: "notification", title: entry.title, body: entry.body, urgency: entry.urgency };
	}

	get pendingCount(): number {
		return this.pending.size;
	}

	private take(id: string): PendingNotification {
		const entry = this.pending.get(id);
		this.pending.delete(id);
		return entry ?? { title: "", body: "", urgency: undefined, bytes: 0 };
	}
}

function append(entry: PendingNotification, part: Osc99Part, text: string): void {
	const room = OSC99_MAX_BYTES - entry.bytes;
	if (room <= 0) return;
	const kept = text.length > room ? text.slice(0, room) : text;
	entry.bytes += kept.length;
	entry[part] += kept;
}
