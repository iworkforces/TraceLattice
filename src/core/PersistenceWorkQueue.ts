/**
 * Pure attributable queue for accepted persistence work.
 *
 * @module core/PersistenceWorkQueue
 */

// allow: SIZE_OK - Task 8 requires this single-responsibility queue in exactly one production file.

import type {
	PersistenceGenerationResult,
	PersistenceWork,
	PersistenceWorkFailure,
	PersistenceWorkToken,
	ThoughtWork,
} from '../contracts/persistence-work.js';
import type { BranchId, SessionId, ThoughtId } from '../contracts/ids.js';
import { assertNever } from '../utils.js';
import type { Summary } from './compression/Summary.js';
import {
	DurableThoughtIdentityIndex,
	type DurableIdentitySession,
	normalizeDurableHistoryRetention,
} from './DurableThoughtIdentityIndex.js';
import { FrozenCopies, freezeClone } from './FrozenCopies.js';
import type { Edge } from './graph/Edge.js';
import { LinkedSet } from './LinkedSet.js';
import { MinHeap } from './MinHeap.js';
import { createWorkFailure } from './PersistenceWorkFailure.js';
import type { ThoughtData } from './thought.js';

/** Selects whether retained terminal failures are eligible for a generation. */
export type PersistenceSelectionMode = 'explicit' | 'background';

/** Clock and backoff that decide when a background generation may retry a retained failure. */
export interface PersistenceRetrySchedule {
	/** @returns Current time in milliseconds. */
	now(): number;
	/** @returns Milliseconds a background generation waits after `failures` terminal failures. */
	backoffAfter(failures: number): number;
}

const BACKGROUND_RETRY_DISABLED: PersistenceRetrySchedule = Object.freeze({
	now: () => 0,
	backoffAfter: () => Number.POSITIVE_INFINITY,
});

type WorkKind = PersistenceWork['kind'];
type WorkOf<K extends WorkKind> = Extract<PersistenceWork, { readonly kind: K }>;

/** One call saves at most 500 thoughts, because the backend stores or refuses them as a whole. */
const MAX_FOLLOWERS = 499;

type RetainedFailure = {
	readonly failure: PersistenceWorkFailure;
	/** Terminal failures in a row, this one included. */
	readonly count: number;
	readonly retryAfter: number;
	/** Write whose attempt failed last: the entry's own, or a snapshot that the entry replaced. */
	readonly failedToken: PersistenceWorkToken;
};

/** Heap that offers an entry to the next selection. */
type Listing = 'ready' | 'backoff';

/** Position in a heap. An entry that leaves the queue empties it, so the heap keeps no payload. */
type HeapSlot = { entry: QueueEntry | undefined };

type QueueEntry = {
	readonly acceptedSequence: number;
	readonly work: PersistenceWork;
	/** Dropped with the entry on success or discard; a snapshot that replaces the entry takes it over. */
	retained?: RetainedFailure;
	/** Set from the selection of the entry until the result of its write is acknowledged. */
	inFlight?: boolean;
	/** Set while a generation that already selected the entry may select it once more. */
	rearmed?: boolean;
	/** The one slot that lists this entry; `undefined` once a selection took it or passed it over. */
	slot?: HeapSlot;
};

/** Everything one session has queued. The record exists only while it holds an entry. */
type SessionEntries = {
	/** Entries that never failed, in accepted order. */
	readonly fresh: LinkedSet<QueueEntry>;
	/** Entries with a retained terminal failure. */
	readonly failed: Set<QueueEntry>;
	/** Current entry of each coalesced snapshot. */
	readonly snapshots: Map<string, QueueEntry>;
	pendingThoughts: number;
	/** Oldest retained thought or backtrack failure: everything accepted after it waits. */
	hold: QueueEntry | undefined;
};

/** A write that failed an attempt and is not finished. It holds its whole session. */
type RetryingWrite = {
	readonly work: PersistenceWork;
	/** Between two attempts; `false` while the next attempt runs. */
	waiting: boolean;
	/** Whether the newest snapshot at its coordinate takes over what becomes of the write. */
	handsOver: boolean;
};

type Acceptance = {
	readonly token: PersistenceWorkToken;
	readonly sequence: number;
};

/** Thoughts and backtracks queue one by one, and a retained failure of one holds its session. */
function isThoughtWork(work: PersistenceWork): boolean {
	return work.kind === 'thought' || work.kind === 'backtrack';
}

/** @returns The coordinate at which a snapshot replaces an earlier one, within its session. */
function snapshotCoordinate(work: PersistenceWork): string | undefined {
	if (isThoughtWork(work)) return undefined;
	return work.kind === 'branch' ? `branch:${work.key}` : work.kind;
}

