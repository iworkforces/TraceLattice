/**
 * History and branch management for sequential thinking.
 *
 * This module provides the `HistoryManager` class which manages thought history,
 * branching, and optional persistence with per-session state isolation.
 *
 * Internally delegates to three focused collaborators:
 * - `EdgeEmitter` — DAG edge emission
 * - `PersistenceBuffer` — buffered persistence + retry/backoff
 * - `SessionManager` — session lifecycle (TTL/LRU eviction)
 *
 * @module HistoryManager
 */

import type { IEdgeStore, IMetrics, ISessionLock } from '../contracts/interfaces.js';
import { asSessionId, type BranchId, type SessionId, type ThoughtId } from '../contracts/ids.js';
import type { ISummaryStore } from '../contracts/summary.js';
import {
	ERROR_CODES,
	getErrorMessage,
	InvalidBacktrackError,
	MaxSessionsReachedError,
	SequentialThinkingError,
	ValidationError,
} from '../errors.js';
import { NullLogger } from '../logger/NullLogger.js';
import type { Logger } from '../logger/StructuredLogger.js';
import type { PersistenceBackend } from '../contracts/PersistenceBackend.js';
import type { PersistenceBacklogView } from '../contracts/persistence-backlog.js';
import {
	DehydrationPolicy,
	type DehydrationOptions,
	type HydratedEntry,
} from './compression/DehydrationPolicy.js';
import type { Summary } from './compression/Summary.js';
import { SessionAccessDeniedError, SessionExpiredError } from './SessionErrors.js';
import { EdgeEmitter } from './graph/EdgeEmitter.js';
import type {
	HistorySessionSnapshot,
	IHistoryManager,
	ThoughtAdmissionContext,
} from './IHistoryManager.js';
import { InheritedLists } from './InheritedLists.js';
import { PersistenceBuffer, type PersistenceEventEmitter } from './PersistenceBuffer.js';
import { LoggedPersistenceCause } from './PersistenceBufferErrors.js';
import { SessionManager } from './SessionManager.js';
import { SessionResetCoordinator, type ReplacementSlot } from './SessionResetCoordinator.js';
import { stagePersistenceRestore, type RestoredSession } from './PersistenceRestore.js';
import type { ThoughtData } from './thought.js';
import { getOwner } from '../context/RequestContext.js';
import { ThoughtReferenceIndex, type ThoughtReferenceResolution } from './ThoughtReferenceIndex.js';
import { resolveThoughtReferencesForAdmission } from './CrossReferenceValidator.js';
import { SessionLifecycleCoordinator } from './SessionLifecycleCoordinator.js';
import { resolvedVerificationTarget } from './evaluator/VerificationLinks.js';
import { VerificationTargetIndex } from './VerificationTargetIndex.js';
import { reconstructVerificationTargets } from './VerificationTargetRestore.js';

/** Absolute maximum history size (~20MB at 2KB/thought). Cannot be overridden. */
export const ABSOLUTE_MAX_HISTORY_SIZE = 10_000;

interface SessionState {
	thought_history: ThoughtData[];
	branches: Record<string, ThoughtData[]>;
	verificationTargets: VerificationTargetIndex;
	lists: InheritedLists;
	lastAccessedAt: number;
	branchIdentities: Set<BranchId>;
	/** Branches that changed since they were last queued: saved while live, deleted otherwise. */
	changedBranchIds: Set<BranchId>;
	/** Live branches whose last queued save may not have reached storage yet. */
	unsavedBranchIds: Set<BranchId>;
	/** Owner identifier set on first owner-aware access. Immutable thereafter. */
	owner?: string;
	/** Non-persisted startup provenance used to block unverified network ownership. */
	provenance?: 'restored';
}

export interface HistoryManagerConfig {
	/** Maximum number of thoughts to keep in main history. @default 1000 */
	maxHistorySize?: number;
	/** Maximum number of branches to maintain. @default 50 */
	maxBranches?: number;
	/** Maximum size of each branch. @default 100 */
	maxBranchSize?: number;
	logger?: Logger;
	persistence?: PersistenceBackend | null;
	metrics?: IMetrics;
	/** Maximum number of thoughts to buffer before flushing. @default 100 */
	persistenceBufferSize?: number;
	/** Periodic flush interval in ms. @default 1000 */
	persistenceFlushInterval?: number;
	/** Max retries for failed persistence flushes. @default 3 */
	persistenceMaxRetries?: number;
	/** Per-session limit on unacknowledged thought writes, terminal failures included. @default 10000 */
	persistenceMaxPendingThoughtsPerSession?: number;
	/** Deadline per backend write in ms. @default undefined (no deadline) */
	persistenceWriteTimeout?: number;
	persistenceHistorySize?: number;
	persistBranches?: boolean;
	eventEmitter?: PersistenceEventEmitter;
	edgeStore?: IEdgeStore;
	summaryStore?: ISummaryStore;
	/** Whether to emit DAG edges (gated independently of edgeStore). @default false */
	dagEdges?: boolean;
	/** Maximum sessions per owner (per-owner LRU bucket). @default 50 */
	maxSessionsPerOwner?: number;
	/** Shared processor lock used to serialize session resets. */
	sessionLock?: ISessionLock;
	/** Shared admission and exclusive lifecycle coordinator. */
	lifecycleCoordinator?: SessionLifecycleCoordinator;
	/** Clears processor-owned state after a session is actually removed. */
	clearSessionAuxiliaryState?: (sessionId: SessionId) => void;
	/** Clears all processor-owned state after a successful global lifecycle operation. */
	clearAllAuxiliaryState?: () => void;
}

function assertBranchNamed(branchId: BranchId): void {
	if (typeof branchId !== 'string' || branchId.length === 0) {
		throw new ValidationError('branch_id', 'branch_id must be a non-empty string');
	}
}

function assertBranchUnused(session: SessionState | undefined, branchId: BranchId): void {
	if (session?.branchIdentities.has(branchId) === true) {
		throw new ValidationError('branch_id', `Branch already exists: ${branchId}`);
	}
}

/**
 * Manages thought history and branching for sequential thinking.
 *
 * Owns the per-session `Map<string, SessionState>`. Delegates DAG edge emission,
 * buffered persistence, and session TTL/LRU eviction to focused collaborators while
 * preserving test-coupled private member names (`_flushTimer`, `_startFlushTimer`,
 * `_flushBuffer`, `_sessions`).
 */
