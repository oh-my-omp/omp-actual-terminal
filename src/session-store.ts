import type { ExecSession } from "./session.ts";

export type StoredSession = Pick<ExecSession, "id" | "lastUsed" | "hasExited" | "terminate" | "release" | "releaseForShutdown">;

export interface SessionStoreOptions<T extends StoredSession = ExecSession> {
	maxSessions: number;
	lruProtectedCount: number;
	onEvict?: (session: T, reason: "lru" | "shutdown") => void;
}

export class SessionStore<T extends StoredSession = ExecSession> {
	private readonly sessions = new Map<string, T>();
	readonly maxSessions: number;
	readonly lruProtectedCount: number;
	private readonly onEvict: SessionStoreOptions<T>["onEvict"];
	private readonly membershipListeners = new Set<() => void>();

	constructor(opts: SessionStoreOptions<T>) {
		this.maxSessions = opts.maxSessions;
		this.lruProtectedCount = opts.lruProtectedCount;
		this.onEvict = opts.onEvict;
	}

	get(id: string): T | undefined {
		return this.sessions.get(id);
	}

	values(): T[] {
		return Array.from(this.sessions.values());
	}

	get size(): number {
		return this.sessions.size;
	}

	/**
	 * A removed session's
	 * terminal emulator is being released by then, so listeners re-read
	 * `values()` instead of keeping removed sessions.
	 */
	subscribe(listener: () => void): () => void {
		this.membershipListeners.add(listener);
		return () => this.membershipListeners.delete(listener);
	}

	private notifyMembership(): void {
		for (const listener of this.membershipListeners) listener();
	}

	insert(session: T): { pruned?: T; count: number } {
		let pruned: T | undefined;
		if (this.sessions.size >= this.maxSessions) {
			pruned = this.pruneLru() ?? undefined;
		}
		this.sessions.set(session.id, session);
		this.notifyMembership();
		return { pruned, count: this.sessions.size };
	}

	remove(id: string): T | undefined {
		const entry = this.sessions.get(id);
		if (!entry) return undefined;
		this.sessions.delete(id);
		void entry.release();
		this.notifyMembership();
		return entry;
	}

	terminateAll(): T[] {
		const all = Array.from(this.sessions.values());
		const live: T[] = [];
		this.sessions.clear();
		for (const s of all) {
			if (!s.hasExited) {
				live.push(s);
				try {
					s.terminate();
				} catch {}
			}
			s.releaseForShutdown();
			this.onEvict?.(s, "shutdown");
		}
		if (all.length > 0) this.notifyMembership();
		return live;
	}

	private pruneLru(): T | null {
		const entries = Array.from(this.sessions.values());
		if (entries.length === 0) return null;

		const byRecencyAsc = [...entries].sort((a, b) => a.lastUsed - b.lastUsed);
		const protectedIds = new Set<string>(this.lruProtectedCount > 0 ? byRecencyAsc.slice(-this.lruProtectedCount).map((e) => e.id) : []);

		const exitedCandidate = byRecencyAsc.find((e) => !protectedIds.has(e.id) && e.hasExited);
		const victim = exitedCandidate ?? byRecencyAsc.find((e) => !protectedIds.has(e.id));
		if (!victim) return null;

		this.sessions.delete(victim.id);
		this.onEvict?.(victim, "lru");
		try {
			victim.terminate();
		} catch {}
		void victim.release();
		return victim;
	}
}
