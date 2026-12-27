import type { BranchId, SessionId, ThoughtId } from '../contracts/ids.js';
import type { ThoughtData } from './thought.js';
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

/** Marks the copies of `targets`. Returns the same array when none of them needs the mark. */
export function withRetractions(
	thoughts: readonly ThoughtData[],
	targets: ReadonlySet<ThoughtId>
): readonly ThoughtData[] {
	const lacksMark = ({ id, retracted }: ThoughtData): boolean =>
		retracted !== true && id !== undefined && targets.has(id);
	if (targets.size === 0 || !thoughts.some(lacksMark)) return thoughts;
	return thoughts.map((thought) =>
		lacksMark(thought) ? { ...thought, retracted: true } : thought
	);
}

export function retractedIds(thoughts: readonly ThoughtData[]): ReadonlySet<ThoughtId> {
	const retracted = new Set<ThoughtId>();
	for (const thought of thoughts) {
		if (thought.retracted === true && thought.id !== undefined) retracted.add(thought.id);
	}
	return retracted;
}

/**
 * The thoughts of a session after a branch save, which the caller still has to validate.
 *
 * Versions before 2.2.0 saved a backtrack without marking its target, and a restore repairs such
 * copies in memory only. A saved branch can therefore hold a thought as retracted whose other
 * stored copies lack the mark; they take it over, because all copies of a thought are equal.
 */
export function stageBranchPersistence(
	history: readonly ThoughtData[],
	branches: readonly PersistedBranchSnapshot[],
	saved: PersistedBranchSnapshot
): StagedThoughtState {
	const retracted = retractedIds(saved.thoughts);
	const otherBranches = branches.filter(({ branchId }) => branchId !== saved.branchId);
	return {
		history: withRetractions(history, retracted),
		branches: [
			...otherBranches.map(({ branchId, thoughts }) => ({
				branchId,
				thoughts: withRetractions(thoughts, retracted),
			})),
			saved,
		],
	};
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

	const target = new Set([targetThoughtId]);
	const correctedHistory = [...withRetractions(stagedHistory, target), structuredClone(thought)];
	const retainedHistory =
		maxHistorySize > 0 ? correctedHistory.slice(-maxHistorySize) : correctedHistory;
	const correctedBranches = stagedBranches.map((branch) => ({
		branchId: branch.branchId,
		thoughts: withRetractions(branch.thoughts, target),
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
	/** Id of that thought. Backtracks that were stored before 2.5.0 lack it. */
	readonly targetId: ThoughtId | undefined;
};

/** Target ids by backtrack. An older version can have dropped the id from some of the copies. */
function namedTargets(thoughts: readonly ThoughtData[]): ReadonlyMap<ThoughtId, ThoughtId> {
	const targets = new Map<ThoughtId, ThoughtId>();
	for (const { id, backtrack_target_id: targetId } of thoughts) {
		if (id !== undefined && targetId !== undefined) targets.set(id, targetId);
	}
	return targets;
}

function toRows(
	thoughts: readonly ThoughtData[],
	targetIds: ReadonlyMap<ThoughtId, ThoughtId>
): ThoughtRow[] {
	return thoughts.flatMap((thought) => {
		const { id, thought_number: number, thought_type: type, backtrack_target: target } = thought;
		if (id === undefined) return [];
		if (type !== 'backtrack') return [{ id, number, target: undefined, targetId: undefined }];
		return [{ id, number, target, targetId: targetIds.get(id) }];
	});
}

/** Thoughts with one number that were admitted before the current one. */
type Namesakes = { readonly ids: Set<ThoughtId>; hasMarked: boolean };

class EarlierRows {
	private readonly _byNumber = new Map<number, Namesakes>();

	constructor(private readonly _marked: ReadonlySet<ThoughtId>) {}

	add({ id, number }: ThoughtRow): void {
		const namesakes = this._byNumber.get(number) ?? { ids: new Set(), hasMarked: false };
		namesakes.ids.add(id);
		namesakes.hasMarked ||= this._marked.has(id);
		this._byNumber.set(number, namesakes);
	}

	/**
	 * The thought a backtrack retracts, or nothing if it is gone or its mark is already stored.
	 *
	 * Live state can have dropped a thought that storage still holds, so several thoughts can carry
	 * the number. The stored id tells them apart. It counts only for an earlier thought, because a
	 * client can use an id again once every stored copy of its first thought is gone.
	 *
	 * A backtrack without the id was saved together with the mark of its target, and a marked
	 * thought among them shows that. Without any mark the target cannot be told apart.
	 */
	targetOf(backtrack: ThoughtRow, sessionId: SessionId): ThoughtId | undefined {
		if (backtrack.target === undefined) return undefined;
		const namesakes = this._byNumber.get(backtrack.target);
		if (namesakes === undefined) return undefined;
		const { targetId } = backtrack;
		if (targetId !== undefined) return namesakes.ids.has(targetId) ? targetId : undefined;
		if (namesakes.hasMarked) return undefined;
		const [target, ...others] = namesakes.ids;
		if (others.length === 0) return target;
		throw new PersistenceCompatibilityError(
			`restore:${sessionId}`,
			`ambiguous retained backtrack target ${backtrack.target}`
		);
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
	const copies = [...history, ...branches.flatMap(({ thoughts }) => thoughts)];
	// A mark or a target id on one stored copy counts for all copies of that thought.
	const marked = retractedIds(copies);
	const targetIds = namedTargets(copies);
	const targets = new Set(marked);
	const admitInOrder = (rows: readonly ThoughtRow[], earlier: EarlierRows): void => {
		for (const row of rows) {
			const target = earlier.targetOf(row, sessionId);
			if (target !== undefined) targets.add(target);
			earlier.add(row);
		}
	};

	const historyRows = toRows(history, targetIds);
	const historyIds = new Set(historyRows.map(({ id }) => id));
	const beforeHistory = new EarlierRows(marked);
	for (const { thoughts } of branches) {
		const branchOnly = toRows(thoughts, targetIds).filter(({ id }) => !historyIds.has(id));
		admitInOrder(branchOnly, new EarlierRows(marked));
		for (const row of branchOnly) beforeHistory.add(row);
	}
	admitInOrder(historyRows, beforeHistory);
	return targets;
}

/**
 * Reapplies retained backtracks to restored copies in memory, resolving each target the way
 * admission did: only thoughts admitted before the backtrack are candidates.
 *
 * @throws {PersistenceCompatibilityError} If a backtrack was stored without the id of its target,
 *   two earlier thoughts share the target number and none of them is marked as retracted.
 */
export function repairRetainedBacktracks(
	sessionId: SessionId,
	history: readonly ThoughtData[],
	branches: readonly PersistedBranchSnapshot[]
): RepairedThoughtState {
	const targets = resolveRetractedTargets(sessionId, history, branches);
	const repairedBranchIds: BranchId[] = [];
	const repairedBranches = branches.map(({ branchId, thoughts }) => {
		const repaired = withRetractions(thoughts, targets);
		if (repaired !== thoughts) repairedBranchIds.push(branchId);
		return { branchId, thoughts: cloneThoughts(repaired) };
	});
	return {
		history: cloneThoughts(withRetractions(history, targets)),
		branches: repairedBranches,
		repairedBranchIds,
	};
}