export class HistoryManager implements IHistoryManager {
	private static readonly SESSION_TTL_MS = 30 * 60 * 1000;
	private static readonly MAX_SESSIONS = 100;
	private _sessions: Map<SessionId, SessionState> = new Map();
	private readonly _expiredSessions = new Map<SessionId, { readonly owner: string | undefined }>();
	private _maxHistorySize: number;
	/** Thoughts that both live and stored history keep; one of them carries each current list. */
	private readonly _sharedHistorySize: number;
	private _maxBranches: number;
	private _maxBranchSize: number;
	private _logger: Logger;
	private _persistence: PersistenceBackend | null;
	private _persistenceEnabled: boolean;
	private _metrics?: IMetrics;

	private _edgeStore?: IEdgeStore;
	private _summaryStore?: ISummaryStore;
	private _dagEdges: boolean;

	private _eventEmitter: PersistenceEventEmitter | null;

	private readonly _edgeEmitter: EdgeEmitter;
	private _referenceIndex = new ThoughtReferenceIndex();
	private _persistenceBuffer: PersistenceBuffer | null;
	private readonly _sessionManager: SessionManager<SessionState>;
	private readonly _resetCoordinator: SessionResetCoordinator<SessionState>;
	private readonly _sessionLock?: ISessionLock;
	private readonly _lifecycle: SessionLifecycleCoordinator;
	private _shutdownOwner: (() => Promise<void>) | null = null;
	private readonly _clearSessionAuxiliaryState?: (sessionId: SessionId) => void;
	private readonly _clearAllAuxiliaryState?: () => void;

	constructor(config: HistoryManagerConfig = {}) {
		this._logger = config.logger ?? new NullLogger();
		const requestedMaxSize = config.maxHistorySize ?? 10000;
		this._maxHistorySize = Math.min(requestedMaxSize, ABSOLUTE_MAX_HISTORY_SIZE);
		if (requestedMaxSize > ABSOLUTE_MAX_HISTORY_SIZE) {
			this._logger.warn('maxHistorySize exceeds absolute maximum, capped', {
				requested: requestedMaxSize,
				applied: ABSOLUTE_MAX_HISTORY_SIZE,
			});
		}
		const storedHistorySize = config.persistenceHistorySize ?? ABSOLUTE_MAX_HISTORY_SIZE;
		// Storage without a positive limit keeps every thought.
		this._sharedHistorySize =
			storedHistorySize > 0
				? Math.min(this._maxHistorySize, storedHistorySize)
				: this._maxHistorySize;
		this._maxBranches = config.maxBranches ?? 50;
		this._maxBranchSize = config.maxBranchSize || 100;
		this._persistence = config.persistence ?? null;
		this._persistenceEnabled = this._persistence !== null;
		this._metrics = config.metrics;
		this._eventEmitter = config.eventEmitter ?? null;
		this._edgeStore = config.edgeStore;
		this._summaryStore = config.summaryStore;
		this._dagEdges = config.dagEdges ?? true;
		this._sessionLock = config.sessionLock;
		this._lifecycle = config.lifecycleCoordinator ?? new SessionLifecycleCoordinator();
		this._clearSessionAuxiliaryState = config.clearSessionAuxiliaryState;
		this._clearAllAuxiliaryState = config.clearAllAuxiliaryState;

		// Wire delegates
		this._edgeEmitter = new EdgeEmitter({
			edgeStore: this._edgeStore,
			dagEdges: this._dagEdges,
			logger: this._logger,
		});

		this._sessionManager = new SessionManager<SessionState>({
			sessionTtlMs: HistoryManager.SESSION_TTL_MS,
			cleanupIntervalMs: 5 * 60 * 1000,
			getMaxSessions: () => HistoryManager.MAX_SESSIONS,
			maxSessionsPerOwner: config.maxSessionsPerOwner ?? 50,
			logger: this._logger,
		});

		this._persistenceBuffer = null;
		if (this._persistenceEnabled && this._persistence) {
			this._persistenceBuffer = new PersistenceBuffer({
				persistence: this._persistence,
				bufferSize: config.persistenceBufferSize ?? 100,
				flushInterval: config.persistenceFlushInterval ?? 1000,
				maxRetries: config.persistenceMaxRetries ?? 3,
				maxPendingThoughtsPerSession: config.persistenceMaxPendingThoughtsPerSession ?? 10_000,
				writeTimeout: config.persistenceWriteTimeout,
				durableHistorySize: storedHistorySize,
				persistBranches: config.persistBranches ?? true,
				eventEmitter: this._eventEmitter,
				logger: this._logger,
			});
			this._startFlushTimer();
		}
		const resetDurability =
			this._persistence === null || this._persistenceBuffer === null
				? { persistence: null, barrier: null }
				: { persistence: this._persistence, barrier: this._persistenceBuffer };
		this._resetCoordinator = new SessionResetCoordinator({
			...resetDurability,
			persistenceWriteTimeout: config.persistenceWriteTimeout,
			runLiveReplacement: (sessionId, replace) => this._lifecycle.runMutation(sessionId, replace),
			edgeStore: this._edgeStore,
			summaryStore: this._summaryStore,
			sessions: this._sessions,
			createSessionState: (owner) => this._createSessionState(owner),
			holdReplacementSlot: (sessionId, owner) => this._holdReplacementSlot(sessionId, owner),
			logger: this._logger,
		});

		const buffer = this._persistenceBuffer;
		if (buffer !== null) {
			this._lifecycle.onSessionExclusiveFailed((sessionId, phase) =>
				buffer.quarantineFailedSession(sessionId, phase)
			);
		}
		this._sessionManager.startCleanupTimer(
			this._sessions,
			(sessionId) => this._isTtlEvictionEligible(sessionId),
			(sessionIds) => this._evictSessions(sessionIds),
			() => this._evictionRetryCandidates()
		);
	}

	// Test-coupled accessors: these private member names must remain reachable
	// via `manager as unknown as { _flushTimer; _startFlushTimer }`.
	private get _flushTimer(): ReturnType<typeof setInterval> | null {
		return this._persistenceBuffer?.timer ?? null;
	}

	private _startFlushTimer(): void {
		this._persistenceBuffer?.startFlushTimer();
	}

	private _stopFlushTimer(): void {
		if (this._flushTimer === null) return;
		this._persistenceBuffer?.stopFlushTimer();
	}

	/** @internal Public for test coupling. */
	public _flushBuffer(): Promise<void> {
		const stagingFailures = this._stageAllChangedBranches();
		const flushed = this._persistenceBuffer?.flush() ?? Promise.resolve();
		if (stagingFailures.length === 0) return flushed;
		return this._rejectAfterSaving(stagingFailures, flushed);
	}

