import { mkdtemp, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { PersistenceBackend } from '../../contracts/PersistenceBackend.js';
import {
	asBranchId,
	asEdgeId,
	asSessionId,
	asSummaryId,
	asThoughtId,
	type SessionId,
} from '../../contracts/ids.js';
import type { Summary } from '../../core/compression/Summary.js';
import type { Edge } from '../../core/graph/Edge.js';
import type { ThoughtData } from '../../core/thought.js';
import { createPersistenceBackend } from '../../persistence/PersistenceFactory.js';
import type { SqliteDatabase, SqliteStatement } from '../../persistence/SqliteDriver.js';
import { numberField } from '../../persistence/SqlitePayload.js';
import { SqlitePersistence } from '../../persistence/SqlitePersistence.js';
import { createTestThought } from '../helpers/factories.js';
import {
	CONCURRENT_PROCESSES,
	CONCURRENT_TEST_TIMEOUT_MS,
	concurrentStarts,
	EVERY_START_SUCCEEDED,
	startTogether,
} from './SqliteProcessHarness.js';
import { EXPECTED_HISTORY_READS, reportHistoryReads } from './SqliteSaveScenario.js';
import { STARTUP_SCENARIOS } from './SqliteStartupScenarios.js';

type NamespaceState = {
	readonly history: ThoughtData;
	readonly branch: ThoughtData;
	readonly edge: Edge;
	readonly summary: Summary;
};

const sessionA = asSessionId('native-session-A');
const sessionB = asSessionId('native-session-B');
const branchId = asBranchId('native-branch');
let root: string;
let backend: PersistenceBackend | undefined;

async function openBackend(dbPath: string, maxHistorySize = 10000): Promise<PersistenceBackend> {
	const candidate = await createPersistenceBackend({
		enabled: true,
		backend: 'sqlite',
		options: { dbPath, maxHistorySize },
	});
	expect(candidate).not.toBeNull();
	if (candidate === null) throw new TypeError('enabled SQLite factory returned null');
	return candidate;
}

async function closeBackend(): Promise<void> {
	await backend?.close();
	backend = undefined;
}

const SESSION_LIST_PREFIX = 'SELECT session_id FROM thoughts UNION';

class ObservedDatabase implements SqliteDatabase {
	public readonly commands: string[] = [];
	private readonly _inner: SqliteDatabase;
	private readonly _afterAll: (sql: string) => void;

	constructor(inner: SqliteDatabase, afterAll: (sql: string) => void) {
		this._inner = inner;
		this._afterAll = afterAll;
	}

	public exec(sql: string): void {
		this.commands.push(sql);
		this._inner.exec(sql);
	}

	public prepare(sql: string): SqliteStatement {
		const statement = this._inner.prepare(sql);
		return {
			run: (...params) => statement.run(...params),
			get: (...params) => statement.get(...params),
			all: (...params) => {
				const rows = statement.all(...params);
				this._afterAll(sql);
				return rows;
			},
		};
	}

	public get inTransaction(): boolean {
		return this._inner.inTransaction;
	}

	public close(): void {
		this._inner.close();
	}

	public pragma(pragma: string): unknown {
		return this._inner.pragma(pragma);
	}
}

function namespaceState(prefix: string, sessionId: SessionId): NamespaceState {
	const history = createTestThought({
		id: `${prefix}-history`,
		session_id: sessionId,
		thought: `${prefix} history`,
		thought_number: 1,
		total_thoughts: 2,
	});
	const branch = createTestThought({
		id: `${prefix}-branch`,
		session_id: sessionId,
		branch_id: branchId,
		thought: `${prefix} branch`,
		thought_number: 2,
		total_thoughts: 2,
	});
	return {
		history,
		branch,
		edge: {
			id: asEdgeId(`${prefix}-edge`),
			from: asThoughtId(`${prefix}-history`),
			to: asThoughtId(`${prefix}-branch`),
			kind: 'branch',
			sessionId,
			createdAt: 10,
		},
		summary: {
			id: asSummaryId(`${prefix}-summary`),
			sessionId,
			branchId,
			rootThoughtId: asThoughtId(`${prefix}-history`),
			coveredIds: [asThoughtId(`${prefix}-history`)],
			coveredRange: [1, 1],
			topics: [prefix],
			aggregateConfidence: 0.75,
			createdAt: 20,
		},
	};
}

async function saveState(candidate: PersistenceBackend, state: NamespaceState): Promise<void> {
	await candidate.saveThoughtForSession(state.summary.sessionId, state.history);
	await candidate.saveBranchForSession(state.summary.sessionId, branchId, [state.branch]);
	await candidate.saveEdges(state.summary.sessionId, [state.edge]);
	await candidate.saveSummaries(state.summary.sessionId, [state.summary]);
}

async function loadState(candidate: PersistenceBackend, sessionId: SessionId) {
	return {
		history: await candidate.loadHistoryForSession(sessionId),
		branch: await candidate.loadBranchForSession(sessionId, branchId),
		branches: await candidate.listBranchesForSession(sessionId),
		edges: await candidate.loadEdges(sessionId),
		summaries: await candidate.loadSummaries(sessionId),
	};
}

describe('native SQLite conformance', () => {
	beforeEach(async () => {
		root = await mkdtemp(join(tmpdir(), 'tracelattice-native-sqlite-'));
	});

	afterEach(async () => {
		await closeBackend();
		await rm(root, { recursive: true, force: true });
	});

	it('opens, writes, loads, and closes a healthy real file database', async () => {
		const dbPath = join(root, 'history.db');
		const thought = createTestThought({ id: 'native-lifecycle', session_id: sessionA });
		backend = await openBackend(dbPath);

		expect(await backend.healthy()).toBe(true);
		await backend.saveThoughtForSession(sessionA, thought);
		expect(await backend.loadHistoryForSession(sessionA)).toEqual([thought]);
		await closeBackend();

		expect((await stat(dbPath)).isFile()).toBe(true);
	});

	it('restores independent session namespaces after close and reopen', async () => {
		const dbPath = join(root, 'history.db');
		const stateA = namespaceState('A', sessionA);
		const stateB = namespaceState('B', sessionB);
		backend = await openBackend(dbPath);
		await saveState(backend, stateA);
		await saveState(backend, stateB);

		await closeBackend();
		backend = await openBackend(dbPath);

		expect(await loadState(backend, sessionA)).toEqual({
			history: [stateA.history],
			branch: [stateA.branch],
			branches: [branchId],
			edges: [stateA.edge],
			summaries: [stateA.summary],
		});
		expect(await loadState(backend, sessionB)).toEqual({
			history: [stateB.history],
			branch: [stateB.branch],
			branches: [branchId],
			edges: [stateB.edge],
			summaries: [stateB.summary],
		});
	});

	it('preserves atomic target retraction in history and branch after close and reopen', async () => {
		const dbPath = join(root, 'history.db');
		const target = createTestThought({
			id: 'native-target',
			session_id: sessionA,
			branch_id: branchId,
			thought_number: 1,
		});
		const backtrack = createTestThought({
			id: 'native-backtrack',
			session_id: sessionA,
			thought_number: 2,
			thought_type: 'backtrack',
			backtrack_target: 1,
		});
		backend = await openBackend(dbPath);
		await backend.saveThoughtForSession(sessionA, target);
		await backend.saveBranchForSession(sessionA, branchId, [target]);

		await backend.saveBacktrackForSession(sessionA, backtrack, asThoughtId('native-target'));
		await closeBackend();
		backend = await openBackend(dbPath);

		expect(await backend.loadHistoryForSession(sessionA)).toEqual([
			{ ...target, retracted: true },
			backtrack,
		]);
		expect(await backend.loadBranchForSession(sessionA, branchId)).toEqual([
			{ ...target, retracted: true },
		]);
	});

	it('clears only one session namespace across close and reopen', async () => {
		const dbPath = join(root, 'history.db');
		backend = await openBackend(dbPath);
		await saveState(backend, namespaceState('A', sessionA));
		await saveState(backend, namespaceState('B', sessionB));
		const stateBBefore = await loadState(backend, sessionB);

		await backend.clearSession(sessionA);
		await closeBackend();
		backend = await openBackend(dbPath);

		expect(await loadState(backend, sessionA)).toEqual({
			history: [],
			branch: undefined,
			branches: [],
			edges: [],
			summaries: [],
		});
		expect(await loadState(backend, sessionB)).toEqual(stateBBefore);
	});

	it('retains positive history limits independently after reopen', async () => {
		const dbPath = join(root, 'history.db');
		backend = await openBackend(dbPath, 2);
		for (const number of [1, 2, 3]) {
			await backend.saveThoughtForSession(
				sessionA,
				createTestThought({ id: `A-${number}`, session_id: sessionA, thought_number: number })
			);
			await backend.saveThoughtForSession(
				sessionB,
				createTestThought({ id: `B-${number}`, session_id: sessionB, thought_number: number })
			);
		}

		await closeBackend();
		backend = await openBackend(dbPath, 2);

		expect((await backend.loadHistoryForSession(sessionA)).map(({ id }) => id)).toEqual([
			'A-2',
			'A-3',
		]);
		expect((await backend.loadHistoryForSession(sessionB)).map(({ id }) => id)).toEqual([
			'B-2',
			'B-3',
		]);
	});

	it('rejects conflicting stable identity without losing the admitted row after reopen', async () => {
		const dbPath = join(root, 'history.db');
		const admitted = createTestThought({
			id: 'stable-id',
			session_id: sessionA,
			thought_number: 1,
		});
		const conflict = createTestThought({
			id: 'stable-id',
			session_id: sessionA,
			thought_number: 2,
		});
		backend = await openBackend(dbPath, 1);
		await backend.saveThoughtForSession(sessionA, admitted);

		await expect(backend.saveThoughtForSession(sessionA, conflict)).rejects.toMatchObject({
			code: 'PERSISTENCE_COMPATIBILITY',
		});
		await closeBackend();
		backend = await openBackend(dbPath, 1);

		expect(await backend.loadHistoryForSession(sessionA)).toEqual([admitted]);
	});

	it('preserves integrity and file-backed WAL mode after public close', async () => {
		const dbPath = join(root, 'history.db');
		backend = await openBackend(dbPath);
		await saveState(backend, namespaceState('durable', sessionA));
		await closeBackend();

		const inspection = new Database(dbPath, { readonly: true, fileMustExist: true });
		try {
			expect(inspection.pragma('integrity_check')).toEqual([{ integrity_check: 'ok' }]);
			expect(inspection.pragma('journal_mode')).toEqual([{ journal_mode: 'wal' }]);
		} finally {
			inspection.close();
		}
	});

	it('reports the full disk itself after SQLite rolled the save back', async () => {
		// Given
		const dbPath = join(root, 'history.db');
		const database = new Database(dbPath);
		backend = SqlitePersistence.createWithDatabase(database, {}, dbPath);
		const thought = createTestThought({ id: 'after-full-disk', session_id: sessionA });
		const pages = numberField(database.prepare('PRAGMA page_count').get(), 'page_count', dbPath);
		database.pragma(`max_page_count = ${pages + 2}`);

		// When
		const save = backend.saveThoughtForSession(
			sessionA,
			createTestThought({ id: 'oversized', session_id: sessionA, thought: 'x'.repeat(100_000) })
		);

		// Then
		await expect(save).rejects.toMatchObject({
			name: 'SqliteError',
			code: 'SQLITE_FULL',
			message: 'database or disk is full',
		});
		await expect(save).rejects.not.toHaveProperty('cause');
		expect(database.inTransaction).toBe(false);
		await backend.saveThoughtForSession(sessionA, thought);
		expect(await backend.loadHistoryForSession(sessionA)).toEqual([thought]);
	});

	it('reads one consistent snapshot while a second connection commits between statements', async () => {
		// Given
		const dbPath = join(root, 'history.db');
		const stateA = namespaceState('A', sessionA);
		const stateB = namespaceState('B', sessionB);
		const writerBranch = asBranchId('native-late');
		let afterSessionList: (() => void) | undefined;
		const readerConnection = new Database(dbPath);
		readerConnection.pragma('journal_mode = WAL');
		const observed = new ObservedDatabase(readerConnection, (sql) => {
			if (!sql.startsWith(SESSION_LIST_PREFIX)) return;
			const hook = afterSessionList;
			afterSessionList = undefined;
			hook?.();
		});
		const reader = SqlitePersistence.createWithDatabase(observed, {}, dbPath);
		const writerConnection = new Database(dbPath);
		try {
			await saveState(reader, stateA);
			await saveState(reader, stateB);
			const expected = await reader.loadAllSessionsForRestore();
			observed.commands.length = 0;
			afterSessionList = () => {
				writerConnection
					.prepare('DELETE FROM branches WHERE session_id = ? AND branch_id = ?')
					.run(sessionA, branchId);
				writerConnection
					.prepare('INSERT INTO branches (session_id, branch_id, data) VALUES (?, ?, ?)')
					.run(
						sessionA,
						writerBranch,
						JSON.stringify([{ ...stateA.branch, id: 'native-late-1', branch_id: writerBranch }])
					);
				writerConnection
					.prepare('INSERT INTO thoughts (session_id, data) VALUES (?, ?)')
					.run(sessionB, JSON.stringify({ ...stateB.history, id: 'native-late-history' }));
			};

			// When
			const during = await reader.loadAllSessionsForRestore();
			const commandsDuringRead = [...observed.commands];
			const after = await reader.loadAllSessionsForRestore();

			// Then
			expect(commandsDuringRead).toEqual(['BEGIN', 'COMMIT']);
			expect(during).toEqual(expected);
			expect(after.sessions[0]?.branches.map((branch) => branch.branchId)).toEqual([writerBranch]);
			expect(after.sessions[1]?.history.map(({ id }) => id)).toEqual([
				'B-history',
				'native-late-history',
			]);
		} finally {
			writerConnection.close();
			await reader.close();
		}
	});
});

describe('native SQLite driver behavior', () => {
	beforeEach(async () => {
		root = await mkdtemp(join(tmpdir(), 'tracelattice-native-driver-'));
	});

	afterEach(async () => {
		await rm(root, { recursive: true, force: true });
	});

	it.each(Object.entries(STARTUP_SCENARIOS))('%s', async (_name, { run, expected }) => {
		expect(await run(root)).toEqual(expected);
	});

	it.each([true, false])(
		'reads the history again only after a commit of another connection with WAL %s',
		async (enableWAL) => {
			expect(await reportHistoryReads(root, enableWAL)).toEqual(EXPECTED_HISTORY_READS);
		}
	);

	it(
		'brings up 12 processes that start together on a missing path, 20 times with and 20 times without WAL',
		async () => {
			// Given
			const starts = concurrentStarts(root);

			// When
			const rounds = await startTogether('node', root, starts);

			// Then
			expect(rounds).toEqual(EVERY_START_SUCCEEDED);
			for (const { dbPath, enableWAL } of starts) {
				const inspection = new Database(dbPath, { readonly: true, fileMustExist: true });
				expect(inspection.pragma('journal_mode')).toEqual([
					{ journal_mode: enableWAL ? 'wal' : 'delete' },
				]);
				expect(inspection.prepare('SELECT COUNT(*) AS count FROM thoughts').get()).toEqual({
					count: CONCURRENT_PROCESSES,
				});
				inspection.close();
			}
		},
		CONCURRENT_TEST_TIMEOUT_MS
	);
});
