import { existsSync } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { PersistenceBackend } from '../../contracts/PersistenceBackend.js';
import { asBranchId, asSessionId, type BranchId, type SessionId } from '../../contracts/ids.js';
import { PersistenceBuffer } from '../../core/PersistenceBuffer.js';
import type { ThoughtData } from '../../core/thought.js';
import {
	createServer as createTraceServer,
	type ToolAwareSequentialThinkingServer,
} from '../../lib.js';
import { StructuredLogger } from '../../logger/StructuredLogger.js';
import { FILE_WRITER_LOCK_NAME } from '../../persistence/FileWriter.js';
import { MemoryPersistence } from '../../persistence/MemoryPersistence.js';
import { ServerConfig } from '../../ServerConfig.js';
import { createTestThought } from '../helpers/factories.js';
import { INITIALIZE_PARAMS } from './ProtocolHarness.js';
import {
	cleanupShutdownFixtures,
	closeServer,
	createTemporaryDirectory,
	listenOnEphemeralPort,
	postJson,
	requireNumber,
	type RunningProcess,
	sendThought,
	spawnCli,
	spawnFixture,
	stopChild,
	withDeadline,
	writeThought,
} from './ShutdownContractHarness.js';

/** Backend the in-process servers of this file own; the CLI fixtures run in their own process. */
const ownedBackend = vi.hoisted(() => ({ current: null as PersistenceBackend | null }));

vi.mock('../../persistence/PersistenceFactory.js', () => ({
	createPersistenceBackend: async () => ownedBackend.current,
}));

afterEach(async () => {
	await cleanupShutdownFixtures();
}, 30_000);

async function startAdmittedRace(order: 'reset-first' | 'shutdown-first' | 'clear-failure') {
	const dataDir = await createTemporaryDirectory('tracelattice-reset-shutdown-race-');
	const running = spawnFixture('reset-shutdown-race');
	await running.send('configure', { dataDir, order });
	const ready = await running.nextEvent();
	expect(ready).toMatchObject({ event: 'race-ready' });
	const response = postJson(`http://127.0.0.1:${requireNumber(ready, 'port')}/mcp`, {
		jsonrpc: '2.0',
		id: 'admitted-race-call',
		method: 'tools/call',
		params: {
			name: 'sequentialthinking_tools',
			arguments: {
				thought: 'admitted race thought',
				thought_number: 2,
				total_thoughts: 2,
				next_thought_needed: false,
				session_id: 'shutdown-race-session',
			},
		},
	});
	expect(await running.nextEvent()).toEqual({ event: 'core-admitted', phase: 'open', idle: false });
	expect(await response).toEqual({
		status: 500,
		body: JSON.stringify({
			jsonrpc: '2.0',
			id: null,
			error: { code: -32603, message: 'Request timeout' },
		}),
	});
	return { running, dataDir };
}

async function reloadRaceHistory(
	dataDir: string,
	sessionId = 'shutdown-race-session'
): Promise<readonly { readonly thought: string }[]> {
	const reload = spawnFixture('reload-file');
	try {
		await reload.send('configure', { dataDir, sessionId });
		const result = await reload.nextEvent();
		expect(result.event).toBe('reload-final');
		expect(await reload.exited).toEqual({ code: 0, signal: null });
		expect(reload.stdout()).toBe('');
		const thoughts = result.thoughts;
		if (!Array.isArray(thoughts)) throw new TypeError('reload thoughts must be an array');
		return thoughts.map((thought: unknown) => {
			if (typeof thought !== 'object' || thought === null || !('thought' in thought)) {
				throw new TypeError('reloaded thought is invalid');
			}
			if (typeof thought.thought !== 'string')
				throw new TypeError('reloaded thought text is invalid');
			return { thought: thought.thought };
		});
	} finally {
		await stopChild(reload);
	}
}

