import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { type FileHandle, open, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it } from 'vitest';
import type { HealthCheckResult } from '../../health/HealthChecker.js';
import { INITIALIZE_PARAMS, postJson, postThought } from './ProtocolHarness.js';
import {
	cleanupShutdownFixtures,
	closeServer,
	createTemporaryDirectory,
	listenOnEphemeralPort,
	type RunningProcess,
	sendThought,
	spawnCli,
	stopChild,
	withDeadline,
} from './ShutdownContractHarness.js';

const retention = {
	TRACELATTICE_STREAMABLE_HTTP_MAX_SESSIONS: '1',
	TRACELATTICE_STREAMABLE_HTTP_SESSION_IDLE_TIMEOUT_MS: '300',
	TRACELATTICE_STREAMABLE_HTTP_SESSION_SWEEP_INTERVAL_MS: '50',
};
// Capacity is asserted between two requests, so the first session must outlive any delay between them.
const capacityRetention = {
	...retention,
	TRACELATTICE_STREAMABLE_HTTP_SESSION_IDLE_TIMEOUT_MS: '600000',
};
const initializeRequest = {
	jsonrpc: '2.0',
	id: 1,
	method: 'initialize',
	params: INITIALIZE_PARAMS,
};

afterEach(async () => {
	await cleanupShutdownFixtures();
}, 30_000);

async function cliEnvironment() {
	const reservation = createServer();
	const port = await listenOnEphemeralPort(reservation);
	await closeServer(reservation);
	const directory = await createTemporaryDirectory('tracelattice-cli-retention-');
	const configPath = join(directory, 'config.json');
	await writeFile(configPath, '{}');
	return {
		port,
		env: {
			TRACELATTICE_CONFIG: configPath,
			TRACELATTICE_TRANSPORT_TYPE: 'streamable-http',
			TRACELATTICE_STREAMABLE_HTTP_HOST: '127.0.0.1',
			TRACELATTICE_STREAMABLE_HTTP_PORT: String(port),
			TRACELATTICE_STREAMABLE_HTTP_MAX_SESSIONS: undefined,
			TRACELATTICE_STREAMABLE_HTTP_SESSION_IDLE_TIMEOUT_MS: undefined,
			TRACELATTICE_STREAMABLE_HTTP_SESSION_SWEEP_INTERVAL_MS: undefined,
			TRACELATTICE_STREAMABLE_HTTP_STATEFUL: undefined,
			TRACELATTICE_SHUTDOWN_DEADLINE_MS: undefined,
		},
	};
}

async function startHttpCli(overrides: Readonly<NodeJS.ProcessEnv> = {}) {
	const { port, env } = await cliEnvironment();
	const running = spawnCli({ ...env, ...overrides });
	await withDeadline(running.waitForStderr('running on Streamable HTTP'), 5000, 'HTTP readiness');
	return { running, origin: `http://127.0.0.1:${port}` };
}

async function openSession(origin: string): Promise<string> {
	const response = await postJson(`${origin}/mcp`, initializeRequest);
	expect(response.status).toBe(200);
	const session = response.headers.get('mcp-session-id');
	if (session === null) throw new Error('Missing CLI transport session');
	return session;
}

// /health is answered ahead of the rate limiter and touches no session, so it can be asked until the
// sweep has run. Each request starts when the previous answer has arrived.
async function waitForNoSessions(origin: string): Promise<void> {
	const bound = AbortSignal.timeout(3000);
	let health: { sessions: number };
	do {
		bound.throwIfAborted();
		const response = await fetch(`${origin}/health`, { signal: AbortSignal.timeout(5000) });
		health = JSON.parse(await response.text());
	} while (health.sessions !== 0);
}

async function expectCleanExit(running: RunningProcess): Promise<void> {
	running.child.kill('SIGTERM');
	expect(await withDeadline(running.exited, 5000, 'valid CLI shutdown')).toEqual({
		code: 0,
		signal: null,
	});
	expect(running.stdout()).toBe('');
}

