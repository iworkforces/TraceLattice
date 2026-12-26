import { existsSync } from 'node:fs';
import { readFile, readdir } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type {
	PersistenceConfig,
	PersistenceBackend,
	PersistenceRestoreRead,
} from '../contracts/PersistenceBackend.js';
import { asSessionId, type BranchId, type SessionId, type ThoughtId } from '../contracts/ids.js';
import type { Summary } from '../core/compression/Summary.js';
import type { Edge } from '../core/graph/Edge.js';
import type { ThoughtData } from '../core/thought.js';
import { PersistenceCompatibilityError } from '../errors.js';
import {
	EMPTY_FILE_SNAPSHOT_V2,
	parseFileSnapshotV2,
	reparseFileSnapshotV2,
	restoreRecordsInSnapshot,
	serializeFileSnapshotV2,
	sessionsInSnapshot,
} from './FileSnapshotV2.js';
import type { FileSnapshotV2 } from './FileSnapshotTypes.js';
import {
	stageBacktrackPersistence,
	stageBranchPersistence,
	type StagedThoughtState,
} from '../core/BacktrackPersistence.js';
import {
	FILE_WRITER_LOCK_NAME,
	FileWriter,
	isSameFileVersion,
	nodeFileWriterOperations,
	type FileIdentity,
	type FileWriterOperations,
} from './FileWriter.js';
import {
	PersistenceTimer,
	type PersistenceBackendServices,
	type PersistenceOperation,
} from './PersistenceTimer.js';
import {
	assertBranchScope,
	assertEdgeScopes,
	assertPersistableThoughtCollections,
	assertPersistableThoughts,
	assertSummaryScopes,
	assertThoughtScope,
	compareCodePoint,
	parsePersistenceBranchId,
} from '../core/PersistenceScope.js';

type FilePersistenceOptions = NonNullable<PersistenceConfig['options']> &
	PersistenceBackendServices & { readonly writerOperations?: FileWriterOperations };

const SNAPSHOT_NAME = 'snapshot.json';

function thoughtsOf(snapshot: FileSnapshotV2, sessionId: SessionId): StagedThoughtState {
	return {
		history: snapshot.thoughts.find((record) => record.sessionId === sessionId)?.thoughts ?? [],
		branches: snapshot.branches.filter((record) => record.sessionId === sessionId),
	};
}

function withThoughtsOf(
	snapshot: FileSnapshotV2,
	sessionId: SessionId,
	{ history, branches }: StagedThoughtState
): FileSnapshotV2 {
	return {
		...snapshot,
		thoughts: [
			...snapshot.thoughts.filter((record) => record.sessionId !== sessionId),
			...(history.length === 0 ? [] : [{ sessionId, thoughts: history }]),
		],
		branches: [
			...snapshot.branches.filter((record) => record.sessionId !== sessionId),
			...branches.map(({ branchId, thoughts }) => ({ sessionId, branchId, thoughts })),
		],
	};
}

export class FilePersistence implements PersistenceBackend {
	private readonly _dataDir: string;
	private readonly _maxHistorySize: number;
	private readonly _persistBranches: boolean;
	private readonly _timer: PersistenceTimer;
	private readonly _operations: FileWriterOperations;
	private readonly _writer: FileWriter;
	/** The last snapshot that was read or published, and the file it stands for. */
	private _kept: { readonly identity: FileIdentity; readonly snapshot: FileSnapshotV2 } | undefined;

	constructor(options?: FilePersistenceOptions) {
		const defaultDataDir = existsSync('.claude/data')
			? '.claude/data'
			: join(homedir(), '.claude/data');
		this._dataDir = options?.dataDir ?? defaultDataDir;
		this._maxHistorySize = options?.maxHistorySize ?? 10000;
		this._persistBranches = options?.persistBranches ?? true;
		this._timer = new PersistenceTimer(options);
		this._operations = options?.writerOperations ?? nodeFileWriterOperations;
		this._writer = new FileWriter(this._dataDir, this._operations, SNAPSHOT_NAME, options?.logger);
	}

