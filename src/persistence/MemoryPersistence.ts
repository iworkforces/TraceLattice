import type { ThoughtData } from '../core/thought.js';
import type { Edge } from '../core/graph/Edge.js';
import type { Summary } from '../core/compression/Summary.js';
import type {
	PersistedBranchRecord,
	PersistenceBackend,
	PersistenceRestoreRead,
} from '../contracts/PersistenceBackend.js';
import { asSessionId, type BranchId, type SessionId, type ThoughtId } from '../contracts/ids.js';
import {
	stageBacktrackPersistence,
	stageBranchPersistence,
	type StagedThoughtState,
} from '../core/BacktrackPersistence.js';
import { PersistenceTimer, type PersistenceBackendServices } from './PersistenceTimer.js';
import {
	assertBranchScope,
	assertEdgeScopes,
	assertPersistableThoughtCollections,
	assertSummaryScopes,
	assertThoughtScope,
	assertUniqueRecordIds,
	compareCodePoint,
	compareCreatedThenId,
	parsePersistenceBranchId,
	type PersistedThoughtCollection,
} from '../core/PersistenceScope.js';

export interface MemoryPersistenceOptions extends PersistenceBackendServices {
	maxSize?: number;
	maxHistorySize?: number;
	persistBranches?: boolean;
}

export class MemoryPersistence implements PersistenceBackend {
	private readonly _histories = new Map<SessionId, ThoughtData[]>();
	private readonly _branches = new Map<SessionId, Map<BranchId, ThoughtData[]>>();
	private readonly _edges = new Map<SessionId, Edge[]>();
	private readonly _summaries = new Map<SessionId, Summary[]>();
	private readonly _maxSize: number | undefined;
	private readonly _persistBranches: boolean;
	private readonly _timer: PersistenceTimer;

	constructor(options: MemoryPersistenceOptions = {}) {
		const configuredSize = options.maxHistorySize ?? options.maxSize;
		this._maxSize =
			configuredSize === undefined ? 10_000 : configuredSize > 0 ? configuredSize : undefined;
		this._persistBranches = options.persistBranches ?? true;
		this._timer = new PersistenceTimer(options);
	}

	public async saveThoughtForSession(sessionId: SessionId, thought: ThoughtData): Promise<void> {
		const validatedSessionId = asSessionId(sessionId);
		assertThoughtScope('saveThoughtForSession', validatedSessionId, thought);
		await this._timer.time('save_thought', () => {
			const history = [...(this._histories.get(validatedSessionId) ?? []), thought];
			const collections: PersistedThoughtCollection[] = [
				{ sessionId: validatedSessionId, thoughts: history },
			];
			for (const branch of this._branches.get(validatedSessionId)?.values() ?? []) {
				collections.push({ sessionId: validatedSessionId, thoughts: branch });
			}
			assertPersistableThoughtCollections(collections, `${validatedSessionId}/thoughts`);
			this._histories.set(
				validatedSessionId,
				this._maxSize === undefined ? history : history.slice(-this._maxSize)
			);
		});
	}

	public async saveBacktrackForSession(
		sessionId: SessionId,
		thought: ThoughtData,
		targetThoughtId: ThoughtId
	): Promise<void> {
		const validatedSessionId = asSessionId(sessionId);
		await this._timer.time('save_backtrack', () => {
			const branches = this._branches.get(validatedSessionId) ?? new Map();
			const staged = stageBacktrackPersistence(
				validatedSessionId,
				this._histories.get(validatedSessionId) ?? [],
				[...branches].map(([branchId, thoughts]) => ({ branchId, thoughts })),
				thought,
				targetThoughtId,
				this._maxSize ?? 0
			);
			if (this._persistBranches) this._replaceThoughts(validatedSessionId, staged);
			else this._histories.set(validatedSessionId, [...staged.history]);
		});
	}

	public async loadHistoryForSession(sessionId: SessionId): Promise<ThoughtData[]> {
		const validatedSessionId = asSessionId(sessionId);
		return await this._timer.time('load_history', () => [
			...(this._histories.get(validatedSessionId) ?? []),
		]);
	}

	public async saveBranchForSession(
		sessionId: SessionId,
		branchId: BranchId,
		thoughts: readonly ThoughtData[]
	): Promise<void> {
		const validatedSessionId = asSessionId(sessionId);
		const validatedBranchId = parsePersistenceBranchId(branchId, `${validatedSessionId}/branches`);
		assertBranchScope('saveBranchForSession', validatedSessionId, validatedBranchId, thoughts);
		await this._timer.time('save_branch', () => {
			const staged = stageBranchPersistence(
				this._histories.get(validatedSessionId) ?? [],
				[...(this._branches.get(validatedSessionId) ?? [])].map(([id, stored]) => ({
					branchId: id,
					thoughts: stored,
				})),
				{ branchId: validatedBranchId, thoughts }
			);
			assertPersistableThoughtCollections(
				[staged.history, ...staged.branches.map((branch) => branch.thoughts)].map((stored) => ({
					sessionId: validatedSessionId,
					thoughts: stored,
				})),
				`${validatedSessionId}/branches/${validatedBranchId}`
			);
			if (!this._persistBranches) return;
			this._replaceThoughts(validatedSessionId, staged);
		});
	}