/**
 * Stores accepted persistence work independently from live session state.
 *
 * Thought entries retain FIFO acceptance order. Auxiliary snapshots coalesce at
 * their stable coordinate and use versioned compare-and-set acknowledgement.
 * A snapshot is taken when it is accepted and never reads live state again, but it shares the frozen
 * copies of unchanged records with the snapshots before it.
 * Generation state remains caller-owned in a `Set` passed to selection methods.
 * A retained thought or backtrack failure holds every entry its session accepted after it,
 * of every kind, until that write succeeds or the session is discarded. While a write waits for
 * its next attempt, {@link beginRetryWait} holds every entry of its session, of every kind.
 * A snapshot that replaces a failed one takes over the failure, its count and the next retry time,
 * unless a backend call for the failed one is running: then it starts like a write that never failed.
 * One that arrives during a retry wait also takes over the outcome of the waiting write: a terminal
 * failure moves to the newest snapshot, and a success leaves that one without failure state.
 *
 * Entries are indexed by token and by session, so a question about one session reads only that
 * session's entries. For a selection across sessions, `_ready` lists by accepted order the oldest
 * fresh entry of each session and every failure that may be retried, and `_backoff` lists the other
 * failures by the time they are due. A heap slot is only a candidate: a selection drops one that
 * is empty, held, in backoff or already selected, and the event that makes its entry sendable again
 * lists it again.
 *
 * @example
 * ```ts
 * const queue = new PersistenceWorkQueue();
 * queue.enqueueThought(sessionId, thought);
 * const selected = new Set<PersistenceWorkToken>();
 * const work = queue.nextEligibleWork(selected, 'explicit');
 * if (work !== undefined) queue.acknowledgeSuccess(work);
 * ```
 */
export class PersistenceWorkQueue {
	private readonly _entries = new Map<PersistenceWorkToken, QueueEntry>();
	private readonly _sessions = new Map<SessionId, SessionEntries>();
	private readonly _ready = new MinHeap<HeapSlot>();
	private readonly _backoff = new MinHeap<HeapSlot>();
	/** Token set of the generation that selected last. */
	private _selection: ReadonlySet<PersistenceWorkToken> = new Set();
	/** Entries `_selection` contains that no heap lists; the next generation may select them. */
	private readonly _passedOver = new Set<QueueEntry>();
	/** Whether `_selection` already moved every retained failure to `_ready`. */
	private _backoffWaived = false;
	/** Unfinished write per session after its first failed attempt: no other entry may be selected. */
	private readonly _retrying = new Map<SessionId, RetryingWrite>();
	private _pendingThoughts = 0;
	/** Entries with a retained terminal failure by `failedToken`. */
	private readonly _retainedFailures = new Map<PersistenceWorkToken, QueueEntry>();
	private readonly _thoughtIdentities = new Map<SessionId, Map<ThoughtId, number>>();
	private readonly _durableThoughtIdentities: DurableThoughtIdentityIndex;
	private readonly _persistBranches: boolean;

	private readonly _branchVersions = new Map<SessionId, Map<BranchId, number>>();
	private readonly _edgeVersions = new Map<SessionId, number>();
	private readonly _summaryVersions = new Map<SessionId, number>();
	private _nextSequence = 1;
	private readonly _retrySchedule: PersistenceRetrySchedule;
	/** Whether a session's work may never be sent and only waits for its discard. */
	private readonly _withholds: (sessionId: SessionId) => boolean;
	private readonly _preparedThoughts = new WeakSet<ThoughtData>();
	private readonly _branchThoughts = new FrozenCopies<ThoughtData>();
	private readonly _edges = new FrozenCopies<Edge>();
	private readonly _summaries = new FrozenCopies<Summary>();

	public constructor(
		durableHistorySize = 10_000,
		persistBranches = true,
		retrySchedule: PersistenceRetrySchedule = BACKGROUND_RETRY_DISABLED,
		withholds: (sessionId: SessionId) => boolean = () => false
	) {
		this._durableThoughtIdentities = new DurableThoughtIdentityIndex(
			normalizeDurableHistoryRetention(durableHistorySize)
		);
		this._persistBranches = persistBranches;
		this._retrySchedule = retrySchedule;
		this._withholds = withholds;
	}

	/**
	 * Makes the copy that {@link enqueueThought} and {@link enqueueBacktrack} would store, so that
	 * a caller can fail on it before it changes its own state. They store it without another copy.
	 */
	public prepareThought(thought: ThoughtData): ThoughtData {
		const prepared = freezeClone(thought);
		this._preparedThoughts.add(prepared);
		return prepared;
	}

	/** Lets the snapshots of a branch that `live` joined list its prepared copy instead of a new one. */
	public shareThoughtCopy(live: ThoughtData, prepared: ThoughtData): void {
		this._branchThoughts.share(live, prepared);
	}

	/** Must follow every change of a live thought in place; queued snapshots keep the older copy. */
	public forgetThoughtCopy(live: ThoughtData): void {
		this._branchThoughts.forget(live);
	}

	/**
	 * Accepts one thought as a distinct FIFO work item.
	 *
	 * @param sessionId - Session that owns the thought write.
	 * @param thought - Thought payload accepted by the coordinator.
	 * @returns The exact immutable work handle used for acknowledgement.
	 */
	public enqueueThought(sessionId: SessionId, thought: ThoughtData): WorkOf<'thought'> {
		const acceptance = this._accept();
		const work: WorkOf<'thought'> = Object.freeze({
			kind: 'thought',
			token: acceptance.token,
			sessionId,
			thought: this._preparedThoughts.has(thought) ? thought : freezeClone(thought),
		});
		this._insert(work, acceptance.sequence);
		if (thought.id !== undefined) this._addThoughtIdentity(sessionId, thought.id);
		return work;
	}

