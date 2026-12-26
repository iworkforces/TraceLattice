/**
 * Writes of the active drain that wait for their next attempt.
 *
 * @module core/PersistenceRetryWaits
 */

import type { SessionId } from '../contracts/ids.js';
import type { PersistenceWork } from '../contracts/persistence-work.js';

/** One write between two attempts. */
export type PersistenceRetryWait = {
	readonly work: PersistenceWork;
	/** Lets the writer go on: it asks for admission and then sends the retry or gives up. */
	readonly resume: () => void;
	/** Set when no further attempt may be sent, whatever the reason was. */
	ended: boolean;
};

/**
 * Keeps at most one waiting write per session, because a waiting write holds its whole session.
 *
 * A wait leaves in one of two ways. Once its delay has passed, the drain takes it with
 * {@link takeDue} and resumes it when it may use the backend. {@link end} resumes it at once and
 * for good, and the writer then reports the attempts made so far.
 */
export class PersistenceRetryWaits {
	private readonly _waits = new Map<SessionId, PersistenceRetryWait>();
	/** Waits whose delay has passed, in the order in which it passed. */
	private readonly _due: PersistenceRetryWait[] = [];

	/** @returns Number of writes that have failed an attempt and are not finished. */
	public get size(): number {
		return this._waits.size;
	}

	/** @returns Whether a write of the session has failed an attempt and is not finished. */
	public has(sessionId: SessionId): boolean {
		return this._waits.has(sessionId);
	}

	/**
	 * @param work - Write whose attempt failed.
	 * @param delay - Settles when the retry delay has passed.
	 * @param onDue - Called when the wait can be taken with {@link takeDue}.
	 * @returns A promise that resolves when the wait is resumed and rejects when `delay` does.
	 */
	public begin(work: PersistenceWork, delay: Promise<void>, onDue: () => void): Promise<void> {
		const { promise, resolve, reject } = Promise.withResolvers<void>();
		const wait: PersistenceRetryWait = { work, resume: resolve, ended: false };
		this._waits.set(work.sessionId, wait);
		delay.then(() => {
			this._due.push(wait);
			onDue();
		}, reject);
		return promise;
	}

	/** Takes the wait that has been due for the longest time and was not ended meanwhile. */
	public takeDue(): PersistenceRetryWait | undefined {
		while (true) {
			const wait = this._due.shift();
			if (wait?.ended !== true) return wait;
		}
	}

	/** Ends the waits of every session for which `refused` returns `true`. */
	public end(refused: (sessionId: SessionId) => boolean): void {
		for (const [sessionId, wait] of this._waits) {
			if (!refused(sessionId)) continue;
			wait.ended = true;
			wait.resume();
		}
	}

	/** @returns Whether the session's write must not be sent again. */
	public isEnded(sessionId: SessionId): boolean {
		return this._waits.get(sessionId)?.ended === true;
	}

	/** Forgets a write that succeeded, failed for good or broke down. */
	public finish(sessionId: SessionId): void {
		this._waits.delete(sessionId);
	}
}