describe('built CLI shutdown contract', () => {
	it('drains stdio through the shared SIGTERM owner', async () => {
		// Given
		const running = spawnCli({ TRACELATTICE_TRANSPORT_TYPE: 'stdio' });
		const lines = createInterface({ input: running.child.stdout });
		const responses = lines[Symbol.asyncIterator]();

		try {
			await withDeadline(running.waitForStderr('running on stdio'), 5_000, 'stdio readiness');
			running.child.stdin.write(
				`${JSON.stringify({
					jsonrpc: '2.0',
					id: 'shutdown-stdio',
					method: 'initialize',
					params: INITIALIZE_PARAMS,
				})}\n`
			);
			const response = await withDeadline(responses.next(), 5_000, 'stdio initialize response');
			expect(response.done).toBe(false);
			expect(response.value).toContain('shutdown-stdio');

			// When
			running.child.kill('SIGTERM');
			running.child.kill('SIGINT');
			const outcome = await withDeadline(running.exited, 5_000, 'stdio shutdown');

			// Then
			expect(outcome).toEqual({ code: 0, signal: null });
			expect(running.stderr()).not.toContain('CLI shutdown failed');
		} finally {
			lines.close();
			await stopChild(running);
		}
	});

	it('drains Streamable HTTP after accepted health work', async () => {
		// Given
		const reservation = createServer();
		const port = await listenOnEphemeralPort(reservation);
		await closeServer(reservation);
		const running = spawnCli({
			TRACELATTICE_TRANSPORT_TYPE: 'streamable-http',
			TRACELATTICE_STREAMABLE_HTTP_HOST: '127.0.0.1',
			TRACELATTICE_STREAMABLE_HTTP_PORT: String(port),
		});

		try {
			await withDeadline(running.waitForStderr('running on'), 5_000, 'Streamable HTTP readiness');
			const response = await fetch(`http://127.0.0.1:${port}/health`, {
				signal: AbortSignal.timeout(5_000),
			});
			expect(response.status).toBe(200);

			// When
			running.child.kill('SIGTERM');
			running.child.kill('SIGINT');
			const outcome = await withDeadline(running.exited, 5_000, 'Streamable HTTP shutdown');

			// Then
			expect(outcome).toEqual({ code: 0, signal: null });
			expect(running.stdout()).toBe('');
			expect(running.stderr()).not.toContain('CLI shutdown failed');
		} finally {
			await stopChild(running);
		}
	});

	it('rolls back acquired resources when Streamable HTTP startup fails', async () => {
		// Given
		const occupied = createServer();
		const port = await listenOnEphemeralPort(occupied);
		const running = spawnCli({
			TRACELATTICE_TRANSPORT_TYPE: 'streamable-http',
			TRACELATTICE_STREAMABLE_HTTP_HOST: '127.0.0.1',
			TRACELATTICE_STREAMABLE_HTTP_PORT: String(port),
		});

		try {
			// When
			const outcome = await withDeadline(running.exited, 5_000, 'startup rollback');

			// Then
			expect(outcome).toEqual({ code: 1, signal: null });
			expect(running.stdout()).toBe('');
			expect(running.stderr()).toContain('Fatal error running server');
			expect(running.stderr()).toContain('EADDRINUSE');
		} finally {
			await stopChild(running);
			await closeServer(occupied);
		}
	});
});

/** Settings of a CLI that keeps accepted thoughts in memory until it drains at shutdown. */
async function fileCliSettings(bufferSize = 1000) {
	const directory = await createTemporaryDirectory('tracelattice-cli-drain-');
	const dataDir = join(directory, 'data');
	const configPath = join(directory, 'config.json');
	await writeFile(
		configPath,
		JSON.stringify({
			persistence: { enabled: true, backend: 'file', options: { dataDir } },
			persistenceBufferSize: bufferSize,
			persistenceFlushInterval: 60_000,
		})
	);
	return { dataDir, settings: { TRACELATTICE_CONFIG: configPath } };
}

const DRAIN_SESSION = 'drained-session';
const drainThought = (thought_number: number) => ({
	session_id: DRAIN_SESSION,
	thought: `accepted thought ${thought_number}`,
	thought_number,
	total_thoughts: 2,
});

async function startStdioFileCli({ bufferSize }: { readonly bufferSize?: number } = {}) {
	const { dataDir, settings } = await fileCliSettings(bufferSize);
	const running = spawnCli(settings);
	await sendThought(running, 'first', drainThought(1));
	return { running, dataDir };
}

async function startHttpFileCli(preload?: string) {
	const reservation = createServer();
	const port = await listenOnEphemeralPort(reservation);
	await closeServer(reservation);
	const { dataDir, settings } = await fileCliSettings();
	const running = spawnCli({
		...settings,
		TRACELATTICE_TRANSPORT_TYPE: 'streamable-http',
		TRACELATTICE_STREAMABLE_HTTP_HOST: '127.0.0.1',
		TRACELATTICE_STREAMABLE_HTTP_PORT: String(port),
		TRACELATTICE_STREAMABLE_HTTP_STATEFUL: 'false',
		...(preload ? { NODE_OPTIONS: `--import=${preload}` } : {}),
	});
	await withDeadline(running.waitForStderr('running on'), 20_000, 'Streamable HTTP readiness');
	const postThought = async (thought_number: number): Promise<void> => {
		const response = await postJson(`http://127.0.0.1:${port}/mcp`, {
			jsonrpc: '2.0',
			id: thought_number,
			method: 'tools/call',
			params: {
				name: 'sequentialthinking_tools',
				arguments: { next_thought_needed: false, ...drainThought(thought_number) },
			},
		});
		expect(response.status).toBe(200);
		expect(response.body).toContain(DRAIN_SESSION);
	};
	await postThought(1);
	return { running, dataDir, postThought };
}

async function expectDrained(
	running: RunningProcess,
	dataDir: string,
	thoughts: readonly number[],
	text = (thought: number): string => drainThought(thought).thought
): Promise<void> {
	expect(await withDeadline(running.exited, 20_000, 'drained CLI exit')).toEqual({
		code: 0,
		signal: null,
	});
	expect(existsSync(join(dataDir, FILE_WRITER_LOCK_NAME))).toBe(false);
	expect(await reloadRaceHistory(dataDir, DRAIN_SESSION)).toEqual(
		thoughts.map((thought) => ({ thought: text(thought) }))
	);
}

