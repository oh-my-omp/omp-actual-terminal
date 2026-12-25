import { Type } from "@oh-my-pi/omptype/typebox";

import { outputLine } from "./output-safety.ts";
import type { StepOutcome, StopCause } from "./step-run.ts";
import type { Step } from "./steps.ts";

export interface StepPlace {
	readonly line: number;
	readonly source: string;
}

export type StepsReport =
	| { readonly state: "done"; readonly total: number }
	| { readonly state: "background"; readonly total: number; readonly at: StepPlace }
	| {
			readonly state: "stopped";
			readonly total: number;
			readonly at: StepPlace;
			readonly cause: StopCause;
			readonly notRun: readonly StepPlace[];
	  };

export const StepPlaceSchema = Type.Object({ line: Type.Number(), source: Type.String() });

export const StepsReportSchema = Type.Union([
	Type.Object({ state: Type.Literal("done"), total: Type.Number() }),
	Type.Object({ state: Type.Literal("background"), total: Type.Number(), at: StepPlaceSchema }),
	Type.Object({
		state: Type.Literal("stopped"),
		total: Type.Number(),
		at: StepPlaceSchema,
		cause: Type.Union([Type.Literal("terminal_ended"), Type.Literal("interrupted"), Type.Literal("cancelled")]),
		notRun: Type.Array(StepPlaceSchema),
	}),
]);

const MAX_SOURCE_CHARS = 200;

export function placeOf({ line, source }: Step): StepPlace {
	return { line, source };
}

export function placeText({ line, source }: StepPlace): string {
	return `line ${line}: ${outputLine(source, MAX_SOURCE_CHARS)}`;
}

export function outcomeReport(total: number, outcome: StepOutcome): StepsReport {
	switch (outcome.kind) {
		case "done":
			return { state: "done", total };
		case "stopped":
			return { state: "stopped", total, at: placeOf(outcome.at), cause: outcome.cause, notRun: outcome.notRun.map(placeOf) };
	}
}

function causeText(cause: StopCause): string {
	switch (cause) {
		case "terminal_ended":
			return "the terminal ended before it was done";
		case "interrupted":
			return "interrupted";
		case "cancelled":
			return "cancelled";
	}
}

export function reportLines(report: StepsReport): readonly string[] {
	switch (report.state) {
		case "done":
			return [`steps: all ${report.total} done`];
		case "background":
			return [`steps: in the background at ${placeText(report.at)}`, "steps_notice: one notice reports how they end; do not poll"];
		case "stopped":
			return [
				`steps: stopped at ${placeText(report.at)} (${causeText(report.cause)})`,
				...report.notRun.map((place) => `not_run: ${placeText(place)}`),
			];
	}
}
