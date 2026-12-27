import * as v from 'valibot';
import type {
	PersistedBranchRecord,
	PersistedSessionRecord,
} from '../contracts/PersistenceBackend.js';
import type { SessionId } from '../contracts/ids.js';
import { asSessionId } from '../contracts/ids.js';
import { SummarySchema } from '../core/compression/Summary.js';
import type { ThoughtData } from '../core/thought.js';
import { PersistenceCompatibilityError, PersistenceCorruptionError } from '../errors.js';
import { EdgeSchema, SequentialThinkingSchema } from '../schema.js';
import { parseEdge, parseSummary, parseThoughtData } from './PersistenceCodec.js';
import type { FileSnapshotV2 } from './FileSnapshotTypes.js';
import {
	compareCodePoint,
	compareCreatedThenId,
	parsePersistenceBranchId,
} from '../core/PersistenceScope.js';
import { validateFileSnapshotV2 } from './FileSnapshotValidation.js';

const SessionIdStringSchema = v.pipe(v.string(), v.regex(/^[A-Za-z0-9_-]{1,100}$/));
const BranchIdStringSchema = v.pipe(v.string(), v.regex(/^[A-Za-z0-9_-]{1,50}$/));
const PersistedThoughtV2Schema = v.object({
	...SequentialThinkingSchema.entries,
	retracted: v.optional(v.boolean()),
	backtrack_target_id: v.optional(v.pipe(v.string(), v.nonEmpty())),
});
const ThoughtSessionV2Schema = v.strictObject({
	sessionId: SessionIdStringSchema,
	thoughts: v.array(PersistedThoughtV2Schema),
});
const BranchRecordV2Schema = v.strictObject({
	sessionId: SessionIdStringSchema,
	branchId: BranchIdStringSchema,
	thoughts: v.array(PersistedThoughtV2Schema),
});
const EdgeSessionV2Schema = v.strictObject({
	sessionId: SessionIdStringSchema,
	edges: v.array(EdgeSchema),
});
const SummarySessionV2Schema = v.strictObject({
	sessionId: SessionIdStringSchema,
	summaries: v.array(SummarySchema),
});

export const FileSnapshotV2Schema = v.strictObject({
	version: v.literal(2),
	thoughts: v.array(ThoughtSessionV2Schema),
	branches: v.array(BranchRecordV2Schema),
	edges: v.array(EdgeSessionV2Schema),
	summaries: v.array(SummarySessionV2Schema),
});

export const EMPTY_FILE_SNAPSHOT_V2: FileSnapshotV2 = {
	version: 2,
	thoughts: [],
	branches: [],
	edges: [],
	summaries: [],
};

export function parseFileSnapshotV2(content: string, sourcePath: string): FileSnapshotV2 {
	let raw: unknown;
	try {
		raw = JSON.parse(content);
	} catch (error) {
		throw new PersistenceCorruptionError(sourcePath, error);
	}
	try {
		const parsed = v.parse(FileSnapshotV2Schema, raw);
		const snapshot: FileSnapshotV2 = {
			version: 2,
			thoughts: parsed.thoughts.map((record) => ({
				sessionId: asSessionId(record.sessionId),
				thoughts: record.thoughts.map((thought) => parseThoughtData(thought, sourcePath)),
			})),
			branches: parsed.branches.map((record) => ({
				sessionId: asSessionId(record.sessionId),
				branchId: parsePersistenceBranchId(record.branchId, sourcePath),
				thoughts: record.thoughts.map((thought) => parseThoughtData(thought, sourcePath)),
			})),
			edges: parsed.edges.map((record) => ({
				sessionId: asSessionId(record.sessionId),
				edges: record.edges.map(parseEdge),
			})),
			summaries: parsed.summaries.map((record) => ({
				sessionId: asSessionId(record.sessionId),
				summaries: record.summaries.map((summary) => parseSummary(summary, sourcePath)),
			})),
		};
		validateFileSnapshotV2(snapshot, sourcePath);
		return snapshot;
	} catch (error) {
		if (error instanceof PersistenceCompatibilityError) throw error;
		throw new PersistenceCompatibilityError(sourcePath, 'document does not match File v2', error);
	}
}

