import { execFile, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const runFile = promisify(execFile);
const fixtureScript = fileURLToPath(new URL('./sqlite-process.fixture.mjs', import.meta.url));
const PROCESS_TIMEOUT_MS = 20_000;

/** Tests that need the real `bun:sqlite` driver run it in a Bun process and skip without Bun. */
export const BUN_AVAILABLE = spawnSync('bun', ['--version']).status === 0;

export async function runBunSqliteProcess(
	mode: string,
	configuration: Readonly<Record<string, unknown>>
): Promise<unknown> {
	const { stdout } = await runFile('bun', [fixtureScript, mode, JSON.stringify(configuration)], {
		timeout: PROCESS_TIMEOUT_MS,
		killSignal: 'SIGKILL',
	});
	return JSON.parse(stdout);
}
