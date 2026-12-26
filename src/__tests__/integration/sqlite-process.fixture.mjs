import { runSqliteReadTransaction } from '../../persistence/SqliteDriver.js';
import { loadSqliteDatabaseConstructor } from '../../persistence/SqliteDriverLoader.js';
import { SqlitePersistence } from '../../persistence/SqlitePersistence.js';

// Runs SqlitePersistence from source in a process of its own, on the driver of that runtime.
// Usage: <mode> <JSON configuration>. The report is the only output on stdout.

function describeError(error) {
	return {
		name: error.name,
		code: error.code,
		message: error.message,
		...(error.cause === undefined ? {} : { cause: describeError(error.cause) }),
	};
}

async function rejection(operation) {
	try {
		await operation();
	} catch (error) {
		return describeError(error);
	}
	throw new Error('the operation was expected to fail');
}

async function openRaw(dbPath) {
	const Database = await loadSqliteDatabaseConstructor(dbPath);
	const database = new Database(dbPath);
	return { database, backend: SqlitePersistence.createWithDatabase(database, {}, dbPath) };
}

const modes = {
	async 'full-database'({ dbPath, sessionId, thought, oversized }) {
		const { database, backend } = await openRaw(dbPath);
		const [{ page_count: pages }] = database.pragma('page_count');
		database.pragma(`max_page_count = ${pages + 2}`);
		const failure = await rejection(() => backend.saveThoughtForSession(sessionId, oversized));
		const inTransaction = database.inTransaction;
		await backend.saveThoughtForSession(sessionId, thought);
		const readFailure = await rejection(async () =>
			runSqliteReadTransaction(database, () => {
				throw new Error('read failed');
			})
		);
		const history = await backend.loadHistoryForSession(sessionId);
		await backend.close();
		return { failure, inTransaction, readFailure, history };
	},
};

const [mode, configuration] = process.argv.slice(2);
process.stdout.write(JSON.stringify(await modes[mode](JSON.parse(configuration))));
