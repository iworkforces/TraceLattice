import { existsSync } from 'node:fs';
import { readFile, truncate, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { asSessionId } from '../../contracts/ids.js';
import type { SqliteDatabase, SqliteDatabaseConstructor } from '../../persistence/SqliteDriver.js';
import { loadSqliteDatabaseConstructor } from '../../persistence/SqliteDriverLoader.js';
import { SqlitePersistence } from '../../persistence/SqlitePersistence.js';
import {
	initializeOrValidateSqliteV2,
	SQLITE_V2_SCHEMA_DDL,
} from '../../persistence/SqliteSchemaV2.js';
import { createTestThought } from '../helpers/factories.js';

// Startup cases for both SQLite drivers. NativeSqliteConformance runs them in Node with
// better-sqlite3, BunSqlitePersistence runs them in a Bun process with bun:sqlite.

type Intercept = (sql: string) => string;
type StartupScenario = {
	readonly run: (root: string) => Promise<unknown>;
	readonly expected: unknown;
};

const SESSION = asSessionId('startup');
const SHORT_BUSY_TIMEOUT = 'busy_timeout = 20';
const OTHER_APPLICATION = "CREATE TABLE notes (value TEXT); INSERT INTO notes VALUES ('kept');";
const OTHER_CONTENT =
	'SELECT (SELECT group_concat(name) FROM sqlite_master) AS objects, value FROM notes';

/** Starts the backend and shows `intercept` each command first, so a rival can act at that point. */
export async function startIntercepted(
	Database: SqliteDatabaseConstructor,
	options: { readonly dbPath: string; readonly enableWAL?: boolean },
	intercept: Intercept
): Promise<SqlitePersistence> {
	class InterceptedDatabase implements SqliteDatabase {
		private readonly _inner: SqliteDatabase;
		constructor(path: string) {
			this._inner = new Database(path);
		}
		get inTransaction() {
			return this._inner.inTransaction;
		}
		exec(sql: string) {
			this._inner.exec(intercept(sql));
		}
		prepare(sql: string) {
			return this._inner.prepare(intercept(sql));
		}
		pragma(source: string) {
			return this._inner.pragma(intercept(source));
		}
		close() {
			this._inner.close();
		}
	}
	return SqlitePersistence.create(options, {
		isBun: () => false,
		importBunSqlite: () => Promise.reject(new TypeError('the wrapped driver is used instead')),
		importBetterSqlite3: async () => ({ default: InterceptedDatabase }),
	});
}

async function saveAndLoad(backend: SqlitePersistence): Promise<unknown> {
	await backend.saveThoughtForSession(
		SESSION,
		createTestThought({ id: 'started', session_id: SESSION })
	);
	const history = await backend.loadHistoryForSession(SESSION);
	await backend.close();
	return history.map(({ id }) => id);
}

async function failureCode(start: Promise<SqlitePersistence>): Promise<unknown> {
	try {
		await (await start).close();
	} catch (error) {
		if (error instanceof Error && 'code' in error) return error.code;
		throw error;
	}
	return 'started';
}

function inspect(Database: SqliteDatabaseConstructor, dbPath: string, sql: string): unknown {
	const database = new Database(dbPath);
	try {
		return { journal: database.pragma('journal_mode'), rows: database.prepare(sql).all() };
	} finally {
		database.close();
	}
}

async function loseSchemaRace(
	root: string,
	rivalWork: (rival: SqliteDatabase, dbPath: string) => void
) {
	const dbPath = join(root, 'history.db');
	const Database = await loadSqliteDatabaseConstructor(dbPath);
	const commands: string[] = [];
	const start = startIntercepted(Database, { dbPath }, (sql) => {
		if (sql === 'BEGIN IMMEDIATE' && !commands.includes(sql)) {
			const rival = new Database(dbPath);
			rivalWork(rival, dbPath);
			rival.close();
		}
		commands.push(sql);
		return sql;
	});
	return { Database, dbPath, commands, start };
}

/** Holds a lock from a rival connection from the first WAL switch until `releaseAt` is executed. */
async function startWhileLocked(root: string, lock: readonly string[], releaseAt?: string) {
	const dbPath = join(root, 'history.db');
	const Database = await loadSqliteDatabaseConstructor(dbPath);
	const rival = new Database(dbPath);
	let switches = 0;
	const release = () => {
		if (rival.inTransaction) rival.exec('COMMIT');
	};
	const start = startIntercepted(Database, { dbPath }, (sql) => {
		if (sql === releaseAt) release();
		if (sql === 'journal_mode = WAL' && ++switches === 1) {
			for (const statement of lock) rival.exec(statement);
		}
		return sql.startsWith('busy_timeout') ? SHORT_BUSY_TIMEOUT : sql;
	});
	const outcome = await failureCode(start);
	release();
	rival.close();
	const { journal } = inspect(Database, dbPath, 'SELECT 1') as { journal: unknown };
	const laterStart = await saveAndLoad(await SqlitePersistence.create({ dbPath }));
	return { outcome, switches, journal, laterStart };
}

const DELETE_JOURNAL = [{ journal_mode: 'delete' }];
const WAL_JOURNAL = [{ journal_mode: 'wal' }];

export const STARTUP_SCENARIOS: Readonly<Record<string, StartupScenario>> = {
	'creates a missing directory': {
		run: async (root) =>
			saveAndLoad(
				await SqlitePersistence.create({ dbPath: join(root, 'missing', 'nested', 'history.db') })
			),
		expected: ['started'],
	},
	'keeps an in-memory database off the disk': {
		run: async () => {
			const names = ['', ':memory:', ' :memory: '];
			const histories = [];
			for (const dbPath of names) {
				histories.push(await saveAndLoad(await SqlitePersistence.create({ dbPath })));
			}
			return { histories, files: names.filter((name) => existsSync(name)) };
		},
		expected: { histories: [['started'], ['started'], ['started']], files: [] },
	},
	'leaves the database of another application unchanged': {
		run: async (root) => {
			const dbPath = join(root, 'history.db');
			const Database = await loadSqliteDatabaseConstructor(dbPath);
			const other = new Database(dbPath);
			other.exec(OTHER_APPLICATION);
			other.close();
			const before = await readFile(dbPath);
			const code = await failureCode(SqlitePersistence.create({ dbPath }));
			return {
				code,
				unchanged: before.equals(await readFile(dbPath)),
				...(inspect(Database, dbPath, OTHER_CONTENT) as object),
			};
		},
		expected: {
			code: 'PERSISTENCE_COMPATIBILITY',
			unchanged: true,
			journal: DELETE_JOURNAL,
			rows: [{ objects: 'notes', value: 'kept' }],
		},
	},
	'leaves a file that is no database unchanged': {
		run: async (root) => {
			const dbPath = join(root, 'history.db');
			const content = 'not a database\n'.repeat(100);
			await writeFile(dbPath, content);
			const code = await failureCode(SqlitePersistence.create({ dbPath }));
			return { code, unchanged: (await readFile(dbPath, 'utf8')) === content };
		},
		expected: { code: 'PERSISTENCE_COMPATIBILITY', unchanged: true },
	},
	'refuses a database that was cut off and leaves it unchanged': {
		run: async (root) => {
			const outcomes = [];
			for (const pages of [1, 2, 6]) {
				const dbPath = join(root, `cut-${pages}.db`);
				await saveAndLoad(await SqlitePersistence.create({ dbPath }));
				await truncate(dbPath, pages * 4096);
				const before = await readFile(dbPath);
				const code = await failureCode(SqlitePersistence.create({ dbPath }));
				outcomes.push({ code, unchanged: before.equals(await readFile(dbPath)) });
			}
			return outcomes;
		},
		expected: Array(3).fill({ code: 'PERSISTENCE_COMPATIBILITY', unchanged: true }),
	},
	'validates the schema of the process that created it first': {
		run: async (root) => {
			const { commands, start } = await loseSchemaRace(root, initializeOrValidateSqliteV2);
			const history = await saveAndLoad(await start);
			return { history, createdTwice: commands.includes(SQLITE_V2_SCHEMA_DDL) };
		},
		expected: { history: ['started'], createdTwice: false },
	},
	'rejects an incompatible schema that was created first': {
		run: async (root) => {
			const { Database, dbPath, start } = await loseSchemaRace(root, (rival) =>
				rival.exec(OTHER_APPLICATION)
			);
			const code = await failureCode(start);
			return { code, ...(inspect(Database, dbPath, OTHER_CONTENT) as object) };
		},
		expected: {
			code: 'PERSISTENCE_COMPATIBILITY',
			journal: DELETE_JOURNAL,
			rows: [{ objects: 'notes', value: 'kept' }],
		},
	},
	'retries the WAL switch once a busy writer is done': {
		run: (root) => startWhileLocked(root, ['BEGIN IMMEDIATE'], 'BEGIN EXCLUSIVE'),
		expected: { outcome: 'started', switches: 2, journal: WAL_JOURNAL, laterStart: ['started'] },
	},
	'reports a writer that never releases its lock': {
		run: (root) => startWhileLocked(root, ['BEGIN IMMEDIATE']),
		expected: {
			outcome: 'SQLITE_BUSY',
			switches: 1,
			journal: DELETE_JOURNAL,
			laterStart: ['started'],
		},
	},
	'reports a reader that never releases its lock': {
		run: (root) => startWhileLocked(root, ['BEGIN', 'SELECT * FROM schema_version']),
		expected: {
			outcome: 'SQLITE_BUSY',
			switches: 1,
			journal: DELETE_JOURNAL,
			laterStart: ['started'],
		},
	},
};