function canonicalize(snapshot: FileSnapshotV2): FileSnapshotV2 {
	return {
		version: 2,
		thoughts: [...snapshot.thoughts].sort((left, right) =>
			compareCodePoint(left.sessionId, right.sessionId)
		),
		branches: [...snapshot.branches].sort(
			(left, right) =>
				compareCodePoint(left.sessionId, right.sessionId) ||
				compareCodePoint(left.branchId, right.branchId)
		),
		edges: [...snapshot.edges]
			.sort((left, right) => compareCodePoint(left.sessionId, right.sessionId))
			.map((record) => ({ ...record, edges: [...record.edges].sort(compareCreatedThenId) })),
		summaries: [...snapshot.summaries]
			.sort((left, right) => compareCodePoint(left.sessionId, right.sessionId))
			.map((record) => ({
				...record,
				summaries: [...record.summaries].sort(compareCreatedThenId),
			})),
	};
}

export function serializeFileSnapshotV2(snapshot: FileSnapshotV2, sourcePath: string): string {
	const canonical = canonicalize(snapshot);
	validateFileSnapshotV2(canonical, sourcePath);
	return `${JSON.stringify(canonical, null, 2)}\n`;
}

/**
 * What {@link parseFileSnapshotV2} returns for the file that {@link serializeFileSnapshotV2} writes
 * for `snapshot`. Only values that are not in `previous`, which must come from a parse itself, go
 * through JSON and the parser. The others are shared with `previous`.
 *
 * @returns `undefined` when the file would not parse. Reading it then gives the error.
 */
export function reparseFileSnapshotV2(
	snapshot: FileSnapshotV2,
	previous: FileSnapshotV2,
	sourcePath: string
): FileSnapshotV2 | undefined {
	const parsed = new Set<object>([
		...previous.thoughts.flatMap((record) => record.thoughts),
		...previous.branches.flatMap((record) => record.thoughts),
		...previous.edges.flatMap((record) => record.edges),
		...previous.summaries.flatMap((record) => record.summaries),
	]);
	const reparse = <T extends object>(values: readonly T[], parse: (raw: unknown) => T): T[] =>
		values.map((value) => (parsed.has(value) ? value : parse(JSON.parse(JSON.stringify(value)))));
	const parseThought = (raw: unknown) => parseThoughtData(raw, sourcePath);
	const { thoughts, branches, edges, summaries } = canonicalize(snapshot);
	try {
		return {
			version: 2,
			thoughts: thoughts.map((record) => ({
				...record,
				thoughts: reparse(record.thoughts, parseThought),
			})),
			branches: branches.map((record) => ({
				...record,
				thoughts: reparse(record.thoughts, parseThought),
			})),
			edges: edges.map((record) => ({ ...record, edges: reparse(record.edges, parseEdge) })),
			summaries: summaries.map((record) => ({
				...record,
				summaries: reparse(record.summaries, (raw) => parseSummary(raw, sourcePath)),
			})),
		};
	} catch {
		return undefined;
	}
}

export function sessionsInSnapshot(snapshot: FileSnapshotV2): SessionId[] {
	const sessions = new Set<SessionId>();
	for (const records of [
		snapshot.thoughts,
		snapshot.branches,
		snapshot.edges,
		snapshot.summaries,
	]) {
		for (const record of records) sessions.add(record.sessionId);
	}
	return [...sessions].sort(compareCodePoint);
}

export function restoreRecordsInSnapshot(
	snapshot: FileSnapshotV2,
	includeBranches: boolean
): PersistedSessionRecord[] {
	const histories = new Map(
		snapshot.thoughts.map((record) => [record.sessionId, record.thoughts] as const)
	);
	const edges = new Map(snapshot.edges.map((record) => [record.sessionId, record.edges] as const));
	const summaries = new Map(
		snapshot.summaries.map((record) => [record.sessionId, record.summaries] as const)
	);
	const branches = new Map<SessionId, PersistedBranchRecord[]>();
	for (const record of includeBranches ? snapshot.branches : []) {
		const siblings = branches.get(record.sessionId) ?? [];
		siblings.push({ branchId: record.branchId, thoughts: [...record.thoughts] });
		branches.set(record.sessionId, siblings);
	}
	return sessionsInSnapshot(snapshot).map((sessionId) => ({
		sessionId,
		history: [...(histories.get(sessionId) ?? [])],
		branches: (branches.get(sessionId) ?? []).sort((left, right) =>
			compareCodePoint(left.branchId, right.branchId)
		),
		edges: [...(edges.get(sessionId) ?? [])],
		summaries: [...(summaries.get(sessionId) ?? [])],
	}));
}

export function sessionForThought(thought: ThoughtData): SessionId {
	return asSessionId(thought.session_id);
}
