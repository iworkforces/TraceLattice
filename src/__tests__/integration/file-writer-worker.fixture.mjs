import { once } from 'node:events';
import { parentPort, workerData } from 'node:worker_threads';
import { asSessionId } from '../../contracts/ids.js';
import { FilePersistence } from '../../persistence/FilePersistence.js';

// Opens the File backend from source in a worker thread, reports what happened and holds the lock
// until the parent sends a message. Node needs `--import typescript-source.hooks.mjs` for this.

const { dataDir, sessionId } = workerData;

async function open() {
	try {
		return await FilePersistence.create({ dataDir });
	} catch (error) {
		return { code: error.code, message: error.message };
	}
}

const opened = await open();
if (opened instanceof FilePersistence) {
	const released = once(parentPort, 'message');
	const history = await opened.loadHistoryForSession(asSessionId(sessionId));
	parentPort.postMessage({ history: history.map(({ thought }) => thought) });
	await released;
	await opened.close();
} else {
	parentPort.postMessage(opened);
}