const countOf = (text: string, part: string): number => text.split(part).length - 1;

describe('built CLI whose terminal or client goes away', () => {
	it('drains stdio after a hangup', async () => {
		const { running, dataDir } = await startStdioFileCli();
		expect(existsSync(join(dataDir, 'snapshot.json'))).toBe(false);

		running.child.kill('SIGHUP');

		await expectDrained(running, dataDir, [1]);
	});

	it('drains Streamable HTTP after a hangup', async () => {
		const { running, dataDir } = await startHttpFileCli();
		expect(existsSync(join(dataDir, 'snapshot.json'))).toBe(false);

		running.child.kill('SIGHUP');

		await expectDrained(running, dataDir, [1]);
	});

	it('stores a burst that is still queued when the client leaves', async () => {
		const { running, dataDir } = await startStdioFileCli({ bufferSize: 10_000 });
		const burst = Array.from({ length: 1_500 }, (_, index) => index + 1);
		const text = (thought: number): string => `burst thought ${thought} ${'x'.repeat(1_500)}`;
		for (const number of burst.slice(1)) {
			writeThought(running, `burst-${number}`, { ...drainThought(number), thought: text(number) });
		}
		await withDeadline(running.waitForStdout('"id":"burst-1500"'), 60_000, 'answer to the burst');
		expect(existsSync(join(dataDir, 'snapshot.json'))).toBe(false);

		running.child.stdin.end();

		await expectDrained(running, dataDir, burst, (thought) =>
			thought === 1 ? drainThought(1).thought : text(thought)
		);
	}, 120_000);

	it('drains stdio once an answer finds stdout closed', async () => {
		const { running, dataDir } = await startStdioFileCli();

		running.child.stdout.destroy();
		writeThought(running, 'second', drainThought(2));

		await expectDrained(running, dataDir, [1, 2]);
	});

	it('drains stdio when stderr is closed as well', async () => {
		const { running, dataDir } = await startStdioFileCli();

		running.child.stderr.destroy();
		running.child.stdout.destroy();
		writeThought(running, 'second', drainThought(2));

		await expectDrained(running, dataDir, [1, 2]);
	});

	it('runs one shutdown for every trigger at once', async () => {
		const { running, dataDir } = await startStdioFileCli();

		running.child.stdout.destroy();
		writeThought(running, 'second', drainThought(2));
		for (const signal of ['SIGHUP', 'SIGTERM', 'SIGINT', 'SIGHUP'] as const) {
			running.child.kill(signal);
		}
		running.child.stdin.end();

		expect(await withDeadline(running.exited, 20_000, 'mixed shutdown')).toEqual({
			code: 0,
			signal: null,
		});
		expect(countOf(running.stderr(), 'Server stopped, watchers cleaned up')).toBe(1);
		expect(existsSync(join(dataDir, FILE_WRITER_LOCK_NAME))).toBe(false);
		expect(await reloadRaceHistory(dataDir, DRAIN_SESSION)).toContainEqual({
			thought: 'accepted thought 1',
		});
	});

	it('keeps serving Streamable HTTP after a write to a closed stdout', async () => {
		const preload = new URL('./stdout-writer.fixture.mjs', import.meta.url).href;
		const { running, dataDir, postThought } = await startHttpFileCli(preload);

		running.child.stdout.destroy();
		running.child.kill('SIGUSR2');
		await withDeadline(running.waitForStderr('EPIPE'), 20_000, 'failed write to stdout');
		await postThought(2);

		running.child.kill('SIGTERM');
		await expectDrained(running, dataDir, [1, 2]);
	});
});
describe('built shutdown lifecycle evidence fixtures', () => {
	it('starts the server stop at the transport slice while the transport never settles', async () => {
		// Given
		const running = spawnFixture('deadline');
		const transportTimeout = {
			name: 'TransportStopTimeoutError',
			code: 'TRANSPORT_STOP_TIMEOUT',
			timeoutMs: 20,
			abandonedRequests: null,
		};

		try {
			// When
			const deadline = await running.nextEvent();

			// Then
			expect(deadline).toEqual({
				event: 'deadline-observed',
				transportStops: 1,
				serverStops: 1,
				transportTimeoutArgument: 20,
				samePromise: true,
				reportCount: 1,
				exits: [1],
				causes: [transportTimeout],
			});
			await running.send('release-transport');
			expect(await running.nextEvent()).toEqual({
				event: 'deadline-final',
				transportStops: 1,
				serverStops: 1,
				reportCount: 1,
				exits: [1],
				unhandledRejections: [],
				uncaughtExceptions: [],
			});
			expect(await running.exited).toEqual({ code: 1, signal: null });
			expect(running.stdout()).toBe('');
			expect(running.stderr()).toBe(`${JSON.stringify([transportTimeout])}\n`);
		} finally {
			await stopChild(running);
		}
	});

	it('fails with the typed total deadline when the server stop outlives the remaining budget', async () => {
		// Given
		const running = spawnFixture('server-overrun');
		const causes = [
			{
				name: 'TransportStopTimeoutError',
				code: 'TRANSPORT_STOP_TIMEOUT',
				timeoutMs: 20,
				abandonedRequests: null,
			},
			{ name: 'CliShutdownTimeoutError', code: 'CLI_SHUTDOWN_TIMEOUT', timeoutMs: 40 },
		];

		try {
			// When
			const deadline = await running.nextEvent();

			// Then
			expect(deadline).toEqual({
				event: 'deadline-observed',
				transportStops: 1,
				serverStops: 1,
				transportTimeoutArgument: 20,
				samePromise: true,
				reportCount: 1,
				exits: [1],
				causes,
			});
			await running.send('release-transport');
			expect(await running.nextEvent()).toEqual({
				event: 'deadline-final',
				transportStops: 1,
				serverStops: 1,
				reportCount: 1,
				exits: [1],
				unhandledRejections: [],
				uncaughtExceptions: [],
			});
			expect(await running.exited).toEqual({ code: 1, signal: null });
			expect(running.stdout()).toBe('');
			expect(running.stderr()).toBe(`${JSON.stringify(causes)}\n`);
		} finally {
			await stopChild(running);
		}
	});

	it('flattens nested cleanup rejections while attempting every owned stop once', async () => {
		// Given
		const running = spawnFixture('cleanup-rejection');

		try {
			// When
			const final = await running.nextEvent();

			// Then
			expect(final).toEqual({
				event: 'cleanup-rejection-final',
				transportStops: 1,
				serverStops: 1,
				samePromise: true,
				reportCount: 1,
				exits: [1],
				causes: ['transport first', 'transport second', 'server failure'],
				unhandledRejections: [],
				uncaughtExceptions: [],
			});
			expect(await running.exited).toEqual({ code: 1, signal: null });
			expect(running.stdout()).toBe('');
			expect(running.stderr()).toBe(
				'{"causes":["transport first","transport second","server failure"],"message":"CLI shutdown did not complete cleanly","name":"AggregateError"}\n'
			);
		} finally {
			await stopChild(running);
		}
	});

	it('drains durable Streamable work across reload', async () => {
		const dataDir = await createTemporaryDirectory('tracelattice-shutdown-contract-');
		const streamable = spawnFixture('streamable-file');
		try {
			await streamable.send('configure', { dataDir });
			const ready = await streamable.nextEvent();
			expect(ready).toMatchObject({ event: 'streamable-ready' });
			const request = postJson(`http://127.0.0.1:${requireNumber(ready, 'port')}/mcp`, {
				jsonrpc: '2.0',
				id: 'durable-timeout-call',
				method: 'tools/call',
				params: {
					name: 'sequentialthinking_tools',
					arguments: {
						thought: 'durable accepted thought',
						thought_number: 1,
						total_thoughts: 1,
						next_thought_needed: false,
						session_id: 'shutdown-durable-session',
					},
				},
			});
			expect(await streamable.nextEvent()).toEqual({ event: 'work-started' });
			const timeoutResponse = await request;
			expect(timeoutResponse.status).toBe(500);
			expect(JSON.parse(timeoutResponse.body)).toEqual({
				jsonrpc: '2.0',
				id: null,
				error: { code: -32603, message: 'Request timeout' },
			});

			await streamable.send('begin-shutdown');
			expect(await streamable.nextEvent()).toEqual({ event: 'shutdown-started' });
			await streamable.send('observe-shutdown');
			expect(await streamable.nextEvent()).toEqual({ event: 'shutdown-pending' });
			await streamable.send('release-work');
			expect(await streamable.nextEvent()).toEqual({ event: 'work-acknowledged' });
			expect(await streamable.nextEvent()).toEqual({ event: 'persistence-write-started' });
			await streamable.send('observe-shutdown');
			expect(await streamable.nextEvent()).toEqual({ event: 'shutdown-pending' });
			await streamable.send('release-persistence');
			expect(await streamable.nextEvent()).toEqual({
				event: 'streamable-final',
				exits: [0],
				responseFinishes: 1,
				unhandledRejections: [],
				uncaughtExceptions: [],
			});
			expect(await streamable.exited).toEqual({ code: 0, signal: null });
			expect(streamable.stdout()).toBe('');
		} finally {
			await stopChild(streamable);
		}

		const reload = spawnFixture('reload-file');
		try {
			await reload.send('configure', {
				dataDir,
				sessionId: 'shutdown-durable-session',
			});
			expect(await reload.nextEvent()).toEqual({
				event: 'reload-final',
				thoughts: [
					{
						thought: 'durable accepted thought',
						thought_number: 1,
						total_thoughts: 1,
						next_thought_needed: false,
						session_id: 'shutdown-durable-session',
					},
				],
			});
			expect(await reload.exited).toEqual({ code: 0, signal: null });
			expect(reload.stdout()).toBe('');
		} finally {
			await stopChild(reload);
		}
	});
});

