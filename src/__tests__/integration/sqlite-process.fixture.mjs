import { fstatSync, readdirSync, statSync } from 'node:fs';
import { copyFile } from 'node:fs/promises';
import { createInterface } from 'node:readline';
import { asSessionId } from '../../contracts/ids.js';
import { runSqliteReadTransaction } from '../../persistence/SqliteDriver.js';
import { loadSqliteDatabaseConstructor } from '../../persistence/SqliteDriverLoader.js';
import { SqlitePersistence } from '../../persistence/SqlitePersistence.js';
import { createTestThought } from '../helpers/factories.js';
import { reportHistoryReads } from './SqliteSaveScenario.js';
import { STARTUP_SCENARIOS } from './SqliteStartupScenarios.js';

// Runs SqlitePersistence from source in a process of its own, on the driver of that runtime.
// Usage: <mode> <JSON configuration>. Reports are JSON lines and the only output on stdout.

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

function fileIdentity(read) {
	try {
		const { dev, ino } = read();
		return `${dev}:${ino}`;
	} catch (error) {
		// A side file may not exist, and the directory listing holds its own closed descriptor.
		if (error.code === 'ENOENT' || error.code === 'EBADF') return undefined;
		throw error;
	}
}

/** Counts the descriptors this process holds on the database and its WAL side files. */
function countDescriptors(dbPath) {
	const files = ['', '-wal', '-shm'].map((suffix) => fileIdentity(() => statSync(dbPath + suffix)));
	const descriptors = readdirSync('/dev/fd').map((fd) => fileIdentity(() => fstatSync(Number(fd))));
	return descriptors.filter((file) => file !== undefined && files.includes(file)).length;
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
	async 'closed-copy'({ dbPath, copyPath, records }) {
		const { sessionId, history, branches, edges, summaries } = records;
		const backend = await SqlitePersistence.create({ dbPath });
		for (const thought of history) await backend.saveThoughtForSession(sessionId, thought);
		for (const { branchId, thoughts } of branches)
			await backend.saveBranchForSession(sessionId, branchId, thoughts);
		await backend.saveEdges(sessionId, edges);
		await backend.saveSummaries(sessionId, summaries);
		await backend.close();
		await copyFile(dbPath, copyPath);
		const copy = await SqlitePersistence.create({ dbPath: copyPath });
		const copied = await copy.loadAllSessionsForRestore();
		await copy.close();
		return {
			copied,
			healthyAfterClose: await backend.healthy(),
			saveAfterClose: await rejection(() => backend.saveThoughtForSession(sessionId, history[0])),
			loadAfterClose: await rejection(() => backend.loadHistoryForSession(sessionId)),
			listAfterClose: await rejection(() => backend.listSessions()),
			secondClose: await backend.close().then(() => 'closed'),
		};
	},
	async 'reopen-cycles'({ dbPath, cycles, sessionId, thought }) {
		const openWhileInUse = [];
		const descriptorsAfterClose = [];
		for (let cycle = 0; cycle < cycles; cycle++) {
			const backend = await SqlitePersistence.create({ dbPath });
			await backend.saveThoughtForSession(sessionId, { ...thought, id: `${thought.id}-${cycle}` });
			await backend.loadHistoryForSession(sessionId);
			openWhileInUse.push(countDescriptors(dbPath) > 0);
			await backend.close();
			descriptorsAfterClose.push(countDescriptors(dbPath));
		}
		return { openWhileInUse, descriptorsAfterClose };
	},
	/** Waits until all modules are loaded, then starts the backend once per line on stdin. */
	async 'concurrent-starts'({ name }) {
		const session = asSessionId(name);
		const thought = createTestThought({ id: name, session_id: session });
		const start = async (options) => {
			const backend = await SqlitePersistence.create(options);
			await backend.saveThoughtForSession(session, thought);
			const history = await backend.loadHistoryForSession(session);
			await backend.close();
			return history.map(({ id }) => id);
		};
		process.stdout.write('"ready"\n');
		for await (const line of createInterface({ input: process.stdin })) {
			const report = await start(JSON.parse(line)).catch(describeError);
			process.stdout.write(`${JSON.stringify(report)}\n`);
		}
		return 'done';
	},
	async 'history-reads'({ root, enableWAL }) {
		return reportHistoryReads(root, enableWAL);
	},
	async startup({ scenario, root }) {
		return STARTUP_SCENARIOS[scenario].run(root);
	},
};

const [mode, configuration] = process.argv.slice(2);
process.stdout.write(JSON.stringify(await modes[mode](JSON.parse(configuration))));