async function startReadyCli(persistence: 'disabled' | 'file') {
	const directory = await createTemporaryDirectory('tracelattice-cli-ready-');
	const dataDir = join(directory, 'data');
	const configPath = join(directory, 'config.json');
	await writeFile(
		configPath,
		JSON.stringify(
			persistence === 'file'
				? { persistence: { enabled: true, backend: 'file', options: { dataDir } } }
				: {}
		)
	);
	const { running, origin } = await startHttpCli({ TRACELATTICE_CONFIG: configPath });
	const ready = async () => {
		const response = await fetch(`${origin}/ready`, {
			signal: AbortSignal.timeout(5000),
		});
		const body: HealthCheckResult = JSON.parse(await response.text());
		return { status: response.status, body };
	};
	return { dataDir, running, ready };
}

describe('built CLI invalid transport configuration rollback', () => {
	it.each([
		{ TRACELATTICE_STREAMABLE_HTTP_PORT: '9007oops' },
		{ TRACELATTICE_TRUST_PROXY_HOPS: '-1' },
		{ TRACELATTICE_STREAMABLE_HTTP_MAX_SESSIONS: '1' },
		{ TRACELATTICE_TRANSPORT_TYPE: 'streamble-http' },
		{ ...retention, TRACELATTICE_STREAMABLE_HTTP_MAX_SESSIONS: '0' },
		{ ...retention, TRACELATTICE_STREAMABLE_HTTP_STATEFUL: 'false' },
		{ ...retention, TRACELATTICE_STREAMABLE_HTTP_SESSION_SWEEP_INTERVAL_MS: '2147483648' },
		{ TRACELATTICE_SHUTDOWN_DEADLINE_MS: '0' },
		{ TRACELATTICE_SHUTDOWN_DEADLINE_MS: 'abc' },
		{ TRACELATTICE_SHUTDOWN_DEADLINE_MS: '2147483648' },
		{ TRACELATTICE_TRANSPORT_TYPE: 'stdio', TRACELATTICE_SHUTDOWN_DEADLINE_MS: '' },
	])('stops the initialized server before rejecting %j', async (invalid) => {
		const { port, env } = await cliEnvironment();
		const running = spawnCli({ ...env, ...invalid });
		const outcome = await withDeadline(running.exited, 5000, 'invalid CLI exit');
		expect(outcome).toEqual({ code: 1, signal: null });
		expect(running.stderr()).toContain('Fatal error running server');
		expect(running.stderr()).toContain('Server stopped, watchers cleaned up');
		expect(running.stdout()).toBe('');
		await expect(
			fetch(`http://127.0.0.1:${port}/health`, { signal: AbortSignal.timeout(1000) })
		).rejects.toThrow();
	});
});

describe('built CLI behind a proxy', () => {
	it('counts requests by the address that the trusted proxy reports', async () => {
		const { running, origin } = await startHttpCli({ TRACELATTICE_TRUST_PROXY_HOPS: '1' });
		const ask = async (chain: string) => {
			const response = await fetch(`${origin}/metrics`, {
				headers: { 'x-forwarded-for': chain },
				signal: AbortSignal.timeout(5000),
			});
			await response.arrayBuffer();
			return response.status;
		};

		const answers: number[] = [];
		for (let index = 0; index <= 100; index++) {
			answers.push(await ask(`10.0.0.${index}, 203.0.113.7`));
		}

		expect(answers).toEqual([...Array<number>(100).fill(200), 429]);
		expect(await ask('10.0.0.1, 203.0.113.8')).toBe(200);
		await expectCleanExit(running);
	});
});

const run = promisify(execFile);

/** Waits at the end of a FIFO until the other side opens it; gives up without a stuck open(). */
async function openForReader(path: string): Promise<FileHandle> {
	const opening = open(path, 'w');
	try {
		return await withDeadline(opening, 20_000, 'start of the restore');
	} catch (error) {
		const both = await open(path, 'r+');
		await (await opening).close();
		await both.close();
		throw error;
	}
}

