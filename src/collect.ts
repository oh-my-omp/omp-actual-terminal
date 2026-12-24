import type { TerminalObservation, TerminalProjection } from "./terminal-screen.ts";

export interface ScreenOutput {
	readonly kind: "screen";
	readonly observation: TerminalObservation;
}

export interface FinalScreenOutput {
	readonly kind: "final-screen";
	readonly projection: TerminalProjection;
}

export interface NoOutput {
	readonly kind: "none";
}

export type CollectResult = ScreenOutput | FinalScreenOutput | NoOutput;

export const NO_OUTPUT: NoOutput = { kind: "none" };
