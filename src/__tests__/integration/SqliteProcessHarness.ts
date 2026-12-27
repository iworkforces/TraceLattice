import { execFile, spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { constants, setPriority } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const runFile = promisify(execFile);
const fixtureScript = fileURLToPath(new URL('./sqlite-process.fixture.mjs', import.meta.url));
const sourceHooks = new URL('./typescript-source.hooks.mjs', import.meta.url).href;
const LIMITS = { timeout: 25_000, killSignal: 'SIGKILL' } as const;
const RUNTIMES = {
	bun: { command: 'bun', args: [fixtureScript] },
	node: { command: process.execPath, args: ['--import', sourceHooks, fixtureScript] },
} as const;

export type SqliteRuntimeName = keyof typeof RUNTIMES;
export type SqliteStart = { readonly dbPath: string; readonly enableWAL: boolean };

/** Tests that need the real `bun:sqlite` driver run it in a Bun process and skip without Bun. */
export const BUN_AVAILABLE = spawnSync('bun', ['--version']).status === 0;

export async function runBunSqliteProcess(
	mode: string,
	configuration: Readonly<Record<string, unknown>>
): Promise<unknown> {
	const { stdout } = await runFile(
		RUNTIMES.bun.command,
		[...RUNTIMES.bun.args, mode, JSON.stringify(configuration)],
		LIMITS
	);
	return JSON.parse(stdout);
}

export const CONCURRENT_PROCESSES = 12;

/** Ends a group of processes that hangs. A busy machine needs many times the usual few seconds. */
const CONCURRENT_LIMIT_MS = 170_000;
/** For a test that calls `startTogether`: leaves room to report a process that was ended. */
export const CONCURRENT_TEST_TIMEOUT_MS = CONCURRENT_LIMIT_MS + 10_000;

function spawnStarter(runtime: SqliteRuntimeName, root: string, name: string) {
	const { command, args } = RUNTIMES[runtime];
	const child = spawn(command, [...args, 'concurrent-starts', JSON.stringify({ name })], {
		...LIMITS,
		timeout: CONCURRENT_LIMIT_MS,
		env: { ...process.env, TRANSPILED_SOURCE_DIR: root },
	});
	// A group of busy processes must not starve the timing of tests that run beside it. At the lowest
	// priority it would itself starve on a busy machine.
	if (child.pid !== undefined) setPriority(child.pid, constants.priority.PRIORITY_BELOW_NORMAL);
	const exited = once(child, 'exit');
	const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
	let stderr = '';
	child.stderr.setEncoding('utf8').on('data', (chunk: string) => (stderr += chunk));
	return {
		async nextReport(): Promise<unknown> {
			const line = await lines.next();
			if (line.done) {
				const [code, signal] = await exited;
				throw new Error(`SQLite process ended without a report (${signal ?? code}): ${stderr}`);
			}
			return JSON.parse(line.value);
		},
		start(options: SqliteStart): void {
			child.stdin.write(`${JSON.stringify(options)}\n`);
		},
		async stop(): Promise<unknown> {
			child.stdin.end();
			const [code] = await exited;
			return code;
		},
	};
}

/**
 * Starts the backend in `CONCURRENT_PROCESSES` separate processes at the same moment, once per
 * entry of `starts`. Each process saves and loads its own thought and closes before the next round
 * begins. Returns the reports of every round in process order.
 *
 * The first process starts alone and leaves its transpiled source in `root` for the others.
 */
export async function startTogether(
	runtime: SqliteRuntimeName,
	root: string,
	starts: readonly SqliteStart[]
): Promise<unknown[][]> {
	const children: ReturnType<typeof spawnStarter>[] = [];
	const rounds: unknown[][] = [];
	try {
		for (let index = 0; index < CONCURRENT_PROCESSES; index++) {
			children.push(spawnStarter(runtime, root, `process-${index}`));
			if (index === 0) await children[0]?.nextReport();
		}
		await Promise.all(children.slice(1).map((child) => child.nextReport()));
		for (const options of starts) {
			for (const child of children) child.start(options);
			rounds.push(await Promise.all(children.map((child) => child.nextReport())));
		}
	} finally {
		await Promise.all(children.map((child) => child.stop()));
	}
	return rounds;
}

const CONCURRENT_ROUNDS = 20;

/** The rounds for one WAL setting, each on a path whose directories do not exist yet. */
function concurrentRounds(root: string, enableWAL: boolean): SqliteStart[] {
	return Array.from({ length: CONCURRENT_ROUNDS }, (_, round) => ({
		dbPath: join(root, enableWAL ? 'wal' : 'no-wal', `round-${round}`, 'history.db'),
		enableWAL,
	}));
}

/** Every round with WAL on and then with WAL off. One group of processes runs all of them. */
export function concurrentStarts(root: string): SqliteStart[] {
	return [true, false].flatMap((enableWAL) => concurrentRounds(root, enableWAL));
}

/** What `startTogether` returns when every process loaded the thought it saved in every round. */
export const EVERY_START_SUCCEEDED = Array.from({ length: 2 * CONCURRENT_ROUNDS }, () =>
	Array.from({ length: CONCURRENT_PROCESSES }, (_, index) => [`process-${index}`])
);