	public enqueueBacktrack(
		sessionId: SessionId,
		thought: ThoughtData,
		targetThoughtId: ThoughtId
	): WorkOf<'backtrack'> {
		const acceptance = this._accept();
		const work: WorkOf<'backtrack'> = Object.freeze({
			kind: 'backtrack',
			token: acceptance.token,
			sessionId,
			thought: this._preparedThoughts.has(thought) ? thought : freezeClone(thought),
			targetThoughtId,
		});
		this._insert(work, acceptance.sequence);
		if (thought.id !== undefined) this._addThoughtIdentity(sessionId, thought.id);
		return work;
	}

	public hasThoughtIdentity(sessionId: SessionId, thoughtId: ThoughtId): boolean {
		return (
			this._thoughtIdentities.get(sessionId)?.has(thoughtId) === true ||
			this._durableThoughtIdentities.has(sessionId, thoughtId)
		);
	}

	public replaceDurableThoughtIdentities(sessions: readonly DurableIdentitySession[]): void {
		this._durableThoughtIdentities.replaceAll(sessions);
	}

	/**
	 * Replaces the pending snapshot for one session-owned branch.
	 *
	 * @param sessionId - Session that owns the branch.
	 * @param branchId - Stable branch coordinate within the session.
	 * @param thoughts - Live branch. A thought without a shared copy is cloned, see
	 * {@link forgetThoughtCopy}.
	 * @returns The new immutable, versioned work handle.
	 */
	public replaceBranch(
		sessionId: SessionId,
		branchId: BranchId,
		thoughts: readonly ThoughtData[]
	): WorkOf<'branch'> {
		const versionMap = this._branchVersions.get(sessionId) ?? new Map<BranchId, number>();
		this._branchVersions.set(sessionId, versionMap);
		const version = (versionMap.get(branchId) ?? 0) + 1;
		versionMap.set(branchId, version);

		const acceptance = this._accept();
		const work: WorkOf<'branch'> = Object.freeze({
			kind: 'branch',
			operation: 'save',
			token: acceptance.token,
			sessionId,
			key: branchId,
			version,
			snapshot: this._branchThoughts.snapshot(thoughts),
		});
		this._insert(work, acceptance.sequence);
		return work;
	}

	/**
	 * @param sessionId - Session that owns the branch.
	 * @param branchId - Stable branch coordinate within the session.
	 * @returns The new immutable, versioned deletion work handle.
	 */
	public deleteBranch(sessionId: SessionId, branchId: BranchId): WorkOf<'branch'> {
		const versionMap = this._branchVersions.get(sessionId) ?? new Map<BranchId, number>();
		this._branchVersions.set(sessionId, versionMap);
		const version = (versionMap.get(branchId) ?? 0) + 1;
		versionMap.set(branchId, version);

		const acceptance = this._accept();
		const work: WorkOf<'branch'> = Object.freeze({
			kind: 'branch',
			operation: 'delete',
			token: acceptance.token,
			sessionId,
			key: branchId,
			version,
		});
		this._insert(work, acceptance.sequence);
		return work;
	}

	/**
	 * Replaces the pending edge snapshot for a session.
	 *
	 * @param sessionId - Stable session coordinate for the edge set.
	 * @param edges - Live edges, which never change in place. Only the new ones are cloned.
	 * @returns The new immutable, versioned work handle.
	 */
	public replaceEdges(sessionId: SessionId, edges: readonly Edge[]): WorkOf<'edge'> {
		const version = (this._edgeVersions.get(sessionId) ?? 0) + 1;
		this._edgeVersions.set(sessionId, version);
		const acceptance = this._accept();
		const work: WorkOf<'edge'> = Object.freeze({
			kind: 'edge',
			token: acceptance.token,
			sessionId,
			key: sessionId,
			version,
			snapshot: this._edges.snapshot(edges),
		});
		this._insert(work, acceptance.sequence);
		return work;
	}

	/**
	 * Replaces the pending summary snapshot for a session.
	 *
	 * @param sessionId - Stable session coordinate for the summary set.
	 * @param summaries - Live summaries, which never change in place. Only the new ones are cloned.
	 * @returns The new immutable, versioned work handle.
	 */
	public replaceSummaries(sessionId: SessionId, summaries: readonly Summary[]): WorkOf<'summary'> {
		const version = (this._summaryVersions.get(sessionId) ?? 0) + 1;
		this._summaryVersions.set(sessionId, version);
		const acceptance = this._accept();
		const work: WorkOf<'summary'> = Object.freeze({
			kind: 'summary',
			token: acceptance.token,
			sessionId,
			key: sessionId,
			version,
			snapshot: this._summaries.snapshot(summaries),
		});
		this._insert(work, acceptance.sequence);
		return work;
	}

	/**
	 * Reports whether a generation can select current work.
	 *
	 * @param selectedTokens - Tokens already selected by the caller's generation.
	 * @param mode - Explicit generations re-arm failures at once; background generations retry
	 * them only once the retry schedule's backoff has elapsed.
	 * @param sessionId - Optional session projection.
	 * @returns `true` when at least one current entry is eligible.
	 */
	public hasEligibleWork(
		selectedTokens: ReadonlySet<PersistenceWorkToken>,
		mode: PersistenceSelectionMode,
		sessionId?: SessionId
	): boolean {
		return this._findEligible(selectedTokens, mode, sessionId) !== undefined;
	}