describe('admitted thought versus global reset and shutdown', () => {
	it('keeps the public stop rejection cached when reset claims first, then deletes durable state', async () => {
		const { running, dataDir } = await startAdmittedRace('reset-first');
		try {
			await running.send('begin-claim');
			expect(await running.nextEvent()).toEqual({ event: 'reset-claimed', phase: 'resetting' });
			await running.send('attempt-stop');
			expect(await running.nextEvent()).toEqual({
				event: 'stop-rejected',
				phase: 'resetting',
				samePromise: true,
				error: 'SessionLifecycleClosedError',
			});
			await running.send('release-work');
			expect(await running.nextEvent()).toEqual({ event: 'work-acknowledged' });
			expect(await running.nextEvent()).toEqual({ event: 'clear-started' });
			await running.send('release-clear');
			expect(await running.nextEvent()).toEqual({
				event: 'reset-first-final',
				phase: 'open',
				liveThoughts: 0,
				outcomes: 0,
				sameStopPromise: true,
				responseFinishes: 1,
				unhandledRejections: [],
				uncaughtExceptions: [],
			});
			expect(await running.exited).toEqual({ code: 0, signal: null });
			expect(running.stdout()).toBe('');
			expect(await reloadRaceHistory(dataDir)).toEqual([]);
		} finally {
			await stopChild(running);
		}
	}, 30_000);

	it('rejects reset when shutdown claims first and drains admitted work', async () => {
		const { running, dataDir } = await startAdmittedRace('shutdown-first');
		try {
			await running.send('begin-claim');
			expect(await running.nextEvent()).toEqual({
				event: 'shutdown-claimed',
				phase: 'shutting_down',
			});
			await running.send('attempt-reset');
			expect(await running.nextEvent()).toEqual({
				event: 'reset-rejected',
				phase: 'shutting_down',
				error: 'SessionLifecycleClosedError',
			});
			await running.send('release-work');
			expect(await running.nextEvent()).toEqual({ event: 'work-acknowledged' });
			expect(await running.nextEvent()).toEqual({
				event: 'shutdown-first-final',
				phase: 'stopped',
				responseFinishes: 1,
				unhandledRejections: [],
				uncaughtExceptions: [],
			});
			expect(await running.exited).toEqual({ code: 0, signal: null });
			expect(running.stdout()).toBe('');
			expect((await reloadRaceHistory(dataDir)).map((thought) => thought.thought)).toEqual([
				'durable race seed',
				'admitted race thought',
			]);
		} finally {
			await stopChild(running);
		}
	}, 30_000);

	it('retains state when clear fails before mutation and permits shutdown from reset_failed', async () => {
		const { running, dataDir } = await startAdmittedRace('clear-failure');
		try {
			await running.send('begin-claim');
			expect(await running.nextEvent()).toEqual({ event: 'reset-claimed', phase: 'resetting' });
			await running.send('release-work');
			expect(await running.nextEvent()).toEqual({ event: 'work-acknowledged' });
			expect(await running.nextEvent()).toEqual({ event: 'clear-started' });
			await running.send('release-clear');
			expect(await running.nextEvent()).toEqual({
				event: 'clear-failed',
				phase: 'reset_failed',
				error: 'controlled clear before mutation',
				liveThoughts: 2,
				outcomes: 1,
				admissionRejected: true,
			});
			await running.send('begin-shutdown');
			expect(await running.nextEvent()).toEqual({ event: 'transport-stopped' });
			expect(await running.nextEvent()).toEqual({ event: 'server-stop-started' });
			expect(await running.nextEvent()).toEqual({
				event: 'clear-failure-final',
				phase: 'stopped',
				exits: [0],
				responseFinishes: 1,
				unhandledRejections: [],
				uncaughtExceptions: [],
			});
			expect(await running.exited).toEqual({ code: 0, signal: null });
			expect(running.stdout()).toBe('');
			expect((await reloadRaceHistory(dataDir)).map((thought) => thought.thought)).toEqual([
				'durable race seed',
				'admitted race thought',
			]);
		} finally {
			await stopChild(running);
		}
	}, 30_000);
});

