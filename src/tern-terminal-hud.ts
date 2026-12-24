import type {
	ExtensionAPI,
	ExtensionCommandContext,
	ExtensionContext,
	ExtensionUiHost,
	RegisteredCommand,
} from "@oh-my-pi/pi-coding-agent";
import {
	type Accessor,
	computed,
	createRoot,
	effect,
	type JSXNode,
	type KeyEvent,
	nativeRendering,
	type PasteEvent,
	type Signal,
	signal,
} from "@oh-my-pi/pi-tui";

import { element } from "./nodes.ts";
import { tr } from "./omomp-shared/i18n.ts";
import { outputLine } from "./output-safety.ts";
import type { ExecSession } from "./session.ts";
import type { SessionStore } from "./session-store.ts";
import type { StyledScreen } from "./terminal-screen.ts";

export const KILL_ACTION = "kill";
export const LEAVE_ACTION = "leave";

export interface TerminalSummary {
	readonly id: string;
	readonly title: string;
}

const TITLE_MAX = 120;

function terminalSummary(session: ExecSession): TerminalSummary {
	return { id: session.id, title: outputLine(session.title, TITLE_MAX) };
}

const CONSOLE_ROLE = "omp.overlay.console";

interface HeadSpan {
	readonly t: string;
	readonly s?: string;
}

export function consoleHead(terminal: TerminalSummary): readonly HeadSpan[] {
	return [{ t: tr("Console · ", "控制台 · "), s: "muted" }, { t: `${terminal.id} ` }, { t: terminal.title }];
}

function iconButton(action: string, icon: string, title: string, tone?: "error"): JSXNode {
	return element("button", {
		key: action,
		role: "omp.btn",
		text: "",
		icon,
		title,
		actions: { click: action },
		...(tone === undefined ? {} : { tone, variant: "danger" }),
	});
}

function cardHead(terminal: TerminalSummary): JSXNode {
	return element("row", {
		key: "head",
		role: "omp.console.head",
		gap: "sm",
		align: "center",
		children: [
			element("icon", { key: "icon", name: "terminal", tone: "muted" }),
			element("text", {
				key: "command",
				role: "omp.console.command",
				grow: 1,
				wrap: "none",
				truncate: "end",
				text: `${terminal.id} ${terminal.title}`,
			}),
			element("row", {
				key: "actions",
				gap: "xs",
				align: "center",
				children: [
					iconButton(LEAVE_ACTION, "minus", tr("Leave; the terminal keeps running  esc", "离开，终端继续运行  esc")),
					iconButton(KILL_ACTION, "x", tr("End the terminal", "结束终端"), "error"),
				],
			}),
		],
	});
}

function consoleFooter(): JSXNode {
	return element("row", {
		key: "footer",
		role: "omp.actions",
		align: "center",
		gap: "sm",
		children: [
			element("text", { key: "note", spans: [{ t: tr("Keys go to the terminal", "按键将发送到终端"), s: "dim" }] }),
			element("spacer", { key: "spacer", grow: 1 }),
			element("button", { key: "end", text: tr("End", "结束"), variant: "danger", actions: { click: KILL_ACTION } }),
			element("button", { key: "leave", text: tr("Leave", "离开"), keys: ["escape"], actions: { click: LEAVE_ACTION } }),
		],
	});
}

function consoleScreen(screen: () => StyledScreen, rows: () => number): JSXNode {
	const cols = (): number => screen().view.cols;
	return element("ansi", {
		key: "screen",
		follow: true,
		preview: () => ({ lines: rows() }),
		...(nativeRendering() ? { min: () => ({ w: `${cols()}ch`, h: `${CARD_MIN_ROWS}lines` }) } : { grow: 1, min: { h: 1 } }),
		text: () => screen().text,
		cols,
	});
}

export type KillSession = (id: string) => Promise<boolean>;

const encoder = new TextEncoder();

const CURSOR_KEYS: Readonly<Record<string, string>> = {
	up: "A",
	down: "B",
	right: "C",
	left: "D",
	home: "H",
	end: "F",
};

const NAMED_KEYS: Readonly<Record<string, string>> = {
	pageup: "\x1b[5~",
	pagedown: "\x1b[6~",
	insert: "\x1b[2~",
	delete: "\x1b[3~",
	"shift+tab": "\x1b[Z",
	enter: "\r",
	tab: "\t",
	space: " ",
	backspace: "\x7f",
	escape: "\x1b",
};