/**
 * Starts the CLI on a File store that holds one thought, with a FIFO in place of its snapshot: the
 * restore has begun when this returns and waits until `release` writes what the snapshot holds.
 */
async function startHeldRestore(settings: NodeJS.ProcessEnv = {}) {
	const { port, env } = await cliEnvironment();
	const directory = await createTemporaryDirectory('tracelattice-cli-early-signal-');
	const dataDir = join(directory, 'data');
	const configPath = join(directory, 'config.json');
	const persistence = { enabled: true, backend: 'file', options: { dataDir } };
	await writeFile(configPath, JSON.stringify({ persistence }));
	const stdioEnv = { TRACELATTICE_CONFIG: configPath, TRACELATTICE_TRANSPORT_TYPE: 'stdio' };

	const writer = spawnCli(stdioEnv);
	await sendThought(writer, 'saved', {
		session_id: 'early-signal',
		thought: 'saved before the held start',
		thought_number: 1,
		total_thoughts: 1,
	});
	await expectExit(writer, 0);

	const snapshotPath = join(dataDir, 'snapshot.json');
	const snapshot = await readFile(snapshotPath, 'utf8');
	await rm(snapshotPath);
	await run('mkfifo', [snapshotPath]);
	const running = spawnCli({ ...env, ...stdioEnv, ...settings });
	const fifo = await openForReader(snapshotPath);
	/** Later reads get a file; the read in progress keeps the FIFO it has opened. */
	async function restoreSnapshot(): Promise<void> {
		await writeFile(join(directory, 'snapshot.json'), snapshot);
		await rename(join(directory, 'snapshot.json'), snapshotPath);
	}
	return {
		running,
		port,
		lockPath: join(dataDir, '.tracelattice-writer.lock'),
		release: async (content = snapshot): Promise<void> => {
			await restoreSnapshot();
			await fifo.writeFile(content);
			await fifo.close();
		},
		/** Ends a FIFO whose reader is gone without having got anything. */
		abandon: async (): Promise<void> => {
			await restoreSnapshot();
			await fifo.close();
		},
		/** Starts another process on the same directory once the first one has ended. */
		restart: async (): Promise<RunningProcess> => {
			const next = spawnCli(stdioEnv);
			await withDeadline(next.waitForStderr('running on stdio'), 20_000, 'next start');
			return next;
		},
	};
}

async function expectExit(running: RunningProcess, code: 0 | 1): Promise<void> {
	if (code === 0) running.child.kill('SIGTERM');
	expect(await withDeadline(running.exited, 20_000, 'CLI exit')).toEqual({ code, signal: null });
}

const countOf = (text: string, part: string): number => text.split(part).length - 1;

