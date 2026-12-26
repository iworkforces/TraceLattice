import { isDeepStrictEqual } from 'node:util';
import type { BranchId } from '../contracts/ids.js';
import type { ThoughtData } from '../core/thought.js';
import { PersistenceCorruptionError } from '../errors.js';
import { copyNamingTarget } from '../core/PersistenceScope.js';
import type { PersistedBranchSnapshot, StagedThoughtState } from '../core/BacktrackPersistence.js';
import { decodeThoughtRow } from './SqlitePayload.js';

type StoredThought = { thought: ThoughtData; collections: number };

/**
 * The validated thoughts of one session, in the form a read of its rows returns.
 *
 * `SqlitePersistence` keeps this between saves so that a save finds the thoughts that share an id
 * with its own by lookup instead of decoding every row. Ids are unique within the history and
 * within each branch, and copies of one id are equal, so one of them stands for all. A copy that
 * names the target of its backtrack stands for those that lack it. The methods that change the
 * state describe rows that are already committed.
 */
export class SqliteThoughtState {
	private readonly _history: ThoughtData[];
	private readonly _branches: Map<BranchId, readonly ThoughtData[]>;
	private readonly _historyIds: Set<ThoughtData['id']>;
	private readonly _stored = new Map<ThoughtData['id'], StoredThought>();

	constructor(history: ThoughtData[], branches: Map<BranchId, readonly ThoughtData[]>) {
		this._history = history;
		this._branches = branches;
		this._historyIds = new Set(history.map(({ id }) => id));
		for (const thoughts of [history, ...branches.values()]) this._add(thoughts);
	}

	public get history(): readonly ThoughtData[] {
		return this._history;
	}

	public get branchSnapshots(): PersistedBranchSnapshot[] {
		return [...this._branches].map(([branchId, thoughts]) => ({ branchId, thoughts }));
	}

	public get isEmpty(): boolean {
		return this._history.length === 0 && this._branches.size === 0;
	}

	/** The history thought with the id of `thought`, or nothing. */
	public historySharingId(thought: ThoughtData): ThoughtData[] {
		return this._historyIds.has(thought.id) ? this.sharingIds([thought]) : [];
	}

	/** Stored thoughts with the ids of `thoughts`, without those that only `replaced` holds. */
	public sharingIds(thoughts: readonly ThoughtData[], replaced?: BranchId): ThoughtData[] {
		const replacedThoughts = replaced === undefined ? undefined : this._branches.get(replaced);
		const replacedIds = new Set(replacedThoughts?.map(({ id }) => id));
		return thoughts.flatMap(({ id }) => {
			const stored = this._stored.get(id);
			const replacedCopies = replacedIds.has(id) ? 1 : 0;
			return stored !== undefined && stored.collections > replacedCopies ? [stored.thought] : [];
		});
	}

	/**
	 * Returns written thoughts in the form a later read gives them. Decodes only a thought that
	 * differs from the stored one with its id, and adds it to `decoded` for its other copies.
	 *
	 * Returns undefined when a thought does not read back. Its save still counts, and the next save
	 * has to read the row and fail on it.
	 */
	public readBack(
		thoughts: readonly ThoughtData[],
		decoded = new Map<ThoughtData['id'], ThoughtData>()
	): ThoughtData[] | undefined {
		try {
			return thoughts.map((thought) => {
				const known = decoded.get(thought.id) ?? this._stored.get(thought.id)?.thought;
				if (known !== undefined && isDeepStrictEqual(known, thought)) return known;
				const stored = decodeThoughtRow({ data: JSON.stringify(thought) }, 'written thought');
				decoded.set(thought.id, stored);
				return stored;
			});
		} catch (error) {
			if (error instanceof PersistenceCorruptionError) return undefined;
			throw error;
		}
	}

	/** The state after a save rewrote every row of the session. Undefined as in `readBack`. */
	public rewritten(written: StagedThoughtState): SqliteThoughtState | undefined {
		const decoded = new Map<ThoughtData['id'], ThoughtData>();
		const history = this.readBack(written.history, decoded);
		const branches = new Map<BranchId, ThoughtData[]>();
		for (const { branchId, thoughts } of written.branches) {
			const branch = this.readBack(thoughts, decoded);
			if (branch !== undefined) branches.set(branchId, branch);
		}
		const complete = branches.size === written.branches.length;
		return history !== undefined && complete
			? new SqliteThoughtState(history, branches)
			: undefined;
	}

	/** Adds saved thoughts to the history, from which retention removed the `dropped` oldest. */
	public appendHistory(thoughts: readonly ThoughtData[], dropped: number): this {
		this._history.push(...thoughts);
		for (const { id } of thoughts) this._historyIds.add(id);
		this._add(thoughts);
		const removed = this._history.splice(0, dropped);
		for (const { id } of removed) this._historyIds.delete(id);
		this._remove(removed);
		return this;
	}

	public replaceBranch(branchId: BranchId, thoughts: readonly ThoughtData[]): this {
		this.removeBranch(branchId);
		this._branches.set(branchId, thoughts);
		this._add(thoughts);
		return this;
	}

	public removeBranch(branchId: BranchId): this {
		this._remove(this._branches.get(branchId) ?? []);
		this._branches.delete(branchId);
		return this;
	}

	private _add(thoughts: readonly ThoughtData[]): void {
		for (const thought of thoughts) {
			const stored = this._stored.get(thought.id);
			if (stored === undefined) {
				this._stored.set(thought.id, { thought, collections: 1 });
			} else {
				stored.collections++;
				stored.thought = copyNamingTarget(stored.thought, thought);
			}
		}
	}

	private _remove(thoughts: readonly ThoughtData[]): void {
		for (const { id } of thoughts) {
			const stored = this._stored.get(id);
			if (stored === undefined) continue;
			stored.collections--;
			if (stored.collections === 0) this._stored.delete(id);
		}
	}
}