describe('operation hung inside thought processing at shutdown', () => {
	it('reports the operations overrun before the total deadline, flushes and unlocks', async () => {
		// Given
		const dataDir = await createTemporaryDirectory('tracelattice-operation-hang-');
		const running = spawnFixture('operation-hang');
		try {
			await running.send('configure', { dataDir });
			expect(await running.nextEvent()).toEqual({ event: 'operation-held' });

			// When
			const final = await running.nextEvent();

			// Then
			expect(final).toEqual({
				event: 'operation-hang-final',
				exits: [1],
				causes: [
					{ name: 'ServerStopTimeoutError', code: 'SERVER_STOP_TIMEOUT', phase: 'operations' },
				],
				heldRejected: true,
				unhandledRejections: [],
				uncaughtExceptions: [],
			});
			expect(await running.exited).toEqual({ code: 1, signal: null });
			expect(running.stdout()).toBe('');
		} finally {
			await stopChild(running);
		}
		expect(existsSync(join(dataDir, FILE_WRITER_LOCK_NAME))).toBe(false);
		expect(await reloadRaceHistory(dataDir, 'operation-hang-other')).toEqual([
			{ thought: 'accepted before the hang' },
		]);
		expect(await reloadRaceHistory(dataDir, 'operation-hang-held')).toEqual([]);
	}, 30_000);
});

