import type { ThoughtData } from '../core/thought.js';
import type { Edge } from '../core/graph/Edge.js';
import type { Summary } from '../core/compression/Summary.js';
import type { BranchId, SessionId, ThoughtId } from './ids.js';

export interface PersistenceBackend {
	saveThoughtForSession(sessionId: SessionId, thought: ThoughtData): Promise<void>;
	/**
	 * Append several thoughts of one session, in the given order, as one all-or-none operation.
	 *
	 * Optional: the server calls it for queued ordinary thoughts of one session when it exists and
	 * saves them one at a time when it does not. Implement it when a save costs much more than the
	 * thoughts in it, like the File backend, which writes its whole file every time. The result must
	 * be what single saves in this order leave behind. The call may only reject when it stored none
	 * of the thoughts, because they are then sent again, the first one alone.
	 */
	saveThoughtsForSession?(sessionId: SessionId, thoughts: readonly ThoughtData[]): Promise<void>;
	/**
	 * Atomically persist a backtrack correction for one session.
	 *
	 * Implementations must retract every retained stable-ID copy of `targetThoughtId`, append
	 * `thought`, and apply retention as one all-or-none operation. This is a required contract,
	 * including for custom backends: callers do not probe for it or fall back to ordinary writes.
	 */
	saveBacktrackForSession(
		sessionId: SessionId,
		thought: ThoughtData,
		targetThoughtId: ThoughtId
	): Promise<void>;
	loadHistoryForSession(sessionId: SessionId): Promise<ThoughtData[]>;
	/**
	 * Replace one stored branch.
	 *
	 * A saved thought can be retracted while other stored copies of it are not marked yet, in data
	 * from before 2.2.0. An implementation that refuses copies that differ must mark those copies in
	 * the same write, otherwise every later save of such a branch fails.
	 */
	saveBranchForSession(
		sessionId: SessionId,
		branchId: BranchId,
		thoughts: readonly ThoughtData[]
	): Promise<void>;
	deleteBranchForSession(sessionId: SessionId, branchId: BranchId): Promise<void>;
	loadBranchForSession(
		sessionId: SessionId,
		branchId: BranchId
	): Promise<ThoughtData[] | undefined>;
	listBranchesForSession(sessionId: SessionId): Promise<BranchId[]>;
	listSessions(): Promise<SessionId[]>;
	/**
	 * Read every durable session for startup restore from one consistent view.
	 *
	 * The result contains each session once (ascending id), with its history, branches
	 * (ascending branch id), edges and summaries. Implementations must serve the whole call from a
	 * single snapshot of storage and must not omit sessions that `listSessions()` reports. This is a
	 * required contract, including for custom backends: restore does not probe for it or fall back
	 * to the per-item loads, which remain available to other callers.
	 */
	loadAllSessionsForRestore(): Promise<PersistenceRestoreRead>;
	healthy(): Promise<boolean>;
	clearSession(sessionId: SessionId): Promise<void>;
	clearAll(): Promise<void>;
	saveEdges(sessionId: SessionId, edges: readonly Edge[]): Promise<void>;
	loadEdges(sessionId: SessionId): Promise<Edge[]>;
	saveSummaries(sessionId: SessionId, summaries: readonly Summary[]): Promise<void>;
	loadSummaries(sessionId: SessionId): Promise<Summary[]>;
	close(): Promise<void>;
}

export interface PersistedBranchRecord {
	readonly branchId: BranchId;
	readonly thoughts: readonly ThoughtData[];
}

export interface PersistedSessionRecord {
	readonly sessionId: SessionId;
	readonly history: readonly ThoughtData[];
	/** Ascending by branch id (code-point order). Empty when branch persistence is disabled. */
	readonly branches: readonly PersistedBranchRecord[];
	readonly edges: readonly Edge[];
	readonly summaries: readonly Summary[];
}

export interface PersistenceRestoreRead {
	/** Unique sessions in ascending id order: the union of history, branch, edge and summary sessions. */
	readonly sessions: readonly PersistedSessionRecord[];
}

export interface PersistenceConfig {
	enabled?: boolean;
	backend?: 'file' | 'sqlite' | 'memory';
	options?: {
		dataDir?: string;
		dbPath?: string;
		enableWAL?: boolean;
		maxHistorySize?: number;
		persistBranches?: boolean;
	};
}