describe('built CLI signalled while it restores', () => {
	it.each([
		['SIGTERM', 'stdio'],
		['SIGINT', 'stdio'],
		['SIGHUP', 'stdio'],
		['SIGTERM', 'streamable-http'],
		['SIGINT', 'streamable-http'],
	] as const)('stops on %s and never serves over %s', async (signal, transport) => {
		const held = await startHeldRestore({ TRACELATTICE_TRANSPORT_TYPE: transport });
		const { running } = held;
		expect(existsSync(held.lockPath)).toBe(true);
		if (transport === 'stdio') running.child.stdin.write(`${JSON.stringify(initializeRequest)}\n`);

		running.child.kill(signal);
		await held.release();

		expect(await withDeadline(running.exited, 20_000, 'early shutdown')).toEqual({
			code: 0,
			signal: null,
		});
		expect(running.stdout()).toBe('');
		expect(running.stderr()).toContain('Restored 1 persistence namespaces');
		expect(countOf(running.stderr(), 'Persistence backend closed')).toBe(1);
		expect(countOf(running.stderr(), 'Server stopped, watchers cleaned up')).toBe(1);
		expect(running.stderr()).not.toMatch(/running on|listening on|Fatal|failed/);
		await expect(
			fetch(`http://127.0.0.1:${held.port}/health`, { signal: AbortSignal.timeout(1000) })
		).rejects.toThrow();

		expect(existsSync(held.lockPath)).toBe(false);
		const next = await held.restart();
		expect(next.stderr()).toContain('Restored 1 persistence namespaces');
		await expectExit(next, 0);
	});

	it.each([
		['without a signal', false],
		['after a signal', true],
	])('keeps the text and exit code of a startup error %s', async (_label, signalled) => {
		const held = await startHeldRestore();

		if (signalled) held.running.child.kill('SIGTERM');
		await held.release('{not json');

		await expectExit(held.running, 1);
		expect(held.running.stderr()).toMatch(/Fatal error running server .*snapshot\.json/);
		expect(held.running.stderr()).not.toContain('CLI shutdown failed');
		expect(existsSync(held.lockPath)).toBe(false);
	});

	it('closes an HTTP listener that was still opening and reports no start', async () => {
		const preload = new URL('./held-lookup.fixture.mjs', import.meta.url).href;
		const { port, env } = await cliEnvironment();
		const running = spawnCli({
			...env,
			TRACELATTICE_STREAMABLE_HTTP_HOST: 'localhost',
			NODE_OPTIONS: `--import=${preload}`,
		});
		await withDeadline(running.waitForStderr('lookup held'), 20_000, 'opening listener');

		running.child.kill('SIGTERM');
		running.child.kill('SIGUSR2');

		expect(await withDeadline(running.exited, 20_000, 'early shutdown')).toEqual({
			code: 0,
			signal: null,
		});
		expect(countOf(running.stderr(), 'Server stopped, watchers cleaned up')).toBe(1);
		expect(running.stderr()).not.toMatch(/running on|Fatal|failed/);
		await expect(
			fetch(`http://localhost:${port}/health`, { signal: AbortSignal.timeout(1000) })
		).rejects.toThrow();
	});

	it('exits with code 1 at the deadline when a read of the restore hangs', async () => {
		const held = await startHeldRestore({ TRACELATTICE_SHUTDOWN_DEADLINE_MS: '400' });
		const { running } = held;

		for (const signal of ['SIGTERM', 'SIGTERM', 'SIGINT'] as const) running.child.kill(signal);

		await expectExit(running, 1);
		expect(countOf(running.stderr(), 'CLI shutdown timed out after 400ms')).toBe(1);
		expect(running.stderr()).not.toMatch(/running on|Warning/);
		expect(running.stdout()).toBe('');

		await held.abandon();
		await expectExit(await held.restart(), 0);
	});

	it('exits with code 1 when the lock cannot be released after a failed start', async () => {
		const held = await startHeldRestore({
			TRACELATTICE_SHUTDOWN_DEADLINE_MS: '400',
			TRACELATTICE_TRANSPORT_TYPE: 'unknown',
		});
		const marker = join(held.lockPath, 'owner.json');
		await rm(marker);
		await run('mkfifo', [marker]);

		await held.release();

		await expectExit(held.running, 1);
		expect(countOf(held.running.stderr(), 'Fatal error running server')).toBe(1);
		expect(held.running.stdout()).toBe('');
	});

	it('exits with code 1 when Node may not replace the process', async () => {
		const { env } = await cliEnvironment();
		const running = spawnCli({
			...env,
			TRACELATTICE_TRANSPORT_TYPE: 'unknown',
			NODE_OPTIONS: '--permission --allow-fs-read=* --allow-fs-write=*',
		});

		await expectExit(running, 1);
		expect(countOf(running.stderr(), 'Fatal error running server')).toBe(1);
		expect(running.stderr()).not.toContain('ERR_ACCESS_DENIED');
	});
});
describe('built CLI transport retention', () => {
	it('rejects a second session at capacity', async () => {
		const { running, origin } = await startHttpCli(capacityRetention);
		await openSession(origin);
		const full = await postJson(`${origin}/mcp`, initializeRequest);
		expect(full.status).toBe(503);
		expect(full.body?.error?.code).toBe(-32000);
		await expectCleanExit(running);
	});

	it('releases an idle transport session', async () => {
		const { running, origin } = await startHttpCli(retention);
		const session = await openSession(origin);
		await waitForNoSessions(origin);
		const expired = await postJson(
			`${origin}/mcp`,
			{ jsonrpc: '2.0', id: 2, method: 'tools/list' },
			{ 'mcp-session-id': session }
		);
		expect(expired.status).toBe(404);
		expect(expired.body?.error?.code).toBe(-32001);
		expect(await openSession(origin)).not.toBe(session);
		await expectCleanExit(running);
	});

	it('starts stdio while ignoring garbage HTTP-only variables', async () => {
		const { env } = await cliEnvironment();
		const running = spawnCli({
			...env,
			TRACELATTICE_TRANSPORT_TYPE: 'stdio',
			TRACELATTICE_STREAMABLE_HTTP_PORT: 'garbage',
			TRACELATTICE_STREAMABLE_HTTP_MAX_SESSIONS: '0',
			TRACELATTICE_STREAMABLE_HTTP_STATEFUL: 'false',
		});
		await withDeadline(running.waitForStderr('running on stdio'), 5000, 'stdio readiness');
		expect(running.stderr()).not.toContain('Fatal error running server');
		expect(running.stdout()).toBe('');
		await stopChild(running);
	});
});