	/**
	 * Selects the oldest currently eligible work and records it in the generation set.
	 *
	 * @param selectedTokens - Mutable set owned by the caller's generation.
	 * @param mode - Explicit generations re-arm failures at once; background generations retry
	 * them only once the retry schedule's backoff has elapsed.
	 * @param sessionId - Optional session projection.
	 * @returns The selected work, or `undefined` when no current entry is eligible.
	 */
	public nextEligibleWork(
		selectedTokens: Set<PersistenceWorkToken>,
		mode: PersistenceSelectionMode,
		sessionId?: SessionId
	): PersistenceWork | undefined {
		const entry = this._findEligible(selectedTokens, mode, sessionId);
		if (entry === undefined) return undefined;
		selectedTokens.add(entry.work.token);
		entry.inFlight = true;
		entry.rearmed = false;
		if (sessionId === undefined) this._passOverReady();
		return entry.work;
	}

	/**
	 * Lists the thoughts that may be saved in one call with `work`: those its session accepted
	 * directly after it, at most {@link MAX_FOLLOWERS}. There are none unless `work` is a thought, or
	 * while the session holds a retained failure.
	 *
	 * This selects nothing. The followers stay queued as they are until one call saves them and each
	 * is acknowledged, so a call that fails leaves nothing to undo.
	 *
	 * @param work - Work that {@link nextEligibleWork} selected.
	 * @returns The followers in accepted order.
	 */
	public followersOf(work: PersistenceWork): readonly ThoughtWork[] {
		const followers: ThoughtWork[] = [];
		const session = this._sessions.get(work.sessionId);
		const entry = this._currentEntry(work);
		if (work.kind !== 'thought' || !session || !entry || session.failed.size > 0) return followers;
		for (const { work: next } of session.fresh.after(entry)) {
			if (next.kind !== 'thought' || followers.length === MAX_FOLLOWERS) break;
			followers.push(next);
		}
		return followers;
	}

	/**
	 * Lets a generation select once more every write that it selected and that has failed. The tokens
	 * stay in its set, so the failures still count as its own if the writes are not sent again. A write
	 * in flight has no result yet and is left alone, and so is one of a withheld session.
	 *
	 * @param selectedTokens - Tokens already selected by the caller's generation.
	 * @returns Whether there was such a write.
	 */
	public rearmFailures(selectedTokens: ReadonlySet<PersistenceWorkToken>): boolean {
		let found = false;
		for (const entry of this._retainedFailures.values()) {
			const { token, sessionId } = entry.work;
			if (entry.inFlight === true || !selectedTokens.has(token)) continue;
			if (this._withholds(sessionId)) continue;
			found = true;
			entry.rearmed = true;
			this._passedOver.delete(entry);
			this._unlist(entry);
			this._list(entry, 'ready');
		}
		return found;
	}

	/**
	 * Holds a whole session while one of its writes is between two attempts. The hold outlives the
	 * entry of a snapshot that is replaced meanwhile, so the replacement waits as well.
	 */
	public beginRetryWait(work: PersistenceWork): void {
		const retrying = this._retrying.get(work.sessionId);
		if (retrying !== undefined) retrying.waiting = true;
		else this._retrying.set(work.sessionId, { work, waiting: true, handsOver: false });
	}

	/** Ends the wait in the step that starts the next attempt; the session stays held. */
	public resumeRetry(sessionId: SessionId): void {
		const retrying = this._retrying.get(sessionId);
		if (retrying !== undefined) retrying.waiting = false;
	}

	/**
	 * Offers the session's entries again once that write is finished. Acknowledge its result first:
	 * afterwards a snapshot that replaced it no longer takes the result over.
	 */
	public endRetryWait(sessionId: SessionId): void {
		const session = this._sessions.get(sessionId);
		if (!this._retrying.delete(sessionId) || session === undefined) return;
		for (const entry of session.failed) this._list(entry, 'ready');
		this._listOldestFresh(session);
	}

	/**
	 * Acknowledges successful persistence using exact token/version CAS semantics. A snapshot that
	 * took over from `work` stays queued and drops the failure it carries.
	 *
	 * @param work - Previously selected work handle.
	 */
	public acknowledgeSuccess(work: PersistenceWork): void {
		const entry = this._currentEntry(work);
		if (entry === undefined) {
			this._forgetFailure(this._successorOf(work));
			return;
		}
		this._remove(entry);
		switch (work.kind) {
			case 'thought':
			case 'backtrack':
				if (work.thought.id !== undefined) {
					this._removeThoughtIdentity(work.sessionId, work.thought.id);
				}
				this._durableThoughtIdentities.appendThought(work.sessionId, work.thought);
				return;
			case 'branch':
				if (!this._persistBranches) return;
				if (work.operation === 'save') {
					this._durableThoughtIdentities.replaceBranch(work.sessionId, work.key, work.snapshot);
				} else {
					this._durableThoughtIdentities.deleteBranch(work.sessionId, work.key);
				}
				return;
			case 'edge':
			case 'summary':
				return;
			default:
				assertNever(work);
		}
	}

