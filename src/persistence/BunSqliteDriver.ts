import type { SqliteDatabase, SqliteDatabaseConstructor, SqliteStatement } from './SqliteDriver.js';

interface BunSqliteStatement extends SqliteStatement {
	finalize(): void;
}

interface BunSqliteConnection extends Omit<SqliteDatabase, 'pragma' | 'prepare' | 'close'> {
	prepare(sql: string): BunSqliteStatement;
	close(throwOnError: boolean): void;
}

export interface BunSqliteModule {
	readonly Database: new (path: string, flags: number) => BunSqliteConnection;
	readonly constants: {
		readonly SQLITE_OPEN_READONLY: number;
		readonly SQLITE_OPEN_READWRITE: number;
		readonly SQLITE_OPEN_CREATE: number;
	};
}

export function createBunSqliteDatabaseConstructor(
	module: BunSqliteModule
): SqliteDatabaseConstructor {
	return class BunSqliteDatabase implements SqliteDatabase {
		private readonly _database: BunSqliteConnection;
		// Bun keeps the connection open while a statement lives, so close() must reach every one.
		private readonly _statements = new Map<string, BunSqliteStatement>();

		constructor(
			path: string,
			options?: { readonly readonly?: boolean; readonly fileMustExist?: boolean }
		) {
			const { SQLITE_OPEN_READONLY, SQLITE_OPEN_READWRITE, SQLITE_OPEN_CREATE } = module.constants;
			const flags = options?.readonly
				? SQLITE_OPEN_READONLY
				: SQLITE_OPEN_READWRITE | (options?.fileMustExist ? 0 : SQLITE_OPEN_CREATE);
			this._database = new module.Database(path, flags);
		}

		get inTransaction(): boolean {
			return this._database.inTransaction;
		}

		exec(sql: string): void {
			this._database.exec(sql);
		}

		prepare(sql: string): SqliteStatement {
			const statement = this._statements.get(sql) ?? this._database.prepare(sql);
			this._statements.set(sql, statement);
			return {
				run: (...params) => {
					const { changes, lastInsertRowid } = statement.run(...params);
					return { changes, lastInsertRowid };
				},
				get: (...params) => statement.get(...params) ?? undefined,
				all: (...params) => statement.all(...params),
			};
		}

		pragma(source: string): unknown {
			const statement = this._database.prepare(`PRAGMA ${source}`);
			try {
				return statement.all();
			} finally {
				statement.finalize();
			}
		}

		close(): void {
			for (const statement of this._statements.values()) statement.finalize();
			this._statements.clear();
			this._database.close(true);
		}
	};
}
