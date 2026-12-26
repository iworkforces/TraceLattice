import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';
import type { PersistenceConfig } from '../contracts/PersistenceBackend.js';
import {
	asBranchId,
	asEdgeId,
	asSessionId,
	asThoughtId,
	type BranchId,
	type SessionId,
} from '../contracts/ids.js';
import type { Summary } from '../core/compression/Summary.js';
import type { Edge } from '../core/graph/Edge.js';
import type { ThoughtData } from '../core/thought.js';
import { PersistenceCompatibilityError, PersistenceCorruptionError } from '../errors.js';
import { Metrics } from '../metrics/metrics.impl.js';
import type {
	SqliteDatabase,
	SqliteDatabaseConstructor,
	SqliteRunResult,
	SqliteStatement,
} from '../persistence/SqliteDriver.js';
import { runSqliteReadTransaction, runSqliteTransaction } from '../persistence/SqliteDriver.js';
import type { SqliteDriverRuntime } from '../persistence/SqliteDriverLoader.js';
import { decodeEdgeRow, decodeSummaryRow, decodeThoughtRow } from '../persistence/SqlitePayload.js';
import type * as SqlitePayloadModule from '../persistence/SqlitePayload.js';
import { SqlitePersistence } from '../persistence/SqlitePersistence.js';
import {
	initializeOrValidateSqliteV2,
	SQLITE_V2_SCHEMA_DDL,
	SQLITE_V2_VERSION_INSERT,
	validateSqliteV2Schema,
} from '../persistence/SqliteSchemaV2.js';
import { createTestThought, seededPick, type SeededPick } from './helpers/factories.js';
import {
	STATEFUL_SQLITE_SQL,
	STATEFUL_SQLITE_SUPPORTED_SQL,
	StatefulSqliteDatabase,
	UnsupportedStructuralSqlError,
} from './helpers/StatefulSqliteDatabase.js';

vi.mock('../persistence/SqlitePayload.js', async (importOriginal) => {
	const actual = await importOriginal<typeof SqlitePayloadModule>();
	return { ...actual, decodeThoughtRow: vi.fn(actual.decodeThoughtRow) };
});

type SchemaRow = {
	readonly type: string;
	readonly name: string;
	readonly tbl_name: string;
	readonly sql: string;
};

const EMPTY_RESULT: SqliteRunResult = { changes: 0, lastInsertRowid: 0 };
const TEST_SESSION_ID = asSessionId('test-session');