describe('built CLI readiness probes', () => {
	it('is ready with no components when persistence is disabled', async () => {
		const { ready } = await startReadyCli('disabled');

		const { status, body } = await ready();

		expect(status).toBe(200);
		expect(body.status).toBe('ok');
		expect(body.components).toEqual({});
	});

	it('probes the configured store and reports its backlog counts', async () => {
		const { ready } = await startReadyCli('file');

		const { status, body } = await ready();

		expect(status).toBe(200);
		expect(body.status).toBe('ok');
		expect(Object.keys(body.components).sort()).toEqual(['persistence', 'persistenceBacklog']);
		expect(body.components['persistence']?.healthy).toBe(true);
		expect(body.components['persistenceBacklog']).toEqual({
			name: 'persistenceBacklog',
			healthy: true,
			details:
				'quarantined sessions: 0, sessions awaiting eviction retry: 0, blocked sessions: 0, retained failures: 0, pending thoughts: 0',
		});
	});

	it('answers 503 once the configured store stops being healthy', async () => {
		const { dataDir, ready } = await startReadyCli('file');
		await writeFile(join(dataDir, 'snapshot.json'), '{not json');

		const { status, body } = await ready();

		expect(status).toBe(503);
		expect(body.components['persistence']?.healthy).toBe(false);
	});
});