type HeldSaves = Record<'started' | 'release', PromiseWithResolvers<void>>;

/** In-memory storage that survives `close()` and records every mutation in call order. */
class RecordingBackend extends MemoryPersistence {
	readonly calls: string[] = [];
	readonly failingSaves = new Set<SessionId>();
	private readonly _heldSaves = new Map<SessionId, HeldSaves>();

	/** Holds the thought saves of a session until `release` resolves. */
	holdSaves(sessionId: SessionId): HeldSaves {
		const held = {
			started: Promise.withResolvers<void>(),
			release: Promise.withResolvers<void>(),
		};
		this._heldSaves.set(sessionId, held);
		return held;
	}

	override async saveThoughtForSession(sessionId: SessionId, value: ThoughtData): Promise<void> {
		this.calls.push(`thought:${sessionId}`);
		const held = this._heldSaves.get(sessionId);
		held?.started.resolve();
		await held?.release.promise;
		if (this.failingSaves.has(sessionId)) throw new Error(`save failed for ${sessionId}`);
		await super.saveThoughtForSession(sessionId, value);
	}

	override async saveBranchForSession(
		sessionId: SessionId,
		branchId: BranchId,
		values: readonly ThoughtData[]
	): Promise<void> {
		this.calls.push(`branch:${sessionId}:${branchId}`);
		await super.saveBranchForSession(sessionId, branchId, values);
	}

	override async deleteBranchForSession(sessionId: SessionId, branchId: BranchId): Promise<void> {
		this.calls.push(`delete:${sessionId}:${branchId}`);
		await super.deleteBranchForSession(sessionId, branchId);
	}

	override async clearSession(sessionId: SessionId): Promise<void> {
		throw new Error(`clear failed for ${sessionId}`);
	}

	override async close(): Promise<void> {
		this.calls.push('close');
	}
}

afterEach(() => {
	ownedBackend.current = null;
});

async function startServer(
	backend: RecordingBackend,
	options: ConstructorParameters<typeof ServerConfig>[0] = {}
): Promise<ToolAwareSequentialThinkingServer> {
	ownedBackend.current = backend;
	return await createTraceServer({
		config: new ServerConfig({
			maxBranches: 1,
			persistenceBufferSize: 100,
			persistenceFlushInterval: 60_000,
			persistenceMaxRetries: 0,
			...options,
		}),
		logger: new StructuredLogger({ level: 'error' }),
		autoDiscover: false,
		enableWatcher: false,
	});
}

async function think(
	server: ToolAwareSequentialThinkingServer,
	sessionId: SessionId,
	thoughtNumber: number
): Promise<void> {
	const result = await server.processThought({
		id: `${sessionId}-${thoughtNumber}`,
		thought: `accepted ${thoughtNumber}`,
		thought_number: thoughtNumber,
		total_thoughts: 9,
		next_thought_needed: true,
		session_id: sessionId,
	});
	expect(result.isError).not.toBe(true);
}

async function stopFailures(
	server: ToolAwareSequentialThinkingServer,
	timeoutMs: number | undefined
): Promise<readonly unknown[]> {
	const error = await withDeadline(
		server.stop(timeoutMs).then(
			() => undefined,
			(reason: unknown) => reason
		),
		5_000,
		'server stop'
	);
	expect(error).toBeInstanceOf(AggregateError);
	return error instanceof AggregateError ? error.errors : [];
}

function ids(server: ToolAwareSequentialThinkingServer, sessionId: SessionId) {
	return server.history.getHistory(sessionId).map((thought) => thought.id);
}