	/**
	 * Attaches a terminal failure only when both work and failure still match current work or a
	 * snapshot took over from it, and schedules the next background retry.
	 *
	 * @param work - Previously selected work handle.
	 * @param failure - Terminal backend failure attributed to that handle.
	 * @returns `true` when this failure is the first one retained since the last success; a failure
	 * that a replaced snapshot handed over counts as an earlier one.
	 */
	public acknowledgeFailure(work: PersistenceWork, failure: PersistenceWorkFailure): boolean {
		if (!this._matchesFailure(work, failure)) return false;
		const entry = this._currentEntry(work) ?? this._successorOf(work);
		const session = this._sessions.get(work.sessionId);
		if (entry === undefined || session === undefined) return false;
		const count = (entry.retained?.count ?? 0) + 1;
		const retryAfter = this._retrySchedule.now() + this._retrySchedule.backoffAfter(count);
		entry.inFlight = false;
		session.fresh.delete(entry);
		this._retain(entry, session, {
			failure: createWorkFailure(entry.work, failure.attempts, failure.cause),
			count,
			retryAfter,
			failedToken: work.token,
		});
		if (isThoughtWork(work) && !this._isHeld(entry, session)) session.hold = entry;
		this._passedOver.delete(entry);
		this._list(entry, this._selection.has(entry.work.token) ? 'backoff' : 'ready');
		this._listOldestFresh(session);
		return count === 1;
	}
	/**
	 * @param work - Previously selected work handle.
	 * @returns Whether a terminal failure is retained for `work`, by its own entry or, until
	 * {@link endRetryWait}, by the snapshot that takes over from it.
	 */
	public isRetainedFailure(work: PersistenceWork): boolean {
		return (this._currentEntry(work) ?? this._successorOf(work))?.retained !== undefined;
	}

	/**
	 * Replaces the cause of the failure already retained for `work` without counting another
	 * failed attempt, so its background retry state is unchanged.
	 *
	 * @param work - Previously selected work handle whose failure is retained.
	 * @param cause - Settled outcome of the same backend call.
	 */
	public replaceFailureCause(work: PersistenceWork, cause: unknown): void {
		const entry = this._currentEntry(work);
		if (entry?.retained === undefined) return;
		const failure = Object.freeze({ ...entry.retained.failure, cause });
		entry.retained = { ...entry.retained, failure };
	}

	/**
	 * Returns an immutable acceptance-ordered snapshot of current terminal failures.
	 *
	 * @param selectedTokens - Optional generation-token projection.
	 * @param sessionId - Optional session projection.
	 * @returns A fresh readonly failure array containing only failures on current entries.
	 */
	public currentFailures(
		selectedTokens?: ReadonlySet<PersistenceWorkToken>,
		sessionId?: SessionId
	): readonly PersistenceWorkFailure[] {
		const failures = this._failedEntries(selectedTokens, sessionId)
			.sort((left, right) => left.acceptedSequence - right.acceptedSequence)
			.flatMap(({ retained }) => (retained === undefined ? [] : [retained.failure]));
		return Object.freeze(failures);
	}
	/**
	 * Captures the current immutable result for a generation or session projection.
	 *
	 * @param selectedTokens - Optional generation-token projection.
	 * @param sessionId - Optional session projection.
	 * @returns A result containing a fresh readonly failure snapshot.
	 */
	public generationResult(
		selectedTokens?: ReadonlySet<PersistenceWorkToken>,
		sessionId?: SessionId
	): PersistenceGenerationResult {
		return Object.freeze({ failures: this.currentFailures(selectedTokens, sessionId) });
	}

	/** @returns Number of accepted thought writes not yet acknowledged successful. */
	public get pendingThoughtCount(): number {
		return this._pendingThoughts;
	}

	/**
	 * @param sessionId - Session whose unacknowledged writes are counted.
	 * @returns Unacknowledged thought and backtrack entries for the session, terminal failures
	 * included. Coalesced branch, edge and summary entries are not counted.
	 */
	public pendingThoughtCountForSession(sessionId: SessionId): number {
		return this._sessions.get(sessionId)?.pendingThoughts ?? 0;
	}

	/** @returns Number of all current thought and coalesced auxiliary entries. */
	public get pendingWorkCount(): number {
		return this._entries.size;
	}

	/** @returns Number of current entries of all kinds that hold a retained terminal failure. */
	public get retainedFailureCount(): number {
		return this._retainedFailures.size;
	}

	/** @returns Whether any accepted work remains for a session across all work kinds. */
	public hasSessionWork(sessionId: SessionId): boolean {
		return this._sessions.has(sessionId);
	}

	/** @returns Sessions that have work no selection offers, because it is withheld. */
	public withheldSessions(): readonly SessionId[] {
		return [...this._sessions.keys()].filter((sessionId) => this._withholds(sessionId));
	}

	/** @returns Whether current retained work for a session owns a terminal failure. */
	public hasSessionTerminalFailure(sessionId: SessionId): boolean {
		return (this._sessions.get(sessionId)?.failed.size ?? 0) > 0;
	}

	/** @returns Number of sessions whose later writes are held behind a retained failure. */
	public get blockedSessionCount(): number {
		let blocked = 0;
		for (const session of this._sessions.values()) if (session.hold !== undefined) blocked += 1;
		return blocked;
	}

	/**
	 * @param sessionId - Session whose oldest retained thought or backtrack failure is read.
	 * @returns The failure that holds the session's later writes, or `undefined`.
	 */
	public blockingFailure(sessionId: SessionId): PersistenceWorkFailure | undefined {
		return this._sessions.get(sessionId)?.hold?.retained?.failure;
	}