	/**
	 * Drains accepted persistence work and projects terminal failures to one session.
	 *
	 * @param sessionId - Authoritative session whose persistence barrier to await.
	 * @returns A promise that settles when the session's accepted work settles.
	 */
	public drainSession(sessionId: SessionId): Promise<void> {
		const session = this._sessions.get(sessionId);
		if (session !== undefined) this._stageChangedBranches(sessionId, session);
		return this._persistenceBuffer?.drainSession(sessionId) ?? Promise.resolve();
	}

	/**
	 * Registers the latest summary snapshot for coordinator-owned persistence.
	 *
	 * @param sessionId - Authoritative session that owns the summaries.
	 * @param summaries - Complete current summary snapshot for the session.
	 */
	public bufferSummaries(sessionId: SessionId, summaries: readonly Summary[]): void {
		this._authorizeExistingSession(sessionId, this._getCurrentOwner());
		this._lifecycle.runMutation(sessionId, () => {
			this._persistenceBuffer?.bufferSummaries(sessionId, summaries);
			const session = this._sessions.get(sessionId);
			if (session !== undefined) this._stageChangedBranches(sessionId, session);
		});
	}

	/** EdgeStore instance, if configured. Used by ThoughtProcessor for StrategyContext. */
	public getEdgeStore(): IEdgeStore | undefined {
		return this._edgeStore;
	}

	private log(message: string, meta?: Record<string, unknown>): void {
		this._logger.info(message, meta);
	}

	/** Reads owner from RequestContext (AsyncLocalStorage). Stdio path returns undefined. */
	private _getCurrentOwner(): string | undefined {
		return getOwner();
	}

	/**
	 * Looks up session state for a read and updates its lastAccessedAt. Never creates a session:
	 * a name without live state yields `undefined`, after the same refusals as a write.
	 *
	 * Ownership semantics:
	 * - no owner in the request context (stdio path): bypasses ownership checks without setting
	 *   owner; expired sessions still reject access.
	 * - an owner in the request context: if session has a different owner, throws
	 *   `SessionAccessDeniedError`. If session was created without an owner
	 *   (e.g. by stdio), the owner is set on first owner-aware access.
	 */
	private _findSession(sessionId: string): SessionState | undefined {
		const key = asSessionId(sessionId);
		const owner = this._getCurrentOwner();
		this._authorizeExistingSession(key, owner);
		const existing = this._sessions.get(key);
		if (existing === undefined) {
			// An empty mutation: refuses a session that is resetting, evicting or quarantined.
			this._lifecycle.runMutation(key, () => undefined);
			return undefined;
		}
		this._assertSessionOwner(key, existing, owner);
		existing.lastAccessedAt = Date.now();
		return existing;
	}

	/**
	 * Gets or creates session state for an admitted write; updates lastAccessedAt.
	 *
	 * @param staysIdle - Whether the write leaves a new session idle and saved, so that a running
	 * reset may still evict it.
	 */
	private _getOrCreateSession(key: SessionId, owner?: string, staysIdle = false): SessionState {
		this._authorizeExistingSession(key, owner);
		let session = this._sessions.get(key);
		if (!session) {
			this._makeCapacityForSession(owner, staysIdle);
			session = this._createSessionState(owner);
			this._sessions.set(key, session);
		} else {
			this._assertSessionOwner(key, session, owner);
		}
		session.lastAccessedAt = Date.now();
		return session;
	}

	private _assertSessionOwner(
		sessionId: SessionId,
		session: SessionState,
		owner: string | undefined
	): void {
		if (owner === undefined) return;
		if (session.provenance === 'restored') {
			throw new SessionAccessDeniedError(sessionId, 'unavailable', owner);
		}
		if (session.owner !== undefined && session.owner !== owner) {
			throw new SessionAccessDeniedError(sessionId, session.owner, owner);
		}
		if (session.owner === undefined) {
			if (this._sessionManager.heldSlotCount > 0) {
				this._assertHeldSlotsFit(new Map(this._sessions).set(sessionId, { ...session, owner }));
			}
			session.owner = owner;
		}
	}

	/**
	 * Holds the room a reset needs to install a session that is not live, so that its delete
	 * cannot be followed by a capacity error. A live session already has its place, except a
	 * restored one: it counts for no limit, but its replacement does.
	 */
	private _holdReplacementSlot(sessionId: SessionId, owner: string | undefined): ReplacementSlot {
		const live = this._sessions.get(sessionId);
		if (live !== undefined && live.provenance !== 'restored') {
			return { claim: () => undefined, release: () => undefined };
		}
		const slot = this._sessionManager.holdSlot(this._sessions, owner, (candidate) =>
			this._isCapacityEvictionEligible(candidate)
		);
		if (slot === undefined) throw new MaxSessionsReachedError(HistoryManager.MAX_SESSIONS);
		const release = (): void => this._sessionManager.releaseSlot(slot);
		return {
			release,
			claim: () => {
				release();
				// A global reset or shutdown that waits for this reset admits nothing until it has
				// cleared every live session, so there is no room to make.
				if (this._lifecycle.globalPhase === 'open') this._makeCapacityForSession(owner);
			},
		};
	}

	/**
	 * Refuses new work on an idle session while a running reset has no other session to evict for
	 * the slot it holds.
	 */
	private _assertMayBecomeBusy(sessionId: SessionId): void {
		if (this._sessionManager.heldSlotCount === 0) return;
		if (!this._sessions.has(sessionId) || !this._isCapacityEvictionEligible(sessionId)) return;
		this._assertHeldSlotsFit(this._sessions, sessionId);
	}

	private _assertHeldSlotsFit(
		sessions: ReadonlyMap<SessionId, SessionState>,
		busySessionId?: SessionId
	): void {
		const fits = this._sessionManager.heldSlotsFit(
			sessions,
			(sessionId) => sessionId !== busySessionId && this._isCapacityEvictionEligible(sessionId)
		);
		if (!fits) throw new MaxSessionsReachedError(HistoryManager.MAX_SESSIONS);
	}

	private _makeCapacityForSession(owner: string | undefined, staysIdle = false): void {
		const victims = this._sessionManager.planProspectiveAdmission(
			this._sessions,
			owner,
			(sessionId) => this._isCapacityEvictionEligible(sessionId),
			staysIdle
		);
		if (victims === undefined) throw new MaxSessionsReachedError(HistoryManager.MAX_SESSIONS);
		if (victims.length === 0) return;
		const evicted = this._lifecycle.tryEvictIdleSessions(victims, (sessionIds) => {
			if (sessionIds.some((sessionId) => !this._isPersistenceQuiescent(sessionId))) {
				throw new MaxSessionsReachedError(HistoryManager.MAX_SESSIONS);
			}
			for (const sessionId of sessionIds) this._removeLiveSession(sessionId);
		});
		if (!evicted) throw new MaxSessionsReachedError(HistoryManager.MAX_SESSIONS);
	}