describe('server stop with one quarantined session', () => {
	const QUARANTINED = asSessionId('a-quarantined');
	const HEALTHY_RESTORED = asSessionId('b-healthy-restored');
	const HEALTHY_NEW = asSessionId('c-healthy-new');
	const DROPPED = asBranchId('a-dropped');
	const KEPT = asBranchId('b-kept');

	/**
	 * Restores two sessions that each hold one branch above `maxBranches`, quarantines the first
	 * through a failed reset, then accepts thoughts of two healthy sessions without a flush.
	 */
	async function startWithQuarantine() {
		const backend = new RecordingBackend();
		for (const sessionId of [QUARANTINED, HEALTHY_RESTORED]) {
			await backend.saveThoughtForSession(
				sessionId,
				createTestThought({ id: `${sessionId}-1`, session_id: sessionId })
			);
			for (const [index, branchId] of [DROPPED, KEPT].entries()) {
				const branchThought = createTestThought({
					id: `${sessionId}-${branchId}`,
					session_id: sessionId,
					thought_number: index + 2,
					branch_id: branchId,
				});
				await backend.saveBranchForSession(sessionId, branchId, [branchThought]);
			}
		}
		const server = await startServer(backend);
		await expect(server.resetSession(QUARANTINED)).rejects.toThrow('clear failed');
		await think(server, HEALTHY_RESTORED, 4);
		await think(server, HEALTHY_NEW, 1);
		await think(server, HEALTHY_NEW, 2);
		backend.calls.length = 0;
		return { backend, server };
	}

	it.each([
		{ name: 'without a budget', timeoutMs: undefined },
		{ name: 'within a budget', timeoutMs: 3_000 },
	])('saves every healthy session before the backend closes $name', async ({ timeoutMs }) => {
		const { backend, server } = await startWithQuarantine();
		const lifecycle = server.getContainer().resolve('sessionLifecycle');

		const failures = await stopFailures(server, timeoutMs);

		expect(failures).toEqual([
			expect.objectContaining({
				code: 'PERSISTENCE_SESSION_ADMISSION_CLOSED',
				sessionId: QUARANTINED,
			}),
		]);
		expect(lifecycle.phaseFor(QUARANTINED)).toBe('reset_failed');
		expect(backend.calls.filter((call) => call.includes(QUARANTINED))).toEqual([]);
		expect(backend.calls.at(-1)).toBe('close');
		expect(backend.calls.slice(0, -1).sort()).toEqual([
			`delete:${HEALTHY_RESTORED}:${DROPPED}`,
			`thought:${HEALTHY_RESTORED}`,
			`thought:${HEALTHY_NEW}`,
			`thought:${HEALTHY_NEW}`,
		]);

		const restarted = await startServer(backend);
		expect(ids(restarted, HEALTHY_RESTORED)).toEqual([
			'b-healthy-restored-1',
			'b-healthy-restored-4',
		]);
		expect(ids(restarted, HEALTHY_NEW)).toEqual(['c-healthy-new-1', 'c-healthy-new-2']);
		expect(ids(restarted, QUARANTINED)).toEqual(['a-quarantined-1']);
		await restarted.stop();
	});

	it('reports the staging failure together with a failed drain', async () => {
		const { backend, server } = await startWithQuarantine();
		backend.failingSaves.add(HEALTHY_NEW);

		const failures = await stopFailures(server, undefined);

		expect(failures).toEqual([
			expect.objectContaining({
				code: 'PERSISTENCE_SESSION_ADMISSION_CLOSED',
				sessionId: QUARANTINED,
			}),
			expect.objectContaining({ code: 'PERSISTENCE_DRAIN' }),
		]);
		expect(backend.calls).toContain(`thought:${HEALTHY_RESTORED}`);
		expect(backend.calls).toContain(`delete:${HEALTHY_RESTORED}:${DROPPED}`);
		expect(backend.calls.at(-1)).toBe('close');
	});
});

describe('server stop with unsaved work of a session whose reset failed', () => {
	const [QUARANTINED, HEALTHY] = [asSessionId('q-unsaved'), asSessionId('r-healthy')];
	const BRANCH = asBranchId('q-branch');

	/** Restores one stored thought of the first session, then lets a branch of it fail to save. */
	async function startWithUnsavedWork() {
		const backend = new RecordingBackend();
		await backend.saveThoughtForSession(
			QUARANTINED,
			createTestThought({ id: 'q-unsaved-1', session_id: QUARANTINED })
		);
		const server = await startServer(backend, { maxBranches: 5 });
		backend.failingSaves.add(QUARANTINED);
		const branched = await server.processThought({
			id: 'q-unsaved-2',
			thought: 'accepted on a branch',
			thought_number: 2,
			total_thoughts: 9,
			next_thought_needed: true,
			session_id: QUARANTINED,
			branch_from_thought: 1,
			branch_id: BRANCH,
		});
		expect(branched.isError).not.toBe(true);
		await think(server, QUARANTINED, 3);
		return { backend, server };
	}

	it.each([
		{ name: 'without a budget', timeoutMs: undefined },
		{ name: 'within a budget', timeoutMs: 3_000 },
	])('sends none of it and names the session $name', async ({ timeoutMs }) => {
		// Given: the reset fails, and then the backend recovers
		const { backend, server } = await startWithUnsavedWork();
		const lifecycle = server.getContainer().resolve('sessionLifecycle');
		await expect(server.resetSession(QUARANTINED)).rejects.toThrow('clear failed');
		backend.failingSaves.clear();
		await think(server, HEALTHY, 1);
		await think(server, HEALTHY, 2);
		backend.calls.length = 0;

		// When
		const failures = await stopFailures(server, timeoutMs);

		// Then
		expect(failures).toContainEqual(
			expect.objectContaining({
				code: 'PERSISTENCE_DRAIN',
				message: expect.stringContaining(QUARANTINED),
				withheldSessions: [QUARANTINED],
			})
		);
		expect(lifecycle.phaseFor(QUARANTINED)).toBe('reset_failed');
		expect(backend.calls).toEqual([`thought:${HEALTHY}`, `thought:${HEALTHY}`, 'close']);
		const restarted = await startServer(backend);
		expect(ids(restarted, HEALTHY)).toEqual(['r-healthy-1', 'r-healthy-2']);
		expect(ids(restarted, QUARANTINED)).toEqual(['q-unsaved-1']);
		expect(await backend.listBranchesForSession(QUARANTINED)).toEqual([]);
		expect(await backend.loadEdges(QUARANTINED)).toEqual([]);
		await restarted.stop();
	});

	it('sends nothing at all after a failed reset of all sessions', async () => {
		// Given
		const { backend, server } = await startWithUnsavedWork();
		backend.failingSaves.add(HEALTHY);
		await think(server, HEALTHY, 1);
		vi.spyOn(backend, 'clearAll').mockRejectedValue(new Error('clear of all failed'));
		await expect(server.resetAll()).rejects.toThrow('clear of all failed');
		backend.failingSaves.clear();
		backend.calls.length = 0;

		// When
		const failures = await stopFailures(server, undefined);

		// Then
		expect(failures).toContainEqual(
			expect.objectContaining({
				code: 'PERSISTENCE_DRAIN',
				withheldSessions: [QUARANTINED, HEALTHY],
			})
		);
		expect(backend.calls).toEqual(['close']);
	});
});

