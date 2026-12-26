import { randomUUID } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { HealthCheckResult } from '../../health/HealthChecker.js';
import { INITIALIZE_PARAMS, postJson, postThought } from './ProtocolHarness.js';
import {
	cleanupShutdownFixtures,
	closeServer,
	createTemporaryDirectory,
	listenOnEphemeralPort,
	type RunningProcess,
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