// biome-ignore lint/suspicious/noControlCharactersInRegex: Kitty keyboard reports start with ESC.
const KITTY_SEQUENCE = /^\x1b\[[\d;:]*[u~A-Z]$/;

export function consoleKeyBytes(key: KeyEvent, applicationCursorKeys: boolean): string {
	if (key.kind === "release") return "";
	const cursor = CURSOR_KEYS[key.id];
	if (cursor !== undefined) return applicationCursorKeys ? `\x1bO${cursor}` : `\x1b[${cursor}`;
	const named = NAMED_KEYS[key.id];
	if (named !== undefined) return named;
	const ctrl = /^ctrl\+([a-z])$/.exec(key.id)?.[1];
	if (ctrl !== undefined) return String.fromCharCode(ctrl.charCodeAt(0) - 96);
	const alt = /^alt\+(.)$/.exec(key.id);
	if (alt !== null) return `\x1b${key.text ?? alt[1]}`;
	if (key.text) return key.text;
	return KITTY_SEQUENCE.test(key.raw) ? "" : key.raw;
}

const CARD_COLS = 8;
const CARD_MAX_COLS = 100;
const CARD_MIN_ROWS = 8;
const FRAME_COLS = 2;
const FRAME_ROWS = 4;

export function consoleGrid(columns: number, rows: number): { readonly cols: number; readonly rows: number } {
	if (nativeRendering()) {
		return { cols: Math.max(20, Math.min(CARD_MAX_COLS, columns - CARD_COLS)), rows: Math.max(5, Math.floor(rows * 0.6)) };
	}
	return { cols: Math.max(20, columns - FRAME_COLS), rows: Math.max(1, Math.max(5, Math.floor(rows * 0.8)) - FRAME_ROWS) };
}

/**
 * A person's view of one terminal: its screen with history, keys typed straight into it, Esc to
 * leave it running, End to end it as a person would. While it is open the terminal takes the
 * Console's size; leaving gives it back the size its call started it with.
 */
class TerminalPage {
	private readonly revision: Signal<number> = signal(0);
	private readonly screen: Accessor<StyledScreen>;
	private readonly unwatch: readonly (() => void)[];
	private applied: { readonly cols: number; readonly rows: number } | undefined;
	private left = false;

	constructor(
		store: SessionStore,
		private readonly session: ExecSession,
		opened: StyledScreen,
		private readonly ui: ExtensionUiHost,
		private readonly kill: KillSession,
		private readonly done: () => void,
		private readonly disposeRoot: () => void,
	) {
		this.screen = computed((shown = opened) => {
			this.revision();
			return session.styledScreen() ?? shown;
		});
		this.unwatch = [
			store.subscribe(() => {
				if (store.get(session.id) !== session) this.leave();
			}),
			session.onScreenChange(() => this.revision.update((revision) => revision + 1)),
		];
	}

	view(): JSXNode {
		this.trackSize();
		const handlers = {
			onKey: (key: KeyEvent): boolean => this.key(key),
			onPaste: (paste: PasteEvent): boolean => this.paste(paste),
			onAction: (act: string): void => this.action(act),
		};
		const terminal = terminalSummary(this.session);
		const screen = consoleScreen(this.screen, () => {
			const size = this.ui.size();
			return consoleGrid(size.columns, size.rows).rows;
		});
		if (nativeRendering()) {
			return element("overlay", {
				role: CONSOLE_ROLE,
				anchor: "top",
				size: "lg",
				modal: true,
				aria: tr("Console", "控制台"),
				...handlers,
				children: element("col", { key: "body", gap: "sm", children: [cardHead(terminal), screen] }),
			});
		}
		return element("col", {
			...handlers,
			children: [
				element("text", { key: "head", wrap: "none", truncate: "end", spans: consoleHead(terminal) }),
				element("col", { key: "body", gap: "sm", min: { h: 1 }, children: [screen, consoleFooter()] }),
			],
		});
	}

	private trackSize(): void {
		effect(() => {
			const size = this.ui.size();
			this.follow(consoleGrid(size.columns, size.rows));
		});
	}

	/** The terminal takes the Console's grid; the model reads the same, resized screen meanwhile. */
	private follow(grid: { readonly cols: number; readonly rows: number }): void {
		if (this.applied?.cols === grid.cols && this.applied.rows === grid.rows) return;
		if (this.session.resize(grid.cols, grid.rows)) this.applied = grid;
	}

	private key(key: KeyEvent): boolean {
		if (key.kind !== "release" && key.id === "escape") {
			this.leave();
			return true;
		}
		const bytes = consoleKeyBytes(key, this.session.applicationCursorKeys());
		if (bytes.length > 0) this.session.write(encoder.encode(bytes));
		return true;
	}

	private paste(paste: PasteEvent): boolean {
		this.session.write(encoder.encode(paste.text));
		return true;
	}

	private action(act: string): void {
		if (act === LEAVE_ACTION) {
			this.leave();
			return;
		}
		if (act === KILL_ACTION) void this.kill(this.session.id);
	}

	private leave(): void {
		if (this.left) return;
		this.left = true;
		this.release();
		this.disposeRoot();
		this.done();
	}

	/** Gives the terminal back its own size and stops watching it. */
	private release(): void {
		for (const unsubscribe of this.unwatch) unsubscribe();
		if (this.applied !== undefined) this.session.resize(this.session.size.cols, this.session.size.rows);
	}
}

/** One plugin activation: its terminals and how a person ends one. */
interface HudActivation {
	readonly store: () => SessionStore;
	readonly kill: KillSession;
}

type ConsoleUi = ExtensionContext["ui"];

interface HudRegistry {
	/** Weak: a session that ends drops its activation with it (the command it registered holds it). */
	readonly activations: Set<WeakRef<HudActivation>>;
	/** The UIs showing a Console now: one Console per UI. */
	readonly showing: WeakSet<ConsoleUi>;
}

export const TERMINALS_COMMAND = "terminals";

const registrySymbol = Symbol.for("omp-actual-terminal.console-registry");
const processGlobal = globalThis as typeof globalThis & { [registrySymbol]?: HudRegistry };
processGlobal[registrySymbol] ??= { activations: new Set(), showing: new WeakSet() };
const registry: HudRegistry = processGlobal[registrySymbol];

function liveActivations(): HudActivation[] {
	const live: HudActivation[] = [];
	for (const ref of registry.activations) {
		const activation = ref.deref();
		if (activation === undefined) registry.activations.delete(ref);
		else live.push(activation);
	}
	return live;
}

/** The process's open terminals, `first`'s before the rest, each once. */
function listTerminals(first?: HudActivation): TerminalSummary[] {
	const activations = liveActivations();
	const ordered = first === undefined ? activations : [first, ...activations.filter((activation) => activation !== first)];
	const seen = new Set<string>();
	const terminals: TerminalSummary[] = [];
	for (const activation of ordered) {
		for (const session of activation.store().values()) {
			if (seen.has(session.id)) continue;
			seen.add(session.id);
			terminals.push(terminalSummary(session));
		}
	}
	return terminals;
}

/** Shows terminal `id`'s Console in `ui`; false when no activation stores it or `ui` already shows one. */
export function openTerminalConsole(id: string, ui: ConsoleUi): boolean {
	const owner = liveActivations().find((activation) => activation.store().get(id) !== undefined);
	const store = owner?.store();
	const session = store?.get(id);
	const opened = session?.styledScreen();
	if (!owner || !store || !session || !opened || registry.showing.has(ui)) return false;
	registry.showing.add(ui);
	const closed = (): void => {
		registry.showing.delete(ui);
	};
	void ui
		.custom<void>(
			(host, _theme, _keybindings, done) =>
				createRoot((dispose) =>
					new TerminalPage(
						store,
						session,
						opened,
						host,
						owner.kill,
						() => {
							closed();
							done();
						},
						dispose,
					).view(),
				),
			{ overlay: true },
		)
		.catch(closed);
	return true;
}

function terminalLabel(terminal: TerminalSummary): string {
	return `${terminal.id}  ${terminal.title}`;
}

type CommandCompletions = ReturnType<NonNullable<RegisteredCommand["getArgumentCompletions"]>>;

function terminalCompletions(activation: HudActivation, prefix: string): CommandCompletions {
	const wanted = prefix.trim();
	const items = listTerminals(activation)
		.filter((terminal) => terminal.id.startsWith(wanted))
		.map((terminal) => ({ value: terminal.id, label: terminal.id, description: terminal.title }));
	return items.length === 0 ? null : items;
}

async function runTerminalsCommand(activation: HudActivation, args: string, ctx: ExtensionCommandContext): Promise<void> {
	if (!ctx.hasUI) {
		ctx.ui.notify(
			tr("omp-actual-terminal: a terminal's Console needs the interactive UI", "omp-actual-terminal：终端控制台需要交互界面"),
			"warning",
		);
		return;
	}
	const terminals = listTerminals(activation);
	const named = args.trim();
	let id: string;
	if (named !== "") {
		if (!terminals.some((terminal) => terminal.id === named)) {
			ctx.ui.notify(tr(`omp-actual-terminal: no terminal ${named}`, `omp-actual-terminal：没有终端 ${named}`), "warning");
			return;
		}
		id = named;
	} else {
		if (terminals.length === 0) {
			ctx.ui.notify(tr("omp-actual-terminal: no terminals to open", "omp-actual-terminal：没有可打开的终端"), "info");
			return;
		}
		const labels = new Map(terminals.map((terminal) => [terminalLabel(terminal), terminal.id]));
		const choice = await ctx.ui.select(tr("Open a terminal's Console", "打开终端的控制台"), [...labels.keys()]);
		const chosen = choice === undefined ? undefined : labels.get(choice);
		if (chosen === undefined) return;
		id = chosen;
	}
	if (!openTerminalConsole(id, ctx.ui)) {
		ctx.ui.notify(
			tr(
				`omp-actual-terminal: ${id}'s Console did not open; a Console is already showing or the terminal is gone`,
				`omp-actual-terminal：${id} 的控制台没有打开：已有控制台在显示，或终端已不在`,
			),
			"warning",
		);
	}
}

export function mountTerminalHud(pi: ExtensionAPI, store: () => SessionStore, kill: KillSession): void {
	const activation: HudActivation = { store, kill };
	registry.activations.add(new WeakRef(activation));
	pi.registerCommand(TERMINALS_COMMAND, {
		description: tr(
			"Open a terminal's Console: pick one, or give its terminal_id (/terminals <terminal_id>)",
			"打开终端的控制台：从列表中选一个，或写出它的 terminal_id（/terminals <terminal_id>）",
		),
		getArgumentCompletions: (prefix) => terminalCompletions(activation, prefix),
		handler: (args, ctx) => runTerminalsCommand(activation, args, ctx),
	});
}