describe('server stop that joins a background drain or fails to save', () => {
	const [FAILED, HELD] = [asSessionId('stop-failed'), asSessionId('stop-held')];

	afterEach(() => {
		vi.restoreAllMocks();
	});

	/** Runs `operation` and resolves once the server has joined the drain for its shutdown. */
	async function whenFlushJoined(operation: () => void): Promise<void> {
		const joined = Promise.withResolvers<void>();
		const closeForShutdown = PersistenceBuffer.prototype.closeForShutdown;
		const spy = vi.spyOn(PersistenceBuffer.prototype, 'closeForShutdown');
		spy.mockImplementation(function (this: PersistenceBuffer, timeoutMs) {
			const closed = closeForShutdown.call(this, timeoutMs);
			joined.resolve();
			return closed;
		});
		try {
			operation();
			await withDeadline(joined.promise, 5_000, 'shutdown flush');
		} finally {
			spy.mockRestore();
		}
	}

	it.each([
		{ name: 'without a budget', timeoutMs: undefined },
		{ name: 'within a budget', timeoutMs: 3_000 },
	])('stores a write that failed before the disk recovered $name', async ({ timeoutMs }) => {
		// Given: a size-triggered drain failed one thought and still writes the next session's
		const backend = new RecordingBackend();
		backend.failingSaves.add(FAILED);
		const held = backend.holdSaves(HELD);
		const server = await startServer(backend, { persistenceBufferSize: 2 });
		await think(server, FAILED, 1);
		await think(server, HELD, 1);
		await withDeadline(held.started.promise, 5_000, 'held save');
		expect(backend.calls).toEqual([`thought:${FAILED}`, `thought:${HELD}`]);

		// When: the disk is fixed and the server stops while that drain is running
		backend.failingSaves.clear();
		let stopped: Promise<void> | undefined;
		await whenFlushJoined(() => {
			stopped = server.stop(timeoutMs);
		});
		held.release.resolve();
		await withDeadline(stopped ?? Promise.reject(new Error('not stopped')), 5_000, 'server stop');

		// Then
		expect(backend.calls).toEqual([
			`thought:${FAILED}`,
			`thought:${HELD}`,
			`thought:${FAILED}`,
			'close',
		]);
		const restarted = await startServer(backend);
		expect(ids(restarted, FAILED)).toEqual(['stop-failed-1']);
		expect(ids(restarted, HELD)).toEqual(['stop-held-1']);
		await restarted.stop();
	});

	it('reports the cause and the held writes of a failed drain', async () => {
		// Given
		const backend = new RecordingBackend();
		const server = await startServer(backend);
		const diskFull = Object.assign(new Error('ENOSPC: no space left on device, write'), {
			code: 'ENOSPC',
		});
		vi.spyOn(backend, 'saveThoughtForSession').mockRejectedValue(diskFull);
		await think(server, FAILED, 1);
		await think(server, FAILED, 2);
		const logged = vi.spyOn(StructuredLogger.prototype, 'error').mockReturnValue(undefined);

		// When
		const failures = await stopFailures(server, undefined);

		// Then: the second thought and the edge between the two wait behind the first
		expect(failures).toHaveLength(1);
		expect(failures[0]).toMatchObject({ code: 'PERSISTENCE_DRAIN', heldWrites: 2 });
		expect(failures[0] instanceof Error && failures[0].cause).toBe(diskFull);
		expect(logged).toHaveBeenCalledWith(
			'Persistence write failed; it is kept and retried',
			expect.objectContaining({ sessionId: FAILED, code: 'ENOSPC', heldWrites: 2 })
		);
	});
});