function schemaRowsFromDdl(): SchemaRow[] {
	return SQLITE_V2_SCHEMA_DDL.split(';')
		.map((sql) => sql.trim())
		.filter(Boolean)
		.flatMap((sql) => {
			const match = /^CREATE\s+(TABLE|INDEX)\s+([^\s(]+)/i.exec(sql);
			if (match?.[1] === undefined || match[2] === undefined) return [];
			const type = match[1].toLowerCase();
			const tableMatch = type === 'index' ? /\sON\s+([^\s(]+)/i.exec(sql) : undefined;
			return [{ type, name: match[2], tbl_name: tableMatch?.[1] ?? match[2], sql }];
		});
}

class StructuralDatabase implements SqliteDatabase {
	public readonly commands: string[];
	public beforeBegin: (() => void) | undefined;
	public schemaRows: SchemaRow[];
	public versionRows: unknown[];
	public failCommand: string | undefined;
	public inTransaction = false;

	constructor(schemaRows: SchemaRow[] = [], versionRows: unknown[] = [], commands: string[] = []) {
		this.commands = commands;
		this.schemaRows = schemaRows;
		this.versionRows = versionRows;
	}

	public exec(sql: string): void {
		this.commands.push(sql);
		if (this.failCommand !== undefined && sql.includes(this.failCommand)) {
			throw new Error(`injected ${this.failCommand} failure`);
		}
		if (sql.startsWith('BEGIN')) {
			this.beforeBegin?.();
			this.inTransaction = true;
		}
		if (sql === 'COMMIT' || sql === 'ROLLBACK') this.inTransaction = false;
		if (sql === SQLITE_V2_SCHEMA_DDL) this.schemaRows = schemaRowsFromDdl();
		if (sql === SQLITE_V2_VERSION_INSERT) this.versionRows = [{ singleton: 1, version: 2 }];
	}

	public prepare(sql: string): SqliteStatement {
		const all = (): unknown[] => {
			if (sql.includes('sqlite_master')) return this.schemaRows;
			if (sql.includes('schema_version')) return this.versionRows;
			return [];
		};
		return {
			run: () => EMPTY_RESULT,
			get: () => (sql === 'SELECT 1' ? { result: 1 } : undefined),
			all,
		};
	}

	public close(): void {}
	public pragma(_source?: string): unknown {
		return undefined;
	}
}

const WAL_PRAGMA = 'PRAGMA journal_mode = WAL';

type StartupFixture = {
	readonly commands: string[];
	readonly schemaRows?: SchemaRow[];
	readonly walFailures?: Error[];
};

/** A driver whose connection logs exec and pragma commands together and can fail the WAL switch. */
function startupDatabase({ commands, schemaRows, walFailures = [] }: StartupFixture) {
	return class StartupDatabase extends StructuralDatabase {
		constructor() {
			super(schemaRows, [], commands);
		}
		public override pragma(source?: string): unknown {
			const command = `PRAGMA ${source}`;
			commands.push(command);
			const failure = command === WAL_PRAGMA ? walFailures.shift() : undefined;
			if (failure !== undefined) throw failure;
			return undefined;
		}
	};
}

type StructuralPersistenceFixture = {
	readonly database: StatefulSqliteDatabase;
	readonly persistence: SqlitePersistence;
};

type TimedFixture = {
	readonly id: string;
	readonly sessionId: SessionId;
	readonly createdAt: number;
	readonly branchId?: BranchId;
};

const COUNT_SESSION_THOUGHTS_SQL = 'SELECT COUNT(*) AS count FROM thoughts WHERE session_id = ?';
const INSERT_EDGE_SQL =
	'INSERT INTO edges (id, session_id, from_id, to_id, kind, created_at, metadata) VALUES (?, ?, ?, ?, ?, ?, ?)';
const DELETE_EDGES_FOR_SESSION_SQL = 'DELETE FROM edges WHERE session_id = ?';

function createStructuralPersistence(
	options: PersistenceConfig['options'] = {}
): StructuralPersistenceFixture {
	const database = new StatefulSqliteDatabase();
	return {
		database,
		persistence: SqlitePersistence.createWithDatabase(
			database,
			options,
			'<stateful-structural-sqlite>'
		),
	};
}

function edgeFixture({ id, sessionId, createdAt }: TimedFixture): Edge {
	return {
		id: asEdgeId(id),
		from: asThoughtId(`${id}-from`),
		to: asThoughtId(`${id}-to`),
		kind: 'sequence',
		sessionId,
		createdAt,
		metadata: { source: id },
	};
}

function summaryFixture({ id, sessionId, createdAt, branchId }: TimedFixture): Summary {
	const rootThoughtId = asThoughtId(`${id}-root`);
	return {
		id,
		sessionId,
		...(branchId === undefined ? {} : { branchId }),
		rootThoughtId,
		coveredIds: [rootThoughtId],
		coveredRange: [1, 1],
		topics: ['sqlite'],
		aggregateConfidence: 0.75,
		createdAt,
		meta: { source: id },
	};
}

function nodeRuntime(database: SqliteDatabaseConstructor): SqliteDriverRuntime {
	return {
		isBun: () => false,
		importBunSqlite: async () => {
			throw new TypeError('the Bun driver must not be selected');
		},
		importBetterSqlite3: async () => ({ default: database }),
	};
}

function thrownBy(operation: () => unknown): unknown {
	try {
		operation();
	} catch (error) {
		return error;
	}
	throw new TypeError('the operation was expected to throw');
}

function canonicalThought(id: string, thought: string) {
	return decodeThoughtRow(
		{ data: JSON.stringify(createTestThought({ id, thought })) },
		'<canonical-structural-fixture>'
	);
}

describe('SQLite v2 frozen schema', () => {
	it('creates the complete v2 schema only when the database is entirely empty', () => {
		const database = new StructuralDatabase();

		initializeOrValidateSqliteV2(database, 'empty.db');

		expect(database.commands).toEqual([
			'BEGIN IMMEDIATE',
			SQLITE_V2_SCHEMA_DDL,
			SQLITE_V2_VERSION_INSERT,
			'COMMIT',
		]);
		expect(SQLITE_V2_SCHEMA_DDL).not.toContain('user_version');
		expect(database.schemaRows.map(({ name }) => name).sort()).toEqual([
			'branches',
			'edges',
			'idx_edges_from',
			'idx_edges_session_created',
			'idx_edges_to',
			'idx_summaries_session_branch',
			'idx_summaries_session_created',
			'idx_thoughts_session_id',
			'schema_version',
			'summaries',
			'thoughts',
		]);
	});

	it('accepts exact v2 and rejects drift without mutation', () => {
		const exact = new StructuralDatabase(schemaRowsFromDdl(), [{ singleton: 1, version: 2 }]);
		validateSqliteV2Schema(exact, 'exact.db');
		const driftedRows = schemaRowsFromDdl().map((row) =>
			row.name === 'thoughts'
				? { ...row, sql: row.sql.replace('session_id TEXT NOT NULL', 'session_id TEXT') }
				: row
		);
		const drifted = new StructuralDatabase(driftedRows, [{ singleton: 1, version: 2 }]);

		expect(() => validateSqliteV2Schema(drifted, 'drifted.db')).toThrowError(
			PersistenceCompatibilityError
		);
		expect(drifted.commands).toEqual([]);
	});

	it('rejects any non-v2 object set generically without mutation', () => {
		const unknown = new StructuralDatabase([
			{
				type: 'table',
				name: 'thoughts',
				tbl_name: 'thoughts',
				sql: 'CREATE TABLE thoughts (id INTEGER)',
			},
			{ type: 'table', name: 'edges', tbl_name: 'edges', sql: 'CREATE TABLE edges (id TEXT)' },
			{
				type: 'table',
				name: 'summaries',
				tbl_name: 'summaries',
				sql: 'CREATE TABLE summaries (id TEXT)',
			},
		]);

		expect(() => initializeOrValidateSqliteV2(unknown, 'unknown.db')).toThrowError(
			expect.objectContaining({
				code: 'PERSISTENCE_COMPATIBILITY',
				detail: 'database does not match SQLite v2 schema',
			})
		);
		expect(unknown.commands).toEqual([]);
	});

	it('validates the schema another process created before the write lock was granted', () => {
		// Given
		const database = new StructuralDatabase();
		database.beforeBegin = () => {
			database.schemaRows = schemaRowsFromDdl();
			database.versionRows = [{ singleton: 1, version: 2 }];
		};

		// When
		initializeOrValidateSqliteV2(database, 'raced.db');

		// Then
		expect(database.commands).toEqual(['BEGIN IMMEDIATE', 'COMMIT']);
	});

	it('rejects an incompatible schema another process created before the write lock was granted', () => {
		// Given
		const database = new StructuralDatabase();
		database.beforeBegin = () => {
			database.schemaRows = schemaRowsFromDdl().slice(1);
		};

		// When
		const start = () => initializeOrValidateSqliteV2(database, 'raced.db');

		// Then
		expect(start).toThrowError(PersistenceCompatibilityError);
		expect(database.commands).toEqual(['BEGIN IMMEDIATE', 'ROLLBACK']);
	});

	it('rolls back operation and commit failures', () => {
		for (const failure of ['statement', 'COMMIT']) {
			const database = new StructuralDatabase();
			database.failCommand = failure;
			expect(() =>
				runSqliteTransaction(database, () => {
					database.exec('statement');
				})
			).toThrow();
			expect(database.commands.at(-1)).toBe('ROLLBACK');
		}
	});
});

describe.each([
	{ kind: 'write', begin: 'BEGIN IMMEDIATE', run: runSqliteTransaction },
	{ kind: 'read', begin: 'BEGIN', run: runSqliteReadTransaction },
])('failed SQLite $kind transactions', ({ begin, run }) => {
	const failure = new Error('operation failed');

	it('throws the driver error unchanged when SQLite already rolled back', () => {
		// Given
		const database = new StatefulSqliteDatabase();
		let driverError: unknown;
		database.fillDiskAtNextStatement(STATEFUL_SQLITE_SQL.countThoughts);

		// When
		const thrown = thrownBy(() =>
			run(database, () => {
				driverError = thrownBy(() => database.prepare(STATEFUL_SQLITE_SQL.countThoughts).get());
				throw driverError;
			})
		);

		// Then
		expect(thrown).toBe(driverError);
		expect(thrown).toMatchObject({ message: expect.stringContaining('disk is full') });
		expect(thrown).not.toHaveProperty('cause');
		expect(database.execLog).toEqual([begin]);
		run(database, () => undefined);
		expect(database.execLog).toEqual([begin, begin, 'COMMIT']);
	});

	it('rolls an open transaction back once and accepts the next one', () => {
		// Given
		const database = new StatefulSqliteDatabase();

		// When
		const thrown = thrownBy(() =>
			run(database, () => {
				throw failure;
			})
		);

		// Then
		expect(thrown).toBe(failure);
		expect(database.execLog).toEqual([begin, 'ROLLBACK']);
		run(database, () => undefined);
		expect(database.execLog).toEqual([begin, 'ROLLBACK', begin, 'COMMIT']);
	});

	it('keeps both errors with the original as cause when a needed rollback fails', () => {
		// Given
		const database = new StatefulSqliteDatabase();
		database.failNextRollback();

		// When
		const thrown = thrownBy(() =>
			run(database, () => {
				throw failure;
			})
		);

		// Then
		expect(thrown).toBeInstanceOf(AggregateError);
		expect(thrown).toMatchObject({
			cause: failure,
			errors: [failure, { message: expect.stringContaining('ROLLBACK') }],
		});
		expect(database.execLog).toEqual([begin, 'ROLLBACK']);
	});
});

describe('SqlitePersistence startup', () => {
	const incompatibleRow = {
		type: 'table',
		name: 'other',
		tbl_name: 'other',
		sql: 'CREATE TABLE other (id INTEGER)',
	};

	it.each([
		{ closing: 'works', closeFailure: undefined },
		{ closing: 'fails too', closeFailure: new Error('close failed') },
	])('reports the startup failure when closing $closing', async ({ closeFailure }) => {
		// Given
		const close = vi.fn(() => {
			if (closeFailure !== undefined) throw closeFailure;
		});
		class IncompatibleDatabase extends StructuralDatabase {
			constructor() {
				super([incompatibleRow]);
			}
			public override close(): void {
				close();
			}
		}

		// When
		const failure: unknown = await SqlitePersistence.create(
			{ dbPath: 'incompatible.db' },
			nodeRuntime(IncompatibleDatabase)
		).catch((error: unknown) => error);

		// Then
		const startupError = expect.objectContaining({ code: 'PERSISTENCE_COMPATIBILITY' });
		expect(close).toHaveBeenCalledOnce();
		expect(failure).toEqual(
			closeFailure === undefined
				? startupError
				: expect.objectContaining({ cause: startupError, errors: [startupError, closeFailure] })
		);
	});

	it.each([true, false])(
		'sets the busy timeout first and the journal mode after the schema with WAL %s',
		async (enableWAL) => {
			// Given
			const commands: string[] = [];

			// When
			await SqlitePersistence.create(
				{ dbPath: 'history.db', enableWAL },
				nodeRuntime(startupDatabase({ commands }))
			);

			// Then
			expect(commands).toEqual([
				'PRAGMA busy_timeout = 5000',
				'BEGIN IMMEDIATE',
				SQLITE_V2_SCHEMA_DDL,
				SQLITE_V2_VERSION_INSERT,
				'COMMIT',
				...(enableWAL ? [WAL_PRAGMA] : []),
				'PRAGMA synchronous = NORMAL',
				'PRAGMA foreign_keys = ON',
				'PRAGMA cache_size = -64000',
				'PRAGMA temp_store = MEMORY',
			]);
		}
	);

	it('changes nothing in an incompatible database', async () => {
		const commands: string[] = [];
		await expect(
			SqlitePersistence.create(
				{ dbPath: 'incompatible.db' },
				nodeRuntime(startupDatabase({ commands, schemaRows: [incompatibleRow] }))
			)
		).rejects.toBeInstanceOf(PersistenceCompatibilityError);
		expect(commands).toEqual(['PRAGMA busy_timeout = 5000']);
	});

	it('waits for the lock before each retry of a busy WAL switch', async () => {
		// Given
		const commands: string[] = [];
		const busy = Object.assign(new Error('database is locked'), { code: 'SQLITE_BUSY' });
		const recovering = Object.assign(new Error('database is locked'), {
			code: 'SQLITE_BUSY_RECOVERY',
		});

		// When
		await SqlitePersistence.create(
			{ dbPath: 'history.db' },
			nodeRuntime(startupDatabase({ commands, walFailures: [busy, recovering] }))
		);

		// Then
		const firstSwitch = commands.indexOf(WAL_PRAGMA);
		expect(commands.slice(firstSwitch, commands.indexOf('PRAGMA synchronous = NORMAL'))).toEqual([
			WAL_PRAGMA,
			'BEGIN EXCLUSIVE',
			'COMMIT',
			WAL_PRAGMA,
			'BEGIN EXCLUSIVE',
			'COMMIT',
			WAL_PRAGMA,
		]);
	});

	it('gives up on a WAL switch that stays busy', async () => {
		const commands: string[] = [];
		const busy = Object.assign(new Error('database is locked'), { code: 'SQLITE_BUSY' });
		await expect(
			SqlitePersistence.create(
				{ dbPath: 'history.db' },
				nodeRuntime(startupDatabase({ commands, walFailures: Array(1000).fill(busy) }))
			)
		).rejects.toBe(busy);
		expect(commands.filter((sql) => sql === WAL_PRAGMA)).toHaveLength(20);
	});

	it('does not retry a WAL switch that fails for another reason', async () => {
		const commands: string[] = [];
		const failure = Object.assign(new Error('disk I/O error'), { code: 'SQLITE_IOERR' });
		await expect(
			SqlitePersistence.create(
				{ dbPath: 'history.db' },
				nodeRuntime(startupDatabase({ commands, walFailures: [failure] }))
			)
		).rejects.toBe(failure);
		expect(commands.at(-1)).toBe(WAL_PRAGMA);
	});

	it('passes a file URI through without creating a directory for it', async () => {
		const directory = `file:tracelattice-${randomUUID()}`;
		await SqlitePersistence.create(
			{ dbPath: `${directory}/history.db?mode=memory` },
			nodeRuntime(startupDatabase({ commands: [] }))
		);
		expect(existsSync(directory)).toBe(false);
	});
});

describe('SQLite row decoders', () => {
	it('reconstructs canonical thought, edge, and summary payloads', () => {
		const thought = createTestThought({ id: 'thought-1', session_id: 'session-1' });
		expect(decodeThoughtRow({ data: JSON.stringify(thought) }, 'thought-row')).toEqual(thought);
		expect(
			decodeEdgeRow(
				{
					id: 'edge-1',
					session_id: 'session-1',
					from_id: 'thought-1',
					to_id: 'thought-2',
					kind: 'sequence',
					created_at: 2,
					metadata: null,
				},
				'edge-row'
			).id
		).toBe('edge-1');
		expect(
			decodeSummaryRow(
				{
					id: 'summary-1',
					session_id: 'session-1',
					branch_id: null,
					root_thought_id: 'thought-1',
					covered_ids: '["thought-1"]',
					covered_range_start: 1,
					covered_range_end: 1,
					topics: '["sqlite"]',
					aggregate_confidence: 1,
					created_at: 3,
					meta: null,
				},
				'summary-row'
			).id
		).toBe('summary-1');
	});

	it('fails closed on malformed and schema-invalid payload JSON', () => {
		expect(() => decodeThoughtRow({ data: '{' }, 'malformed')).toThrowError(
			PersistenceCorruptionError
		);
		expect(() => decodeThoughtRow({ data: '{}' }, 'invalid')).toThrowError(
			PersistenceCorruptionError
		);
	});
});

describe('SqlitePersistence stateful structural behavior', () => {
	it('isolates two named sessions with matching branch IDs', async () => {
		// Given
		const { persistence } = createStructuralPersistence();
		const namedSession = asSessionId('named-session');
		const sharedBranch = asBranchId('shared-branch');
		const testSessionThought = createTestThought({ id: 'test-history', thought: 'test session' });
		const namedThought = createTestThought({
			id: 'named-history',
			session_id: namedSession,
			thought: 'named',
		});
		const testSessionBranchThought = createTestThought({
			id: 'test-branch',
			thought: 'test session branch',
		});
		const namedBranchThought = createTestThought({
			id: 'named-branch',
			session_id: namedSession,
			thought: 'named branch',
		});

		// When
		await persistence.saveThoughtForSession(TEST_SESSION_ID, testSessionThought);
		await persistence.saveThoughtForSession(namedSession, namedThought);
		await persistence.saveBranchForSession(TEST_SESSION_ID, sharedBranch, [
			testSessionBranchThought,
		]);
		await persistence.saveBranchForSession(namedSession, sharedBranch, [namedBranchThought]);

		// Then
		expect(await persistence.loadHistoryForSession(TEST_SESSION_ID)).toEqual([testSessionThought]);
		expect(await persistence.loadHistoryForSession(namedSession)).toEqual([namedThought]);
		expect(await persistence.loadBranchForSession(TEST_SESSION_ID, sharedBranch)).toEqual([
			testSessionBranchThought,
		]);
		expect(await persistence.loadBranchForSession(namedSession, sharedBranch)).toEqual([
			namedBranchThought,
		]);
		expect(await persistence.listBranchesForSession(TEST_SESSION_ID)).toEqual([sharedBranch]);
		expect(await persistence.listBranchesForSession(namedSession)).toEqual([sharedBranch]);
		expect(await persistence.listSessions()).toEqual([namedSession, TEST_SESSION_ID]);
	});

	it('rejects a thought missing its nested session before creating SQLite state', async () => {
		// Given
		const { persistence } = createStructuralPersistence();
		const thought = createTestThought({ id: 'missing-session' });
		Reflect.deleteProperty(thought, 'session_id');

		// When / Then
		await expect(persistence.saveThoughtForSession(TEST_SESSION_ID, thought)).rejects.toMatchObject(
			{
				code: 'VALIDATION_ERROR',
			}
		);
		expect(await persistence.listSessions()).toEqual([]);
	});

	it('rejects a retired nested thought session before creating SQLite state', async () => {
		// Given
		const { persistence } = createStructuralPersistence();
		const thought = createTestThought({ id: 'retired-session' });
		Reflect.set(thought, 'session_id', '__global__');

		// When / Then
		await expect(persistence.saveThoughtForSession(TEST_SESSION_ID, thought)).rejects.toMatchObject(
			{
				code: 'VALIDATION_ERROR',
			}
		);
		expect(await persistence.listSessions()).toEqual([]);
	});

	it('preserves admission order and applies positive retention independently per session', async () => {
		// Given
		const { persistence } = createStructuralPersistence({ maxHistorySize: 2 });
		const sessionA = asSessionId('session-A');
		const sessionB = asSessionId('session-B');
		const numbers = [30, 10, 20];

		// When
		for (const thoughtNumber of numbers) {
			await persistence.saveThoughtForSession(
				sessionA,
				createTestThought({
					id: `A-${thoughtNumber}`,
					session_id: sessionA,
					thought_number: thoughtNumber,
					total_thoughts: 30,
				})
			);
			await persistence.saveThoughtForSession(
				sessionB,
				createTestThought({
					id: `B-${thoughtNumber}`,
					session_id: sessionB,
					thought_number: thoughtNumber,
					total_thoughts: 30,
				})
			);
		}

		// Then
		expect((await persistence.loadHistoryForSession(sessionA)).map(({ id }) => id)).toEqual([
			'A-10',
			'A-20',
		]);
		expect((await persistence.loadHistoryForSession(sessionB)).map(({ id }) => id)).toEqual([
			'B-10',
			'B-20',
		]);
	});

	it.each([0, -2])('keeps maxHistorySize %s as unlimited retention', async (maxHistorySize) => {
		// Given
		const { persistence } = createStructuralPersistence({ maxHistorySize });
		const thoughts = [1, 2, 3].map((thoughtNumber) =>
			createTestThought({ id: `unlimited-${thoughtNumber}`, thought_number: thoughtNumber })
		);

		// When
		for (const thought of thoughts)
			await persistence.saveThoughtForSession(TEST_SESSION_ID, thought);

		// Then
		expect(await persistence.loadHistoryForSession(TEST_SESSION_ID)).toEqual(thoughts);
	});

	it('replaces one branch and preserves an explicitly empty branch record', async () => {
		// Given
		const { persistence } = createStructuralPersistence();
		const branchId = asBranchId('replaceable');
		const initial = createTestThought({ id: 'branch-initial' });
		const replacement = createTestThought({ id: 'branch-replacement' });

		// When
		await persistence.saveBranchForSession(TEST_SESSION_ID, branchId, [initial]);
		await persistence.saveBranchForSession(TEST_SESSION_ID, branchId, [replacement]);
		await persistence.saveBranchForSession(TEST_SESSION_ID, branchId, []);

		// Then
		expect(await persistence.loadBranchForSession(TEST_SESSION_ID, branchId)).toEqual([]);
		expect(await persistence.listBranchesForSession(TEST_SESSION_ID)).toEqual([branchId]);
	});

	it('deletes one branch idempotently without deleting its session sibling', async () => {
		const { persistence } = createStructuralPersistence();
		const sessionId = asSessionId('delete-branch');
		const removed = asBranchId('removed');
		const sibling = asBranchId('sibling');
		await persistence.saveBranchForSession(sessionId, removed, []);
		await persistence.saveBranchForSession(sessionId, sibling, []);

		await persistence.deleteBranchForSession(sessionId, removed);
		await persistence.deleteBranchForSession(sessionId, removed);

		expect(await persistence.loadBranchForSession(sessionId, removed)).toBeUndefined();
		expect(await persistence.loadBranchForSession(sessionId, sibling)).toEqual([]);
		expect(await persistence.listBranchesForSession(sessionId)).toEqual([sibling]);
	});

	it('orders session, branch, and edge-session identifiers by Unicode code point', async () => {
		// Given
		const { persistence } = createStructuralPersistence();
		const sessions = [asSessionId('a'), asSessionId('Z'), asSessionId('_')] as const;
		const branchSession = sessions[0];
		const branchIds = [asBranchId('z'), asBranchId('A'), asBranchId('_')];

		// When
		for (const branchId of branchIds) {
			await persistence.saveBranchForSession(branchSession, branchId, []);
		}
		for (const [index, sessionId] of sessions.entries()) {
			await persistence.saveEdges(sessionId, [
				edgeFixture({ id: `edge-${index}`, sessionId, createdAt: index }),
			]);
		}

		// Then
		expect(await persistence.listSessions()).toEqual([sessions[1], sessions[2], sessions[0]]);
		expect(await persistence.listBranchesForSession(branchSession)).toEqual([
			branchIds[1],
			branchIds[2],
			branchIds[0],
		]);
		expect(await persistence.listSessions()).toEqual([sessions[1], sessions[2], sessions[0]]);
	});

	it('clears one session across every namespace while preserving another', async () => {
		// Given
		const { persistence } = createStructuralPersistence();
		const sessionA = asSessionId('session-A');
		const sessionB = asSessionId('session-B');
		const branchId = asBranchId('shared');
		for (const sessionId of [sessionA, sessionB]) {
			await persistence.saveThoughtForSession(
				sessionId,
				createTestThought({ id: `${sessionId}-thought`, session_id: sessionId })
			);
			await persistence.saveBranchForSession(sessionId, branchId, [
				createTestThought({ id: `${sessionId}-branch`, session_id: sessionId }),
			]);
			await persistence.saveEdges(sessionId, [
				edgeFixture({ id: `${sessionId}-edge`, sessionId, createdAt: 1 }),
			]);
			await persistence.saveSummaries(sessionId, [
				summaryFixture({ id: `${sessionId}-summary`, sessionId, createdAt: 1 }),
			]);
		}

		// When
		await persistence.clearSession(sessionA);

		// Then
		expect(await persistence.loadHistoryForSession(sessionA)).toEqual([]);
		expect(await persistence.loadBranchForSession(sessionA, branchId)).toBeUndefined();
		expect(await persistence.loadEdges(sessionA)).toEqual([]);
		expect(await persistence.loadSummaries(sessionA)).toEqual([]);
		expect(await persistence.loadHistoryForSession(sessionB)).toHaveLength(1);
		expect(await persistence.loadBranchForSession(sessionB, branchId)).toHaveLength(1);
		expect(await persistence.loadEdges(sessionB)).toHaveLength(1);
		expect(await persistence.loadSummaries(sessionB)).toHaveLength(1);
	});

	it('globally clears payload rows while retaining schema and version state', async () => {
		// Given
		const { database, persistence } = createStructuralPersistence();
		const sessionId = asSessionId('clear-all');
		await persistence.saveThoughtForSession(
			TEST_SESSION_ID,
			createTestThought({ id: 'global-before-clear' })
		);
		await persistence.saveBranchForSession(TEST_SESSION_ID, asBranchId('before-clear'), []);
		await persistence.saveEdges(sessionId, [
			edgeFixture({ id: 'edge-before-clear', sessionId, createdAt: 1 }),
		]);
		await persistence.saveSummaries(sessionId, [
			summaryFixture({ id: 'summary-before-clear', sessionId, createdAt: 1 }),
		]);
		const before = database.snapshot();

		// When
		await persistence.clearAll();

		// Then
		const after = database.snapshot();
		expect(after.schemaRows).toEqual(before.schemaRows);
		expect(after.versionRows).toEqual(before.versionRows);
		expect(after.thoughts).toEqual([]);
		expect(after.branches).toEqual([]);
		expect(after.edges).toEqual([]);
		expect(after.summaries).toEqual([]);
		expect(await persistence.listSessions()).toEqual([]);
	});

	it('replaces edges and loads them by createdAt then id', async () => {
		// Given
		const { persistence } = createStructuralPersistence();
		const sessionId = asSessionId('edge-order');
		const unordered = [
			edgeFixture({ id: 'edge-c', sessionId, createdAt: 2 }),
			edgeFixture({ id: 'edge-b', sessionId, createdAt: 1 }),
			edgeFixture({ id: 'edge-a', sessionId, createdAt: 1 }),
		];
		const replacement = edgeFixture({ id: 'edge-new', sessionId, createdAt: 3 });

		// When
		await persistence.saveEdges(sessionId, unordered);
		const ordered = await persistence.loadEdges(sessionId);
		await persistence.saveEdges(sessionId, [replacement]);

		// Then
		expect(ordered.map(({ id }) => id)).toEqual(['edge-a', 'edge-b', 'edge-c']);
		expect(ordered[0]?.metadata).toEqual({ source: 'edge-a' });
		expect(await persistence.loadEdges(sessionId)).toEqual([replacement]);
	});

	it('replaces summaries and loads them by createdAt then id', async () => {
		// Given
		const { persistence } = createStructuralPersistence();
		const sessionId = asSessionId('summary-order');
		const branchId = asBranchId('summary-branch');
		const unordered = [
			summaryFixture({ id: 'summary-c', sessionId, createdAt: 2 }),
			summaryFixture({ id: 'summary-b', sessionId, createdAt: 1 }),
			summaryFixture({ id: 'summary-a', sessionId, createdAt: 1, branchId }),
		];
		const replacement = summaryFixture({ id: 'summary-new', sessionId, createdAt: 3 });

		// When
		await persistence.saveSummaries(sessionId, unordered);
		const ordered = await persistence.loadSummaries(sessionId);
		await persistence.saveSummaries(sessionId, [replacement]);

		// Then
		expect(ordered.map(({ id }) => id)).toEqual(['summary-a', 'summary-b', 'summary-c']);
		expect(ordered[0]?.branchId).toBe(branchId);
		expect(ordered[0]?.meta).toEqual({ source: 'summary-a' });
		expect(await persistence.loadSummaries(sessionId)).toEqual([replacement]);
	});

	it('fails closed when public loaders encounter malformed stored rows', async () => {
		// Given
		const { database, persistence } = createStructuralPersistence();
		const sessionId = asSessionId('malformed');
		const branchId = asBranchId('malformed-branch');
		await persistence.saveThoughtForSession(
			sessionId,
			createTestThought({ id: 'malformed-thought', session_id: sessionId })
		);
		await persistence.saveBranchForSession(sessionId, branchId, [
			createTestThought({ id: 'malformed-branch-thought', session_id: sessionId }),
		]);
		await persistence.saveEdges(sessionId, [
			edgeFixture({ id: 'malformed-edge', sessionId, createdAt: 1 }),
		]);
		await persistence.saveSummaries(sessionId, [
			summaryFixture({ id: 'malformed-summary', sessionId, createdAt: 1 }),
		]);
		database.overwriteThoughtData(sessionId, '{');
		database.overwriteBranchData(sessionId, branchId, '{}');
		database.overwriteEdgeMetadata(sessionId, 'malformed-edge', '{');
		database.overwriteSummaryTopics(sessionId, 'malformed-summary', '{');

		// When / Then
		await expect(persistence.loadHistoryForSession(sessionId)).rejects.toBeInstanceOf(
			PersistenceCorruptionError
		);
		await expect(persistence.loadBranchForSession(sessionId, branchId)).rejects.toBeInstanceOf(
			PersistenceCorruptionError
		);
		await expect(persistence.loadEdges(sessionId)).rejects.toBeInstanceOf(
			PersistenceCorruptionError
		);
		await expect(persistence.loadSummaries(sessionId)).rejects.toBeInstanceOf(
			PersistenceCorruptionError
		);
	});

	it('reports stats, health transitions, and closure through public methods', async () => {
		// Given
		const { database, persistence } = createStructuralPersistence();
		await persistence.saveThoughtForSession(
			TEST_SESSION_ID,
			createTestThought({ id: 'stats-thought' })
		);
		await persistence.saveBranchForSession(TEST_SESSION_ID, asBranchId('stats-branch'), []);

		// When / Then
		expect(persistence.getStats()).toEqual({ thoughtCount: 1, branchCount: 1, dbSize: 0 });
		expect(await persistence.healthy()).toBe(true);
		database.setHealthy(false);
		expect(await persistence.healthy()).toBe(false);
		database.setHealthy(true);
		await persistence.close();
		expect(database.snapshot().closed).toBe(true);
		expect(await persistence.healthy()).toBe(false);
	});

	it('reports zero branch stats when branch persistence is disabled', () => {
		// Given
		const { persistence } = createStructuralPersistence({ persistBranches: false });

		// When
		const stats = persistence.getStats();

		// Then
		expect(stats).toEqual({ thoughtCount: 0, branchCount: 0, dbSize: 0 });
	});

	it('publishes an exact SQL inventory and rejects every unsupported SQL surface', () => {
		// Given
		const database = new StatefulSqliteDatabase();

		// When / Then
		expect(STATEFUL_SQLITE_SUPPORTED_SQL.exec).toHaveLength(10);
		expect(STATEFUL_SQLITE_SUPPORTED_SQL.exec).toEqual([
			'BEGIN',
			'BEGIN IMMEDIATE',
			'COMMIT',
			'ROLLBACK',
			SQLITE_V2_SCHEMA_DDL,
			SQLITE_V2_VERSION_INSERT,
			'DELETE FROM thoughts',
			'DELETE FROM branches',
			'DELETE FROM edges',
			'DELETE FROM summaries',
		]);
		expect(STATEFUL_SQLITE_SUPPORTED_SQL.prepared).toHaveLength(24);
		expect(() => database.prepare('SELECT * FROM imaginary')).toThrowError(
			UnsupportedStructuralSqlError
		);
		expect(() => database.exec('VACUUM')).toThrowError(UnsupportedStructuralSqlError);
		expect(() => database.pragma('journal_mode = WAL')).toThrowError(UnsupportedStructuralSqlError);
		expect(() => database.prepare('SELECT 1').all()).toThrowError(UnsupportedStructuralSqlError);
	});

	it('rejects an identical duplicate already present in history', async () => {
		// Given
		const { persistence } = createStructuralPersistence();
		const thought = canonicalThought('duplicate-history', 'duplicate history');
		await persistence.saveThoughtForSession(TEST_SESSION_ID, thought);

		// When / Then
		await expect(persistence.saveThoughtForSession(TEST_SESSION_ID, thought)).rejects.toMatchObject(
			{
				code: 'PERSISTENCE_COMPATIBILITY',
			}
		);
	});

	it('rejects duplicate candidate IDs inside one branch array', async () => {
		// Given
		const { persistence } = createStructuralPersistence();
		const branchId = asBranchId('duplicate-candidate');
		const thought = createTestThought({ id: 'duplicate-candidate-id' });

		// When / Then
		await expect(
			persistence.saveBranchForSession(TEST_SESSION_ID, branchId, [thought, thought])
		).rejects.toMatchObject({
			code: 'PERSISTENCE_COMPATIBILITY',
		});
	});

	it('allows deeply equal thought reuse between history and branch material', async () => {
		// Given
		const { persistence } = createStructuralPersistence();
		const branchId = asBranchId('equal-reuse');
		const thought = createTestThought({ id: 'equal-reuse-id' });
		await persistence.saveThoughtForSession(TEST_SESSION_ID, thought);

		// When
		await persistence.saveBranchForSession(TEST_SESSION_ID, branchId, [thought]);

		// Then
		expect(await persistence.loadBranchForSession(TEST_SESSION_ID, branchId)).toEqual([thought]);
	});

	it('rejects a branch conflict after history was admitted', async () => {
		// Given
		const { persistence } = createStructuralPersistence();
		const branchId = asBranchId('history-first');
		await persistence.saveThoughtForSession(
			TEST_SESSION_ID,
			createTestThought({ id: 'history-first-id', thought: 'history payload' })
		);

		// When / Then
		await expect(
			persistence.saveBranchForSession(TEST_SESSION_ID, branchId, [
				createTestThought({ id: 'history-first-id', thought: 'branch payload' }),
			])
		).rejects.toMatchObject({ code: 'PERSISTENCE_COMPATIBILITY' });
	});

	it('rejects a history conflict after branch material was admitted', async () => {
		// Given
		const { persistence } = createStructuralPersistence();
		const branchId = asBranchId('branch-first');
		await persistence.saveBranchForSession(TEST_SESSION_ID, branchId, [
			createTestThought({ id: 'branch-first-id', thought: 'branch payload' }),
		]);

		// When / Then
		await expect(
			persistence.saveThoughtForSession(
				TEST_SESSION_ID,
				createTestThought({ id: 'branch-first-id', thought: 'history payload' })
			)
		).rejects.toMatchObject({ code: 'PERSISTENCE_COMPATIBILITY' });
	});

	it('fails loadHistoryForSession closed on a cross-collection payload conflict', async () => {
		// Given
		const { database, persistence } = createStructuralPersistence();
		const sessionId = asSessionId('loader-history-conflict');
		const branchId = asBranchId('loader-history-branch');
		const historyThought = createTestThought({
			id: 'loader-history-shared',
			session_id: sessionId,
			thought: 'history payload',
		});
		const branchThought = createTestThought({
			id: 'loader-history-shared',
			session_id: sessionId,
			thought: 'branch payload',
		});
		await persistence.saveThoughtForSession(sessionId, historyThought);
		database.seedBranchData(sessionId, branchId, JSON.stringify([branchThought]));
		const before = database.snapshot();

		// When
		const load = persistence.loadHistoryForSession(sessionId);

		// Then
		await expect(load).rejects.toBeInstanceOf(PersistenceCompatibilityError);
		await expect(load).rejects.toMatchObject({ code: 'PERSISTENCE_COMPATIBILITY' });
		expect(database.snapshot()).toEqual(before);
		expect(database.execLog.slice(-2)).toEqual(['BEGIN', 'ROLLBACK']);
	});

	it('fails loadBranchForSession closed on a cross-collection payload conflict before a missing-branch return', async () => {
		// Given
		const { database, persistence } = createStructuralPersistence();
		const sessionId = asSessionId('loader-branch-conflict');
		const existingBranchId = asBranchId('loader-existing-branch');
		const missingBranchId = asBranchId('loader-missing-branch');
		const historyThought = createTestThought({
			id: 'loader-branch-shared',
			session_id: sessionId,
			thought: 'history payload',
		});
		const branchThought = createTestThought({
			id: 'loader-branch-shared',
			session_id: sessionId,
			thought: 'branch payload',
		});
		await persistence.saveThoughtForSession(sessionId, historyThought);
		database.seedBranchData(sessionId, existingBranchId, JSON.stringify([branchThought]));
		const before = database.snapshot();

		// When
		const load = persistence.loadBranchForSession(sessionId, missingBranchId);

		// Then
		await expect(load).rejects.toBeInstanceOf(PersistenceCompatibilityError);
		await expect(load).rejects.toMatchObject({ code: 'PERSISTENCE_COMPATIBILITY' });
		expect(database.snapshot()).toEqual(before);
		expect(database.execLog.slice(-2)).toEqual(['BEGIN', 'ROLLBACK']);
	});

	it('rejects saveThoughtForSession on a competing commit at BEGIN IMMEDIATE', async () => {
		// Given
		const { database, persistence } = createStructuralPersistence();
		const sessionId = asSessionId('writer-thought-conflict');
		const branchId = asBranchId('writer-thought-branch');
		const candidate = createTestThought({
			id: 'writer-thought-shared',
			session_id: sessionId,
			thought: 'candidate history payload',
		});
		const competing = createTestThought({
			id: 'writer-thought-shared',
			session_id: sessionId,
			thought: 'competing branch payload',
		});
		let competingSnapshot: ReturnType<StatefulSqliteDatabase['snapshot']> | undefined;
		database.beforeNextBeginImmediate(() => {
			database.seedBranchData(sessionId, branchId, JSON.stringify([competing]));
			competingSnapshot = database.snapshot();
		});

		// When
		const save = persistence.saveThoughtForSession(sessionId, candidate);

		// Then
		await expect(save).rejects.toBeInstanceOf(PersistenceCompatibilityError);
		await expect(save).rejects.toMatchObject({ code: 'PERSISTENCE_COMPATIBILITY' });
		const after = database.snapshot();
		expect(after).toEqual(competingSnapshot);
		expect(after.branches).toEqual([
			{
				session_id: sessionId,
				branch_id: branchId,
				data: JSON.stringify([competing]),
			},
		]);
		expect(after.thoughts).toEqual([]);
		expect(after.nextThoughtId).toBe(1);
		expect(database.execLog.slice(-2)).toEqual(['BEGIN IMMEDIATE', 'ROLLBACK']);
	});

	it('rejects saveBranchForSession on a competing commit at BEGIN IMMEDIATE', async () => {
		// Given
		const { database, persistence } = createStructuralPersistence();
		const sessionId = asSessionId('writer-branch-conflict');
		const branchId = asBranchId('writer-target-branch');
		const candidate = createTestThought({
			id: 'writer-branch-shared',
			session_id: sessionId,
			thought: 'candidate branch payload',
		});
		const competing = createTestThought({
			id: 'writer-branch-shared',
			session_id: sessionId,
			thought: 'competing history payload',
		});
		let competingSnapshot: ReturnType<StatefulSqliteDatabase['snapshot']> | undefined;
		database.beforeNextBeginImmediate(() => {
			database.seedThoughtData(sessionId, JSON.stringify(competing));
			competingSnapshot = database.snapshot();
		});

		// When
		const save = persistence.saveBranchForSession(sessionId, branchId, [candidate]);

		// Then
		await expect(save).rejects.toBeInstanceOf(PersistenceCompatibilityError);
		await expect(save).rejects.toMatchObject({ code: 'PERSISTENCE_COMPATIBILITY' });
		const after = database.snapshot();
		expect(after).toEqual(competingSnapshot);
		expect(after.thoughts).toEqual([
			{
				id: 1,
				session_id: sessionId,
				data: JSON.stringify(competing),
			},
		]);
		expect(after.branches).toEqual([]);
		expect(after.nextThoughtId).toBe(2);
		expect(database.execLog.slice(-2)).toEqual(['BEGIN IMMEDIATE', 'ROLLBACK']);
	});

	it.each([
		['alpha then omega', asBranchId('alpha'), asBranchId('omega')],
		['omega then alpha', asBranchId('omega'), asBranchId('alpha')],
	])('rejects conflicts across multiple branches read as %s', async (_label, first, second) => {
		// Given
		const { database, persistence } = createStructuralPersistence();
		const candidate = canonicalThought('multi-branch-id', 'candidate payload');
		const conflict = canonicalThought('multi-branch-id', 'conflicting payload');
		database.seedBranchData(TEST_SESSION_ID, first, JSON.stringify([conflict]));
		database.seedBranchData(TEST_SESSION_ID, second, JSON.stringify([candidate]));

		// When / Then
		await expect(
			persistence.saveThoughtForSession(TEST_SESSION_ID, candidate)
		).rejects.toMatchObject({
			code: 'PERSISTENCE_COMPATIBILITY',
		});
	});

	it('validates duplicate candidates before a persistBranches=false no-op', async () => {
		// Given
		const { persistence } = createStructuralPersistence({ persistBranches: false });
		const sessionId = asSessionId('disabled-branches');
		const branchId = asBranchId('disabled-branch');
		const thought = createTestThought({
			id: 'disabled-duplicate',
			session_id: sessionId,
		});

		// When / Then
		await expect(
			persistence.saveBranchForSession(sessionId, branchId, [thought, thought])
		).rejects.toMatchObject({ code: 'PERSISTENCE_COMPATIBILITY' });
	});

	it('rejects a current-history conflict before a persistBranches=false no-op without writing', async () => {
		// Given
		const database = new StatefulSqliteDatabase();
		const persistence = SqlitePersistence.createWithDatabase(
			database,
			{ persistBranches: false },
			'<disabled-conflict>'
		);
		const sessionId = asSessionId('disabled-conflict');
		const branchId = asBranchId('disabled-branch');
		const historyThought = createTestThought({
			id: 'disabled-shared-id',
			session_id: sessionId,
			thought: 'history payload',
		});
		await persistence.saveThoughtForSession(sessionId, historyThought);
		const before = database.snapshot();
		const execLogLength = database.execLog.length;

		// When
		const save = persistence.saveBranchForSession(sessionId, branchId, [
			createTestThought({
				id: 'disabled-shared-id',
				session_id: sessionId,
				branch_id: branchId,
				thought: 'conflicting branch payload',
			}),
		]);

		// Then
		await expect(save).rejects.toBeInstanceOf(PersistenceCompatibilityError);
		await expect(save).rejects.toMatchObject({ code: 'PERSISTENCE_COMPATIBILITY' });
		const transactionSlice = database.execLog.slice(execLogLength);
		expect(transactionSlice).toEqual(['BEGIN', 'ROLLBACK']);
		expect(transactionSlice).not.toContain('BEGIN IMMEDIATE');
		expect(database.snapshot()).toEqual(before);
		expect(database.snapshot().branches).toEqual([]);
		expect(await persistence.loadHistoryForSession(sessionId)).toEqual([historyThought]);
		expect(await persistence.loadBranchForSession(sessionId, branchId)).toBeUndefined();
	});

	it('validates a current-history-compatible candidate before a persistBranches=false no-op', async () => {
		// Given
		const database = new StatefulSqliteDatabase();
		const persistence = SqlitePersistence.createWithDatabase(
			database,
			{ persistBranches: false },
			'<disabled-compatible>'
		);
		const sessionId = asSessionId('disabled-compatible');
		const branchId = asBranchId('disabled-branch');
		const historyThought = createTestThought({
			id: 'disabled-history-id',
			session_id: sessionId,
			thought: 'retained history',
		});
		await persistence.saveThoughtForSession(sessionId, historyThought);
		const before = database.snapshot();
		const execLogLength = database.execLog.length;

		// When
		await persistence.saveBranchForSession(sessionId, branchId, [
			createTestThought({
				id: 'disabled-branch-id',
				session_id: sessionId,
				branch_id: branchId,
				thought: 'compatible branch payload',
			}),
		]);

		// Then
		const transactionSlice = database.execLog.slice(execLogLength);
		expect(transactionSlice).toEqual(['BEGIN', 'COMMIT']);
		expect(transactionSlice).not.toContain('BEGIN IMMEDIATE');
		expect(database.snapshot()).toEqual(before);
		expect(await persistence.loadBranchForSession(sessionId, branchId)).toBeUndefined();
		expect(await persistence.listBranchesForSession(sessionId)).toEqual([]);
		expect(await persistence.listSessions()).toEqual([sessionId]);
		expect(persistence.getStats()).toEqual({ thoughtCount: 1, branchCount: 0, dbSize: 0 });
	});

	it('enforces edge primary-key conflicts and rolls replacement data back', async () => {
		// Given
		const { database, persistence } = createStructuralPersistence();
		const sessionId = asSessionId('duplicate-edges');
		const original = edgeFixture({ id: 'original-edge', sessionId, createdAt: 1 });
		const duplicate = edgeFixture({ id: 'duplicate-edge', sessionId, createdAt: 2 });
		await persistence.saveEdges(sessionId, [original]);
		const before = database.snapshot();

		// When / Then
		await expect(persistence.saveEdges(sessionId, [duplicate, duplicate])).rejects.toThrow(
			'edges primary key'
		);
		expect(database.snapshot()).toEqual(before);
		expect(await persistence.loadEdges(sessionId)).toEqual([original]);
	});

	it('enforces summary primary-key conflicts and rolls replacement data back', async () => {
		// Given
		const { database, persistence } = createStructuralPersistence();
		const sessionId = asSessionId('duplicate-summaries');
		const original = summaryFixture({ id: 'original-summary', sessionId, createdAt: 1 });
		const duplicate = summaryFixture({ id: 'duplicate-summary', sessionId, createdAt: 2 });
		await persistence.saveSummaries(sessionId, [original]);
		const before = database.snapshot();

		// When / Then
		await expect(persistence.saveSummaries(sessionId, [duplicate, duplicate])).rejects.toThrow(
			'summaries primary key'
		);
		expect(database.snapshot()).toEqual(before);
		expect(await persistence.loadSummaries(sessionId)).toEqual([original]);
	});

	it('rolls an inserted thought and auto-increment state back after a later statement fails', async () => {
		// Given
		const { database, persistence } = createStructuralPersistence();
		const before = database.snapshot();
		database.failNextStatement(COUNT_SESSION_THOUGHTS_SQL);

		// When / Then
		await expect(
			persistence.saveThoughtForSession(
				TEST_SESSION_ID,
				createTestThought({ id: 'rolled-back-insert' })
			)
		).rejects.toThrow(COUNT_SESSION_THOUGHTS_SQL);
		expect(database.snapshot()).toEqual(before);
	});

	it('reports a full disk that already rolled the save back and stores the next save', async () => {
		// Given
		const { database, persistence } = createStructuralPersistence();
		const thought = createTestThought({ id: 'after-full-disk' });
		const before = database.snapshot();
		database.fillDiskAtNextStatement(STATEFUL_SQLITE_SQL.insertThought);

		// When
		const save = persistence.saveThoughtForSession(TEST_SESSION_ID, thought);

		// Then
		await expect(save).rejects.toMatchObject({
			name: 'StructuralSqliteFailure',
			message: expect.stringContaining('disk is full'),
		});
		expect(database.snapshot()).toEqual(before);
		await persistence.saveThoughtForSession(TEST_SESSION_ID, thought);
		expect(await persistence.loadHistoryForSession(TEST_SESSION_ID)).toEqual([thought]);
	});

	it('rolls edge replacement data back when insertion fails after deletion', async () => {
		// Given
		const { database, persistence } = createStructuralPersistence();
		const sessionId = asSessionId('edge-replacement-rollback');
		const original = edgeFixture({ id: 'edge-original', sessionId, createdAt: 1 });
		await persistence.saveEdges(sessionId, [original]);
		const before = database.snapshot();
		database.failNextStatement(INSERT_EDGE_SQL);

		// When / Then
		await expect(
			persistence.saveEdges(sessionId, [
				edgeFixture({ id: 'edge-replacement', sessionId, createdAt: 2 }),
			])
		).rejects.toThrow(INSERT_EDGE_SQL);
		expect(database.snapshot()).toEqual(before);
		expect(await persistence.loadEdges(sessionId)).toEqual([original]);
	});

	it('rolls retention deletion and auto-increment back when commit fails', async () => {
		// Given
		const { database, persistence } = createStructuralPersistence({ maxHistorySize: 1 });
		const original = createTestThought({ id: 'retained-original' });
		await persistence.saveThoughtForSession(TEST_SESSION_ID, original);
		const before = database.snapshot();
		database.failNextCommit();

		// When / Then
		await expect(
			persistence.saveThoughtForSession(
				TEST_SESSION_ID,
				createTestThought({ id: 'retained-replacement' })
			)
		).rejects.toThrow('COMMIT');
		expect(database.snapshot()).toEqual(before);
		expect(await persistence.loadHistoryForSession(TEST_SESSION_ID)).toEqual([original]);
	});

	it('rolls branch replacement data back when commit fails', async () => {
		// Given
		const { database, persistence } = createStructuralPersistence();
		const branchId = asBranchId('branch-commit-rollback');
		const original = createTestThought({ id: 'branch-original' });
		await persistence.saveBranchForSession(TEST_SESSION_ID, branchId, [original]);
		const before = database.snapshot();
		database.failNextCommit();

		// When / Then
		await expect(
			persistence.saveBranchForSession(TEST_SESSION_ID, branchId, [
				createTestThought({ id: 'branch-replacement' }),
			])
		).rejects.toThrow('COMMIT');
		expect(database.snapshot()).toEqual(before);
		expect(await persistence.loadBranchForSession(TEST_SESSION_ID, branchId)).toEqual([original]);
	});

	it('rolls scoped clear data back after a later namespace delete fails', async () => {
		// Given
		const { database, persistence } = createStructuralPersistence();
		const sessionId = asSessionId('clear-rollback');
		const branchId = asBranchId('clear-rollback-branch');
		await persistence.saveThoughtForSession(
			sessionId,
			createTestThought({ id: 'clear-thought', session_id: sessionId })
		);
		await persistence.saveBranchForSession(sessionId, branchId, []);
		await persistence.saveEdges(sessionId, [
			edgeFixture({ id: 'clear-edge', sessionId, createdAt: 1 }),
		]);
		await persistence.saveSummaries(sessionId, [
			summaryFixture({ id: 'clear-summary', sessionId, createdAt: 1 }),
		]);
		const before = database.snapshot();
		database.failNextStatement(DELETE_EDGES_FOR_SESSION_SQL);

		// When / Then
		await expect(persistence.clearSession(sessionId)).rejects.toThrow(DELETE_EDGES_FOR_SESSION_SQL);
		expect(database.snapshot()).toEqual(before);
	});
});

describe('SqlitePersistence restore read', () => {
	const sessionA = asSessionId('restore-A');
	const sessionB = asSessionId('restore-B');
	const sessionC = asSessionId('restore-C');
	const seededBranches = ['z', 'a', 'm', 'b'];

	function restoreThought(sessionId: SessionId, id: string, branchId?: BranchId) {
		return createTestThought({
			id,
			session_id: sessionId,
			thought: id,
			...(branchId === undefined ? {} : { branch_id: branchId }),
		});
	}

	async function seedSession(
		persistence: SqlitePersistence,
		sessionId: SessionId
	): Promise<number> {
		let stored = 0;
		for (const number of [1, 2]) {
			await persistence.saveThoughtForSession(
				sessionId,
				restoreThought(sessionId, `${sessionId}-history-${number}`)
			);
			stored += 1;
		}
		for (const name of seededBranches) {
			const branchId = asBranchId(name);
			const thoughts = [1, 2].map((number) =>
				restoreThought(sessionId, `${sessionId}-${name}-${number}`, branchId)
			);
			await persistence.saveBranchForSession(sessionId, branchId, thoughts);
			stored += thoughts.length;
		}
		await persistence.saveEdges(sessionId, [
			edgeFixture({ id: `${sessionId}-edge-b`, sessionId, createdAt: 2 }),
			edgeFixture({ id: `${sessionId}-edge-a`, sessionId, createdAt: 2 }),
			edgeFixture({ id: `${sessionId}-edge-first`, sessionId, createdAt: 1 }),
		]);
		await persistence.saveSummaries(sessionId, [
			summaryFixture({ id: `${sessionId}-summary-b`, sessionId, createdAt: 2 }),
			summaryFixture({ id: `${sessionId}-summary-a`, sessionId, createdAt: 1 }),
		]);
		return stored;
	}

	async function seedSessions(persistence: SqlitePersistence): Promise<number> {
		let stored = 0;
		for (const sessionId of [sessionA, sessionB, sessionC]) {
			stored += await seedSession(persistence, sessionId);
		}
		return stored;
	}

	function executions(database: StatefulSqliteDatabase, sql: string): number {
		return database.statementLog.filter((entry) => entry.sql === sql).length;
	}

	it('serves every session from one read transaction with one query set per session', async () => {
		// Given
		const { database, persistence } = createStructuralPersistence();
		await seedSessions(persistence);
		database.execLog.length = 0;
		database.statementLog.length = 0;

		// When
		const read = await persistence.loadAllSessionsForRestore();

		// Then
		expect(read.sessions).toHaveLength(3);
		expect(database.execLog).toEqual(['BEGIN', 'COMMIT']);
		expect(database.statementLog.every((entry) => entry.inTransaction)).toBe(true);
		expect(executions(database, STATEFUL_SQLITE_SQL.listSessions)).toBe(1);
		expect(executions(database, STATEFUL_SQLITE_SQL.selectHistory)).toBe(3);
		expect(executions(database, STATEFUL_SQLITE_SQL.selectBranchPayloads)).toBe(3);
		expect(executions(database, STATEFUL_SQLITE_SQL.selectEdges)).toBe(3);
		expect(executions(database, STATEFUL_SQLITE_SQL.selectSummaries)).toBe(3);
		expect(database.statementLog).toHaveLength(13);
	});

	it('decodes every stored thought exactly once however many branches a session has', async () => {
		// Given
		const { persistence } = createStructuralPersistence();
		const stored = await seedSessions(persistence);
		vi.mocked(decodeThoughtRow).mockClear();

		// When
		await persistence.loadAllSessionsForRestore();

		// Then
		expect(vi.mocked(decodeThoughtRow)).toHaveBeenCalledTimes(stored);
	});

	it('delivers branches ascending by branch id although rows are stored unordered', async () => {
		// Given
		const { persistence } = createStructuralPersistence();
		await seedSession(persistence, sessionA);

		// When
		const read = await persistence.loadAllSessionsForRestore();

		// Then
		expect(read.sessions[0]?.branches.map((branch) => branch.branchId)).toEqual([
			'a',
			'b',
			'm',
			'z',
		]);
	});

	it('equals the per-item reads and lists the same sessions as listSessions', async () => {
		// Given
		const { persistence } = createStructuralPersistence();
		await seedSessions(persistence);
		const edgeOnly = asSessionId('restore-D-edge');
		const summaryOnly = asSessionId('restore-E-summary');
		await persistence.saveEdges(edgeOnly, [
			edgeFixture({ id: 'edge-only', sessionId: edgeOnly, createdAt: 1 }),
		]);
		await persistence.saveSummaries(summaryOnly, [
			summaryFixture({ id: 'summary-only', sessionId: summaryOnly, createdAt: 1 }),
		]);

		// When
		const read = await persistence.loadAllSessionsForRestore();

		// Then
		expect(read.sessions.map((record) => record.sessionId)).toEqual(
			await persistence.listSessions()
		);
		expect(read.sessions.map((record) => record.sessionId)).toEqual([
			sessionA,
			sessionB,
			sessionC,
			edgeOnly,
			summaryOnly,
		]);
		for (const record of read.sessions) {
			const branchIds = await persistence.listBranchesForSession(record.sessionId);
			expect(record).toEqual({
				sessionId: record.sessionId,
				history: await persistence.loadHistoryForSession(record.sessionId),
				branches: await Promise.all(
					branchIds.map(async (branchId) => ({
						branchId,
						thoughts: await persistence.loadBranchForSession(record.sessionId, branchId),
					}))
				),
				edges: await persistence.loadEdges(record.sessionId),
				summaries: await persistence.loadSummaries(record.sessionId),
			});
		}
		expect(read.sessions[0]?.edges.map(({ id }) => id)).toEqual([
			'restore-A-edge-first',
			'restore-A-edge-a',
			'restore-A-edge-b',
		]);
	});

	it('returns an empty read for an empty database', async () => {
		// Given
		const { persistence } = createStructuralPersistence();

		// When / Then
		expect(await persistence.loadAllSessionsForRestore()).toEqual({ sessions: [] });
	});

	it('returns no branches but the full session set when branch persistence is disabled', async () => {
		// Given
		const { database, persistence } = createStructuralPersistence({ persistBranches: false });
		await persistence.saveThoughtForSession(sessionA, restoreThought(sessionA, 'history-A'));
		const branchId = asBranchId('stored-elsewhere');
		database.seedBranchData(
			sessionB,
			branchId,
			JSON.stringify([restoreThought(sessionB, 'branch-B', branchId)])
		);

		// When
		const read = await persistence.loadAllSessionsForRestore();

		// Then
		expect(read.sessions.map((record) => record.sessionId)).toEqual([sessionA, sessionB]);
		expect(read.sessions.flatMap((record) => record.branches)).toEqual([]);
		expect(read.sessions.map((record) => record.history.length)).toEqual([1, 0]);
	});

	const malformedRows = [
		{
			name: 'thought row',
			corrupt: (database: StatefulSqliteDatabase) => database.overwriteThoughtData(sessionA, '{'),
		},
		{
			name: 'branch row',
			corrupt: (database: StatefulSqliteDatabase) =>
				database.overwriteBranchData(sessionA, asBranchId('a'), '{}'),
		},
		{
			name: 'edge metadata',
			corrupt: (database: StatefulSqliteDatabase) =>
				database.overwriteEdgeMetadata(sessionA, `${sessionA}-edge-a`, '{'),
		},
		{
			name: 'summary topics',
			corrupt: (database: StatefulSqliteDatabase) =>
				database.overwriteSummaryTopics(sessionA, `${sessionA}-summary-a`, '{'),
		},
	];

	it.each(malformedRows)(
		'fails closed and rolls back on a malformed $name',
		async ({ corrupt }) => {
			// Given
			const { database, persistence } = createStructuralPersistence();
			await seedSession(persistence, sessionA);
			corrupt(database);
			const before = database.snapshot();

			// When
			const read = persistence.loadAllSessionsForRestore();

			// Then
			await expect(read).rejects.toBeInstanceOf(PersistenceCorruptionError);
			expect(database.snapshot()).toEqual(before);
			expect(database.execLog.slice(-2)).toEqual(['BEGIN', 'ROLLBACK']);
		}
	);

	it('fails closed on a cross-collection payload conflict', async () => {
		// Given
		const { database, persistence } = createStructuralPersistence();
		await persistence.saveThoughtForSession(sessionA, restoreThought(sessionA, 'shared'));
		const branchId = asBranchId('conflicting');
		database.seedBranchData(
			sessionA,
			branchId,
			JSON.stringify([createTestThought({ id: 'shared', session_id: sessionA, thought: 'other' })])
		);

		// When
		const read = persistence.loadAllSessionsForRestore();

		// Then
		await expect(read).rejects.toBeInstanceOf(PersistenceCompatibilityError);
		expect(database.execLog.slice(-2)).toEqual(['BEGIN', 'ROLLBACK']);
	});

	it('returns the pre-write state when another connection commits between statements', async () => {
		// Given
		const { database, persistence } = createStructuralPersistence();
		await seedSessions(persistence);
		const expected = await persistence.loadAllSessionsForRestore();
		const lateBranch = asBranchId('late');
		database.afterNextStatement(STATEFUL_SQLITE_SQL.listSessions, () => {
			database.removeBranchData(sessionA, asBranchId('b'));
			database.seedBranchData(
				sessionA,
				lateBranch,
				JSON.stringify([restoreThought(sessionA, 'late-1', lateBranch)])
			);
			database.seedThoughtData(sessionB, JSON.stringify(restoreThought(sessionB, 'late-history')));
		});

		// When
		const during = await persistence.loadAllSessionsForRestore();
		const after = await persistence.loadAllSessionsForRestore();

		// Then
		expect(during).toEqual(expected);
		expect(after.sessions[0]?.branches.map((branch) => branch.branchId)).toEqual([
			'a',
			'late',
			'm',
			'z',
		]);
		expect(after.sessions[1]?.history).toHaveLength(3);
	});
});

describe('SqlitePersistence kept thought state', () => {
	const sessionId = asSessionId('kept-session');
	const mainBranch = asBranchId('kept-branch');

	function sessionThought(id: string, overrides: Partial<ThoughtData> = {}): ThoughtData {
		return createTestThought({ id, session_id: sessionId, thought: id, ...overrides });
	}

	function branchThought(id: string, branchId = mainBranch): ThoughtData {
		return sessionThought(id, { branch_id: branchId });
	}

	function backtrackThought(id: string): ThoughtData {
		return sessionThought(id, {
			thought_number: 2,
			thought_type: 'backtrack',
			backtrack_target: 1,
		});
	}

	const WRITES = {
		thought: (persistence: SqlitePersistence, id: string) =>
			persistence.saveThoughtForSession(sessionId, sessionThought(id)),
		branch: (persistence: SqlitePersistence, id: string) =>
			persistence.saveBranchForSession(sessionId, mainBranch, [
				branchThought('kept-branch-1'),
				branchThought(id),
			]),
		backtrack: (persistence: SqlitePersistence, id: string) =>
			persistence.saveBacktrackForSession(sessionId, backtrackThought(id), asThoughtId('kept-1')),
	} as const;
	const WRITE_KINDS = Object.entries(WRITES);

	/** A session with the target `kept-1` in history and in every branch, saved through the backend. */
	async function openSession(
		size: { readonly thoughts: number; readonly branches: number },
		options: PersistenceConfig['options'] = {}
	): Promise<StructuralPersistenceFixture> {
		const fixture = createStructuralPersistence(options);
		for (let number = 1; number <= size.thoughts; number++) {
			fixture.database.seedThoughtData(sessionId, JSON.stringify(sessionThought(`kept-${number}`)));
		}
		for (let number = 1; number <= size.branches; number++) {
			fixture.database.seedBranchData(
				sessionId,
				`other-${number}`,
				JSON.stringify([
					sessionThought('kept-1'),
					branchThought(`other-${number}-1`, asBranchId(`other-${number}`)),
				])
			);
		}
		await fixture.persistence.saveThoughtForSession(sessionId, sessionThought('warm-up'));
		return fixture;
	}

	async function costOf({ database }: StructuralPersistenceFixture, save: () => Promise<void>) {
		const readBefore = database.payloadRowsRead;
		vi.mocked(decodeThoughtRow).mockClear();
		await save();
		return {
			read: database.payloadRowsRead - readBefore,
			decoded: vi.mocked(decodeThoughtRow).mock.calls.length,
		};
	}

	function compatibilityError(message: string) {
		return { code: 'PERSISTENCE_COMPATIBILITY', message: expect.stringContaining(message) };
	}

	it.each(WRITE_KINDS)(
		'reads and decodes as much for a %s in a large session as in a small one',
		async (_kind, write) => {
			// Given
			const small = await openSession({ thoughts: 1, branches: 0 });
			const large = await openSession({ thoughts: 300, branches: 40 });

			// When
			const smallCost = await costOf(small, () => write(small.persistence, 'measured'));
			const largeCost = await costOf(large, () => write(large.persistence, 'measured'));

			// Then
			expect(largeCost).toEqual(smallCost);
			expect(largeCost.read).toBe(0);
			expect(largeCost.decoded).toBeLessThanOrEqual(2);
		}
	);

	it('decodes only the new thought when a long branch grows', async () => {
		// Given
		const fixture = await openSession({ thoughts: 1, branches: 0 });
		const branch = Array.from({ length: 200 }, (_, index) => branchThought(`long-${index}`));
		await fixture.persistence.saveBranchForSession(sessionId, mainBranch, branch);

		// When
		const cost = await costOf(fixture, () =>
			fixture.persistence.saveBranchForSession(sessionId, mainBranch, [
				...branch,
				branchThought('long-next'),
			])
		);

		// Then
		expect(cost).toEqual({ read: 0, decoded: 1 });
	});

	it('keeps the state of the hundred sessions saved last and reads an older one again', async () => {
		// Given
		const fixture = await openSession({ thoughts: 20, branches: 0 });
		const saveOther = (index: number) => {
			const other = asSessionId(`other-session-${index}`);
			return fixture.persistence.saveThoughtForSession(
				other,
				createTestThought({ id: `other-${index}`, session_id: other })
			);
		};

		// When
		for (let index = 1; index < 100; index++) await saveOther(index);
		const amongTheLast = await costOf(fixture, () => WRITES.thought(fixture.persistence, 'recent'));
		for (let index = 100; index < 150; index++) await saveOther(index);
		const savedAgain = await costOf(fixture, () => WRITES.thought(fixture.persistence, 'again'));
		for (let index = 150; index < 250; index++) await saveOther(index);
		const pushedOut = await costOf(fixture, () => WRITES.thought(fixture.persistence, 'returned'));

		// Then
		expect([amongTheLast.read, savedAgain.read]).toEqual([0, 0]);
		expect(pushedOut.read).toBe(23);
	});

	it('validates a branch without reading the session again when branches are not stored', async () => {
		const fixture = await openSession({ thoughts: 50, branches: 5 }, { persistBranches: false });
		expect(await costOf(fixture, () => WRITES.branch(fixture.persistence, 'unstored'))).toEqual({
			read: 0,
			decoded: 0,
		});
		await expect(WRITES.branch(fixture.persistence, 'kept-1')).rejects.toMatchObject(
			compatibilityError("conflicting thought id 'kept-1'")
		);
	});

	it.each(WRITE_KINDS)(
		'decides a %s on rows that a second connection committed since the last save',
		async (_kind, write) => {
			// Given
			const { database, persistence } = await openSession({ thoughts: 2, branches: 1 });
			database.seedBranchData(
				sessionId,
				'foreign',
				JSON.stringify([branchThought('contested', asBranchId('foreign'))])
			);
			const before = database.snapshot();

			// When / Then
			await expect(write(persistence, 'contested')).rejects.toMatchObject(
				compatibilityError("conflicting thought id 'contested'")
			);
			expect(database.snapshot()).toEqual(before);
			database.removeBranchData(sessionId, 'foreign');
			await write(persistence, 'contested');
		}
	);

	it.each(WRITE_KINDS)(
		'decides a %s on rows committed while it waited for the write lock',
		async (_kind, write) => {
			const { database, persistence } = await openSession({ thoughts: 2, branches: 1 });
			database.beforeNextBeginImmediate(() =>
				database.seedBranchData(
					sessionId,
					'foreign',
					JSON.stringify([branchThought('contested', asBranchId('foreign'))])
				)
			);
			await expect(write(persistence, 'contested')).rejects.toMatchObject(
				compatibilityError("conflicting thought id 'contested'")
			);
		}
	);

	it('rejects reused ids across history and branches without reading the session again', async () => {
		// Given
		const fixture = await openSession({ thoughts: 3, branches: 1 });
		const { persistence } = fixture;
		await persistence.saveBranchForSession(sessionId, mainBranch, [branchThought('in-branch')]);

		// When / Then
		const cost = await costOf(fixture, async () => {
			await expect(WRITES.thought(persistence, 'kept-2')).rejects.toMatchObject(
				compatibilityError("duplicate thought id 'kept-2'")
			);
			await expect(WRITES.thought(persistence, 'in-branch')).rejects.toMatchObject(
				compatibilityError("conflicting thought id 'in-branch'")
			);
			await expect(WRITES.branch(persistence, 'kept-2')).rejects.toMatchObject(
				compatibilityError("conflicting thought id 'kept-2'")
			);
			await expect(
				persistence.saveThoughtForSession(sessionId, createTestThought({ session_id: sessionId }))
			).rejects.toMatchObject(compatibilityError('require an id'));
		});
		expect(cost).toEqual({ read: 0, decoded: 0 });
		await persistence.saveThoughtForSession(sessionId, branchThought('in-branch'));
	});

	it('lets a branch change its own thoughts and frees the ids that storage dropped', async () => {
		// Given
		const { persistence } = await openSession({ thoughts: 1, branches: 0 }, { maxHistorySize: 2 });
		await persistence.saveBranchForSession(sessionId, mainBranch, [branchThought('moving')]);

		// When
		const changed = { ...branchThought('moving'), retracted: true };
		await persistence.saveBranchForSession(sessionId, mainBranch, [changed]);
		await WRITES.thought(persistence, 'newest');
		await persistence.saveThoughtForSession(
			sessionId,
			sessionThought('kept-1', { confidence: 0.5 })
		);
		await persistence.deleteBranchForSession(sessionId, mainBranch);
		await WRITES.thought(persistence, 'moving');

		// Then
		expect((await persistence.loadHistoryForSession(sessionId)).map(({ id }) => id)).toEqual([
			'kept-1',
			'moving',
		]);
	});

	it.each(WRITE_KINDS)(
		'fails every %s in a session with a corrupt row, from the first save after opening',
		async (_kind, write) => {
			// Given
			const { database } = await openSession({ thoughts: 2, branches: 1 });
			database.seedBranchData(sessionId, 'corrupt', JSON.stringify([{ thought: 'no session' }]));
			const reopened = SqlitePersistence.createWithDatabase(database, {}, '<reopened>');

			// When / Then
			for (const id of ['first', 'second']) {
				await expect(write(reopened, id)).rejects.toMatchObject({
					code: 'PERSISTENCE_CORRUPTION',
				});
			}
		}
	);

	it.each(WRITE_KINDS)(
		'fails every %s once a kept row turns corrupt in storage',
		async (_kind, write) => {
			const { database, persistence } = await openSession({ thoughts: 2, branches: 1 });
			database.overwriteThoughtData(sessionId, '{');
			for (const id of ['first', 'second']) {
				await expect(write(persistence, id)).rejects.toMatchObject({
					code: 'PERSISTENCE_CORRUPTION',
				});
			}
		}
	);

	it('replaces a stored branch that conflicts with the history', async () => {
		const { database } = await openSession({ thoughts: 2, branches: 0 });
		database.seedBranchData(
			sessionId,
			mainBranch,
			JSON.stringify([sessionThought('kept-2', { confidence: 0.5 })])
		);
		const reopened = SqlitePersistence.createWithDatabase(database, {}, '<reopened>');
		await expect(WRITES.thought(reopened, 'rejected')).rejects.toMatchObject(
			compatibilityError("conflicting thought id 'kept-2'")
		);
		await WRITES.branch(reopened, 'replacement');
		await WRITES.thought(reopened, 'accepted');
	});

	it('fails the saves after one that stored a thought which does not read back', async () => {
		const { persistence } = await openSession({ thoughts: 1, branches: 0 });
		await persistence.saveThoughtForSession(sessionId, sessionThought('bad', { confidence: 5 }));
		for (const id of ['first', 'second']) {
			await expect(WRITES.thought(persistence, id)).rejects.toMatchObject({
				code: 'PERSISTENCE_CORRUPTION',
			});
		}
	});

	it.each(WRITE_KINDS)('keeps nothing of a %s whose commit failed', async (_kind, write) => {
		// Given
		const { database, persistence } = await openSession({ thoughts: 3, branches: 2 });
		const before = database.snapshot();
		database.failNextCommit();

		// When
		await expect(write(persistence, 'retried')).rejects.toThrow('COMMIT');

		// Then
		expect(database.snapshot()).toEqual(before);
		await persistence.saveThoughtForSession(
			sessionId,
			sessionThought('retried', { confidence: 1 })
		);
		await persistence.saveBranchForSession(sessionId, asBranchId('later'), [
			sessionThought('kept-1'),
		]);
	});

	it.each([
		['one session', (persistence: SqlitePersistence) => persistence.clearSession(sessionId)],
		['all sessions', (persistence: SqlitePersistence) => persistence.clearAll()],
	])('forgets the thoughts of %s when it is cleared', async (_scope, clear) => {
		const { persistence } = await openSession({ thoughts: 2, branches: 1 });
		await persistence.saveBranchForSession(sessionId, mainBranch, [branchThought('cleared')]);
		await clear(persistence);
		await persistence.saveThoughtForSession(
			sessionId,
			sessionThought('kept-1', { confidence: 0.5 })
		);
		await WRITES.branch(persistence, 'cleared');
		expect((await persistence.loadHistoryForSession(sessionId)).map(({ id }) => id)).toEqual([
			'kept-1',
		]);
	});

	it('keeps the state of other sessions when one is cleared', async () => {
		const fixture = await openSession({ thoughts: 5, branches: 1 });
		const other = asSessionId('kept-other');
		await fixture.persistence.saveThoughtForSession(
			other,
			createTestThought({ id: 'other', session_id: other })
		);
		await fixture.persistence.clearSession(other);
		expect(await costOf(fixture, () => WRITES.thought(fixture.persistence, 'next'))).toEqual({
			read: 0,
			decoded: 1,
		});
	});
});

describe('SqlitePersistence kept state against a new backend per write', () => {
	const SESSIONS = [asSessionId('model-A'), asSessionId('model-B')];
	const BRANCHES = ['one', 'two', 'three'].map(asBranchId);
	type Write = (persistence: SqlitePersistence) => Promise<void>;
	function randomThought(pick: SeededPick, sessionId: SessionId): ThoughtData {
		return createTestThought({
			id: `shared-${pick([1, 2, 3, 4, 5, 6, 7, 8])}`,
			session_id: sessionId,
			confidence: pick([0.25, 0.25, 0.25, 0.75]),
		});
	}

	function randomThoughts(pick: SeededPick, sessionId: SessionId): ThoughtData[] {
		return Array.from({ length: pick([0, 1, 2, 3]) }, () => randomThought(pick, sessionId));
	}

	function randomWrite(pick: SeededPick): Write {
		const sessionId = pick(SESSIONS);
		const branchId = pick(BRANCHES);
		const thought = randomThought(pick, sessionId);
		const thoughts = randomThoughts(pick, sessionId);
		const target = asThoughtId(`shared-${pick([1, 2, 3])}`);
		const saveThought: Write = (persistence) =>
			persistence.saveThoughtForSession(sessionId, thought);
		const saveBranch: Write = (persistence) =>
			persistence.saveBranchForSession(sessionId, branchId, thoughts);
		return pick<Write>([
			saveThought,
			saveThought,
			saveThought,
			saveBranch,
			saveBranch,
			(persistence) =>
				persistence.saveBacktrackForSession(
					sessionId,
					{ ...thought, thought_type: 'backtrack', backtrack_target: 1 },
					target
				),
			(persistence) => persistence.deleteBranchForSession(sessionId, branchId),
			(persistence) => persistence.clearSession(sessionId),
		]);
	}

	/** What another connection commits: valid, conflicting or corrupt rows, or a deletion. */
	function randomForeignCommit(pick: SeededPick): (database: StatefulSqliteDatabase) => void {
		const sessionId = pick(SESSIONS);
		const branchId = pick(BRANCHES);
		const thought = JSON.stringify(randomThought(pick, sessionId));
		const thoughts = JSON.stringify(randomThoughts(pick, sessionId));
		return pick<(database: StatefulSqliteDatabase) => void>([
			(database) => database.seedThoughtData(sessionId, thought),
			(database) => database.seedBranchData(sessionId, branchId, thoughts),
			(database) => database.seedBranchData(sessionId, branchId, '[{}]'),
			(database) => database.removeBranchData(sessionId, branchId),
		]);
	}

	async function outcomeOf(write: Write, persistence: SqlitePersistence): Promise<string> {
		try {
			await write(persistence);
			return 'stored';
		} catch (error) {
			return String(error);
		}
	}

	async function runModel(seed: number, options: PersistenceConfig['options']) {
		const pick = seededPick(seed);
		const kept = createStructuralPersistence(options);
		const reference = new StatefulSqliteDatabase();
		const outcomes: string[] = [];
		for (let step = 0; step < 150; step++) {
			const write = randomWrite(pick);
			const foreignCommit = randomForeignCommit(pick);
			const event = pick(['none', 'none', 'none', 'none', 'none', 'before', 'waiting', 'failing']);
			const fresh = SqlitePersistence.createWithDatabase(
				reference,
				options,
				'<stateful-structural-sqlite>'
			);
			for (const database of [kept.database, reference]) {
				if (event === 'before') foreignCommit(database);
				if (event === 'waiting') database.beforeNextBeginImmediate(() => foreignCommit(database));
				if (event === 'failing') database.failNextCommit();
			}
			const outcome = await outcomeOf(write, kept.persistence);
			expect(outcome).toBe(await outcomeOf(write, fresh));
			expect(kept.database.snapshot()).toEqual(reference.snapshot());
			outcomes.push(outcome);
		}
		return outcomes.join('\n');
	}

	it.each([
		{ maxHistorySize: 4, persistBranches: true },
		{ maxHistorySize: 0, persistBranches: true },
		{ maxHistorySize: 4, persistBranches: false },
	])('stores and rejects the same writes with %j', async (options) => {
		const outcomes: string[] = [];
		for (let seed = 1; seed <= 10; seed++) outcomes.push(await runModel(seed, options));
		for (const kind of ['stored', 'duplicate', 'conflicting', 'Corruption', 'COMMIT']) {
			expect(outcomes.join('\n')).toContain(kind);
		}
	});
});

describe('SqlitePersistence call times', () => {
	it('times a failing call like a successful one and passes its error on', async () => {
		// Given
		const metrics = new Metrics();
		const database = new StatefulSqliteDatabase();
		const persistence = SqlitePersistence.createWithDatabase(database, { metrics });
		const count = (operation: string): string =>
			`persistence_op_duration_seconds_count{operation="${operation}"}`;
		const thought = createTestThought({ id: 'timed' });
		database.failNextStatement(COUNT_SESSION_THOUGHTS_SQL);

		// When
		const failed = persistence.saveThoughtForSession(TEST_SESSION_ID, thought);

		// Then
		await expect(failed).rejects.toMatchObject({ name: 'StructuralSqliteFailure' });
		expect(metrics.export()).toContain(`${count('save_thought')} 1\n`);
		await persistence.saveThoughtForSession(TEST_SESSION_ID, thought);
		database.setHealthy(false);
		expect(await persistence.healthy()).toBe(false);
		expect(metrics.export()).toContain(`${count('save_thought')} 2\n`);
		expect(metrics.export()).toContain(`${count('health_check')} 1`);
	});
});
