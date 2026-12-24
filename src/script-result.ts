import type { MonitorStatus } from "./monitor-subscription.ts";

export type MonitorScriptResult =
	| { terminal_id: string; status: "started"; monitor: MonitorStatus }
	| { terminal_id: string; status: "cancelled" | "not_monitored" }
	| { terminal_id: string; status: "error"; code: string; message: string };