	private _isCapacityEvictionEligible(sessionId: SessionId): boolean {
		return this._lifecycle.isIdle(sessionId) && this._isPersistenceQuiescent(sessionId);
	}

	private _isTtlEvictionEligible(sessionId: SessionId): boolean {
		const persistenceState =
			this._persistenceBuffer?.sessionEvictionState(sessionId) ?? 'quiescent';
		return (
			this._lifecycle.isIdle(sessionId) &&
			persistenceState !== 'failed' &&
			persistenceState !== 'barrier'
		);
	}

	private _isPersistenceQuiescent(sessionId: SessionId): boolean {
		return (
			(this._persistenceBuffer?.sessionEvictionState(sessionId) ?? 'quiescent') === 'quiescent'
		);
	}

	private async _evictSessions(sessionIds: readonly SessionId[]): Promise<void> {
		const results = await Promise.allSettled(
			sessionIds.map((sessionId) => this._evictSession(sessionId))
		);
		const failures = results.flatMap((result) =>
			result.status === 'rejected' ? [LoggedPersistenceCause.from(result.reason)] : []
		);
		// The cleanup timer logs this error, so it must not carry what a backend put into its own.
		if (failures.length > 0) throw new AggregateError(failures, 'Session eviction failed');
	}

	/**
	 * Sessions whose eviction failed, retried on every sweep tick whether or not they still look
	 * stale. A session is skipped while its persistence could only fail again or resend writes
	 * outside their backoff; one a failed reset left `reset_failed` is never selected.
	 */
	private _evictionRetryCandidates(): readonly SessionId[] {
		if (this._lifecycle.globalPhase !== 'open') return [];
		return this._lifecycle
			.sessionsInPhase('eviction_failed')
			.filter((sessionId) => this._persistenceBuffer?.canRetryEviction(sessionId) ?? true);
	}

	private async _evictSession(sessionId: SessionId): Promise<void> {
		const retry = this._lifecycle.phaseFor(sessionId) === 'eviction_failed';
		await this._lifecycle.withSessionEviction(
			sessionId,
			async () => {
				if (this._persistenceBuffer === null) {
					this._removeLiveSession(sessionId);
					return;
				}
				const session = this._sessions.get(sessionId);
				if (session !== undefined) this._stageChangedBranches(sessionId, session);
				await this._persistenceBuffer.withSessionEvictionBarrier(
					sessionId,
					async () => this._removeLiveSession(sessionId),
					{ retry }
				);
			},
			{ retryFailed: retry }
		);
		if (retry) this.log('Retried failed session eviction', { sessionId });
	}

	private _removeLiveSession(sessionId: SessionId): void {
		const session = this._sessions.get(sessionId);
		this._clearSessionAuxiliaryState?.(sessionId);
		this._edgeStore?.clearSession(sessionId);
		this._summaryStore?.clearSession(sessionId);
		this._referenceIndex.clearSession(sessionId);
		this._sessions.delete(sessionId);
		this._persistenceBuffer?.forgetQuiescentSession(sessionId);
		if (session !== undefined) this._expiredSessions.set(sessionId, { owner: session.owner });
	}

	private _createSessionState(owner?: string, provenance?: 'restored'): SessionState {
		return {
			thought_history: [],
			branches: {},
			verificationTargets: new VerificationTargetIndex(),
			lists: new InheritedLists(),
			lastAccessedAt: Date.now(),
			branchIdentities: new Set<BranchId>(),
			changedBranchIds: new Set<BranchId>(),
			unsavedBranchIds: new Set<BranchId>(),
			owner,
			provenance,
		};
	}

	private _authorizeExistingSession(
		sessionId: SessionId,
		owner: string | undefined
	): string | undefined {
		const preservedOwner = this._authorizeSessionReset(sessionId, owner);
		if (this._expiredSessions.has(sessionId)) throw new SessionExpiredError(sessionId);
		return preservedOwner;
	}

	private _authorizeSessionReset(
		sessionId: SessionId,
		owner: string | undefined
	): string | undefined {
		const marker = this._expiredSessions.get(sessionId);
		const sessionOwner = marker === undefined ? this._sessions.get(sessionId)?.owner : marker.owner;
		if (owner !== undefined && this._sessions.get(sessionId)?.provenance === 'restored') {
			throw new SessionAccessDeniedError(sessionId, 'unavailable', owner);
		}
		if (owner !== undefined && sessionOwner !== undefined && sessionOwner !== owner) {
			throw new SessionAccessDeniedError(sessionId, sessionOwner, owner);
		}
		return sessionOwner ?? owner;
	}

	public assertSessionResetAuthorized(sessionId: string): void {
		const canonicalSessionId = asSessionId(sessionId);
		this._authorizeSessionReset(canonicalSessionId, this._getCurrentOwner());
		this._assertMayBecomeBusy(canonicalSessionId);
	}

	private _assertOwnerlessResetAll(): void {
		const owner = this._getCurrentOwner();
		if (owner === undefined) return;
		const firstSessionId = this._sessions.keys().next().value;
		if (firstSessionId !== undefined) {
			throw new SessionAccessDeniedError(firstSessionId, 'trusted ownerless context', owner);
		}
		throw new SequentialThinkingError(
			`Access denied to all sessions: trusted ownerless context required, accessed by '${owner}'`,
			ERROR_CODES.SESSION_ACCESS_DENIED
		);
	}

	/**
	 * Adds a thought to the history. Routes per-session, applies retraction for backtrack,
	 * tracks the tool and skill lists, trims, branches, emits DAG edges, and buffers for persistence.
	 */
	public addThought(thought: ThoughtData, context?: ThoughtAdmissionContext): void {
		const sessionId = asSessionId(thought.session_id);
		this._authorizeExistingSession(sessionId, this._getCurrentOwner());
		this._assertMayBecomeBusy(sessionId);
		this._lifecycle.runMutation(sessionId, () =>
			this._addThoughtWithinOperation(sessionId, thought, context)
		);
	}

