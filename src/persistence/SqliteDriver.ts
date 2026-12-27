export interface SqliteRunResult {
	readonly changes: number;
	readonly lastInsertRowid: number | bigint;
}

export interface SqliteStatement {
	run(...params: readonly unknown[]): SqliteRunResult;
	get(...params: readonly unknown[]): unknown;
	all(...params: readonly unknown[]): unknown[];
}

export interface SqliteDatabase {
	readonly inTransaction: boolean;
	exec(sql: string): void;
	prepare(sql: string): SqliteStatement;
	close(): void;
	pragma(pragma: string): unknown;
}

export type SqliteDatabaseConstructor = new (
	path: string,
	options?: { readonly readonly?: boolean; readonly fileMustExist?: boolean }
) => SqliteDatabase;

type SqliteBeginStatement = 'BEGIN' | 'BEGIN IMMEDIATE' | 'BEGIN EXCLUSIVE';

/** Skips the rollback when SQLite already did it, as it does for example on a full disk. */
function rollBackOpenTransaction(database: SqliteDatabase): unknown[] {
	try {
		if (database.inTransaction) database.exec('ROLLBACK');
		return [];
	} catch (error) {
		return [error];
	}
}

function runTransaction<T>(
	database: SqliteDatabase,
	beginStatement: SqliteBeginStatement,
	operation: () => T
): T {
	database.exec(beginStatement);
	try {
		const result = operation();
		database.exec('COMMIT');
		return result;
	} catch (error) {
		const rollbackErrors = rollBackOpenTransaction(database);
		if (rollbackErrors.length === 0) throw error;
		throw new AggregateError(
			[error, ...rollbackErrors],
			'SQLite operation and rollback both failed',
			{ cause: error }
		);
	}
}

export function runSqliteTransaction<T>(database: SqliteDatabase, operation: () => T): T {
	return runTransaction(database, 'BEGIN IMMEDIATE', operation);
}

export function runSqliteReadTransaction<T>(database: SqliteDatabase, operation: () => T): T {
	return runTransaction(database, 'BEGIN', operation);
}

export function sqliteErrorCode(error: unknown): string | undefined {
	if (!(error instanceof Error) || !('code' in error)) return undefined;
	return typeof error.code === 'string' ? error.code : undefined;
}

const WAL_SWITCH_ATTEMPTS = 20;

/**
 * Switches the database to write-ahead logging.
 *
 * SQLite can report a busy database at once here, whatever the busy timeout is. Every retry
 * therefore takes the exclusive lock first, which does wait up to that timeout. A lock that is
 * never released fails there.
 */
export function enableSqliteWal(database: SqliteDatabase): void {
	for (let attempt = 1; ; attempt++) {
		try {
			database.pragma('journal_mode = WAL');
			return;
		} catch (error) {
			const busy = sqliteErrorCode(error)?.startsWith('SQLITE_BUSY') === true;
			if (!busy || attempt === WAL_SWITCH_ATTEMPTS) throw error;
		}
		runTransaction(database, 'BEGIN EXCLUSIVE', () => undefined);
	}
}
