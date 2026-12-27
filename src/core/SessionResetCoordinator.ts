import type { PersistenceBackend } from '../contracts/PersistenceBackend.js';
import type { IEdgeStore } from '../contracts/interfaces.js';
import type { SessionId } from '../contracts/ids.js';
import type { ISummaryStore } from '../contracts/summary.js';
import type { Logger } from '../logger/StructuredLogger.js';
import { assertNever } from '../utils.js';
import {
	PersistenceWriteTimeoutError,
	type PersistenceTimedOutCall,
} from './PersistenceBufferErrors.js';
import { callWithinDeadline } from './PersistenceCallDeadline.js';
interface ResetBarrier {
	withSessionResetBarrier(sessionId: SessionId, operation: () => Promise<void>): Promise<void>;
	withGlobalResetBarrier(operation: () => Promise<void>): Promise<void>;
}

/** Room for the replacement session, held from before the first delete until the reset ends. */
export interface ReplacementSlot {
	/** Turns the held room into a free place, just before the replacement goes live. */
	claim(): void;
	/** Gives the room back; no effect after `claim` or an earlier `release`. */
	release(): void;
}

interface SessionResetCoordinatorBaseConfig<SessionState> {
	readonly edgeStore?: IEdgeStore;
	readonly summaryStore?: ISummaryStore;
	readonly sessions: Map<SessionId, SessionState>;
	readonly createSessionState: (owner: string | undefined) => SessionState;
	/** Holds room for the replacement; throws when there is none, before anything is deleted. */
	readonly holdReplacementSlot: (
		sessionId: SessionId,
		owner: string | undefined
	) => ReplacementSlot;
	readonly logger: Logger;
	/** Deadline for `clearSession` / `clearAll` in milliseconds; `undefined` waits without one. */
	readonly persistenceWriteTimeout?: number;
	/**
	 * Runs the live replacement under the owning lifecycle context and throws when an overrun
	 * shutdown abandoned that context, so an abandoned reset rejects instead of replacing live
	 * state. `undefined` replaces directly.
	 */
	readonly runLiveReplacement?: (sessionId: SessionId, replace: () => void) => void;
}

function replaceDirectly(_sessionId: SessionId, replace: () => void): void {
	replace();
}

type ClearCall = Extract<PersistenceTimedOutCall, { kind: 'clearSession' | 'clearAll' }>;

type ResetDurability =
	| { readonly persistence: null; readonly barrier: null }
	| { readonly persistence: PersistenceBackend; readonly barrier: ResetBarrier };

export type SessionResetCoordinatorConfig<SessionState> =
	SessionResetCoordinatorBaseConfig<SessionState> & ResetDurability;

export class SessionResetCoordinator<SessionState> {
	private readonly _durability: ResetDurability;
	private readonly _edgeStore?: IEdgeStore;
	private readonly _summaryStore?: ISummaryStore;
	private readonly _sessions: Map<SessionId, SessionState>;
	private readonly _createSessionState: (owner: string | undefined) => SessionState;
	private readonly _logger: Logger;
	private readonly _clearTimeoutMs: number | undefined;
	private readonly _runLiveReplacement: (sessionId: SessionId, replace: () => void) => void;
	private readonly _holdReplacementSlot: SessionResetCoordinatorBaseConfig<SessionState>['holdReplacementSlot'];

	constructor(config: SessionResetCoordinatorConfig<SessionState>) {
		this._durability = config;
		this._edgeStore = config.edgeStore;
		this._summaryStore = config.summaryStore;
		this._sessions = config.sessions;
		this._createSessionState = config.createSessionState;
		this._logger = config.logger;
		this._clearTimeoutMs = config.persistenceWriteTimeout;
		this._runLiveReplacement = config.runLiveReplacement ?? replaceDirectly;
		this._holdReplacementSlot = config.holdReplacementSlot;
	}

	async resetSession(
		sessionId: SessionId,
		preservedOwner: string | undefined,
		clearAuxiliaryState?: () => void
	): Promise<void> {
		const slot = this._holdReplacementSlot(sessionId, preservedOwner);
		const replace = (): void => {
			slot.claim();
			this._replaceLiveSession(sessionId, preservedOwner);
			clearAuxiliaryState?.();
		};
		const durability = this._durability;
		try {
			if (durability.persistence === null) {
				this._runLiveReplacement(sessionId, replace);
				return;
			}
			await durability.barrier.withSessionResetBarrier(sessionId, async () => {
				await this._clearWithinDeadline({ kind: 'clearSession', sessionId }, () =>
					durability.persistence.clearSession(sessionId)
				);
				this._runLiveReplacement(sessionId, replace);
			});
		} finally {
			slot.release();
		}
	}

	async resetAll(clearAuxiliaryState?: () => void): Promise<void> {
		// No lifecycle check: shutdown() is refused while a global reset runs, so it is never abandoned.
		const durability = this._durability;
		if (durability.persistence === null) {
			this._clearAllLiveState();
			clearAuxiliaryState?.();
			return;
		}
		await durability.barrier.withGlobalResetBarrier(async () => {
			await this._clearWithinDeadline({ kind: 'clearAll' }, () =>
				durability.persistence.clearAll()
			);
			this._clearAllLiveState();
			clearAuxiliaryState?.();
		});
	}

	/**
	 * Bounds the backend clear alone, so live state is never replaced after a reset that was
	 * reported failed. The abandoned call's `lateOutcome` never rejects.
	 */
	private async _clearWithinDeadline(call: ClearCall, clear: () => Promise<void>): Promise<void> {
		const timeoutMs = this._clearTimeoutMs;
		if (timeoutMs === undefined) return await clear();
		const outcome = await callWithinDeadline(clear, timeoutMs);
		switch (outcome.kind) {
			case 'fulfilled':
				return;
			case 'rejected':
				throw outcome.reason;
			case 'timedOut':
				this._logger.warn('Persistence reset clear timed out', { ...call, timeoutMs });
				throw new PersistenceWriteTimeoutError(timeoutMs, call, outcome.lateOutcome);
			default:
				return assertNever(outcome);
		}
	}

	private _replaceLiveSession(sessionId: SessionId, owner: string | undefined): void {
		this._clearSessionStores(sessionId);
		this._sessions.set(sessionId, this._createSessionState(owner));
		this._logger.debug('Session reset', { sessionId });
	}

	private _clearSessionStores(sessionId: SessionId): void {
		this._edgeStore?.clearSession(sessionId);
		this._summaryStore?.clearSession(sessionId);
	}

	private _clearAllLiveState(): void {
		this._edgeStore?.clearAll();
		this._summaryStore?.clearAll();
		this._sessions.clear();
		this._logger.info('History cleared (all sessions)');
	}
}