describe('built CLI metrics and log', () => {
	const THOUGHTS_TOTAL = /^sequentialthinking_thought_requests_total\{\} (\d+)$/m;

	type LogLine = { readonly level: string; readonly message: string };

	async function openMcp(origin: string) {
		const transportSession = await openSession(origin);
		return {
			transportSession,
			think: (sessionId: string, number: number) =>
				postThought(`${origin}/mcp`, { sessionId, number }, { 'mcp-session-id': transportSession }),
		};
	}

	async function readMetrics(origin: string) {
		const response = await fetch(`${origin}/metrics`, { signal: AbortSignal.timeout(5000) });
		return { response, text: await response.text() };
	}

	async function thoughtTotal(origin: string): Promise<number> {
		return Number(THOUGHTS_TOTAL.exec((await readMetrics(origin)).text)?.[1] ?? 0);
	}

	/** Every line written so far. A line without a `level` was not written by the logger. */
	function logLines(running: RunningProcess): LogLine[] {
		return running
			.stderr()
			.split('\n')
			.filter((line) => line !== '')
			.map((line): LogLine => JSON.parse(line));
	}

	it('serves the numbers of the server that handles the thoughts', async () => {
		const { running, origin } = await startHttpCli();
		const client = await openMcp(origin);
		const before = await thoughtTotal(origin);

		await client.think('counted', 1);
		await client.think('counted', 2);

		const { response, text } = await readMetrics(origin);
		expect(response.status).toBe(200);
		expect(response.headers.get('content-type')).toBe('text/plain; version=0.0.4; charset=utf-8');
		expect(Number(THOUGHTS_TOTAL.exec(text)?.[1])).toBe(before + 2);
		expect(text).toMatch(/^sequentialthinking_streamable_http_active_sessions\{\} 1$/m);
		expect(text).toMatch(/^sequentialthinking_thought_processing_duration_seconds_count 2$/m);
		expect(text).not.toContain(client.transportSession);
		await expectCleanExit(running);
	});

	it('has no metrics endpoint in stdio mode', async () => {
		const { port, env } = await cliEnvironment();
		const running = spawnCli({ ...env, TRACELATTICE_TRANSPORT_TYPE: 'stdio' });
		await withDeadline(running.waitForStderr('running on stdio'), 5000, 'stdio readiness');

		await expect(
			fetch(`http://127.0.0.1:${port}/metrics`, { signal: AbortSignal.timeout(1000) })
		).rejects.toThrow();
		await stopChild(running);
	});

	it('says why it is not ready', async () => {
		const { dataDir, running, ready } = await startReadyCli('file');
		await writeFile(join(dataDir, 'snapshot.json'), '{not json');

		expect((await ready()).status).toBe(503);

		await withDeadline(
			running.waitForStderr('Readiness check returned non-ok status'),
			5000,
			'readiness line'
		);
		expect(logLines(running)).toContainEqual(
			expect.objectContaining({
				level: 'warn',
				message: 'Readiness check returned non-ok status',
				meta: {
					status: 'degraded',
					components: expect.objectContaining({
						persistence: expect.objectContaining({ healthy: false }),
					}),
				},
			})
		);
	});

	it('writes no line about a successful request at the default level', async () => {
		const { running, origin } = await startHttpCli();
		const started = logLines(running).length;
		const client = await openMcp(origin);
		const headers = { 'mcp-session-id': client.transportSession };
		const list = { jsonrpc: '2.0', id: 2, method: 'tools/list' };
		expect((await postJson(`${origin}/mcp`, list, headers)).status).toBe(200);
		for (const path of ['/health', '/ready', '/metrics']) {
			expect((await fetch(`${origin}${path}`)).status).toBe(200);
		}

		await expectCleanExit(running);

		// The first line about the stop is the transport's own: it writes to the log of the server.
		expect(logLines(running)[started]).toMatchObject({
			level: 'info',
			message: 'Streamable HTTP transport stopped',
		});
	});

	it('never writes a complete Mcp-Session-Id, not even at the debug level', async () => {
		const { running, origin } = await startHttpCli({ TRACELATTICE_LOG_LEVEL: 'debug' });
		const owner = await openMcp(origin);
		const other = await openMcp(origin);
		const unknown = randomUUID();

		await owner.think('owned', 1);
		expect(await other.think('owned', 2)).toMatchObject({ code: 'SESSION_ACCESS_DENIED' });
		const lost = { jsonrpc: '2.0', id: 3, method: 'tools/list' };
		const refused = await postJson(`${origin}/mcp`, lost, { 'mcp-session-id': unknown });
		expect(refused.status).toBe(404);
		await expectCleanExit(running);

		expect(logLines(running).filter((line) => line.level === 'debug')).not.toEqual([]);
		for (const id of [owner.transportSession, other.transportSession, unknown]) {
			expect(running.stderr()).not.toContain(id);
		}
	});
});