	public async deleteBranchForSession(sessionId: SessionId, branchId: BranchId): Promise<void> {
		if (!this._persistBranches) return;
		const validatedSessionId = asSessionId(sessionId);
		const validatedBranchId = parsePersistenceBranchId(branchId, `${validatedSessionId}/branches`);
		await this._timer.time('delete_branch', () => {
			const branches = this._branches.get(validatedSessionId);
			if (branches === undefined) return;
			branches.delete(validatedBranchId);
			if (branches.size === 0) this._branches.delete(validatedSessionId);
		});
	}

	public async loadBranchForSession(
		sessionId: SessionId,
		branchId: BranchId
	): Promise<ThoughtData[] | undefined> {
		if (!this._persistBranches) return undefined;
		const validatedSessionId = asSessionId(sessionId);
		const validatedBranchId = parsePersistenceBranchId(branchId, `${validatedSessionId}/branches`);
		return await this._timer.time('load_branch', () => {
			const branch = this._branches.get(validatedSessionId)?.get(validatedBranchId);
			return branch === undefined ? undefined : [...branch];
		});
	}

	public async listBranchesForSession(sessionId: SessionId): Promise<BranchId[]> {
		if (!this._persistBranches) return [];
		const validatedSessionId = asSessionId(sessionId);
		return await this._timer.time('list_branches', () =>
			[...(this._branches.get(validatedSessionId)?.keys() ?? [])].sort(compareCodePoint)
		);
	}

	public async listSessions(): Promise<SessionId[]> {
		return await this._timer.time('list_sessions', () => this._sessionIds());
	}

	public async loadAllSessionsForRestore(): Promise<PersistenceRestoreRead> {
		return await this._timer.time('load_restore', () => ({
			sessions: this._sessionIds().map((sessionId) => ({
				sessionId,
				history: [...(this._histories.get(sessionId) ?? [])],
				branches: this._persistBranches ? this._branchRecords(sessionId) : [],
				edges: [...(this._edges.get(sessionId) ?? [])].sort(compareCreatedThenId),
				summaries: [...(this._summaries.get(sessionId) ?? [])].sort(compareCreatedThenId),
			})),
		}));
	}

	private _replaceThoughts(sessionId: SessionId, { history, branches }: StagedThoughtState): void {
		if (history.length > 0) this._histories.set(sessionId, [...history]);
		this._branches.set(
			sessionId,
			new Map(branches.map(({ branchId, thoughts }) => [branchId, [...thoughts]]))
		);
	}

	private _sessionIds(): SessionId[] {
		const sessions = new Set<SessionId>();
		for (const namespace of [this._histories, this._branches, this._edges, this._summaries]) {
			for (const sessionId of namespace.keys()) sessions.add(sessionId);
		}
		return [...sessions].sort(compareCodePoint);
	}

	private _branchRecords(sessionId: SessionId): PersistedBranchRecord[] {
		return [...(this._branches.get(sessionId) ?? [])]
			.sort(([left], [right]) => compareCodePoint(left, right))
			.map(([branchId, thoughts]) => ({ branchId, thoughts: [...thoughts] }));
	}

	public async healthy(): Promise<boolean> {
		return await this._timer.time('health_check', () => true);
	}

	public async clearAll(): Promise<void> {
		await this._timer.time('clear_all', () => {
			this._histories.clear();
			this._branches.clear();
			this._edges.clear();
			this._summaries.clear();
		});
	}

	public async clearSession(sessionId: SessionId): Promise<void> {
		const validatedSessionId = asSessionId(sessionId);
		await this._timer.time('clear_session', () => {
			this._histories.delete(validatedSessionId);
			this._branches.delete(validatedSessionId);
			this._edges.delete(validatedSessionId);
			this._summaries.delete(validatedSessionId);
		});
	}

	public async close(): Promise<void> {}

	public async saveEdges(sessionId: SessionId, edges: readonly Edge[]): Promise<void> {
		const validatedSessionId = asSessionId(sessionId);
		assertEdgeScopes(validatedSessionId, edges);
		await this._timer.time('save_edges', () => {
			assertUniqueRecordIds(edges, `${validatedSessionId}/edges`, 'edge');
			if (edges.length === 0) this._edges.delete(validatedSessionId);
			else this._edges.set(validatedSessionId, [...edges].sort(compareCreatedThenId));
		});
	}

	public async loadEdges(sessionId: SessionId): Promise<Edge[]> {
		const validatedSessionId = asSessionId(sessionId);
		return await this._timer.time('load_edges', () =>
			[...(this._edges.get(validatedSessionId) ?? [])].sort(compareCreatedThenId)
		);
	}

	public async saveSummaries(sessionId: SessionId, summaries: readonly Summary[]): Promise<void> {
		const validatedSessionId = asSessionId(sessionId);
		assertSummaryScopes(validatedSessionId, summaries);
		await this._timer.time('save_summaries', () => {
			assertUniqueRecordIds(summaries, `${validatedSessionId}/summaries`, 'summary');
			if (summaries.length === 0) this._summaries.delete(validatedSessionId);
			else this._summaries.set(validatedSessionId, [...summaries].sort(compareCreatedThenId));
		});
	}

	public async loadSummaries(sessionId: SessionId): Promise<Summary[]> {
		const validatedSessionId = asSessionId(sessionId);
		return await this._timer.time('load_summaries', () =>
			[...(this._summaries.get(validatedSessionId) ?? [])].sort(compareCreatedThenId)
		);
	}
}