	/**
	 * Pre-mutation admission guard: authorizes, rejects a duplicate thought id, then rejects when
	 * the session already holds its limit of unacknowledged persistence writes.
	 *
	 * @throws {ValidationError} If the thought id already exists in the session.
	 * @throws {PersistenceBacklogFullError} If the session persistence backlog is at its limit.
	 */
	public assertThoughtIdentityAvailable(thought: ThoughtData): void {
		const sessionId = asSessionId(thought.session_id);
		this._authorizeExistingSession(sessionId, this._getCurrentOwner());
		if (
			thought.id !== undefined &&
			(this._referenceIndex.has(sessionId, thought.id) ||
				this._persistenceBuffer?.hasThoughtIdentity(sessionId, thought.id) === true)
		) {
			throw new ValidationError('id', `Thought id already exists in session: ${thought.id}`);
		}
		this._persistenceBuffer?.assertThoughtBacklogAvailable(sessionId);
	}

	private _addThoughtWithinOperation(
		sessionId: SessionId,
		thought: ThoughtData,
		context?: ThoughtAdmissionContext
	): void {
		this._persistenceBuffer?.assertSessionAdmissionOpen(sessionId);
		const owner = this._getCurrentOwner();
		this._authorizeExistingSession(sessionId, owner);
		this.assertThoughtIdentityAvailable(thought);
		const resolvedReferences = this._resolveAdmissionReferences(sessionId, thought, context);
		const registerBranchId = context?.registerBranchId;
		if (registerBranchId !== undefined) {
			assertBranchNamed(registerBranchId);
			assertBranchUnused(this._sessions.get(sessionId), registerBranchId);
		}
		// Only admission names the target of a backtrack, so a value of the caller does not count.
		const targetId = resolvedReferences.backtrackTargetThoughtId;
		delete thought.backtrack_target_id;
		const added: Partial<ThoughtData> = {
			...this._sessions.get(sessionId)?.lists.dueOn(thought, this._sharedHistorySize),
			...(targetId === undefined ? {} : { backtrack_target_id: targetId }),
		};
		// Copying can fail on the thought's own values, so it comes before any change.
		const queuedThought =
			this._persistenceBuffer?.prepareThought({ ...thought, ...added }) ?? thought;
		const session = this._getOrCreateSession(sessionId, owner);
		// Fails for a frozen thought.
		Object.assign(thought, added);
		// Nothing below refuses the thought, so its branch can be registered and evict another one.
		const droppedIds = new Set<ThoughtId>();
		if (registerBranchId !== undefined) {
			this._admitBranch(sessionId, session, registerBranchId, droppedIds);
		}
		this._metrics?.counter(
			'thought_requests_total',
			1,
			{},
			'Total thought requests added to history'
		);

		session.lists.record(thought);
		session.thought_history.push(thought);
		this._referenceIndex.add(sessionId, thought);
		this._recordVerificationTarget(sessionId, session, thought, resolvedReferences);

		// Logical retraction: when a backtrack thought is added, mark its target
		// as retracted (append-only — target remains in history).
		if (targetId !== undefined) this._applyRetraction(sessionId, session, targetId);

		if (thought.branch_from_thought && thought.branch_id) {
			this._addToSessionBranch(sessionId, session, thought.branch_id, thought);
			this._persistenceBuffer?.shareThoughtCopy(thought, queuedThought);
		}

		if (thought.merge_from_thoughts?.length || thought.merge_branch_ids?.length) {
			this._metrics?.counter(
				'thought_merge_operations_total',
				1,
				{},
				'Total merge operations (graph topology)'
			);
		}

		const edgeAdded = this._edgeEmitter.emitEdgesForThought(session, thought, {
			...context,
			resolvedReferences,
		});
		this._enforceRetention(sessionId, session, thought.branch_id, droppedIds);
		const prunedEdges = this._releaseUnretained(sessionId, session, droppedIds);
		this._bufferRetainedState(sessionId, session, queuedThought, edgeAdded, prunedEdges, targetId);
	}

	private _resolveAdmissionReferences(
		sessionId: SessionId,
		thought: ThoughtData,
		context?: ThoughtAdmissionContext
	): NonNullable<ThoughtAdmissionContext['resolvedReferences']> {
		const resolved =
			context?.resolvedReferences ??
			resolveThoughtReferencesForAdmission(thought, (thoughtNumber) =>
				this._referenceIndex.resolve(sessionId, thoughtNumber)
			);
		if (
			thought.thought_type === 'backtrack' &&
			thought.backtrack_target !== undefined &&
			resolved.backtrackTargetThoughtId === undefined
		) {
			throw new InvalidBacktrackError(
				`backtrack_target ${thought.backtrack_target} is missing in session history`
			);
		}
		return resolved;
	}

	/** Applies the size limits and adds the id of every dropped copy to `droppedIds`. */
	private _enforceRetention(
		sessionId: SessionId,
		session: SessionState,
		branchId: BranchId | undefined,
		droppedIds: Set<ThoughtId>
	): void {
		const excess = session.thought_history.length - this._maxHistorySize;
		if (excess > 0) {
			const dropped = session.thought_history.splice(0, excess);
			this._forgetCopies(sessionId, dropped, false, droppedIds);
			this._logger.debug(`History trimmed to ${this._maxHistorySize} items`, {
				maxSize: this._maxHistorySize,
			});
		}
		if (branchId !== undefined) {
			this._trimSessionBranchSize(sessionId, session, branchId, droppedIds);
		}
		this._cleanupSessionBranches(sessionId, session, droppedIds);
	}

	/** Takes dropped copies out of the index; `_releaseUnretained` then frees what hung on them. */
	private _forgetCopies(
		sessionId: SessionId,
		dropped: readonly ThoughtData[],
		inBranch: boolean,
		droppedIds: Set<ThoughtId>
	): void {
		for (const thought of dropped) {
			this._referenceIndex.remove(sessionId, thought, inBranch);
			if (thought.id !== undefined) droppedIds.add(thought.id);
		}
	}

	private _recordVerificationTarget(
		sessionId: SessionId,
		session: SessionState,
		thought: ThoughtData,
		references: NonNullable<ThoughtAdmissionContext['resolvedReferences']>
	): void {
		const targetId = resolvedVerificationTarget(thought, references);
		if (thought.id === undefined || targetId === undefined) return;
		if (this._referenceIndex.has(sessionId, targetId)) {
			session.verificationTargets.link(thought.id, targetId);
		}
	}

