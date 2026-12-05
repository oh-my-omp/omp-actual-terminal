import { tr } from "./omomp-shared/i18n.ts";

type Rounding = "floor" | "nearest";

function wholeSeconds(ms: number, rounding: Rounding): number {
	const seconds = rounding === "floor" ? Math.floor(ms / 1000) : Math.round(ms / 1000);
	return Math.max(0, seconds);
}

export function formatElapsed(ms: number, rounding: Rounding = "floor"): string {
	const s = wholeSeconds(ms, rounding);
	if (s < 60) return `${s}s`;
	const m = Math.floor(s / 60);
	if (m < 60) return `${m}m${String(s % 60).padStart(2, "0")}s`;
	return `${Math.floor(m / 60)}h${String(m % 60).padStart(2, "0")}m`;
}

export function formatElapsedUi(ms: number): string {
	const s = wholeSeconds(ms, "nearest");
	if (s < 60) return tr(`${s}s`, `${s}秒`);
	const m = Math.floor(s / 60);
	if (m < 60) return tr(
		`${m}m${String(s % 60).padStart(2, "0")}s`,
		`${m}分${String(s % 60).padStart(2, "0")}秒`,
	);
	return tr(
		`${Math.floor(m / 60)}h${String(m % 60).padStart(2, "0")}m`,
		`${Math.floor(m / 60)}小时${String(m % 60).padStart(2, "0")}分`,
	);
}

export function formatWallTime(ms: number): string {
	if (ms < 1000) return `${Math.round(ms)}ms`;
	if (ms < 60_000) return `${(ms / 1000).toFixed(1)}s`;
	const minutes = Math.floor(ms / 60_000);
	const seconds = Math.floor((ms % 60_000) / 1000);
	return seconds > 0 ? `${minutes}m${seconds}s` : `${minutes}m`;
}

export function nowUtcIso(nowMs: number = Date.now()): string {
	return new Date(nowMs).toISOString();
}
