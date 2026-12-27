import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createBunSqliteDatabaseConstructor } from '../../persistence/BunSqliteDriver.js';

const constants = {
	SQLITE_OPEN_READONLY: 1,
	SQLITE_OPEN_READWRITE: 2,
	SQLITE_OPEN_CREATE: 4,
};
const statement = {
	run: vi.fn(() => ({ changes: 2, lastInsertRowid: 9n })),
	get: vi.fn<(...params: readonly unknown[]) => unknown>(() => null),
	all: vi.fn<(...params: readonly unknown[]) => unknown[]>(() => [{ value: 1 }]),
	finalize: vi.fn(),
};
const calls = {
	open: vi.fn(),
	prepare: vi.fn((_sql: string) => statement),
	exec: vi.fn(),
	close: vi.fn(),
};
class FakeDatabase {
	constructor(path: string, flags: number) {
		calls.open(path, flags);
	}
	inTransaction = true;
	prepare = calls.prepare;
	exec = calls.exec;
	close = calls.close;
}

function open(options?: { readonly?: boolean; fileMustExist?: boolean }) {
	const Database = createBunSqliteDatabaseConstructor({ Database: FakeDatabase, constants });
	return new Database('history.db', options);
}

describe('Bun SQLite adapter', () => {
	beforeEach(() => {
		vi.clearAllMocks();
		calls.prepare.mockImplementation(() => statement);
		statement.get.mockReturnValue(null);
	});

	it.each([
		[undefined, 6],
		[{ readonly: true }, 1],
		[{ fileMustExist: true }, 2],
		[{ readonly: true, fileMustExist: true }, 1],
		[{ readonly: false, fileMustExist: false }, 6],
	])('passes explicit flags for %j', (options, flags) => {
		open(options);
		expect(calls.open).toHaveBeenCalledWith('history.db', flags);
	});

	it('derives flags from the supplied module constants', () => {
		const Database = createBunSqliteDatabaseConstructor({
			Database: FakeDatabase,
			constants: { SQLITE_OPEN_READONLY: 8, SQLITE_OPEN_READWRITE: 16, SQLITE_OPEN_CREATE: 32 },
		});
		new Database('custom.db');
		expect(calls.open).toHaveBeenCalledWith('custom.db', 48);
	});

	it('executes pragma SQL and returns its rows', () => {
		expect(open().pragma('journal_mode = WAL')).toEqual([{ value: 1 }]);
		expect(calls.prepare).toHaveBeenCalledWith('PRAGMA journal_mode = WAL');
		expect(statement.all).toHaveBeenCalledWith();
	});

	it('normalizes a missing row to undefined and forwards bindings', () => {
		expect(open().prepare('SELECT ?').get(7)).toBeUndefined();
		expect(statement.get).toHaveBeenCalledWith(7);
	});

	it('preserves SQL NULL columns', () => {
		statement.get.mockReturnValue({ value: null });
		expect(open().prepare('SELECT NULL').get()).toEqual({ value: null });
	});

	it('returns the run result and forwards bindings', () => {
		expect(open().prepare('INSERT').run('value', null)).toEqual({
			changes: 2,
			lastInsertRowid: 9n,
		});
		expect(statement.run).toHaveBeenCalledWith('value', null);
	});

	it('passes all rows and bindings through unchanged', () => {
		expect(open().prepare('SELECT ?').all(3)).toEqual([{ value: 1 }]);
		expect(statement.all).toHaveBeenCalledWith(3);
	});

	it('passes multi-statement exec through', () => {
		open().exec('BEGIN IMMEDIATE; COMMIT;');
		expect(calls.exec).toHaveBeenCalledWith('BEGIN IMMEDIATE; COMMIT;');
	});

	it('passes the transaction state of the connection through', () => {
		expect(open().inTransaction).toBe(true);
	});

	it('closes the underlying database and asks it to report a failure', () => {
		open().close();
		expect(calls.close).toHaveBeenCalledExactlyOnceWith(true);
	});

	it('finalizes every prepared statement before the connection closes', () => {
		const statements = ['SELECT 1', 'SELECT 2'].map((sql) => ({
			...statement,
			sql,
			finalize: vi.fn(),
		}));
		calls.prepare.mockImplementation(
			(sql) => statements.find((candidate) => candidate.sql === sql) ?? statement
		);
		const database = open();
		for (const { sql } of statements) database.prepare(sql).all();
		expect(statements.map(({ finalize }) => finalize.mock.calls.length)).toEqual([0, 0]);
		database.close();
		const closedAt = calls.close.mock.invocationCallOrder[0];
		for (const { finalize } of statements) {
			expect(finalize).toHaveBeenCalledOnce();
			expect(finalize.mock.invocationCallOrder[0]).toBeLessThan(closedAt ?? 0);
		}
	});

	it('keeps one statement per SQL text, so open statements stay bounded', () => {
		const database = open();
		for (let index = 0; index < 100; index++) database.prepare('SELECT ?').all(index);
		expect(calls.prepare).toHaveBeenCalledOnce();
		expect(statement.all).toHaveBeenLastCalledWith(99);
		database.close();
		expect(statement.finalize).toHaveBeenCalledOnce();
	});

	it('finalizes a pragma statement once its rows are read', () => {
		open().pragma('synchronous = NORMAL');
		expect(statement.finalize).toHaveBeenCalledOnce();
		expect(statement.finalize.mock.invocationCallOrder[0]).toBeGreaterThan(
			statement.all.mock.invocationCallOrder[0] ?? Infinity
		);
	});

	it('finalizes a pragma statement that fails', () => {
		const failure = new Error('database is locked');
		statement.all.mockImplementationOnce(() => {
			throw failure;
		});
		expect(() => open().pragma('journal_mode = WAL')).toThrow(failure);
		expect(statement.finalize).toHaveBeenCalledOnce();
	});

	it('reports a close failure and accepts a repeated close', () => {
		const failure = new Error('disk I/O error');
		calls.close.mockImplementationOnce(() => {
			throw failure;
		});
		const database = open();
		database.prepare('SELECT 1').all();
		expect(() => database.close()).toThrow(failure);
		expect(() => database.close()).not.toThrow();
		expect(statement.finalize).toHaveBeenCalledOnce();
	});

	it('does not reuse a finalized statement after close', () => {
		const database = open();
		database.prepare('SELECT 1').all();
		database.close();
		const failure = new RangeError('Cannot use a closed database');
		calls.prepare.mockImplementationOnce(() => {
			throw failure;
		});
		expect(() => database.prepare('SELECT 1')).toThrow(failure);
	});
});