	/**
	 * Frees what depended on copies that are gone: the links of ids without any copy, and edges.
	 *
	 * @param droppedIds - Every id that lost a copy; the others still hold what they held
	 * @returns The number of removed edges
	 */
	private _releaseUnretained(
		sessionId: SessionId,
		session: SessionState,
		droppedIds: ReadonlySet<ThoughtId>
	): number {
		for (const thoughtId of droppedIds) {
			if (!this._referenceIndex.has(sessionId, thoughtId)) {
				session.verificationTargets.dropThought(thoughtId);
			}
		}
		return this._pruneEdges(sessionId, droppedIds);
	}

	/** Prunes the new edges and those of thoughts that lost a copy, or all of them after a restore. */
	private _pruneEdges(sessionId: SessionId, droppedIds?: ReadonlySet<ThoughtId>): number {
		if (this._edgeStore === undefined) return 0;
		const index = this._referenceIndex;
		return this._edgeStore.pruneSession(
			sessionId,
			{ has: (thoughtId) => index.has(sessionId, thoughtId) },
			{ has: (thoughtId) => index.hasInBranch(sessionId, thoughtId) },
			droppedIds
		);
	}

	private _bufferRetainedState(
		sessionId: SessionId,
		session: SessionState,
		thought: ThoughtData,
		edgeAdded: boolean,
		prunedEdges: number,
		backtrackTargetThoughtId?: ThoughtId
	): void {
		const buffer = this._persistenceBuffer;
		if (backtrackTargetThoughtId === undefined) buffer?.bufferThought(sessionId, thought);
		else buffer?.bufferBacktrack(sessionId, thought, backtrackTargetThoughtId);
		this._stageChangedBranches(sessionId, session);
		if (this._edgeStore !== undefined && (edgeAdded || prunedEdges > 0)) {
			buffer?.bufferEdges(sessionId, this._edgeStore.edgesForSession(sessionId));
		}
	}

	/**
	 * Queues what the restore changed, session by session. A session that refuses staging, such as
	 * a quarantined one, does not keep the others from being saved.
	 *
	 * @returns The staging failures; the caller rejects with them once the others are saved.
	 */
	private _stageAllChangedBranches(): readonly unknown[] {
		const failures: unknown[] = [];
		for (const [sessionId, session] of this._sessions) {
			try {
				this._stageChangedBranches(sessionId, session);
			} catch (error) {
				failures.push(error);
			}
		}
		return failures;
	}

	/** Awaits `saved`, then rejects with the only failure or an `AggregateError` of all of them. */
	private async _rejectAfterSaving(
		stagingFailures: readonly unknown[],
		saved: Promise<void>
	): Promise<void> {
		const failures = [...stagingFailures];
		try {
			await saved;
		} catch (error) {
			failures.push(error);
		}
		if (failures.length === 1) throw failures[0];
		throw new AggregateError(failures, failures.map(getErrorMessage).join('; '));
	}

	/**
	 * Queues one save or delete per changed branch, and nothing for the others. The code that
	 * changes a branch records it in `changedBranchIds`: the restore, a thought that joins it, its
	 * eviction, and a retraction that a queued or failed save of it does not contain yet.
	 */
	private _stageChangedBranches(sessionId: SessionId, session: SessionState): void {
		const buffer = this._persistenceBuffer;
		if (buffer !== null) {
			for (const branchId of session.changedBranchIds) {
				const branch = session.branches[branchId];
				if (branch === undefined) {
					buffer.deleteBranch(sessionId, branchId);
					session.unsavedBranchIds.delete(branchId);
				} else {
					buffer.bufferBranch(sessionId, branchId, branch);
					session.unsavedBranchIds.add(branchId);
				}
			}
		}
		session.changedBranchIds.clear();
	}

	/**
	 * Marks the thought as retracted within the session (append-only). The backend corrects every
	 * stored copy together with the backtrack, so a saved branch needs no write. A branch whose own
	 * save is still queued or failed does: that older snapshot could be written after the
	 * correction and would undo it.
	 */
	private _applyRetraction(sessionId: SessionId, session: SessionState, targetId: ThoughtId): void {
		for (const copy of this._referenceIndex.copies(sessionId, targetId)) {
			copy.retracted = true;
			this._persistenceBuffer?.forgetThoughtCopy(copy);
		}
		if (this._isPersistenceQuiescent(sessionId)) session.unsavedBranchIds.clear();
		for (const branchId of session.unsavedBranchIds) {
			if (session.branches[branchId]?.some((thought) => thought.id === targetId)) {
				session.changedBranchIds.add(branchId);
			}
		}
	}

	public resolveThoughtReference(
		sessionId: SessionId,
		thoughtNumber: number
	): ThoughtReferenceResolution {
		this._authorizeExistingSession(sessionId, this._getCurrentOwner());
		return this._referenceIndex.resolve(sessionId, thoughtNumber);
	}

	private _addToSessionBranch(
		sessionId: SessionId,
		session: SessionState,
		branchId: BranchId,
		thought: ThoughtData
	): void {
		if (!session.branches[branchId]) {
			session.branches[branchId] = [];
		}
		session.branchIdentities.add(branchId);
		session.branches[branchId].push(thought);
		this._referenceIndex.add(sessionId, thought, true);
		session.changedBranchIds.add(branchId);
	}

	private _cleanupSessionBranches(
		sessionId: SessionId,
		session: SessionState,
		droppedIds: Set<ThoughtId>
	): void {
		for (const branchId of session.branchIdentities) {
			if (session.branchIdentities.size <= this._maxBranches) return;
			session.branchIdentities.delete(branchId);
			const dropped = session.branches[branchId];
			if (dropped !== undefined) {
				session.changedBranchIds.add(branchId);
				this._forgetCopies(sessionId, dropped, true, droppedIds);
			}
			delete session.branches[branchId];
			this._logger.debug(`Removed old branch: ${branchId}`, { branchId });
		}
	}

	private _trimSessionBranchSize(
		sessionId: SessionId,
		session: SessionState,
		branchId: BranchId,
		droppedIds: Set<ThoughtId>
	): void {
		const branch = session.branches[branchId];
		if (branch !== undefined && branch.length > this._maxBranchSize) {
			const removed = branch.length - this._maxBranchSize;
			this._forgetCopies(sessionId, branch.splice(0, removed), true, droppedIds);
			this._logger.debug(`Trimmed branch '${branchId}': removed ${removed} old thoughts`, {
				branchId,
				removed,
			});
		}
	}

	public getHistory(sessionId: string): ThoughtData[] {
		return this._findSession(sessionId)?.thought_history ?? [];
	}

