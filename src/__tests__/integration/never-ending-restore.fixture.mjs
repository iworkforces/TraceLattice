// Preloaded into the built CLI with `node --import`: the File backend never gets the answer to its read
// of the snapshot, so initialization cannot end. A FIFO would not do here, because Node's process.exit()
// waits for a read that blocks a worker thread.
import fs from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';

const { readFile } = fs;
fs.readFile = (path, ...rest) => {
	if (!String(path).endsWith('snapshot.json')) return readFile(path, ...rest);
	process.stderr.write('restore held\n');
	// An unfinished read keeps a process alive, which a promise alone does not.
	setInterval(() => undefined, 60_000);
	return new Promise(() => undefined);
};
syncBuiltinESMExports();