	/**
	 * @param failure - Failure of a current entry.
	 * @returns Accepted writes of every kind that wait until the failed write succeeds; 0 for a
	 * snapshot, which holds nothing.
	 */
	public heldWriteCount(failure: PersistenceWorkFailure): number {
		const session = this._sessions.get(failure.sessionId);
		if (session?.hold === undefined || session.hold.work.token !== failure.token) return 0;
		let held = session.fresh.size;
		for (const entry of session.fresh) {
			if (this._isHeld(entry, session)) break;
			held -= 1;
		}
		for (const entry of session.failed) if (this._isHeld(entry, session)) held += 1;
		return held;
	}

	/**
	 * Forgets version coordinates only after all accepted work for a session is gone.
	 *
	 * @returns `false` without mutation while any accepted work remains.
	 */
	public forgetQuiescentSession(sessionId: SessionId): boolean {
		if (this.hasSessionWork(sessionId)) return false;
		this._forgetVersions(sessionId);
		return true;
	}

	/** Discards every retained work item and version coordinate for one deleted session. */
	public discardSession(sessionId: SessionId): void {
		const session = this._sessions.get(sessionId);
		if (session !== undefined) {
			for (const entry of [...session.fresh, ...session.failed]) this._detach(entry, session);
			this._sessions.delete(sessionId);
		}
		this._thoughtIdentities.delete(sessionId);
		this._durableThoughtIdentities.clearSession(sessionId);
		this._forgetVersions(sessionId);
	}

	/** Discards all retained work after a successful durable global reset. */
	public discardAll(): void {
		this._entries.clear();
		this._sessions.clear();
		this._ready.clear();
		this._backoff.clear();
		this._passedOver.clear();
		this._pendingThoughts = 0;
		this._retainedFailures.clear();
		this._thoughtIdentities.clear();
		this._durableThoughtIdentities.clearAll();
		this._branchVersions.clear();
		this._edgeVersions.clear();
		this._summaryVersions.clear();
	}

	private _forgetVersions(sessionId: SessionId): void {
		this._branchVersions.delete(sessionId);
		this._edgeVersions.delete(sessionId);
		this._summaryVersions.delete(sessionId);
	}

	private _accept(): Acceptance {
		const sequence = this._nextSequence;
		this._nextSequence += 1;
		return { token: `persistence-work-${sequence}`, sequence };
	}

	/**
	 * Queues accepted work behind everything else, in place of an older snapshot it replaces. A
	 * failure retained for that snapshot moves to the new entry, unless its backend call is running.
	 */
	private _insert(work: PersistenceWork, acceptedSequence: number): void {
		const entry: QueueEntry = { acceptedSequence, work };
		const session = this._sessions.get(work.sessionId) ?? {
			fresh: new LinkedSet(),
			failed: new Set(),
			snapshots: new Map(),
			pendingThoughts: 0,
			hold: undefined,
		};
		this._sessions.set(work.sessionId, session);
		const coordinate = snapshotCoordinate(work);
		const replaced = coordinate === undefined ? undefined : session.snapshots.get(coordinate);
		const waits = replaced !== undefined && this._handOver(replaced.work);
		if (replaced !== undefined) this._detach(replaced, session);
		if (coordinate === undefined) {
			session.pendingThoughts += 1;
			this._pendingThoughts += 1;
		} else {
			session.snapshots.set(coordinate, entry);
		}
		this._entries.set(work.token, entry);
		if (replaced?.retained === undefined || (replaced.inFlight === true && !waits)) {
			session.fresh.add(entry);
		} else {
			const { attempts, cause } = replaced.retained.failure;
			const failure = createWorkFailure(work, attempts, cause);
			this._retain(entry, session, { ...replaced.retained, failure });
			this._list(entry, 'ready');
		}
		this._listOldestFresh(session);
	}

	/**
	 * Called for a snapshot that is being replaced. If it, or an older one at its coordinate, waits
	 * for its next attempt, the newest snapshot takes over what becomes of that write.
	 *
	 * @returns Whether such a write waits.
	 */
	private _handOver(replaced: PersistenceWork): boolean {
		const retrying = this._retrying.get(replaced.sessionId);
		if (
			retrying?.waiting !== true ||
			snapshotCoordinate(retrying.work) !== snapshotCoordinate(replaced)
		) {
			return false;
		}
		retrying.handsOver = true;
		return true;
	}

	/** @returns The newest snapshot, if it takes over what becomes of the unfinished `work`. */
	private _successorOf(work: PersistenceWork): QueueEntry | undefined {
		const retrying = this._retrying.get(work.sessionId);
		const coordinate = snapshotCoordinate(work);
		if (!retrying?.handsOver || retrying.work.token !== work.token || coordinate === undefined) {
			return undefined;
		}
		return this._sessions.get(work.sessionId)?.snapshots.get(coordinate);
	}

	/** Puts a failed entry back among those that never failed, at its place in the accepted order. */
	private _forgetFailure(entry: QueueEntry | undefined): void {
		const session = entry && this._sessions.get(entry.work.sessionId);
		if (entry?.retained === undefined || session === undefined) return;
		this._retainedFailures.delete(entry.retained.failedToken);
		entry.retained = undefined;
		session.failed.delete(entry);
		const later = [...session.fresh].filter(
			({ acceptedSequence }) => acceptedSequence > entry.acceptedSequence
		);
		for (const next of later) session.fresh.delete(next);
		for (const next of [entry, ...later]) session.fresh.add(next);
		this._listOldestFresh(session);
	}