	/**
	 * Returns history with optional sliding-window dehydration. Non-mutating: when
	 * `dagEdges` is off OR no `ISummaryStore` is configured, returns same as getHistory.
	 */
	public getHistoryHydrated(sessionId: string, opts?: DehydrationOptions): HydratedEntry[] {
		const history = this.getHistory(sessionId);
		if (!this._dagEdges || !this._summaryStore) {
			return history.slice();
		}
		const policy = new DehydrationPolicy(this._summaryStore);
		return policy.apply(history, asSessionId(sessionId), opts);
	}

	public getHistoryLength(sessionId: string): number {
		return this._findSession(sessionId)?.thought_history.length ?? 0;
	}

	public getBranches(sessionId: string): Record<BranchId, ThoughtData[]> {
		return this._findSession(sessionId)?.branches ?? {};
	}

	public getBranchIds(sessionId: string): BranchId[] {
		return Array.from(this._findSession(sessionId)?.branchIdentities ?? []);
	}

	/** Returns validation state without creating a session, binding an owner, or updating LRU data. */
	public inspectSession(sessionId: string): HistorySessionSnapshot {
		const canonicalSessionId = asSessionId(sessionId);
		this._authorizeExistingSession(canonicalSessionId, this._getCurrentOwner());
		const session = this._sessions.get(canonicalSessionId);
		if (session === undefined) {
			return {
				history: [],
				branches: {},
				verificationTargets: new Map(),
				branchIds: [],
				availableMcpTools: undefined,
				availableSkills: undefined,
			};
		}
		return {
			history: [...session.thought_history],
			branches: Object.fromEntries(
				Object.entries(session.branches).map(([branchId, thoughts]) => [branchId, [...thoughts]])
			) as Record<BranchId, readonly ThoughtData[]>,
			verificationTargets: new Map(session.verificationTargets.targets),
			branchIds: Array.from(session.branchIdentities),
			availableMcpTools: session.lists.get('available_mcp_tools'),
			availableSkills: session.lists.get('available_skills'),
		};
	}

	public assertSessionAccessible(sessionId: string): void {
		const canonicalSessionId = asSessionId(sessionId);
		this._authorizeExistingSession(canonicalSessionId, this._getCurrentOwner());
		this._assertMayBecomeBusy(canonicalSessionId);
	}

	public getVerificationTargets(sessionId: string): ReadonlyMap<ThoughtId, ThoughtId> {
		return this._findSession(sessionId)?.verificationTargets.targets ?? new Map();
	}

	/** @throws {ValidationError} If branchId is empty or already exists. */
	public registerBranch(sessionId: string, branchId: BranchId): void {
		this._authorizeExistingSession(asSessionId(sessionId), this._getCurrentOwner());
		assertBranchNamed(branchId);
		const canonicalSessionId = asSessionId(sessionId);
		const registered = this._sessions.get(canonicalSessionId)?.branchIdentities.size ?? 0;
		// Past the limit an old branch is dropped, the only case that can queue a write.
		if (registered >= this._maxBranches) this._assertMayBecomeBusy(canonicalSessionId);
		const staysIdle = this._lifecycle.isIdle(canonicalSessionId);
		this._lifecycle.runMutation(canonicalSessionId, () => {
			this._persistenceBuffer?.assertSessionAdmissionOpen(canonicalSessionId);
			const session = this._getOrCreateSession(
				canonicalSessionId,
				this._getCurrentOwner(),
				staysIdle
			);
			assertBranchUnused(session, branchId);
			const droppedIds = new Set<ThoughtId>();
			this._admitBranch(canonicalSessionId, session, branchId, droppedIds);
			const prunedEdges = this._releaseUnretained(canonicalSessionId, session, droppedIds);
			this._stageChangedBranches(canonicalSessionId, session);
			if (this._edgeStore !== undefined && prunedEdges > 0) {
				this._persistenceBuffer?.bufferEdges(
					canonicalSessionId,
					this._edgeStore.edgesForSession(canonicalSessionId)
				);
			}
		});
	}

	/** Adds a checked branch identity and evicts the oldest ones above the limit. */
	private _admitBranch(
		sessionId: SessionId,
		session: SessionState,
		branchId: BranchId,
		droppedIds: Set<ThoughtId>
	): void {
		session.branchIdentities.add(branchId);
		this._logger.debug('Registered branch', { branchId, sessionId });
		this._cleanupSessionBranches(sessionId, session, droppedIds);
	}

	public branchExists(sessionId: string, branchId: BranchId): boolean {
		return this._findSession(sessionId)?.branchIdentities.has(branchId) ?? false;
	}

	public getAvailableMcpTools(sessionId: string): string[] | undefined {
		return this._findSession(sessionId)?.lists.get('available_mcp_tools');
	}

	public getAvailableSkills(sessionId: string): string[] | undefined {
		return this._findSession(sessionId)?.lists.get('available_skills');
	}

	public getBranch(branchId: BranchId, sessionId: string): ThoughtData[] | undefined {
		return this._findSession(sessionId)?.branches[branchId];
	}

	/** Awaitably deletes one authorized durable namespace before replacing its live state. */
	public async resetSession(sessionId: string, clearAuxiliaryState?: () => void): Promise<void> {
		const canonicalSessionId = asSessionId(sessionId);
		this.assertSessionResetAuthorized(canonicalSessionId);
		await this._lifecycle.withSessionReset(canonicalSessionId, async () => {
			const reset = async (): Promise<void> =>
				await this.resetSessionWithinExclusive(canonicalSessionId, clearAuxiliaryState);
			if (this._sessionLock === undefined) return await reset();
			await this._sessionLock.withLock(canonicalSessionId, reset);
		});
	}

	/** Performs scoped reset work while its lifecycle exclusive is already owned. */
	public async resetSessionWithinExclusive(
		sessionId: SessionId,
		clearAuxiliaryState?: () => void
	): Promise<void> {
		const preservedOwner = this._authorizeSessionReset(sessionId, this._getCurrentOwner());
		// Runs together with the live replacement: later steps only add to and remove from the index.
		await this._resetCoordinator.resetSession(sessionId, preservedOwner, () => {
			this._referenceIndex.clearSession(sessionId);
			if (clearAuxiliaryState !== undefined) clearAuxiliaryState();
			else this._clearSessionAuxiliaryState?.(sessionId);
		});
		this._expiredSessions.delete(sessionId);
	}

	/** Awaitably deletes all durable namespaces from a trusted ownerless context. */
	public async resetAll(clearAuxiliaryState?: () => void): Promise<void> {
		this._assertOwnerlessResetAll();
		await this._lifecycle.withGlobalReset(
			async () => await this.resetAllWithinExclusive(clearAuxiliaryState)
		);
	}

