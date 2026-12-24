import type * as BunFfi from "bun:ffi";
import { readdirSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";

export type SessionGroups = (leader: number) => ReadonlySet<number>;

const PID_ROOM = 64;

function darwinGroups(): SessionGroups {
	const { dlopen, FFIType, ptr }: typeof BunFfi = createRequire(import.meta.url)("bun:ffi");
	const { getsid, getpgid, proc_listallpids } = dlopen("/usr/lib/libSystem.B.dylib", {
		getsid: { args: [FFIType.i32], returns: FFIType.i32 },
		getpgid: { args: [FFIType.i32], returns: FFIType.i32 },
		proc_listallpids: { args: [FFIType.ptr, FFIType.i32], returns: FFIType.i32 },
	}).symbols;
	return (leader) => {
		const pids = new Int32Array(proc_listallpids(null, 0) + PID_ROOM);
		const count = proc_listallpids(ptr(pids), pids.byteLength);
		const groups = new Set<number>();
		for (const pid of pids.subarray(0, Math.max(0, count))) {
			if (pid <= 0 || getsid(pid) !== leader) continue;
			const group = getpgid(pid);
			if (group > 1) groups.add(group);
		}
		return groups;
	};
}

const procGroups: SessionGroups = (leader) => {
	const groups = new Set<number>();
	for (const name of readdirSync("/proc")) {
		if (!/^\d+$/.test(name)) continue;
		let stat: string;
		try {
			stat = readFileSync(`/proc/${name}/stat`, "utf8");
		} catch {
			continue;
		}
		const [state, , group, session] = stat.slice(stat.lastIndexOf(")") + 2).split(" ", 4);
		if (state !== "Z" && Number(session) === leader && Number(group) > 1) groups.add(Number(group));
	}
	return groups;
};

function loadSessionGroups(): SessionGroups {
	switch (process.platform) {
		case "darwin":
			return darwinGroups();
		case "win32":
			return () => new Set();
		default:
			return procGroups;
	}
}

let loaded: SessionGroups | undefined;

export function sessionGroups(leader: number): ReadonlySet<number> {
	loaded ??= loadSessionGroups();
	return loaded(leader);
}
