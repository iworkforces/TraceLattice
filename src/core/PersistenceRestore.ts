import type {
	PersistedBranchRecord,
	PersistedSessionRecord,
	PersistenceBackend,
} from '../contracts/PersistenceBackend.js';
import { asSessionId, type BranchId, type SessionId, type ThoughtId } from '../contracts/ids.js';
import type { Summary } from './compression/Summary.js';
import { PersistenceCompatibilityError, PersistenceUnavailableError } from '../errors.js';
import {
	assertBranchScope,
	assertEdgeScopes,
	assertPersistableThoughtCollections,
	assertSummaryScopes,
	assertThoughtScope,
	assertUniqueRecordIds,
	compareCodePoint,
	parsePersistenceBranchId,
	type PersistedThoughtCollection,
} from '../persistence/PersistenceScope.js';
import type { Edge } from './graph/Edge.js';
import { EdgeStore } from './graph/EdgeStore.js';
import type { ThoughtData } from './thought.js';
import {
	repairRetainedBacktracks,
	type StagedThoughtState,
} from '../persistence/BacktrackPersistence.js';

export type RestoredBranch = {
	readonly branchId: BranchId;
	readonly thoughts: readonly ThoughtData[];
};

/** Where storage holds a thought without the retraction the restore reapplied; `null`: history. */
type UnmarkedCopies = ReadonlyMap<ThoughtId, readonly (BranchId | null)[]>;

export type RestoredSession = {
	readonly sessionId: SessionId;
	readonly history: readonly ThoughtData[];
	readonly branches: readonly RestoredBranch[];
	readonly edges: readonly Edge[];
	readonly summaries: readonly Summary[];
	/** Branches whose restored copies differ from storage, because a retraction was reapplied. */
	readonly repairedBranchIds: readonly BranchId[];
	readonly unmarkedCopies: UnmarkedCopies;
};

export type PersistenceRestoreSnapshot = {
	readonly sessions: readonly RestoredSession[];
};

function validateThoughts(
	sessionId: SessionId,
	history: readonly ThoughtData[],
	branches: readonly RestoredBranch[]
): void {
	for (const thought of history) assertThoughtScope('saveThoughtForSession', sessionId, thought);
	for (const branch of branches) {
		assertBranchScope('saveBranchForSession', sessionId, branch.branchId, branch.thoughts);
	}
	const collections: PersistedThoughtCollection[] = [
		{ sessionId, thoughts: history },
		...branches.map((branch) => ({ sessionId, thoughts: branch.thoughts })),
	];
	assertPersistableThoughtCollections(collections, `restore:${sessionId}`);
}

function stageBranches(
	sessionId: SessionId,
	records: readonly PersistedBranchRecord[]
): RestoredBranch[] {
	const branches: RestoredBranch[] = [];
	const seenBranches = new Set<BranchId>();
	for (const record of records) {
		const branchId = parsePersistenceBranchId(record.branchId, `restore:${sessionId}:branches`);
		if (seenBranches.has(branchId)) {
			throw new PersistenceCompatibilityError(
				`restore:${sessionId}:branches`,
				`duplicate branch id '${branchId}'`
			);
		}
		seenBranches.add(branchId);
		branches.push(Object.freeze({ branchId, thoughts: Object.freeze([...record.thoughts]) }));
	}
	return branches.sort((left, right) => compareCodePoint(left.branchId, right.branchId));
}

function collectUnmarkedCopies(
	stored: StagedThoughtState,
	repaired: StagedThoughtState
): UnmarkedCopies {
	const copies = new Map<ThoughtId, (BranchId | null)[]>();
	const collect = (
		place: BranchId | null,
		storedThoughts: readonly ThoughtData[],
		repairedThoughts: readonly ThoughtData[] | undefined
	): void => {
		for (const [index, { id, retracted }] of storedThoughts.entries()) {
			if (id === undefined || retracted === true) continue;
			if (repairedThoughts?.[index]?.retracted !== true) continue;
			copies.set(id, [...(copies.get(id) ?? []), place]);
		}
	};
	collect(null, stored.history, repaired.history);
	for (const [index, branch] of stored.branches.entries()) {
		collect(branch.branchId, branch.thoughts, repaired.branches[index]?.thoughts);
	}
	return copies;
}

/**
 * Whether a backend takes the restored content of a branch. It refuses a branch whose copy of a
 * thought differs from another stored copy, and it has no operation that marks an older row. The
 * branch then stays as stored, and the next restore repairs it in memory again.
 *
 * @param thoughts - The content to save, after trimming.
 * @param deletedBranchIds - Branches that are deleted before this one is saved.
 */
export function isRestoredBranchStorable(
	{ unmarkedCopies }: RestoredSession,
	{ branchId, thoughts }: RestoredBranch,
	deletedBranchIds: ReadonlySet<BranchId>
): boolean {
	return !thoughts.some(({ id }) => {
		const places = id === undefined ? undefined : unmarkedCopies.get(id);
		return places?.some(
			(place) => place !== branchId && (place === null || !deletedBranchIds.has(place))
		);
	});
}

function stageSession(sessionId: SessionId, record: PersistedSessionRecord): RestoredSession {
	const branches = stageBranches(sessionId, record.branches);
	const repaired = repairRetainedBacktracks(sessionId, record.history, branches);
	const repairedBranches = repaired.branches.map((branch) =>
		Object.freeze({ branchId: branch.branchId, thoughts: Object.freeze([...branch.thoughts]) })
	);
	validateThoughts(sessionId, repaired.history, repairedBranches);

	assertEdgeScopes(sessionId, record.edges);
	assertUniqueRecordIds(record.edges, `restore:${sessionId}:edges`, 'edge');
	const validationStore = new EdgeStore();
	for (const restoredEdge of record.edges) validationStore.addEdge(restoredEdge);

	assertSummaryScopes(sessionId, record.summaries);
	assertUniqueRecordIds(record.summaries, `restore:${sessionId}:summaries`, 'summary');

	return Object.freeze({
		sessionId,
		history: Object.freeze([...repaired.history]),
		branches: Object.freeze(repairedBranches),
		edges: Object.freeze([...record.edges]),
		summaries: Object.freeze([...record.summaries]),
		repairedBranchIds: Object.freeze([...repaired.repairedBranchIds]),
		unmarkedCopies: collectUnmarkedCopies({ history: record.history, branches }, repaired),
	});
}

export async function stagePersistenceRestore(
	backend: PersistenceBackend
): Promise<PersistenceRestoreSnapshot> {
	if (!(await backend.healthy())) throw new PersistenceUnavailableError();

	const read = await backend.loadAllSessionsForRestore();
	const sessions: RestoredSession[] = [];
	const seenSessions = new Set<SessionId>();
	for (const record of read.sessions) {
		const sessionId = asSessionId(record.sessionId);
		if (seenSessions.has(sessionId)) {
			throw new PersistenceCompatibilityError(
				'restore:sessions',
				`duplicate session id '${sessionId}'`
			);
		}
		seenSessions.add(sessionId);
		sessions.push(stageSession(sessionId, record));
	}
	return Object.freeze({ sessions: Object.freeze(sessions) });
}
