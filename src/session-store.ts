import type { ExecSession } from "./session.ts";

export type StoredSession = Pick<ExecSession, "id" | "release"> & { onExit(listener: () => void): () => void };

export class SessionStore<T extends StoredSession = ExecSession> {
	private readonly sessions = new Map<string, T>();
	private readonly releasing = new Set<T>();
	private readonly membershipListeners = new Set<() => void>();

	get(id: string): T | undefined {
		return this.sessions.get(id);
	}

	values(): T[] {
		return Array.from(this.sessions.values());
	}

	closing(): T[] {
		return Array.from(this.releasing);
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

	insert(session: T): void {
		this.sessions.set(session.id, session);
		session.onExit(() => this.remove(session));
		this.notifyMembership();
	}

	private remove(session: T): void {
		if (this.sessions.get(session.id) !== session) return;
		this.sessions.delete(session.id);
		this.releasing.add(session);
		void session.release().finally(() => this.releasing.delete(session));
		this.notifyMembership();
	}
}
