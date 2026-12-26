import type { BranchId, SessionId, ThoughtId } from '../contracts/ids.js';
import type { ThoughtData } from '../core/thought.js';
import { PersistenceCompatibilityError } from '../errors.js';
import {
	assertBranchScope,
	assertPersistableThoughtCollections,
	assertThoughtScope,
	type PersistedThoughtCollection,
} from './PersistenceScope.js';

export type PersistedBranchSnapshot = {
	readonly branchId: BranchId;
	readonly thoughts: readonly ThoughtData[];
};

export type StagedThoughtState = {
	readonly history: readonly ThoughtData[];
	readonly branches: readonly PersistedBranchSnapshot[];
};

function cloneThoughts(thoughts: readonly ThoughtData[]): ThoughtData[] {
	return [...structuredClone(thoughts)];
}

function collections(
	sessionId: SessionId,
	history: readonly ThoughtData[],
	branches: readonly PersistedBranchSnapshot[]
): PersistedThoughtCollection[] {
	return [
		{ sessionId, thoughts: history },
		...branches.map((branch) => ({ sessionId, thoughts: branch.thoughts })),
	];
}

function retractCopies(
	thoughts: readonly ThoughtData[],
	targetThoughtId: ThoughtId
): ThoughtData[] {
	return thoughts.map((thought) =>
		thought.id === targetThoughtId ? { ...thought, retracted: true } : thought
	);
}

export function stageBacktrackPersistence(
	sessionId: SessionId,
	history: readonly ThoughtData[],
	branches: readonly PersistedBranchSnapshot[],
	thought: ThoughtData,
	targetThoughtId: ThoughtId,
	maxHistorySize: number
): StagedThoughtState {
	assertThoughtScope('saveBacktrackForSession', sessionId, thought);
	if (thought.thought_type !== 'backtrack') {
		throw new PersistenceCompatibilityError(
			`${sessionId}/thoughts`,
			'saveBacktrackForSession requires a backtrack thought'
		);
	}
	if (targetThoughtId.length === 0) {
		throw new PersistenceCompatibilityError(
			`${sessionId}/thoughts`,
			'backtrack target thought id must not be empty'
		);
	}

	const stagedHistory = cloneThoughts(history);
	const stagedBranches = branches.map((branch) => ({
		branchId: branch.branchId,
		thoughts: cloneThoughts(branch.thoughts),
	}));
	assertPersistableThoughtCollections(
		collections(sessionId, stagedHistory, stagedBranches),
		`${sessionId}/backtrack`
	);

	const correctedHistory = [
		...retractCopies(stagedHistory, targetThoughtId),
		structuredClone(thought),
	];
	const retainedHistory =
		maxHistorySize > 0 ? correctedHistory.slice(-maxHistorySize) : correctedHistory;
	const correctedBranches = stagedBranches.map((branch) => ({
		branchId: branch.branchId,
		thoughts: retractCopies(branch.thoughts, targetThoughtId),
	}));
	for (const branch of correctedBranches) {
		assertBranchScope('saveBranchForSession', sessionId, branch.branchId, branch.thoughts);
	}
	assertPersistableThoughtCollections(
		collections(sessionId, retainedHistory, correctedBranches),
		`${sessionId}/backtrack`
	);
	return { history: retainedHistory, branches: correctedBranches };
}

/** {@link repairRetainedBacktracks} output, with the branches whose copies it had to change. */
export type RepairedThoughtState = StagedThoughtState & {
	readonly repairedBranchIds: readonly BranchId[];
};

/** What resolving a backtrack needs to know of a retained thought. */
type ThoughtRow = {
	readonly id: ThoughtId;
	readonly number: number;
	/** Number of the thought a backtrack names. */
	readonly target: number | undefined;
};

function toRows(thoughts: readonly ThoughtData[]): ThoughtRow[] {
	return thoughts.flatMap((thought) => {
		const { id, thought_number: number, thought_type: type, backtrack_target: target } = thought;
		if (id === undefined) return [];
		return [{ id, number, target: type === 'backtrack' ? target : undefined }];
	});
}