	private _retain(entry: QueueEntry, session: SessionEntries, retained: RetainedFailure): void {
		if (entry.retained !== undefined) this._retainedFailures.delete(entry.retained.failedToken);
		entry.retained = { ...retained, failure: Object.freeze({ ...retained.failure }) };
		session.failed.add(entry);
		this._retainedFailures.set(retained.failedToken, entry);
	}

	/** Removes a written entry and lists what its session may send next. */
	private _remove(entry: QueueEntry): void {
		const { sessionId } = entry.work;
		const session = this._sessions.get(sessionId);
		if (session === undefined) return;
		this._detach(entry, session);
		if (session.fresh.size + session.failed.size === 0) {
			this._sessions.delete(sessionId);
			return;
		}
		if (session.hold === entry) this._releaseHold(session);
		this._listOldestFresh(session);
	}

	/** Takes an entry out of the indexes. A heap drops the slot it leaves behind when it comes up. */
	private _detach(entry: QueueEntry, session: SessionEntries): void {
		this._entries.delete(entry.work.token);
		this._passedOver.delete(entry);
		this._unlist(entry);
		session.fresh.delete(entry);
		session.failed.delete(entry);
		if (entry.retained !== undefined) this._retainedFailures.delete(entry.retained.failedToken);
		const coordinate = snapshotCoordinate(entry.work);
		if (coordinate !== undefined) {
			session.snapshots.delete(coordinate);
			return;
		}
		session.pendingThoughts -= 1;
		this._pendingThoughts -= 1;
	}

	/** Moves the hold to the session's next retained thought failure, if it has one. */
	private _releaseHold(session: SessionEntries): void {
		session.hold = undefined;
		for (const entry of session.failed) {
			this._list(entry, 'ready');
			if (isThoughtWork(entry.work) && !this._isHeld(entry, session)) session.hold = entry;
		}
	}

	private _list(entry: QueueEntry, listing: Listing): void {
		if (entry.slot !== undefined) return;
		entry.slot = { entry };
		if (listing === 'ready') this._ready.push(entry.acceptedSequence, entry.slot);
		else this._backoff.push(entry.retained?.retryAfter ?? 0, entry.slot);
	}

	/** Leaves an empty slot in the heap that lists the entry, if one does. */
	private _unlist(entry: QueueEntry): void {
		if (entry.slot !== undefined) entry.slot.entry = undefined;
		entry.slot = undefined;
	}

	/** Takes the front slot off a heap. @returns Its entry, or `undefined` when it was empty. */
	private _unlistFront(heap: MinHeap<HeapSlot>): QueueEntry | undefined {
		const entry = heap.pop()?.entry;
		if (entry !== undefined) entry.slot = undefined;
		return entry;
	}

	/** Later fresh entries follow one by one, so a long queue lists one entry per session. */
	private _listOldestFresh(session: SessionEntries): void {
		for (const entry of session.fresh) {
			if (!this._selection.has(entry.work.token)) return this._list(entry, 'ready');
			this._passedOver.add(entry);
		}
	}

	private _addThoughtIdentity(sessionId: SessionId, thoughtId: ThoughtId): void {
		const identities = this._thoughtIdentities.get(sessionId) ?? new Map<ThoughtId, number>();
		identities.set(thoughtId, (identities.get(thoughtId) ?? 0) + 1);
		this._thoughtIdentities.set(sessionId, identities);
	}

	private _removeThoughtIdentity(sessionId: SessionId, thoughtId: ThoughtId): void {
		const identities = this._thoughtIdentities.get(sessionId);
		const count = identities?.get(thoughtId);
		if (identities === undefined || count === undefined) return;
		if (count > 1) identities.set(thoughtId, count - 1);
		else identities.delete(thoughtId);
		if (identities.size === 0) this._thoughtIdentities.delete(sessionId);
	}

	/** A failure belongs to the generation that attempted it, also after its snapshot is replaced. */
	private _failedEntries(
		selectedTokens: ReadonlySet<PersistenceWorkToken> | undefined,
		sessionId: SessionId | undefined
	): QueueEntry[] {
		if (sessionId !== undefined) {
			return [...(this._sessions.get(sessionId)?.failed ?? [])].filter(
				({ retained }) => !retained || selectedTokens?.has(retained.failedToken) !== false
			);
		}
		return Array.from(selectedTokens ?? this._retainedFailures.keys(), (token) =>
			this._retainedFailures.get(token)
		).filter((entry) => entry !== undefined);
	}

	private _findEligible(
		selectedTokens: ReadonlySet<PersistenceWorkToken>,
		mode: PersistenceSelectionMode,
		sessionId?: SessionId
	): QueueEntry | undefined {
		const now = this._retrySchedule.now();
		if (sessionId !== undefined) {
			return this._oldestEligibleOf(sessionId, selectedTokens, mode, now);
		}
		if (selectedTokens !== this._selection) this._beginSelection(selectedTokens);
		this._listDueRetries(mode, now);
		return this._oldestReady(mode, now);
	}