	public static async create(options?: FilePersistenceOptions): Promise<FilePersistence> {
		const persistence = new FilePersistence(options);
		try {
			await persistence._writer.ready();
			await persistence._writer.run(async (dataDir) => await persistence._loadSnapshot(dataDir));
			return persistence;
		} catch (error) {
			await persistence.close();
			throw error;
		}
	}

	public async saveThoughtForSession(sessionId: SessionId, thought: ThoughtData): Promise<void> {
		const validatedSessionId = asSessionId(sessionId);
		assertThoughtScope('saveThoughtForSession', validatedSessionId, thought);
		await this._saveThoughts('save_thought', validatedSessionId, [thought]);
	}

	public async saveThoughtsForSession(
		sessionId: SessionId,
		thoughts: readonly ThoughtData[]
	): Promise<void> {
		const validatedSessionId = asSessionId(sessionId);
		for (const thought of thoughts) {
			assertThoughtScope('saveThoughtsForSession', validatedSessionId, thought);
		}
		if (thoughts.length === 0) return;
		await this._saveThoughts('save_thoughts', validatedSessionId, thoughts);
	}

	public async saveBacktrackForSession(
		sessionId: SessionId,
		thought: ThoughtData,
		targetThoughtId: ThoughtId
	): Promise<void> {
		const validatedSessionId = asSessionId(sessionId);
		await this._mutate('save_backtrack', (snapshot) => {
			const { history, branches } = thoughtsOf(snapshot, validatedSessionId);
			const staged = stageBacktrackPersistence(
				validatedSessionId,
				history,
				branches,
				thought,
				targetThoughtId,
				this._maxHistorySize
			);
			return withThoughtsOf(snapshot, validatedSessionId, staged);
		});
	}

	/** Checks all ids before retention, so several thoughts never pass where single saves fail. */
	private async _saveThoughts(
		operation: 'save_thought' | 'save_thoughts',
		sessionId: SessionId,
		thoughts: readonly ThoughtData[]
	): Promise<void> {
		assertPersistableThoughts(thoughts, `${sessionId}/thoughts`);
		await this._mutate(operation, (snapshot) => {
			const current =
				snapshot.thoughts.find((record) => record.sessionId === sessionId)?.thoughts ?? [];
			const prospective = [...current, ...thoughts];
			assertPersistableThoughtCollections(
				[
					{ sessionId, thoughts: prospective },
					...snapshot.branches
						.filter((record) => record.sessionId === sessionId)
						.map((record) => ({ sessionId, thoughts: record.thoughts })),
				],
				`${sessionId}/thoughts`
			);
			const retained =
				this._maxHistorySize > 0 ? prospective.slice(-this._maxHistorySize) : prospective;
			return {
				...snapshot,
				thoughts: [
					...snapshot.thoughts.filter((record) => record.sessionId !== sessionId),
					{ sessionId, thoughts: retained },
				],
			};
		});
	}

