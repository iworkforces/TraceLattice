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

/** Ids of the retained thoughts that may have been admitted already, by thought number. */
type EarlierThoughts = Map<number, Set<ThoughtId>>;

function addEarlier(earlier: EarlierThoughts, thought: ThoughtData): void {
	if (thought.id === undefined) return;
	const ids = earlier.get(thought.thought_number);
	if (ids === undefined) earlier.set(thought.thought_number, new Set([thought.id]));
	else ids.add(thought.id);
}

/** The one earlier thought a backtrack names, `undefined` when none is retained. */
function resolveEarlierTarget(
	sessionId: SessionId,
	backtrack: ThoughtData,
	earlier: EarlierThoughts
): ThoughtId | undefined {
	if (backtrack.thought_type !== 'backtrack' || backtrack.backtrack_target === undefined) {
		return undefined;
	}
	const candidates = earlier.get(backtrack.backtrack_target);
	if (backtrack.id === undefined || candidates === undefined) return undefined;
	const candidateCount = candidates.size - (candidates.has(backtrack.id) ? 1 : 0);
	if (candidateCount > 1) {
		throw new PersistenceCompatibilityError(
			`restore:${sessionId}`,
			`ambiguous retained backtrack target ${backtrack.backtrack_target}`
		);
	}
	for (const candidate of candidates) if (candidate !== backtrack.id) return candidate;
	return undefined;
}

/**
 * Resolves every retained backtrack in one pass over admission order: branch-only rows first,
 * because retention dropped them from the front of the history, then the history itself.
 */
function resolveRetractedTargets(
	sessionId: SessionId,
	history: readonly ThoughtData[],
	branches: readonly PersistedBranchSnapshot[]
): ReadonlySet<ThoughtId> {
	const targets = new Set<ThoughtId>();
	const earlier: EarlierThoughts = new Map();
	const admitInOrder = (thoughts: readonly ThoughtData[]): void => {
		for (const thought of thoughts) {
			const target = resolveEarlierTarget(sessionId, thought, earlier);
			if (target !== undefined) targets.add(target);
			addEarlier(earlier, thought);
		}
	};

	const historyIds = new Set(history.map((thought) => thought.id));
	const branchOnly = branches.map((branch) =>
		branch.thoughts.filter((thought) => !historyIds.has(thought.id))
	);
	// Storage keeps no order between branch-only rows of different branches, so a backtrack among
	// them sees all rows of the other branches and only the preceding rows of its own.
	for (const thoughts of branchOnly) for (const thought of thoughts) addEarlier(earlier, thought);
	for (const thoughts of branchOnly) {
		for (const { id, thought_number: thoughtNumber } of thoughts) {
			if (id !== undefined) earlier.get(thoughtNumber)?.delete(id);
		}
		admitInOrder(thoughts);
	}
	admitInOrder(history);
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