	/** Reads one session's entries only; leaves the heaps as they are. */
	private _oldestEligibleOf(
		sessionId: SessionId,
		selectedTokens: ReadonlySet<PersistenceWorkToken>,
		mode: PersistenceSelectionMode,
		now: number
	): QueueEntry | undefined {
		const session = this._sessions.get(sessionId);
		if (session === undefined || this._retrying.has(sessionId)) return undefined;
		if (this._withholds(sessionId)) return undefined;
		let oldest: QueueEntry | undefined;
		for (const entry of session.fresh) {
			if (this._isHeld(entry, session)) break;
			if (selectedTokens.has(entry.work.token)) continue;
			oldest = entry;
			break;
		}
		for (const entry of session.failed) {
			if (oldest !== undefined && oldest.acceptedSequence < entry.acceptedSequence) continue;
			if (this._isHeld(entry, session) || this._isSpent(entry, selectedTokens)) continue;
			if (this._modeAllows(mode, entry, now)) oldest = entry;
		}
		return oldest;
	}

	/** A new generation may select again what the previous one selected and left in the queue. */
	private _beginSelection(selectedTokens: ReadonlySet<PersistenceWorkToken>): void {
		const passedOver = [...this._passedOver];
		this._selection = selectedTokens;
		this._backoffWaived = false;
		this._passedOver.clear();
		for (const entry of passedOver) this._list(entry, 'ready');
	}

	/** Lists failures whose backoff has elapsed, or every one, once, for an explicit generation. */
	private _listDueRetries(mode: PersistenceSelectionMode, now: number): void {
		const waive = mode === 'explicit';
		if (waive && this._backoffWaived) return;
		this._backoffWaived = waive;
		while ((this._backoff.minKey ?? Number.NaN) <= (waive ? Number.POSITIVE_INFINITY : now)) {
			const entry = this._unlistFront(this._backoff);
			if (entry !== undefined) this._list(entry, 'ready');
		}
	}

	private _oldestReady(mode: PersistenceSelectionMode, now: number): QueueEntry | undefined {
		for (let slot = this._ready.peek(); slot !== undefined; slot = this._ready.peek()) {
			const { entry } = slot;
			const session = entry && this._sessions.get(entry.work.sessionId);
			// Withheld work leaves the queue only by a discard, so nothing has to list it again.
			if (!entry || !session || this._withholds(entry.work.sessionId)) {
				this._unlistFront(this._ready);
				continue;
			}
			if (this._isSpent(entry, this._selection)) {
				this._passOverReady();
				continue;
			}
			const held = this._retrying.has(entry.work.sessionId) || this._isHeld(entry, session);
			if (!held && this._modeAllows(mode, entry, now)) return entry;
			this._unlistFront(this._ready);
			if (!held) this._list(entry, 'backoff');
		}
		return undefined;
	}

	/** Leaves the front entry, which `_selection` contains, for the next generation. */
	private _passOverReady(): void {
		const entry = this._unlistFront(this._ready);
		if (entry === undefined) return;
		this._passedOver.add(entry);
		const session = this._sessions.get(entry.work.sessionId);
		if (session !== undefined) this._listOldestFresh(session);
	}

	/** Whether a generation selected the entry and may not select it again. */
	private _isSpent(entry: QueueEntry, selectedTokens: ReadonlySet<PersistenceWorkToken>): boolean {
		return selectedTokens.has(entry.work.token) && entry.rearmed !== true;
	}

	private _isHeld(entry: QueueEntry, session: SessionEntries): boolean {
		return session.hold !== undefined && entry.acceptedSequence > session.hold.acceptedSequence;
	}

	private _modeAllows(mode: PersistenceSelectionMode, entry: QueueEntry, now: number): boolean {
		switch (mode) {
			case 'explicit':
				return true;
			case 'background':
				return entry.retained === undefined || entry.retained.retryAfter <= now;
			default:
				return assertNever(mode);
		}
	}

	private _currentEntry(work: PersistenceWork): QueueEntry | undefined {
		const entry = this._entries.get(work.token);
		return entry !== undefined && this._matchesWork(entry.work, work) ? entry : undefined;
	}
	private _matchesWork(current: PersistenceWork, selected: PersistenceWork): boolean {
		if (
			current.kind !== selected.kind ||
			current.token !== selected.token ||
			current.sessionId !== selected.sessionId
		) {
			return false;
		}
		switch (selected.kind) {
			case 'thought':
				return current.kind === 'thought';
			case 'backtrack':
				return current.kind === 'backtrack' && current.targetThoughtId === selected.targetThoughtId;
			case 'branch':
				return (
					current.kind === 'branch' &&
					current.operation === selected.operation &&
					current.key === selected.key &&
					current.version === selected.version
				);
			case 'edge':
				return (
					current.kind === 'edge' &&
					current.key === selected.key &&
					current.version === selected.version
				);
			case 'summary':
				return (
					current.kind === 'summary' &&
					current.key === selected.key &&
					current.version === selected.version
				);
			default:
				return assertNever(selected);
		}
	}

	private _matchesFailure(work: PersistenceWork, failure: PersistenceWorkFailure): boolean {
		if (
			work.kind !== failure.kind ||
			work.token !== failure.token ||
			work.sessionId !== failure.sessionId
		) {
			return false;
		}
		switch (work.kind) {
			case 'thought':
			case 'backtrack':
				return true;
			case 'branch':
				return (
					failure.kind === 'branch' &&
					work.operation === failure.operation &&
					work.key === failure.key &&
					work.version === failure.version
				);
			case 'edge':
			case 'summary':
				return 'key' in failure && work.key === failure.key && work.version === failure.version;
			default:
				return assertNever(work);
		}
	}
}