/** Ids of the thoughts admitted before the current one, by thought number. */
class EarlierRows {
	private readonly _ids = new Map<number, Set<ThoughtId>>();

	add({ id, number }: ThoughtRow): void {
		const ids = this._ids.get(number);
		if (ids === undefined) this._ids.set(number, new Set([id]));
		else ids.add(id);
	}

	/** Ids a backtrack could name, without its own: two at most, which is already ambiguous. */
	candidatesFor(backtrack: ThoughtRow): readonly ThoughtId[] {
		const candidates: ThoughtId[] = [];
		for (const id of this._ids.get(backtrack.target ?? Number.NaN) ?? []) {
			if (id !== backtrack.id) candidates.push(id);
			if (candidates.length > 1) break;
		}
		return candidates;
	}
}

/**
 * Resolves the retained backtracks in one pass over admission order: branch-only rows first,
 * because retention dropped them from the front of the history, then the history itself.
 *
 * Storage keeps no order between rows that survive only in different branches, so such a backtrack
 * is resolved within its own branch. A target in another branch needs no repair: saving the
 * backtrack marked it in the same write. Any other row with its number there came later.
 */
function resolveRetractedTargets(
	sessionId: SessionId,
	history: readonly ThoughtData[],
	branches: readonly PersistedBranchSnapshot[]
): ReadonlySet<ThoughtId> {
	const targets = new Set<ThoughtId>();
	const admitInOrder = (rows: readonly ThoughtRow[], earlier: EarlierRows): void => {
		for (const row of rows) {
			const candidates = earlier.candidatesFor(row);
			if (candidates.length > 1) {
				throw new PersistenceCompatibilityError(
					`restore:${sessionId}`,
					`ambiguous retained backtrack target ${row.target}`
				);
			}
			for (const target of candidates) targets.add(target);
			earlier.add(row);
		}
	};

	const historyRows = toRows(history);
	const historyIds = new Set(historyRows.map(({ id }) => id));
	const beforeHistory = new EarlierRows();
	for (const { thoughts } of branches) {
		const branchOnly = toRows(thoughts).filter(({ id }) => !historyIds.has(id));
		admitInOrder(branchOnly, new EarlierRows());
		for (const row of branchOnly) beforeHistory.add(row);
	}
	admitInOrder(historyRows, beforeHistory);
	return targets;
}

/** Clones the rows and marks the unmarked copies of the targets. */
function cloneWithRetractions(
	thoughts: readonly ThoughtData[],
	targets: ReadonlySet<ThoughtId>
): { readonly thoughts: readonly ThoughtData[]; readonly changed: boolean } {
	const cloned = cloneThoughts(thoughts);
	let changed = false;
	for (const thought of cloned) {
		if (thought.retracted === true) continue;
		if (thought.id === undefined || !targets.has(thought.id)) continue;
		thought.retracted = true;
		changed = true;
	}
	return { thoughts: cloned, changed };
}

/**
 * Reapplies retained backtracks to restored copies in memory, resolving each target the way
 * admission did: only thoughts admitted before the backtrack are candidates.
 *
 * @throws {PersistenceCompatibilityError} If two earlier thoughts share the target number.
 */
export function repairRetainedBacktracks(
	sessionId: SessionId,
	history: readonly ThoughtData[],
	branches: readonly PersistedBranchSnapshot[]
): RepairedThoughtState {
	const targets = resolveRetractedTargets(sessionId, history, branches);
	const repairedBranchIds: BranchId[] = [];
	const repairedBranches = branches.map(({ branchId, thoughts }) => {
		const repaired = cloneWithRetractions(thoughts, targets);
		if (repaired.changed) repairedBranchIds.push(branchId);
		return { branchId, thoughts: repaired.thoughts };
	});
	return {
		history: cloneWithRetractions(history, targets).thoughts,
		branches: repairedBranches,
		repairedBranchIds,
	};
}