	/** Performs global reset work while its lifecycle exclusive is already owned. */
	public async resetAllWithinExclusive(clearAuxiliaryState?: () => void): Promise<void> {
		this._assertOwnerlessResetAll();
		await this._resetCoordinator.resetAll(() => {
			this._referenceIndex.clearAll();
			(clearAuxiliaryState ?? this._clearAllAuxiliaryState)?.();
		});
		this._expiredSessions.clear();
	}

	public getSessionIds(): string[] {
		return Array.from(this._sessions.keys());
	}

	public getSessionCount(): number {
		return this._sessions.size;
	}

	/** Builds the live state of a stored session and its entries in `referenceIndex` in one pass. */
	private _restoredState(
		restored: RestoredSession,
		referenceIndex: ThoughtReferenceIndex
	): SessionState {
		const session = this._createSessionState(undefined, 'restored');
		// Live state may keep fewer thoughts than storage, so the lists come from all of them.
		session.lists = InheritedLists.fromHistory(restored.history);
		session.thought_history = restored.history.slice(-this._maxHistorySize);
		const retainedStart = Math.max(0, restored.branches.length - this._maxBranches);
		// Storage still holds the older content of the branches recorded as changed here; the first
		// save or flush deletes the excluded ones, then saves the trimmed and repaired ones.
		for (const { branchId } of restored.branches.slice(0, retainedStart)) {
			session.changedBranchIds.add(branchId);
		}
		const repairedIds = new Set(restored.repairedBranchIds);
		for (const { branchId, thoughts: stored } of restored.branches.slice(retainedStart)) {
			const thoughts = stored.slice(-this._maxBranchSize);
			session.branchIdentities.add(branchId);
			session.branches[branchId] = thoughts;
			if (thoughts.length < stored.length || repairedIds.has(branchId)) {
				session.changedBranchIds.add(branchId);
			}
		}
		const { sessionId, history, branches } = restored;
		referenceIndex.replaceSession(
			sessionId,
			session.thought_history,
			Object.values(session.branches).flat()
		);
		for (const [verifierId, targetId] of reconstructVerificationTargets(
			sessionId,
			history,
			branches
		)) {
			if (!referenceIndex.has(sessionId, verifierId)) continue;
			if (!referenceIndex.has(sessionId, targetId)) continue;
			session.verificationTargets.link(verifierId, targetId);
		}
		return session;
	}

	/** Loads and atomically commits every authoritative persistence namespace. Call at init. */
	public async loadFromPersistence(): Promise<void> {
		if (!this._persistenceEnabled || !this._persistence) {
			return;
		}

		const restored = await stagePersistenceRestore(this._persistence);
		const referenceIndex = new ThoughtReferenceIndex();
		const sessions = restored.sessions.map(
			(session) => [session.sessionId, this._restoredState(session, referenceIndex)] as const
		);
		this._persistenceBuffer?.replaceDurableThoughtIdentities(restored.sessions);

		this._edgeStore?.clearAll();
		this._summaryStore?.clearAll();
		this._sessions.clear();
		for (const [sessionId, session] of sessions) this._sessions.set(sessionId, session);
		this._referenceIndex = referenceIndex;
		for (const session of restored.sessions) {
			for (const edge of session.edges) this._edgeStore?.addEdge(edge);
			this._pruneEdges(session.sessionId);
			for (const summary of session.summaries) this._summaryStore?.add(summary);
		}
		this.log(`Restored ${restored.sessions.length} persistence namespaces`);
	}

	public isPersistenceEnabled(): boolean {
		return this._persistenceEnabled;
	}

	public getPersistenceBackend(): PersistenceBackend | null {
		return this._persistence;
	}

	/** Sets the event emitter for persistence error events (post-construction wiring). */
	public setEventEmitter(emitter: PersistenceEventEmitter): void {
		this._eventEmitter = emitter;
		this._persistenceBuffer?.setEventEmitter(emitter);
	}

	/**
	 * Binds shutdown to the resource owner responsible for the complete cleanup sequence.
	 *
	 * @internal
	 * @param owner - Callback returning the owner's memoized shutdown promise.
	 * @throws {TypeError} When a shutdown owner has already been bound.
	 */
	public bindShutdownOwner(owner: () => Promise<void>): void {
		if (this._shutdownOwner !== null) {
			throw new TypeError('HistoryManager shutdown owner is already bound');
		}
		this._shutdownOwner = owner;
	}

	/** Stops timers, drains writes, and clears live state under one memoized lifecycle settlement. */
	public shutdown(): Promise<void> {
		if (this._shutdownOwner !== null) return this._shutdownOwner();
		return this._lifecycle.shutdown(async () => {
			await this.shutdownWithinLifecycle();
			this.clearLiveStateAfterShutdown();
		});
	}

	/**
	 * Stops timers, stages restore-branch reconciliation, then seals the persistence buffer and
	 * drains it while the caller owns global shutdown. Rejects at the end with every failure, so a
	 * session that refuses staging does not cost the others their accepted thoughts.
	 *
	 * @param flushTimeoutMs - Optional bound for the drain; omitted, the drain is unbounded.
	 */
	public async shutdownWithinLifecycle(flushTimeoutMs?: number): Promise<void> {
		this._stopFlushTimer();
		this._sessionManager.stopCleanupTimer();
		// Only a reset this shutdown stopped waiting for can still hold one.
		this._sessionManager.releaseAllSlots();
		const stagingFailures = this._stageAllChangedBranches();
		const drained = this._persistenceBuffer?.closeForShutdown(flushTimeoutMs) ?? Promise.resolve();
		if (stagingFailures.length === 0) await drained;
		else await this._rejectAfterSaving(stagingFailures, drained);
	}

	/** Clears non-durable state after every shutdown resource has closed successfully. */
	public clearLiveStateAfterShutdown(): void {
		for (const sessionId of this._sessions.keys()) {
			this._persistenceBuffer?.forgetQuiescentSession(sessionId);
		}
		this._sessions.clear();
		this._referenceIndex.clearAll();
		this._edgeStore?.clearAll();
		this._summaryStore?.clearAll();
		this._clearAllAuxiliaryState?.();
		this._expiredSessions.clear();
	}

	/** Number of coordinator-owned thought writes not yet acknowledged successful. */
	public getWriteBufferLength(): number {
		return this._persistenceBuffer?.pendingThoughtCount ?? 0;
	}

	/** Persistence backlog counts for readiness probes; `null` when persistence is disabled. */
	public getPersistenceBacklogView(): PersistenceBacklogView | null {
		return this._persistenceBuffer?.getBacklogView() ?? null;
	}
}