	public async loadHistoryForSession(sessionId: SessionId): Promise<ThoughtData[]> {
		const validatedSessionId = asSessionId(sessionId);
		return await this._read('load_history', (snapshot) => [
			...(snapshot.thoughts.find((record) => record.sessionId === validatedSessionId)?.thoughts ??
				[]),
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
		await this._saveBranch(validatedSessionId, validatedBranchId, thoughts);
	}

	private async _saveBranch(
		sessionId: SessionId,
		branchId: BranchId,
		thoughts: readonly ThoughtData[]
	): Promise<void> {
		assertPersistableThoughtCollections(
			[{ sessionId, thoughts }],
			`${sessionId}/branches/${branchId}`
		);
		const stage = (snapshot: FileSnapshotV2): StagedThoughtState => {
			const { history, branches } = thoughtsOf(snapshot, sessionId);
			return stageBranchPersistence(history, branches, { branchId, thoughts: [...thoughts] });
		};
		if (!this._persistBranches) {
			await this._read('save_branch', (snapshot) => {
				const { history, branches } = stage(snapshot);
				assertPersistableThoughtCollections(
					[history, ...branches.map((branch) => branch.thoughts)].map((stored) => ({
						sessionId,
						thoughts: stored,
					})),
					`${sessionId}/branches/${branchId}`
				);
			});
			return;
		}
		await this._mutate('save_branch', (snapshot) =>
			withThoughtsOf(snapshot, sessionId, stage(snapshot))
		);
	}

	public async deleteBranchForSession(sessionId: SessionId, branchId: BranchId): Promise<void> {
		if (!this._persistBranches) return;
		const validatedSessionId = asSessionId(sessionId);
		const validatedBranchId = parsePersistenceBranchId(branchId, `${validatedSessionId}/branches`);
		await this._mutate('delete_branch', (snapshot) => ({
			...snapshot,
			branches: snapshot.branches.filter(
				(record) => record.sessionId !== validatedSessionId || record.branchId !== validatedBranchId
			),
		}));
	}

	public async loadBranchForSession(
		sessionId: SessionId,
		branchId: BranchId
	): Promise<ThoughtData[] | undefined> {
		if (!this._persistBranches) return undefined;
		const validatedSessionId = asSessionId(sessionId);
		const validatedBranchId = parsePersistenceBranchId(branchId, `${validatedSessionId}/branches`);
		return await this._read('load_branch', (snapshot) => {
			const thoughts = snapshot.branches.find(
				(record) => record.sessionId === validatedSessionId && record.branchId === validatedBranchId
			)?.thoughts;
			return thoughts === undefined ? undefined : [...thoughts];
		});
	}

	public async listBranchesForSession(sessionId: SessionId): Promise<BranchId[]> {
		if (!this._persistBranches) return [];
		const validatedSessionId = asSessionId(sessionId);
		return await this._read('list_branches', (snapshot) =>
			snapshot.branches
				.filter((record) => record.sessionId === validatedSessionId)
				.map((record) => record.branchId)
				.sort(compareCodePoint)
		);
	}

	public async listSessions(): Promise<SessionId[]> {
		return await this._read('list_sessions', sessionsInSnapshot);
	}

	public async loadAllSessionsForRestore(): Promise<PersistenceRestoreRead> {
		return await this._read('load_restore', (snapshot) => ({
			sessions: restoreRecordsInSnapshot(snapshot, this._persistBranches),
		}));
	}

	public async clearAll(): Promise<void> {
		await this._mutate('clear_all', () => EMPTY_FILE_SNAPSHOT_V2);
	}

	public async clearSession(sessionId: SessionId): Promise<void> {
		const validatedSessionId = asSessionId(sessionId);
		await this._mutate('clear_session', (snapshot) => ({
			version: 2,
			thoughts: snapshot.thoughts.filter((record) => record.sessionId !== validatedSessionId),
			branches: snapshot.branches.filter((record) => record.sessionId !== validatedSessionId),
			edges: snapshot.edges.filter((record) => record.sessionId !== validatedSessionId),
			summaries: snapshot.summaries.filter((record) => record.sessionId !== validatedSessionId),
		}));
	}

	public async saveEdges(sessionId: SessionId, edges: readonly Edge[]): Promise<void> {
		const validatedSessionId = asSessionId(sessionId);
		assertEdgeScopes(validatedSessionId, edges);
		await this._mutate('save_edges', (snapshot) => ({
			...snapshot,
			edges: [
				...snapshot.edges.filter((record) => record.sessionId !== validatedSessionId),
				...(edges.length === 0 ? [] : [{ sessionId: validatedSessionId, edges: [...edges] }]),
			],
		}));
	}

	public async loadEdges(sessionId: SessionId): Promise<Edge[]> {
		const validatedSessionId = asSessionId(sessionId);
		return await this._read('load_edges', (snapshot) => [
			...(snapshot.edges.find((record) => record.sessionId === validatedSessionId)?.edges ?? []),
		]);
	}

	public async saveSummaries(sessionId: SessionId, summaries: readonly Summary[]): Promise<void> {
		const validatedSessionId = asSessionId(sessionId);
		assertSummaryScopes(validatedSessionId, summaries);
		await this._mutate('save_summaries', (snapshot) => ({
			...snapshot,
			summaries: [
				...snapshot.summaries.filter((record) => record.sessionId !== validatedSessionId),
				...(summaries.length === 0
					? []
					: [{ sessionId: validatedSessionId, summaries: [...summaries] }]),
			],
		}));
	}

	public async loadSummaries(sessionId: SessionId): Promise<Summary[]> {
		const validatedSessionId = asSessionId(sessionId);
		return await this._read('load_summaries', (snapshot) => [
			...(snapshot.summaries.find((record) => record.sessionId === validatedSessionId)?.summaries ??
				[]),
		]);
	}

	public async healthy(): Promise<boolean> {
		try {
			return await this._read('health_check', () => true);
		} catch (error) {
			if (error instanceof Error) return false;
			throw error;
		}
	}

	public getDataDir(): string {
		return this._dataDir;
	}

	public async close(): Promise<void> {
		await this._writer.close();
	}

	/** Resolves with a copy of what `select` picks, so callers cannot change the kept snapshot. */
	private async _read<T>(
		operation: PersistenceOperation,
		select: (snapshot: FileSnapshotV2) => T
	): Promise<T> {
		return await this._timer.time(
			operation,
			async () =>
				await this._writer.run(async (dataDir) => {
					const selected = select(await this._loadSnapshot(dataDir));
					// structuredClone would fail in Node on values nested as deep as a snapshot can hold.
					return selected === undefined ? selected : JSON.parse(JSON.stringify(selected));
				})
		);
	}

	private async _mutate(
		operation: PersistenceOperation,
		mutate: (snapshot: FileSnapshotV2) => FileSnapshotV2
	): Promise<void> {
		await this._timer.time(operation, async () => {
			await this._writer.run(async (dataDir) => {
				const snapshotPath = join(dataDir, SNAPSHOT_NAME);
				const previous = await this._loadSnapshot(dataDir);
				const updated = mutate(previous);
				const content = serializeFileSnapshotV2(updated, snapshotPath);
				// Before the publish, because the caller can change its thoughts once that waits.
				const snapshot = reparseFileSnapshotV2(updated, previous, snapshotPath);
				this._kept = undefined;
				const identity = await this._writer.publish(snapshotPath, content);
				if (identity !== undefined && snapshot !== undefined) this._kept = { identity, snapshot };
			});
		});
	}

	private async _loadSnapshot(dataDir: string): Promise<FileSnapshotV2> {
		const snapshotPath = join(dataDir, SNAPSHOT_NAME);
		const layoutEntries = (await readdir(dataDir)).filter(
			(entry) => entry !== FILE_WRITER_LOCK_NAME
		);
		if (layoutEntries.length === 0) return EMPTY_FILE_SNAPSHOT_V2;
		if (layoutEntries.length !== 1 || layoutEntries[0] !== SNAPSHOT_NAME) {
			throw new PersistenceCompatibilityError(dataDir, 'directory does not match File v2 layout');
		}
		// Read before the content: a change in between then shows as another version of the file.
		const identity = await this._operations.identify(snapshotPath);
		if (this._kept !== undefined && isSameFileVersion(this._kept.identity, identity)) {
			return this._kept.snapshot;
		}
		this._kept = undefined;
		const snapshot = parseFileSnapshotV2(await readFile(snapshotPath, 'utf-8'), snapshotPath);
		this._kept = { identity, snapshot };
		return snapshot;
	}
}
