import { join } from 'node:path';
import { asBranchId, asSessionId, asThoughtId } from '../../contracts/ids.js';
import { loadSqliteDatabaseConstructor } from '../../persistence/SqliteDriverLoader.js';
import { SqlitePersistence } from '../../persistence/SqlitePersistence.js';
import { createTestThought } from '../helpers/factories.js';
import { startIntercepted } from './SqliteStartupScenarios.js';

const SESSION = asSessionId('saves');
const BRANCH = asBranchId('saves-branch');

function sessionThought(id: string, confidence = 0.5) {
	return createTestThought({ id, session_id: SESSION, confidence });
}

/**
 * Saves on the real driver of this runtime and reports how often the history of the session was
 * read for each step. It has to be read again only after another connection has committed.
 */
export async function reportHistoryReads(root: string, enableWAL: boolean): Promise<unknown> {
	const dbPath = join(root, 'history.db');
	const Database = await loadSqliteDatabaseConstructor(dbPath);
	let reads = 0;
	const backend = await startIntercepted(Database, { dbPath, enableWAL }, (sql) => {
		if (sql.startsWith('SELECT data FROM thoughts')) reads++;
		return sql;
	});
	const report: Record<string, unknown> = {};
	const step = async (name: string, write: () => Promise<void>) => {
		reads = 0;
		const outcome = await write().then(
			() => 'stored',
			(error: unknown) => String(error)
		);
		report[name] = [outcome.includes('duplicate') ? 'duplicate' : outcome, reads];
	};
	const save = (id: string, confidence?: number) => () =>
		backend.saveThoughtForSession(SESSION, sessionThought(id, confidence));

	await step('first save', save('first'));
	await step('second save', save('second'));
	await step('branch', () =>
		backend.saveBranchForSession(SESSION, BRANCH, [sessionThought('second')])
	);
	await step('backtrack', () =>
		backend.saveBacktrackForSession(
			SESSION,
			{ ...sessionThought('back'), thought_type: 'backtrack', backtrack_target: 1 },
			asThoughtId('second')
		)
	);
	await backend.saveEdges(SESSION, []);
	await step('after own commits', save('third'));
	const rival = await SqlitePersistence.create({ dbPath, enableWAL });
	await rival.saveThoughtForSession(SESSION, sessionThought('rival'));
	await step('id of a rival commit', save('rival', 0.9));
	await step('after the rejected save', save('fourth'));
	await step('without another commit', save('fifth'));
	const history = (await rival.loadHistoryForSession(SESSION)).map(({ id }) => id);
	await rival.close();
	await backend.close();
	return { ...report, history };
}

export const EXPECTED_HISTORY_READS = {
	'first save': ['stored', 1],
	'second save': ['stored', 0],
	branch: ['stored', 0],
	backtrack: ['stored', 0],
	'after own commits': ['stored', 0],
	'id of a rival commit': ['duplicate', 1],
	'after the rejected save': ['stored', 1],
	'without another commit': ['stored', 0],
	history: ['first', 'second', 'back', 'third', 'rival', 'fourth', 'fifth'],
};
