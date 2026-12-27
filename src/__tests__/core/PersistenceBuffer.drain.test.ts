// allow: SIZE_OK - Task 8's contract matrix is intentionally colocated in its one authorized test file.

import { AsyncLocalStorage } from 'node:async_hooks';
import { inspect } from 'node:util';
import * as v from 'valibot';
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';
import type {
	PersistenceBackend,
	PersistenceRestoreRead,
} from '../../contracts/PersistenceBackend.js';
import {
	asBranchId,
	asEdgeId,
	asSessionId,
	asThoughtId,
	type BranchId,
	type SessionId,
} from '../../contracts/ids.js';
import type { PersistenceWork } from '../../contracts/persistence-work.js';
import type { Summary } from '../../core/compression/Summary.js';
import type { Edge } from '../../core/graph/Edge.js';
import { HistoryManager } from '../../core/HistoryManager.js';
import {
	PersistenceBuffer,
	type PersistenceClock,
	type PersistenceEventEmitter,
	type PersistenceYield,
} from '../../core/PersistenceBuffer.js';
import { createWorkFailure } from '../../core/PersistenceWorkFailure.js';
import { PersistenceWorkQueue } from '../../core/PersistenceWorkQueue.js';
import { PersistenceWriter, type PersistenceDelay } from '../../core/PersistenceWriter.js';
import type { ThoughtData } from '../../core/thought.js';
import {
	PersistenceBacklogFullError,
	PersistenceDrainError,
	PersistenceSessionBarrierReentrancyError,
	PersistenceWriteTimeoutError,
} from '../../core/PersistenceBufferErrors.js';
import { NullLogger } from '../../logger/NullLogger.js';
import { getErrorMessage, PersistencePublicationError } from '../../errors.js';
import type { Logger, LogLevel } from '../../logger/StructuredLogger.js';
import { countClonedRecords, countRetained, isDeepFrozen } from '../helpers/clonedRecords.js';
import { createTestThought } from '../helpers/factories.js';
import { eventLoopTurns } from '../helpers/timers.js';

interface Deferred {
	readonly promise: Promise<void>;
	readonly resolve: () => void;
}

type PromiseOutcome =
	{ readonly status: 'fulfilled' } | { readonly status: 'rejected'; readonly reason: unknown };

interface ThoughtWrite {
	readonly sessionId: SessionId;
	readonly thought: ThoughtData;
}

interface BacktrackWrite extends ThoughtWrite {
	readonly targetThoughtId: ReturnType<typeof asThoughtId>;
}

interface BranchWrite {
	readonly sessionId: SessionId;
	readonly branchId: BranchId;
	readonly thoughts: readonly ThoughtData[];
}

interface BranchDelete {
	readonly sessionId: SessionId;
	readonly branchId: BranchId;
}

interface SnapshotWrite<T> {
	readonly sessionId: SessionId;
	readonly snapshot: readonly T[];
}

interface PersistenceHandlers {
	readonly thought?: (write: ThoughtWrite) => Promise<void>;
	readonly backtrack?: (write: BacktrackWrite) => Promise<void>;
	readonly branch?: (write: BranchWrite) => Promise<void>;
	readonly branchDelete?: (write: BranchDelete) => Promise<void>;
	readonly edges?: (write: SnapshotWrite<Edge>) => Promise<void>;
	readonly summaries?: (write: SnapshotWrite<Summary>) => Promise<void>;
	readonly clearSession?: (sessionId: SessionId) => Promise<void>;
}

class ExpectedWriteError extends Error {
	public constructor(message: string) {
		super(message);
		this.name = 'ExpectedWriteError';
	}
}

class CoordinatorFault extends Error {
	public constructor() {
		super('coordinator fault');
		this.name = 'CoordinatorFault';
	}
}

class RecordingPersistence implements PersistenceBackend {
	public readonly thoughtWrites: ThoughtWrite[] = [];
	public readonly backtrackWrites: BacktrackWrite[] = [];
	public readonly branchWrites: BranchWrite[] = [];
	public readonly branchDeletes: BranchDelete[] = [];
	public readonly edgeWrites: SnapshotWrite<Edge>[] = [];
	public readonly summaryWrites: SnapshotWrite<Summary>[] = [];
	public readonly scopedThoughts: ThoughtWrite[] = [];
	public readonly scopedBranches: BranchWrite[] = [];

	public constructor(private readonly _handlers: PersistenceHandlers = {}) {}

	public async saveThoughtForSession(sessionId: SessionId, thought: ThoughtData): Promise<void> {
		const write = { sessionId, thought };
		this.scopedThoughts.push(write);
		this.thoughtWrites.push(write);
		await this._handlers.thought?.(write);
	}

	public async saveBacktrackForSession(
		sessionId: SessionId,
		thought: ThoughtData,
		targetThoughtId: ReturnType<typeof asThoughtId>
	): Promise<void> {
		const write = { sessionId, thought, targetThoughtId };
		this.backtrackWrites.push(write);
		await this._handlers.backtrack?.(write);
	}

	public async loadHistoryForSession(_sessionId: SessionId): Promise<ThoughtData[]> {
		return [];
	}

	public async saveBranchForSession(
		sessionId: SessionId,
		branchId: BranchId,
		thoughts: readonly ThoughtData[]
	): Promise<void> {
		const write = { sessionId, branchId, thoughts: [...thoughts] };
		this.scopedBranches.push(write);
		this.branchWrites.push(write);
		await this._handlers.branch?.(write);
	}

	public async deleteBranchForSession(sessionId: SessionId, branchId: BranchId): Promise<void> {
		const write = { sessionId, branchId };
		this.branchDeletes.push(write);
		await this._handlers.branchDelete?.(write);
	}

	public async loadBranchForSession(
		_sessionId: SessionId,
		_branchId: BranchId
	): Promise<ThoughtData[] | undefined> {
		return undefined;
	}

	public async listBranchesForSession(_sessionId: SessionId): Promise<BranchId[]> {
		return [];
	}

	public async listSessions(): Promise<SessionId[]> {
		return [];
	}

	public async loadAllSessionsForRestore(): Promise<PersistenceRestoreRead> {
		return { sessions: [] };
	}

	public async healthy(): Promise<boolean> {
		return true;
	}

	public async clearAll(): Promise<void> {}

	public async clearSession(sessionId: SessionId): Promise<void> {
		await this._handlers.clearSession?.(sessionId);
	}

	public async close(): Promise<void> {}

	public async saveEdges(sessionId: SessionId, edges: readonly Edge[]): Promise<void> {
		const write = { sessionId, snapshot: [...edges] };
		this.edgeWrites.push(write);
		await this._handlers.edges?.(write);
	}

	public async loadEdges(_sessionId: SessionId): Promise<Edge[]> {
		return [];
	}

	public async saveSummaries(sessionId: SessionId, summaries: readonly Summary[]): Promise<void> {
		const write = { sessionId, snapshot: [...summaries] };
		this.summaryWrites.push(write);
		await this._handlers.summaries?.(write);
	}

	public async loadSummaries(_sessionId: SessionId): Promise<Summary[]> {
		return [];
	}
}

interface Harness {
	readonly buffer: PersistenceBuffer;
}

interface HarnessOptions {
	readonly persistence: PersistenceBackend;
	readonly maxRetries?: number;
	readonly bufferSize?: number;
	readonly flushInterval?: number;
	readonly eventEmitter?: PersistenceEventEmitter;
	readonly delay?: PersistenceDelay;
	readonly maxPendingThoughtsPerSession?: number;
	readonly logger?: Logger;
	readonly clock?: PersistenceClock;
	readonly writeTimeout?: number;
	/**
	 * Scheduler between two writes, or `production` for the default one. Most cases count microtasks,
	 * so without this option a drain stays inside them.
	 */
	readonly yieldTurn?: PersistenceYield | 'production';
}

/** Taken before any test replaces the global timers. */
const realSetImmediate = setImmediate;
const activeBuffers: PersistenceBuffer[] = [];
const deferredReleases: Array<() => void> = [];
const TEST_SESSION_ID = asSessionId('test-session');

function createDeferred(): Deferred {
	let release = (): void => {};
	const promise = new Promise<void>((resolve) => {
		release = resolve;
	});
	deferredReleases.push(release);
	return { promise, resolve: release };
}

function createHarness(options: HarnessOptions): Harness {
	const buffer = new PersistenceBuffer({
		persistence: options.persistence,
		bufferSize: options.bufferSize ?? 100,
		flushInterval: options.flushInterval ?? 1_000,
		maxRetries: options.maxRetries ?? 0,
		eventEmitter: options.eventEmitter,
		delay: options.delay,
		maxPendingThoughtsPerSession: options.maxPendingThoughtsPerSession,
		logger: options.logger,
		clock: options.clock,
		writeTimeout: options.writeTimeout,
		yieldTurn:
			options.yieldTurn === 'production'
				? undefined
				: (options.yieldTurn ?? (() => Promise.resolve())),
	});
	activeBuffers.push(buffer);
	return { buffer };
}

function drain(buffer: PersistenceBuffer): Promise<void> {
	return buffer.drain();
}

function drainSession(buffer: PersistenceBuffer, sessionId: SessionId): Promise<void> {
	return buffer.drainSession(sessionId);
}

function acceptThought(harness: Harness, sessionId: SessionId, thoughtNumber: number): void {
	const thought = createTestThought({
		id: `${sessionId}-thought-${thoughtNumber}`,
		session_id: sessionId,
		thought_number: thoughtNumber,
	});
	acceptThoughtData(harness, sessionId, thought);
}

function acceptThoughtData(harness: Harness, sessionId: SessionId, thought: ThoughtData): void {
	harness.buffer.bufferThought(sessionId, thought);
}

function acceptBranch(
	buffer: PersistenceBuffer,
	sessionId: SessionId,
	branchId: BranchId,
	thoughts: readonly ThoughtData[]
): void {
	buffer.bufferBranch(sessionId, branchId, thoughts);
}

function acceptBranchDelete(
	buffer: PersistenceBuffer,
	sessionId: SessionId,
	branchId: BranchId
): void {
	buffer.deleteBranch(sessionId, branchId);
}

function acceptEdges(harness: Harness, sessionId: SessionId, edges: readonly Edge[]): void {
	harness.buffer.bufferEdges(sessionId, edges);
}

function acceptSummaries(
	buffer: PersistenceBuffer,
	sessionId: SessionId,
	summaries: readonly Summary[]
): void {
	buffer.bufferSummaries(sessionId, summaries);
}

function edge(sessionId: SessionId, suffix: string, createdAt: number): Edge {
	return {
		id: asEdgeId(`edge-${suffix}`),
		from: asThoughtId(`from-${suffix}`),
		to: asThoughtId(`to-${suffix}`),
		kind: 'sequence',
		sessionId,
		createdAt,
	};
}

function summary(sessionId: SessionId, suffix: string): Summary {
	return {
		id: `summary-${suffix}`,
		sessionId,
		rootThoughtId: asThoughtId(`root-${suffix}`),
		coveredIds: [asThoughtId(`covered-${suffix}`)],
		coveredRange: [1, 1],
		topics: ['persistence'],
		aggregateConfidence: 0.8,
		createdAt: 1,
	};
}

function settle(promise: Promise<void>): Promise<PromiseOutcome> {
	return promise.then(
		() => ({ status: 'fulfilled' }),
		(reason: unknown) => ({ status: 'rejected', reason })
	);
}

function settlementProbe(promise: Promise<void>): () => boolean {
	let settled = false;
	void promise.then(
		() => {
			settled = true;
		},
		() => {
			settled = true;
		}
	);
	return () => settled;
}

/** Enough for a drain to acknowledge one write, take its turn and send the next one. */
async function flushMicrotasks(): Promise<void> {
	await Promise.resolve();
	await Promise.resolve();
	await Promise.resolve();
	await Promise.resolve();
	await Promise.resolve();
}

beforeEach(() => {
	vi.useFakeTimers({ shouldAdvanceTime: false });
});

afterEach(async () => {
	for (const buffer of activeBuffers.splice(0)) buffer.stopFlushTimer();
	for (const release of deferredReleases.splice(0)) release();
	await vi.runAllTimersAsync();
	vi.clearAllTimers();
	vi.useRealTimers();
});

describe('PersistenceBuffer joinable drain generation', () => {
	it('returns exact shared identity for drain, flush, and drain joiners', async () => {
		// Given
		const gate = createDeferred();
		const persistence = new RecordingPersistence({ thought: async () => gate.promise });
		const harness = createHarness({ persistence });
		acceptThought(harness, TEST_SESSION_ID, 1);

		// When
		const first = drain(harness.buffer);
		const second = harness.buffer.flush();
		const third = drain(harness.buffer);

		// Then
		try {
			expect(first).toBe(second);
			expect(second).toBe(third);
		} finally {
			gate.resolve();
			await Promise.all([settle(first), settle(second), settle(third)]);
		}
	});

	it('keeps every joiner pending while the first backend write is blocked', async () => {
		// Given
		const gate = createDeferred();
		const persistence = new RecordingPersistence({ thought: async () => gate.promise });
		const harness = createHarness({ persistence });
		acceptThought(harness, TEST_SESSION_ID, 1);

		// When
		const first = drain(harness.buffer);
		const second = harness.buffer.flush();
		const third = drain(harness.buffer);
		const probes = [settlementProbe(first), settlementProbe(second), settlementProbe(third)];
		await flushMicrotasks();

		// Then
		try {
			expect(probes.map((probe) => probe())).toEqual([false, false, false]);
		} finally {
			gate.resolve();
			await Promise.all([settle(first), settle(second), settle(third)]);
		}
	});

	it('settles late accepted work before the active generation resolves', async () => {
		// Given
		const gate = createDeferred();
		const persistence = new RecordingPersistence({
			thought: async () => {
				if (persistence.thoughtWrites.length === 1) await gate.promise;
			},
		});
		const harness = createHarness({ persistence });
		acceptThoughtData(
			harness,
			TEST_SESSION_ID,
			createTestThought({ id: 'shared-acceptance-id', thought_number: 1 })
		);

		// When
		const generation = settle(drain(harness.buffer));
		await flushMicrotasks();
		acceptThoughtData(
			harness,
			TEST_SESSION_ID,
			createTestThought({ id: 'shared-acceptance-id', thought_number: 2 })
		);
		gate.resolve();
		const outcome = await generation;

		// Then
		expect(outcome).toEqual({ status: 'fulfilled' });
		expect(persistence.thoughtWrites.map((write) => write.thought.thought_number)).toEqual([1, 2]);
	});
});

describe('PersistenceBuffer bounded attributable retries', () => {
	it.each([-1, 0.5])(
		'rejects invalid retry bound %s before accepting a persistence policy',
		(maxRetries) => {
			// Given
			const persistence = new RecordingPersistence();

			// When
			const construct = (): PersistenceWriter => new PersistenceWriter({ persistence, maxRetries });

			// Then
			expect(construct).toThrow(new RangeError('maxRetries must be a non-negative safe integer'));
		}
	);

	it('retries with zero delay from an explicitly empty schedule and persists the work', async () => {
		// Given
		const retryDelays: number[] = [];
		const persistence = new RecordingPersistence({
			thought: async () => {
				if (persistence.thoughtWrites.length === 1) throw new ExpectedWriteError('first attempt');
			},
		});
		const writer = new PersistenceWriter({
			persistence,
			maxRetries: 1,
			retryDelays: [],
			delay: async (milliseconds) => {
				retryDelays.push(milliseconds);
			},
		});
		const queue = new PersistenceWorkQueue();
		const work = queue.enqueueThought(TEST_SESSION_ID, createTestThought({ thought_number: 1 }));

		// When
		const { failure } = await writer.write(work);

		// Then
		expect(failure).toBeUndefined();
		expect(retryDelays).toEqual([0]);
		expect(persistence.thoughtWrites.map((write) => write.thought.thought_number)).toEqual([1, 1]);
	});

	it('holds later same-session writes in the generation a thought fails and retries it first later', async () => {
		// Given
		const sessionId = asSessionId('partial-session');
		let failSecond = true;
		const persistence = new RecordingPersistence({
			thought: async ({ thought }) => {
				if (thought.thought_number === 2 && failSecond) throw new ExpectedWriteError('second');
			},
		});
		const harness = createHarness({ persistence, maxRetries: 0 });
		acceptThought(harness, sessionId, 1);
		acceptThought(harness, sessionId, 2);
		acceptThought(harness, sessionId, 3);

		// When
		const first = await settle(drain(harness.buffer));
		const writesAfterFirst = persistence.thoughtWrites.map((write) => write.thought.thought_number);
		failSecond = false;
		const second = await settle(drain(harness.buffer));

		// Then
		expect(first).toMatchObject({
			status: 'rejected',
			reason: {
				name: 'PersistenceDrainError',
				code: 'PERSISTENCE_DRAIN',
				failures: [{ sessionId, kind: 'thought', attempts: 1 }],
			},
		});
		expect(writesAfterFirst).toEqual([1, 2]);
		expect(second).toEqual({ status: 'fulfilled' });
		expect(persistence.thoughtWrites.map((write) => write.thought.thought_number)).toEqual([
			1, 2, 2, 3,
		]);
	});

	it('uses the same named SessionId and only scoped persistence methods for every retry', async () => {
		// Given
		const sessionId = asSessionId('named-retry');
		const persistence = new RecordingPersistence({
			thought: async ({ sessionId: actualSessionId }) => {
				if (actualSessionId === undefined) throw new ExpectedWriteError('legacy method');
				if (persistence.scopedThoughts.length === 1) throw new ExpectedWriteError('retry once');
			},
		});
		const harness = createHarness({ persistence, maxRetries: 1 });
		acceptThought(harness, sessionId, 1);

		// When
		const outcomePromise = settle(drain(harness.buffer));
		await vi.runAllTimersAsync();
		const outcome = await outcomePromise;

		// Then
		expect(outcome).toEqual({ status: 'fulfilled' });
		expect(persistence.scopedThoughts.map((write) => write.sessionId)).toEqual([
			sessionId,
			sessionId,
		]);
	});

	it('rejects with a typed failure after exactly maxRetries plus one attempts and retains work', async () => {
		// Given
		const sessionId = asSessionId('bounded-retry');
		const failure = new ExpectedWriteError('always fails');
		const persistence = new RecordingPersistence({
			thought: async () => {
				throw failure;
			},
		});
		const harness = createHarness({ persistence, maxRetries: 2 });
		acceptThought(harness, sessionId, 1);

		// When
		const outcomePromise = settle(drain(harness.buffer));
		await vi.runAllTimersAsync();
		const outcome = await outcomePromise;

		// Then
		expect(persistence.thoughtWrites).toHaveLength(3);
		expect(outcome).toMatchObject({
			status: 'rejected',
			reason: {
				name: 'PersistenceDrainError',
				code: 'PERSISTENCE_DRAIN',
				failures: [{ sessionId, kind: 'thought', attempts: 3, cause: failure }],
			},
		});
	});

	it('lets timer generations retry exhausted work only after its backoff while explicit drains retry at once', async () => {
		// Given
		const sessionId = asSessionId('timer-exhaustion');
		const persistence = new RecordingPersistence({
			thought: async () => {
				throw new ExpectedWriteError('terminal');
			},
		});
		const harness = createHarness({ persistence, maxRetries: 0, flushInterval: 100 });
		acceptThought(harness, sessionId, 1);
		harness.buffer.startFlushTimer();

		// When
		const first = await settle(drain(harness.buffer));
		const second = await settle(drain(harness.buffer));
		await vi.advanceTimersByTimeAsync(100);
		const attemptsBeforeBackoff = persistence.thoughtWrites.length;
		await vi.advanceTimersByTimeAsync(100);
		const attemptsAfterBackoff = persistence.thoughtWrites.length;

		// Then
		expect(first.status).toBe('rejected');
		expect(second.status).toBe('rejected');
		expect(attemptsBeforeBackoff).toBe(2);
		expect(attemptsAfterBackoff).toBe(3);
	});

	it('doubles the background retry backoff per failure and caps it at one minute', async () => {
		// Given
		const attemptTimes: number[] = [];
		const persistence = new RecordingPersistence({
			thought: async () => {
				attemptTimes.push(Date.now());
				throw new ExpectedWriteError('terminal');
			},
		});
		const harness = createHarness({ persistence, maxRetries: 0, flushInterval: 10_000 });
		acceptThought(harness, asSessionId('backoff-cap'), 1);
		const startedAt = Date.now();
		await settle(drain(harness.buffer));
		harness.buffer.startFlushTimer();

		// When
		await vi.advanceTimersByTimeAsync(200_000);
		const explicit = await settle(drain(harness.buffer));

		// Then
		expect(explicit.status).toBe('rejected');
		expect(attemptTimes.map((time) => time - startedAt)).toEqual([
			0, 10_000, 30_000, 70_000, 130_000, 190_000, 200_000,
		]);
	});

	it('holds later writes behind a failed thought until a capacity trigger retries it after its backoff', async () => {
		// Given
		const sessionId = asSessionId('capacity-exhaustion');
		let failFirst = true;
		const persistence = new RecordingPersistence({
			thought: async ({ thought }) => {
				if (thought.thought_number === 1 && failFirst) throw new ExpectedWriteError('terminal');
			},
		});
		const harness = createHarness({
			persistence,
			maxRetries: 0,
			bufferSize: 1,
			flushInterval: 100,
		});
		acceptThought(harness, sessionId, 1);
		await flushMicrotasks();

		// When
		acceptThought(harness, sessionId, 2);
		await flushMicrotasks();
		const writesBeforeBackoff = persistence.thoughtWrites.map(
			(write) => write.thought.thought_number
		);
		failFirst = false;
		await vi.advanceTimersByTimeAsync(100);
		acceptThought(harness, sessionId, 3);
		await vi.advanceTimersByTimeAsync(0);

		// Then
		expect(writesBeforeBackoff).toEqual([1]);
		expect(persistence.thoughtWrites.map((write) => write.thought.thought_number)).toEqual([
			1, 1, 2, 3,
		]);
	});
});

describe('PersistenceBuffer auxiliary-only work', () => {
	it('dispatches a frozen backtrack payload with its accepted stable target id', async () => {
		const sessionId = asSessionId('frozen-backtrack');
		const persistence = new RecordingPersistence();
		const harness = createHarness({ persistence });
		const accepted = createTestThought({
			id: 'backtrack-id',
			session_id: sessionId,
			thought_type: 'backtrack',
			backtrack_target: 1,
			available_mcp_tools: ['before'],
		});
		harness.buffer.bufferBacktrack(sessionId, accepted, asThoughtId('stable-target'));
		accepted.retracted = true;
		accepted.available_mcp_tools?.push('after');

		await drain(harness.buffer);

		expect(persistence.backtrackWrites).toHaveLength(1);
		expect(persistence.backtrackWrites[0]).toMatchObject({
			sessionId,
			targetThoughtId: asThoughtId('stable-target'),
			thought: { available_mcp_tools: ['before'] },
		});
		expect(persistence.backtrackWrites[0]?.thought).not.toHaveProperty('retracted');
	});

	it('orders a corrected replacement after an already selected stale branch snapshot', async () => {
		const sessionId = asSessionId('stale-branch-correction');
		const branchId = asBranchId('branch');
		const gate = createDeferred();
		const events: string[] = [];
		const persistence = new RecordingPersistence({
			branch: async () => {
				events.push('branch');
				if (persistence.branchWrites.length === 1) await gate.promise;
			},
			backtrack: async () => {
				events.push('backtrack');
			},
		});
		const harness = createHarness({ persistence });
		const retainedTarget = createTestThought({
			id: 'target-id',
			session_id: sessionId,
			branch_id: branchId,
		});
		acceptBranch(harness.buffer, sessionId, branchId, [retainedTarget]);
		const draining = drain(harness.buffer);
		await flushMicrotasks();
		harness.buffer.bufferBacktrack(
			sessionId,
			createTestThought({
				id: 'backtrack-id',
				session_id: sessionId,
				thought_type: 'backtrack',
				backtrack_target: 1,
			}),
			asThoughtId('target-id')
		);
		acceptBranch(harness.buffer, sessionId, branchId, [{ ...retainedTarget, retracted: true }]);
		gate.resolve();

		await draining;

		expect(events).toEqual(['branch', 'backtrack', 'branch']);
		expect(persistence.branchWrites.map((write) => write.thoughts)).toEqual([
			[retainedTarget],
			[{ ...retainedTarget, retracted: true }],
		]);
	});

	it('attributes an atomic backtrack failure to its originating token and retries it', async () => {
		const sessionId = asSessionId('backtrack-token-failure');
		const failure = new ExpectedWriteError('atomic backtrack failed');
		let shouldFail = true;
		const persistence = new RecordingPersistence({
			backtrack: async () => {
				if (shouldFail) throw failure;
			},
		});
		const harness = createHarness({ persistence, maxRetries: 0 });
		harness.buffer.bufferBacktrack(
			sessionId,
			createTestThought({
				id: 'backtrack-id',
				session_id: sessionId,
				thought_type: 'backtrack',
				backtrack_target: 1,
			}),
			asThoughtId('target-id')
		);

		const first = await settle(drain(harness.buffer));
		shouldFail = false;
		const second = await settle(drain(harness.buffer));

		expect(first).toMatchObject({
			status: 'rejected',
			reason: {
				failures: [
					{
						kind: 'backtrack',
						token: 'persistence-work-1',
						sessionId,
						attempts: 1,
						cause: failure,
					},
				],
			},
		});
		expect(second).toEqual({ status: 'fulfilled' });
		expect(persistence.backtrackWrites).toHaveLength(2);
	});

	it('drains edge-only work without requiring a thought', async () => {
		// Given
		const sessionId = asSessionId('edge-only');
		const failure = new ExpectedWriteError('edge failure');
		const persistence = new RecordingPersistence({
			edges: async () => {
				throw failure;
			},
		});
		const harness = createHarness({ persistence, maxRetries: 0 });
		acceptEdges(harness, sessionId, [edge(sessionId, 'only', 1)]);

		// When
		const outcome = await settle(drain(harness.buffer));

		// Then
		expect(persistence.edgeWrites).toHaveLength(1);
		expect(outcome).toMatchObject({
			status: 'rejected',
			reason: {
				name: 'PersistenceDrainError',
				failures: [{ sessionId, kind: 'edge', attempts: 1, cause: failure }],
			},
		});
	});

	it('drains branch-only work through the scoped branch method and rejects exhaustion', async () => {
		// Given
		const sessionId = asSessionId('branch-only');
		const branchId = asBranchId('branch-a');
		const failure = new ExpectedWriteError('branch failure');
		const persistence = new RecordingPersistence({
			branch: async () => {
				throw failure;
			},
		});
		const harness = createHarness({ persistence, maxRetries: 0 });
		acceptBranch(harness.buffer, sessionId, branchId, [
			createTestThought({ id: 'branch-thought', session_id: sessionId }),
		]);

		// When
		const outcome = await settle(drain(harness.buffer));

		// Then
		expect(persistence.scopedBranches).toHaveLength(1);
		expect(outcome).toMatchObject({
			status: 'rejected',
			reason: {
				name: 'PersistenceDrainError',
				failures: [{ sessionId, kind: 'branch', key: branchId, attempts: 1, cause: failure }],
			},
		});
	});

	it('drains summary-only work and rejects exhaustion', async () => {
		// Given
		const sessionId = asSessionId('summary-only');
		const failure = new ExpectedWriteError('summary failure');
		const persistence = new RecordingPersistence({
			summaries: async () => {
				throw failure;
			},
		});
		const harness = createHarness({ persistence, maxRetries: 0 });
		acceptSummaries(harness.buffer, sessionId, [summary(sessionId, 'only')]);

		// When
		const outcome = await settle(drain(harness.buffer));

		// Then
		expect(persistence.summaryWrites).toHaveLength(1);
		expect(outcome).toMatchObject({
			status: 'rejected',
			reason: {
				name: 'PersistenceDrainError',
				failures: [{ sessionId, kind: 'summary', attempts: 1, cause: failure }],
			},
		});
	});

	it('captures a shallow branch snapshot at acceptance time', async () => {
		// Given
		const sessionId = asSessionId('branch-snapshot');
		const branchId = asBranchId('branch-snapshot');
		const original = createTestThought({ id: 'original', session_id: sessionId });
		const mutableInput = [original];
		const persistence = new RecordingPersistence();
		const harness = createHarness({ persistence });
		acceptBranch(harness.buffer, sessionId, branchId, mutableInput);
		mutableInput.push(createTestThought({ id: 'late-mutation', session_id: sessionId }));

		// When
		const outcome = await settle(drain(harness.buffer));

		// Then
		expect(outcome).toEqual({ status: 'fulfilled' });
		expect(persistence.branchWrites[0]?.thoughts).toEqual([original]);
	});
});

describe('PersistenceBuffer versioned auxiliary acknowledgements', () => {
	it('coalesces save then delete at one branch coordinate with the delete as last write', () => {
		const sessionId = asSessionId('branch-delete-coalesce');
		const branchId = asBranchId('branch');
		const queue = new PersistenceWorkQueue();
		const save = queue.replaceBranch(sessionId, branchId, [createTestThought()]);
		const deletion = queue.deleteBranch(sessionId, branchId);
		const selected = new Set<string>();

		expect(queue.nextEligibleWork(selected, 'explicit')).toEqual(deletion);
		expect(deletion).toMatchObject({ operation: 'delete', version: 2 });
		queue.acknowledgeSuccess(save);
		expect(queue.pendingWorkCount).toBe(1);
	});

	it('writes an in-flight branch save before the accepted delete in the same generation', async () => {
		const sessionId = asSessionId('branch-delete-in-flight');
		const branchId = asBranchId('branch');
		const saveGate = createDeferred();
		const events: string[] = [];
		const persistence = new RecordingPersistence({
			branch: async () => {
				events.push('save');
				await saveGate.promise;
			},
			branchDelete: async () => {
				events.push('delete');
			},
		});
		const harness = createHarness({ persistence });
		acceptBranch(harness.buffer, sessionId, branchId, [createTestThought()]);
		const draining = drain(harness.buffer);
		await flushMicrotasks();

		acceptBranchDelete(harness.buffer, sessionId, branchId);
		saveGate.resolve();
		await draining;

		expect(events).toEqual(['save', 'delete']);
	});

	it('retains an attributable branch deletion failure for an explicit retry', async () => {
		const sessionId = asSessionId('branch-delete-failure');
		const branchId = asBranchId('branch');
		let fail = true;
		const persistence = new RecordingPersistence({
			branchDelete: async () => {
				if (fail) throw new ExpectedWriteError('delete failed');
			},
		});
		const harness = createHarness({ persistence, maxRetries: 0 });
		acceptBranchDelete(harness.buffer, sessionId, branchId);

		await expect(drain(harness.buffer)).rejects.toMatchObject({
			failures: [expect.objectContaining({ kind: 'branch', key: branchId, version: 1 })],
		});
		fail = false;
		await drain(harness.buffer);

		expect(persistence.branchDeletes).toHaveLength(2);
	});

	it('does not let stale v1 success clear v2 and writes v2 in the same generation', async () => {
		// Given
		const sessionId = asSessionId('edge-version-success');
		const gate = createDeferred();
		const persistence = new RecordingPersistence({
			edges: async () => {
				if (persistence.edgeWrites.length === 1) await gate.promise;
			},
		});
		const harness = createHarness({ persistence });
		const v1 = [edge(sessionId, 'v1', 1)];
		const v2 = [...v1, edge(sessionId, 'v2', 2)];
		acceptThought(harness, sessionId, 1);
		acceptEdges(harness, sessionId, v1);

		// When
		const generation = settle(drain(harness.buffer));
		await flushMicrotasks();
		acceptEdges(harness, sessionId, v2);
		gate.resolve();
		const outcome = await generation;

		// Then
		expect(outcome).toEqual({ status: 'fulfilled' });
		expect(persistence.edgeWrites.map((write) => write.snapshot.map((item) => item.id))).toEqual([
			v1.map((item) => item.id),
			v2.map((item) => item.id),
		]);
	});

	it('does not let stale v1 failure fail v2 when v2 succeeds in the same generation', async () => {
		// Given
		const sessionId = asSessionId('edge-version-failure');
		const gate = createDeferred();
		const persistence = new RecordingPersistence({
			edges: async () => {
				if (persistence.edgeWrites.length === 1) {
					await gate.promise;
					throw new ExpectedWriteError('stale v1 failure');
				}
			},
		});
		const harness = createHarness({ persistence, maxRetries: 0 });
		const v1 = [edge(sessionId, 'failure-v1', 1)];
		const v2 = [...v1, edge(sessionId, 'failure-v2', 2)];
		acceptThought(harness, sessionId, 1);
		acceptEdges(harness, sessionId, v1);

		// When
		const generation = settle(drain(harness.buffer));
		await flushMicrotasks();
		acceptEdges(harness, sessionId, v2);
		gate.resolve();
		const outcome = await generation;

		// Then
		expect(outcome).toEqual({ status: 'fulfilled' });
		expect(persistence.edgeWrites.map((write) => write.snapshot.length)).toEqual([1, 2]);
	});
});

describe('PersistenceBuffer session-filtered barriers', () => {
	it('selects only requested session work and projects only its terminal failure', () => {
		// Given
		const sessionA = asSessionId('queue-session-a');
		const sessionB = asSessionId('queue-session-b');
		const queue = new PersistenceWorkQueue();
		const workA = queue.enqueueThought(sessionA, createTestThought({ session_id: sessionA }));
		const workB = queue.enqueueThought(sessionB, createTestThought({ session_id: sessionB }));
		const failureA = new ExpectedWriteError('A failed');
		const failureB = new ExpectedWriteError('B failed');
		queue.acknowledgeFailure(workA, {
			kind: 'thought',
			token: workA.token,
			sessionId: sessionA,
			attempts: 1,
			cause: failureA,
		});
		queue.acknowledgeFailure(workB, {
			kind: 'thought',
			token: workB.token,
			sessionId: sessionB,
			attempts: 1,
			cause: failureB,
		});

		// When
		const selected = queue.nextEligibleWork(new Set(), 'explicit', sessionB);
		const result = queue.generationResult(undefined, sessionB);

		// Then
		expect(selected).toMatchObject({ token: workB.token, sessionId: sessionB });
		expect(result.failures).toEqual([
			{ kind: 'thought', token: workB.token, sessionId: sessionB, attempts: 1, cause: failureB },
		]);
	});

	it('joins an active global generation and includes A work accepted while B is blocked', async () => {
		// Given
		const sessionA = asSessionId('join-session-a');
		const sessionB = asSessionId('join-session-b');
		const gate = createDeferred();
		const persistence = new RecordingPersistence({
			thought: async ({ thought }) => {
				if (thought.session_id === sessionB) await gate.promise;
			},
		});
		const harness = createHarness({ persistence });
		acceptThought(harness, sessionB, 1);
		const globalDrain = settle(drain(harness.buffer));
		await flushMicrotasks();

		// When
		const sessionDrain = drainSession(harness.buffer, sessionA);
		const sessionSettled = settlementProbe(sessionDrain);
		acceptThought(harness, sessionA, 1);
		await flushMicrotasks();
		const settledBeforeRelease = sessionSettled();
		gate.resolve();
		const [globalOutcome, sessionOutcome] = await Promise.all([globalDrain, settle(sessionDrain)]);

		// Then
		expect(settledBeforeRelease).toBe(false);
		expect(globalOutcome).toEqual({ status: 'fulfilled' });
		expect(sessionOutcome).toEqual({ status: 'fulfilled' });
		expect(persistence.thoughtWrites.map((write) => write.thought.session_id)).toEqual([
			sessionB,
			sessionA,
		]);
	});

	it('resolves A projection when only B fails while the global generation rejects', async () => {
		// Given
		const sessionA = asSessionId('projection-a');
		const sessionB = asSessionId('projection-b');
		const persistence = new RecordingPersistence({
			thought: async ({ thought }) => {
				if (thought.session_id === sessionB) throw new ExpectedWriteError('B failed');
			},
		});
		const harness = createHarness({ persistence, maxRetries: 0 });
		acceptThought(harness, sessionA, 1);
		acceptThought(harness, sessionB, 1);

		// When
		const globalDrain = settle(drain(harness.buffer));
		const sessionDrain = settle(drainSession(harness.buffer, sessionA));
		const [globalOutcome, sessionOutcome] = await Promise.all([globalDrain, sessionDrain]);

		// Then
		expect(globalOutcome).toMatchObject({ status: 'rejected' });
		expect(sessionOutcome).toEqual({ status: 'fulfilled' });
	});

	it('rejects A with only A failures and rearms retained A work on a later session drain', async () => {
		// Given
		const sessionA = asSessionId('failure-a');
		const sessionB = asSessionId('failure-b');
		let failA = true;
		const persistence = new RecordingPersistence({
			thought: async ({ thought }) => {
				if (thought.session_id === sessionA && failA) throw new ExpectedWriteError('A failed');
				if (thought.session_id === sessionB) throw new ExpectedWriteError('B failed');
			},
		});
		const harness = createHarness({ persistence, maxRetries: 0 });
		acceptThought(harness, sessionA, 1);
		acceptThought(harness, sessionB, 1);

		// When
		const first = await settle(drainSession(harness.buffer, sessionA));
		failA = false;
		const second = await settle(drainSession(harness.buffer, sessionA));

		// Then
		expect(first).toMatchObject({
			status: 'rejected',
			reason: {
				name: 'PersistenceDrainError',
				failures: [{ sessionId: sessionA, kind: 'thought', attempts: 1 }],
			},
		});
		expect(second).toEqual({ status: 'fulfilled' });
		expect(
			persistence.thoughtWrites.filter((write) => write.thought.session_id === sessionA)
		).toHaveLength(2);
	});

	it('propagates an unrelated coordinator fault unchanged', async () => {
		// Given
		const sessionId = asSessionId('coordinator-session');
		const fault = new CoordinatorFault();
		const persistence = new RecordingPersistence({
			thought: async () => {
				throw new ExpectedWriteError('retry once');
			},
		});
		const harness = createHarness({
			persistence,
			maxRetries: 1,
			delay: async () => {
				throw fault;
			},
		});
		acceptThought(harness, sessionId, 1);

		// When
		const outcome = await settle(drainSession(harness.buffer, sessionId));

		// Then
		expect(outcome).toEqual({ status: 'rejected', reason: fault });
	});

	it('keeps a reset-like continuation pending until accepted A work settles', async () => {
		// Given
		const sessionId = asSessionId('reset-order');
		const gate = createDeferred();
		const persistence = new RecordingPersistence({ thought: async () => gate.promise });
		const harness = createHarness({ persistence });
		acceptThought(harness, sessionId, 1);
		let continuationRan = false;

		// When
		const continuation = drainSession(harness.buffer, sessionId).then(() => {
			continuationRan = true;
		});
		await flushMicrotasks();
		const ranBeforeRelease = continuationRan;
		gate.resolve();
		await settle(continuation);

		// Then
		expect(ranBeforeRelease).toBe(false);
		expect(continuationRan).toBe(true);
	});

	it('keeps a reset barrier behind an accepted atomic backtrack', async () => {
		const sessionId = asSessionId('backtrack-reset-order');
		const gate = createDeferred();
		const events: string[] = [];
		const persistence = new RecordingPersistence({
			backtrack: async () => {
				events.push('backtrack:start');
				await gate.promise;
				events.push('backtrack:complete');
			},
		});
		const harness = createHarness({ persistence });
		harness.buffer.bufferBacktrack(
			sessionId,
			createTestThought({
				id: 'reset-race-backtrack',
				session_id: sessionId,
				thought_type: 'backtrack',
				backtrack_target: 1,
			}),
			asThoughtId('reset-race-target')
		);
		const activeDrain = drain(harness.buffer);
		await flushMicrotasks();

		const barrier = harness.buffer.withSessionResetBarrier(sessionId, async () => {
			events.push('reset');
		});
		await flushMicrotasks();
		expect(events).toEqual(['backtrack:start']);

		gate.resolve();
		await Promise.all([activeDrain, barrier]);
		expect(events).toEqual(['backtrack:start', 'backtrack:complete', 'reset']);
	});
});

describe('PersistenceBuffer exclusive session lifecycle barrier', () => {
	it('closes A admission synchronously, waits for prior A, and does not wait for blocked B', async () => {
		// Given
		const sessionA = asSessionId('barrier-session-a');
		const sessionB = asSessionId('barrier-session-b');
		const oldAGate = createDeferred();
		const blockedBGate = createDeferred();
		const clearGate = createDeferred();
		const blockedBStarted = createDeferred();
		const clearStarted = createDeferred();
		const events: string[] = [];
		const persistence = new RecordingPersistence({
			thought: async ({ thought }) => {
				events.push(`${thought.id}:start`);
				if (thought.id === asThoughtId('barrier-session-a-thought-1')) await oldAGate.promise;
				if (thought.id === asThoughtId('barrier-session-b-thought-1')) {
					blockedBStarted.resolve();
					await blockedBGate.promise;
				}
				events.push(`${thought.id}:complete`);
			},
		});
		const harness = createHarness({ persistence });
		acceptThought(harness, sessionA, 1);
		const globalDrain = settle(drain(harness.buffer));
		await flushMicrotasks();

		// When
		const barrier = harness.buffer.withSessionBarrier(sessionA, async () => {
			events.push('clear:start');
			clearStarted.resolve();
			await clearGate.promise;
			events.push('clear:complete');
			return 'cleared';
		});
		const barrierSettled = settlementProbe(barrier.then(() => undefined));
		let closedAdmissionError: unknown;
		try {
			acceptThought(harness, sessionA, 2);
		} catch (error) {
			closedAdmissionError = error;
		}
		acceptThought(harness, sessionB, 1);
		await flushMicrotasks();

		// Then
		try {
			expect(closedAdmissionError).toMatchObject({
				name: 'PersistenceSessionAdmissionClosedError',
				sessionId: sessionA,
			});
			expect([...events]).toEqual(['barrier-session-a-thought-1:start']);
			expect(barrierSettled()).toBe(false);

			oldAGate.resolve();
			await Promise.all([blockedBStarted.promise, clearStarted.promise]);
			expect([...events]).toEqual([
				'barrier-session-a-thought-1:start',
				'barrier-session-a-thought-1:complete',
				'barrier-session-b-thought-1:start',
				'clear:start',
			]);
			expect(barrierSettled()).toBe(false);

			const blockedAdmissions = [
				() => acceptThought(harness, sessionA, 3),
				() =>
					acceptBranch(harness.buffer, sessionA, asBranchId('blocked-branch'), [
						createTestThought({ session_id: sessionA }),
					]),
				() => acceptEdges(harness, sessionA, [edge(sessionA, 'blocked-edge', 1)]),
				() => acceptSummaries(harness.buffer, sessionA, [summary(sessionA, 'blocked-summary')]),
			];
			const callbackAdmissionErrors: unknown[] = [];
			for (const admission of blockedAdmissions) {
				try {
					admission();
				} catch (error) {
					callbackAdmissionErrors.push(error);
				}
			}
			expect(callbackAdmissionErrors).toHaveLength(4);
			for (const error of callbackAdmissionErrors) {
				expect(error).toMatchObject({
					name: 'PersistenceSessionAdmissionClosedError',
					sessionId: sessionA,
				});
			}

			clearGate.resolve();
			expect(await barrier).toBe('cleared');
			await flushMicrotasks();
			expect(barrierSettled()).toBe(true);
			acceptThought(harness, sessionA, 4);
		} finally {
			oldAGate.resolve();
			clearGate.resolve();
			blockedBGate.resolve();
		}
		const globalOutcome = await globalDrain;

		// Then
		expect(globalOutcome).toEqual({ status: 'fulfilled' });
		expect(persistence.thoughtWrites.map((write) => write.thought.thought_number)).toEqual([
			1, 1, 4,
		]);
	});

	it('rejects completion-triggered stale A admission while the callback owns A', async () => {
		// Given
		const sessionA = asSessionId('completion-race-a');
		const oldGate = createDeferred();
		const persistence = new RecordingPersistence({ thought: async () => oldGate.promise });
		const harness = createHarness({ persistence });
		acceptThought(harness, sessionA, 1);
		const globalDrain = drain(harness.buffer);
		await flushMicrotasks();
		let racingAdmissionError: unknown;

		// When
		const barrier = harness.buffer.withSessionBarrier(sessionA, async () => {
			await Promise.resolve();
		});
		void globalDrain.then(() => {
			try {
				acceptThought(harness, sessionA, 2);
			} catch (error) {
				racingAdmissionError = error;
			}
		});
		oldGate.resolve();
		await Promise.all([globalDrain, barrier]);

		// Then
		expect(racingAdmissionError).toMatchObject({
			name: 'PersistenceSessionAdmissionClosedError',
			sessionId: sessionA,
		});
		expect(persistence.thoughtWrites.map((write) => write.thought.thought_number)).toEqual([1]);
	});

	it('rejects on exhausted prior A work without running the lifecycle callback', async () => {
		// Given
		const sessionA = asSessionId('barrier-failure-a');
		const failure = new ExpectedWriteError('A cannot settle');
		const persistence = new RecordingPersistence({
			thought: async () => {
				throw failure;
			},
		});
		const harness = createHarness({ persistence, maxRetries: 0 });
		acceptThought(harness, sessionA, 1);
		let callbackCount = 0;

		// When
		const outcome = await settle(
			harness.buffer.withSessionBarrier(sessionA, async () => {
				callbackCount += 1;
			})
		);

		// Then
		expect(outcome).toMatchObject({
			status: 'rejected',
			reason: {
				name: 'PersistenceDrainError',
				failures: [{ sessionId: sessionA, attempts: 1, cause: failure }],
			},
		});
		expect(callbackCount).toBe(0);
	});

	it('serializes repeated A barriers in call order without duplicate accepted writes', async () => {
		// Given
		const sessionA = asSessionId('serialized-barrier-a');
		const firstGate = createDeferred();
		const secondGate = createDeferred();
		const firstStarted = createDeferred();
		const secondStarted = createDeferred();
		const events: string[] = [];
		const persistence = new RecordingPersistence();
		const harness = createHarness({ persistence });
		acceptThought(harness, sessionA, 1);

		// When
		const first = harness.buffer.withSessionBarrier(sessionA, async () => {
			events.push('first:start');
			firstStarted.resolve();
			await firstGate.promise;
			events.push('first:complete');
			return 1;
		});
		const second = harness.buffer.withSessionBarrier(sessionA, async () => {
			events.push('second:start');
			secondStarted.resolve();
			await secondGate.promise;
			events.push('second:complete');
			return 2;
		});
		await firstStarted.promise;

		// Then
		try {
			expect([...events]).toEqual(['first:start']);
			let closedAdmissionError: unknown;
			try {
				acceptThought(harness, sessionA, 2);
			} catch (error) {
				closedAdmissionError = error;
			}
			expect(closedAdmissionError).toMatchObject({
				name: 'PersistenceSessionAdmissionClosedError',
				sessionId: sessionA,
			});

			firstGate.resolve();
			expect(await first).toBe(1);
			await secondStarted.promise;
			expect([...events]).toEqual(['first:start', 'first:complete', 'second:start']);

			secondGate.resolve();
			expect(await second).toBe(2);
			acceptThought(harness, sessionA, 3);
			await drain(harness.buffer);
		} finally {
			firstGate.resolve();
			secondGate.resolve();
		}

		// Then
		expect(events).toEqual(['first:start', 'first:complete', 'second:start', 'second:complete']);
		expect(persistence.thoughtWrites.map((write) => write.thought.thought_number)).toEqual([1, 3]);
	});

	it('rejects awaited same-chain A reentrancy without disturbing external A FIFO or nested B', async () => {
		// Given
		const sessionA = asSessionId('reentrant-barrier-a');
		const sessionB = asSessionId('reentrant-barrier-b');
		const nestedAttempted = createDeferred();
		const externalStarted = createDeferred();
		const externalRelease = createDeferred();
		const events: string[] = [];
		const persistence = new RecordingPersistence();
		const harness = createHarness({ persistence });
		let nestedCallbackEntered = false;
		let nestedError: unknown;
		let nestedSettled = false;

		// When
		const outer = harness.buffer.withSessionBarrier(sessionA, async () => {
			events.push('outer-a:start');
			await harness.buffer.withSessionBarrier(sessionB, async () => {
				events.push('nested-b:start');
				events.push('nested-b:complete');
			});
			const nested = harness.buffer.withSessionBarrier(sessionA, async () => {
				nestedCallbackEntered = true;
			});
			nestedAttempted.resolve();
			try {
				await nested;
			} catch (error) {
				nestedError = error;
				events.push('nested-a:rejected');
			} finally {
				nestedSettled = true;
			}
			events.push('outer-a:complete');
		});
		const external = harness.buffer.withSessionBarrier(sessionA, async () => {
			events.push('external-a:start');
			externalStarted.resolve();
			await externalRelease.promise;
			events.push('external-a:complete');
		});
		const outerOutcome = settle(outer);
		const externalOutcome = settle(external);
		await nestedAttempted.promise;
		await flushMicrotasks();

		// Then
		expect(nestedSettled).toBe(true);
		expect(nestedCallbackEntered).toBe(false);
		expect(nestedError).toBeInstanceOf(PersistenceSessionBarrierReentrancyError);
		expect(nestedError).toMatchObject({
			name: 'PersistenceSessionBarrierReentrancyError',
			code: 'PERSISTENCE_SESSION_BARRIER_REENTRANCY',
			sessionId: sessionA,
			message: `Persistence lifecycle barrier for session '${sessionA}' is not reentrant`,
		});
		await externalStarted.promise;
		expect(events).toEqual([
			'outer-a:start',
			'nested-b:start',
			'nested-b:complete',
			'nested-a:rejected',
			'outer-a:complete',
			'external-a:start',
		]);
		expect(() => acceptThought(harness, sessionA, 1)).toThrow(
			expect.objectContaining({ name: 'PersistenceSessionAdmissionClosedError' })
		);

		externalRelease.resolve();
		expect(await Promise.all([outerOutcome, externalOutcome])).toEqual([
			{ status: 'fulfilled' },
			{ status: 'fulfilled' },
		]);
		acceptThought(harness, sessionA, 2);
		await drain(harness.buffer);
		expect(events.at(-1)).toBe('external-a:complete');
		expect(persistence.thoughtWrites.map((write) => write.thought.thought_number)).toEqual([2]);
	});

	it('quarantines a failed scoped reset until successful deletion discards stale A work', async () => {
		// Given
		const sessionA = asSessionId('reset-quarantine-a');
		const sessionB = asSessionId('reset-quarantine-b');
		const events: string[] = [];
		let deletionFails = true;
		const persistence = new RecordingPersistence({
			thought: async ({ sessionId, thought }) => {
				events.push(`write:${sessionId}:${thought.thought_number}`);
				if (sessionId === sessionA && thought.thought_number === 1) {
					throw new ExpectedWriteError('stale A write');
				}
			},
			clearSession: async (sessionId) => {
				events.push(`clear:${sessionId}:${deletionFails ? 'failed' : 'succeeded'}`);
				if (deletionFails) throw new ExpectedWriteError('scoped deletion failed');
			},
		});
		const harness = createHarness({ persistence, maxRetries: 0 });
		acceptThought(harness, sessionA, 1);
		expect((await settle(drain(harness.buffer))).status).toBe('rejected');

		// When
		const failedReset = await settle(
			harness.buffer.withSessionResetBarrier(sessionA, () => persistence.clearSession(sessionA))
		);

		// Then
		expect(failedReset.status).toBe('rejected');
		expect(() => acceptThought(harness, sessionA, 2)).toThrow(
			expect.objectContaining({ name: 'PersistenceSessionAdmissionClosedError' })
		);
		acceptThought(harness, sessionB, 1);
		expect((await settle(drain(harness.buffer))).status).toBe('rejected');
		expect(events).toContain(`write:${sessionB}:1`);

		deletionFails = false;
		await harness.buffer.withSessionResetBarrier(sessionA, () =>
			persistence.clearSession(sessionA)
		);
		const recoveryIndex = events.indexOf(`clear:${sessionA}:succeeded`);
		acceptThought(harness, sessionA, 2);
		await drain(harness.buffer);
		expect(events.slice(recoveryIndex + 1)).toEqual([`write:${sessionA}:2`]);
	});
});

describe('PersistenceBuffer background joiner regression', () => {
	it('does not duplicate writes or failure observations for timer and capacity joiners', async () => {
		// Given
		const sessionId = asSessionId('background-joiners');
		const gate = createDeferred();
		const events: Error[] = [];
		const persistence = new RecordingPersistence({
			thought: async () => {
				if (persistence.thoughtWrites.length === 1) await gate.promise;
				throw new ExpectedWriteError('generation failure');
			},
		});
		const harness = createHarness({
			persistence,
			maxRetries: 0,
			bufferSize: 1,
			flushInterval: 100,
			eventEmitter: {
				emit(_event, payload) {
					events.push(payload.error);
					return true;
				},
			},
		});
		acceptThought(harness, sessionId, 1);
		harness.buffer.startFlushTimer();
		await vi.advanceTimersByTimeAsync(300);

		// When
		acceptThought(harness, sessionId, 2);
		const joined = settle(drain(harness.buffer));
		harness.buffer.stopFlushTimer();
		gate.resolve();
		await vi.advanceTimersByTimeAsync(0);
		const outcome = await joined;

		// Then
		expect(outcome.status).toBe('rejected');
		expect(persistence.thoughtWrites.map((write) => write.thought.thought_number)).toEqual([1]);
		expect(events).toHaveLength(1);
	});
});

describe('PersistenceBuffer eviction state and barrier', () => {
	it('reports pending, barrier, and quiescent states around accepted work and cleanup', async () => {
		// Given
		const sessionId = asSessionId('eviction-state');
		const writeGate = createDeferred();
		const callbackGate = createDeferred();
		const persistence = new RecordingPersistence({ thought: async () => writeGate.promise });
		const harness = createHarness({ persistence });
		acceptThought(harness, sessionId, 1);
		expect(harness.buffer.sessionEvictionState(sessionId)).toBe('pending');

		// When
		const barrier = harness.buffer.withSessionEvictionBarrier(sessionId, async () => {
			await callbackGate.promise;
		});

		// Then
		expect(harness.buffer.sessionEvictionState(sessionId)).toBe('barrier');
		writeGate.resolve();
		await flushMicrotasks();
		expect(harness.buffer.sessionEvictionState(sessionId)).toBe('barrier');
		callbackGate.resolve();
		await barrier;
		expect(harness.buffer.sessionEvictionState(sessionId)).toBe('quiescent');
	});

	it('retains failed work and quarantine until one later explicit eviction retry succeeds', async () => {
		// Given
		const sessionId = asSessionId('eviction-failure');
		let writeFails = true;
		const persistence = new RecordingPersistence({
			thought: async () => {
				if (writeFails) throw new ExpectedWriteError('retained failure');
			},
		});
		const harness = createHarness({ persistence, maxRetries: 0 });
		acceptThought(harness, sessionId, 1);
		const cleanup = vi.fn(async () => undefined);

		// When
		const first = await settle(harness.buffer.withSessionEvictionBarrier(sessionId, cleanup));

		// Then
		expect(first.status).toBe('rejected');
		expect(cleanup).not.toHaveBeenCalled();
		expect(harness.buffer.sessionEvictionState(sessionId)).toBe('failed');
		expect(() => acceptThought(harness, sessionId, 2)).toThrow(
			expect.objectContaining({ name: 'PersistenceSessionAdmissionClosedError' })
		);

		writeFails = false;
		await harness.buffer.withSessionEvictionBarrier(sessionId, cleanup);
		expect(cleanup).toHaveBeenCalledOnce();
		expect(persistence.thoughtWrites).toHaveLength(2);
		expect(harness.buffer.sessionEvictionState(sessionId)).toBe('quiescent');
	});

	it('quarantines callback failure and clears it after a successful explicit retry', async () => {
		// Given
		const sessionId = asSessionId('callback-failure');
		const harness = createHarness({ persistence: new RecordingPersistence() });
		const failure = new ExpectedWriteError('cleanup failed');

		// When
		const first = await settle(
			harness.buffer.withSessionEvictionBarrier(sessionId, async () => Promise.reject(failure))
		);

		// Then
		expect(first).toEqual({ status: 'rejected', reason: failure });
		expect(harness.buffer.sessionEvictionState(sessionId)).toBe('failed');
		await harness.buffer.withSessionEvictionBarrier(sessionId, async () => undefined);
		expect(harness.buffer.sessionEvictionState(sessionId)).toBe('quiescent');
	});

	it('rejects same-chain eviction barrier reentrancy before joining its own tail', async () => {
		// Given
		const sessionId = asSessionId('eviction-reentrant');
		const harness = createHarness({ persistence: new RecordingPersistence() });
		let nestedEntered = false;

		// When
		const result = harness.buffer.withSessionEvictionBarrier(sessionId, async () =>
			harness.buffer.withSessionEvictionBarrier(sessionId, async () => {
				nestedEntered = true;
			})
		);

		// Then
		await expect(result).rejects.toBeInstanceOf(PersistenceSessionBarrierReentrancyError);
		expect(nestedEntered).toBe(false);
	});

	it('forgets only quiescent queue coordinates and never discards accepted work', () => {
		// Given
		const sessionId = asSessionId('coordinate-cleanup');
		const queue = new PersistenceWorkQueue();
		const first = queue.replaceEdges(sessionId, [edge(sessionId, 'first', 1)]);

		// When
		const pendingForgotten = queue.forgetQuiescentSession(sessionId);
		queue.acknowledgeSuccess(first);
		const quiescentForgotten = queue.forgetQuiescentSession(sessionId);
		const next = queue.replaceEdges(sessionId, [edge(sessionId, 'next', 2)]);

		// Then
		expect(pendingForgotten).toBe(false);
		expect(quiescentForgotten).toBe(true);
		expect(next.version).toBe(1);
		expect(queue.hasSessionWork(sessionId)).toBe(true);
		expect(queue.hasSessionTerminalFailure(sessionId)).toBe(false);
	});

	it('successful scoped reset clears a prior eviction quarantine', async () => {
		// Given
		const sessionId = asSessionId('eviction-then-reset');
		const harness = createHarness({ persistence: new RecordingPersistence() });
		await settle(
			harness.buffer.withSessionEvictionBarrier(sessionId, async () =>
				Promise.reject(new ExpectedWriteError('eviction cleanup failed'))
			)
		);
		expect(harness.buffer.sessionEvictionState(sessionId)).toBe('failed');

		// When
		await harness.buffer.withSessionResetBarrier(sessionId, async () => undefined);

		// Then
		expect(harness.buffer.sessionEvictionState(sessionId)).toBe('quiescent');
		expect(() => acceptThought(harness, sessionId, 1)).not.toThrow();
	});

	it('rejects a new eviction barrier after global reset closes admission', async () => {
		// Given
		const sessionId = asSessionId('global-reset-eviction');
		const harness = createHarness({ persistence: new RecordingPersistence() });
		const resetGate = createDeferred();
		const globalReset = harness.buffer.withGlobalResetBarrier(async () => resetGate.promise);

		// When
		const stateDuringReset = harness.buffer.sessionEvictionState(sessionId);
		const eviction = harness.buffer.withSessionEvictionBarrier(sessionId, async () => undefined);

		// Then
		await expect(eviction).rejects.toMatchObject({
			name: 'PersistenceSessionAdmissionClosedError',
			sessionId,
		});
		expect(stateDuringReset).toBe('barrier');
		resetGate.resolve();
		await globalReset;
	});

	it('attributes work and terminal failure introspection across every queue work kind', () => {
		// Given
		const thoughtSession = asSessionId('introspection-thought');
		const branchSession = asSessionId('introspection-branch');
		const edgeSession = asSessionId('introspection-edge');
		const summarySession = asSessionId('introspection-summary');
		const queue = new PersistenceWorkQueue();
		const thoughtWork = queue.enqueueThought(
			thoughtSession,
			createTestThought({ session_id: thoughtSession })
		);
		queue.replaceBranch(branchSession, asBranchId('introspection'), []);
		queue.replaceEdges(edgeSession, []);
		queue.replaceSummaries(summarySession, []);
		queue.acknowledgeFailure(thoughtWork, {
			kind: 'thought',
			token: thoughtWork.token,
			sessionId: thoughtSession,
			attempts: 1,
			cause: new ExpectedWriteError('terminal'),
		});

		// When
		const states = [thoughtSession, branchSession, edgeSession, summarySession].map(
			(sessionId) => ({
				hasWork: queue.hasSessionWork(sessionId),
				hasFailure: queue.hasSessionTerminalFailure(sessionId),
			})
		);

		// Then
		expect(states).toEqual([
			{ hasWork: true, hasFailure: true },
			{ hasWork: true, hasFailure: false },
			{ hasWork: true, hasFailure: false },
			{ hasWork: true, hasFailure: false },
		]);
	});
});

describe('PersistenceWorkQueue per-session pending thought counts', () => {
	function queuedThought(sessionId: SessionId, thoughtNumber: number): ThoughtData {
		return createTestThought({
			id: `${sessionId}-thought-${thoughtNumber}`,
			session_id: sessionId,
			thought_number: thoughtNumber,
		});
	}

	it('counts thought and backtrack entries per session and ignores coalesced entries', () => {
		// Given
		const sessionA = asSessionId('count-a');
		const sessionB = asSessionId('count-b');
		const queue = new PersistenceWorkQueue();

		// When
		queue.enqueueThought(sessionA, queuedThought(sessionA, 1));
		queue.enqueueBacktrack(sessionA, queuedThought(sessionA, 2), asThoughtId('count-a-thought-1'));
		queue.enqueueThought(sessionB, queuedThought(sessionB, 1));
		queue.replaceBranch(sessionA, asBranchId('count-branch'), []);
		queue.deleteBranch(sessionA, asBranchId('count-deleted'));
		queue.replaceEdges(sessionA, [edge(sessionA, 'count', 1)]);
		queue.replaceSummaries(sessionA, [summary(sessionA, 'count')]);

		// Then
		expect(queue.pendingThoughtCountForSession(sessionA)).toBe(2);
		expect(queue.pendingThoughtCountForSession(sessionB)).toBe(1);
		expect(queue.pendingThoughtCountForSession(asSessionId('count-unknown'))).toBe(0);
		expect(queue.pendingThoughtCount).toBe(3);
	});

	it('keeps terminal failures counted and releases entries only on acknowledged success', () => {
		// Given
		const sessionId = asSessionId('count-ack');
		const queue = new PersistenceWorkQueue();
		const first = queue.enqueueThought(sessionId, queuedThought(sessionId, 1));
		const second = queue.enqueueBacktrack(
			sessionId,
			queuedThought(sessionId, 2),
			asThoughtId('count-ack-thought-1')
		);

		// When
		queue.acknowledgeFailure(first, {
			kind: 'thought',
			token: first.token,
			sessionId,
			attempts: 1,
			cause: new ExpectedWriteError('terminal'),
		});
		const afterFailure = queue.pendingThoughtCountForSession(sessionId);
		queue.acknowledgeSuccess(second);
		const afterBacktrackAck = queue.pendingThoughtCountForSession(sessionId);
		queue.acknowledgeSuccess(second);
		const afterDuplicateAck = queue.pendingThoughtCountForSession(sessionId);
		queue.acknowledgeSuccess(first);

		// Then
		expect(afterFailure).toBe(2);
		expect(afterBacktrackAck).toBe(1);
		expect(afterDuplicateAck).toBe(1);
		expect(queue.pendingThoughtCountForSession(sessionId)).toBe(0);
		expect(queue.pendingThoughtCount).toBe(0);
	});

	it('forgets one session on discardSession and every session on discardAll', () => {
		// Given
		const sessionA = asSessionId('count-discard-a');
		const sessionB = asSessionId('count-discard-b');
		const queue = new PersistenceWorkQueue();
		const stale = queue.enqueueThought(sessionA, queuedThought(sessionA, 1));
		queue.enqueueThought(sessionB, queuedThought(sessionB, 1));

		// When
		queue.discardSession(sessionA);
		const replacement = queue.enqueueThought(sessionA, queuedThought(sessionA, 1));
		queue.acknowledgeSuccess(stale);
		const afterStaleAck = queue.pendingThoughtCountForSession(sessionA);
		queue.discardAll();

		// Then
		expect(replacement.token).not.toBe(stale.token);
		expect(afterStaleAck).toBe(1);
		expect(queue.pendingThoughtCountForSession(sessionA)).toBe(0);
		expect(queue.pendingThoughtCountForSession(sessionB)).toBe(0);
	});
});

describe('PersistenceBuffer per-session backlog limit', () => {
	function limitedHarness(persistence: PersistenceBackend, limit: number): Harness {
		return createHarness({ persistence, maxRetries: 0, maxPendingThoughtsPerSession: limit });
	}

	function thrownBy(operation: () => void): unknown {
		try {
			operation();
		} catch (error) {
			return error;
		}
		return undefined;
	}

	function thoughtNumbers(persistence: RecordingPersistence): number[] {
		return persistence.thoughtWrites.map((write) => write.thought.thought_number);
	}

	function failingBackend(isDown: () => boolean): RecordingPersistence {
		return new RecordingPersistence({
			thought: async () => {
				if (isDown()) throw new ExpectedWriteError('backend down');
			},
		});
	}

	it('rejects at the limit with a typed error, keeps the queue intact, and drains the backlog', async () => {
		// Given
		const sessionId = asSessionId('limit-reject');
		const logger = new NullLogger();
		const warn = vi.spyOn(logger, 'warn');
		const persistence = new RecordingPersistence();
		const harness = createHarness({
			persistence,
			maxRetries: 0,
			maxPendingThoughtsPerSession: 2,
			logger,
		});
		acceptThought(harness, sessionId, 1);
		const belowLimit = thrownBy(() => harness.buffer.assertThoughtBacklogAvailable(sessionId));
		acceptThought(harness, sessionId, 2);

		// When
		const atLimit = thrownBy(() => harness.buffer.assertThoughtBacklogAvailable(sessionId));
		const pendingAfterRejection = harness.buffer.pendingThoughtCount;
		await harness.buffer.drain();

		// Then
		expect(belowLimit).toBeUndefined();
		expect(atLimit).toBeInstanceOf(PersistenceBacklogFullError);
		expect(atLimit).toMatchObject({
			name: 'PersistenceBacklogFullError',
			code: 'PERSISTENCE_BACKLOG_FULL',
			sessionId,
			pending: 2,
			limit: 2,
		});
		expect(warn).toHaveBeenCalledWith(
			expect.stringContaining('backlog'),
			expect.objectContaining({ sessionId, pending: 2, limit: 2 })
		);
		expect(pendingAfterRejection).toBe(2);
		expect(thoughtNumbers(persistence)).toEqual([1, 2]);
		expect(harness.buffer.pendingThoughtCount).toBe(0);
		expect(() => harness.buffer.assertThoughtBacklogAvailable(sessionId)).not.toThrow();
	});

	it('counts terminal failures, retries them in timer drains on a backoff, and at once when it rejects', async () => {
		// Given
		const sessionId = asSessionId('limit-terminal');
		const persistence = failingBackend(() => true);
		const harness = createHarness({
			persistence,
			maxRetries: 0,
			flushInterval: 100,
			maxPendingThoughtsPerSession: 1,
		});
		acceptThought(harness, sessionId, 1);
		const first = await settle(drain(harness.buffer));
		harness.buffer.startFlushTimer();
		await vi.advanceTimersByTimeAsync(500);
		const attemptsAfterTimerDrains = persistence.thoughtWrites.length;
		harness.buffer.stopFlushTimer();

		// When
		const rejection = thrownBy(() => harness.buffer.assertThoughtBacklogAvailable(sessionId));
		const attemptsStartedByRejection = persistence.thoughtWrites.length;
		const joined = await settle(drain(harness.buffer));

		// Then
		expect(first.status).toBe('rejected');
		expect(attemptsAfterTimerDrains).toBe(3);
		expect(rejection).toBeInstanceOf(PersistenceBacklogFullError);
		expect(attemptsStartedByRejection).toBe(4);
		expect(joined.status).toBe('rejected');
		expect(persistence.thoughtWrites).toHaveLength(4);
		expect(harness.buffer.pendingThoughtCount).toBe(1);
	});

	it('admits the same session again after the backend recovers without a restart', async () => {
		// Given
		const sessionId = asSessionId('limit-recovery');
		let down = true;
		const persistence = failingBackend(() => down);
		const harness = limitedHarness(persistence, 2);
		acceptThought(harness, sessionId, 1);
		acceptThought(harness, sessionId, 2);
		await settle(drain(harness.buffer));
		const whileDown = thrownBy(() => harness.buffer.assertThoughtBacklogAvailable(sessionId));
		await vi.advanceTimersByTimeAsync(0);
		const attemptsWhileDown = thoughtNumbers(persistence);
		down = false;

		// When
		const afterRecovery = thrownBy(() => harness.buffer.assertThoughtBacklogAvailable(sessionId));
		await vi.advanceTimersByTimeAsync(0);
		const pendingAfterRejectionDrain = harness.buffer.pendingThoughtCount;
		const retry = thrownBy(() => harness.buffer.assertThoughtBacklogAvailable(sessionId));
		acceptThought(harness, sessionId, 3);
		await drain(harness.buffer);

		// Then
		expect(whileDown).toBeInstanceOf(PersistenceBacklogFullError);
		expect(attemptsWhileDown).toEqual([1, 1]);
		expect(afterRecovery).toBeInstanceOf(PersistenceBacklogFullError);
		expect(pendingAfterRejectionDrain).toBe(0);
		expect(retry).toBeUndefined();
		expect(thoughtNumbers(persistence)).toEqual([1, 1, 1, 2, 3]);
		expect(harness.buffer.pendingThoughtCount).toBe(0);
	});

	it('joins the generation already in flight instead of starting another writer', async () => {
		// Given
		const sessionId = asSessionId('limit-join');
		const gate = createDeferred();
		const persistence = new RecordingPersistence({ thought: async () => gate.promise });
		const harness = limitedHarness(persistence, 1);
		acceptThought(harness, sessionId, 1);

		// When
		const first = thrownBy(() => harness.buffer.assertThoughtBacklogAvailable(sessionId));
		const second = thrownBy(() => harness.buffer.assertThoughtBacklogAvailable(sessionId));
		await flushMicrotasks();
		const writesWhileBlocked = persistence.thoughtWrites.length;
		gate.resolve();
		await harness.buffer.drain();

		// Then
		expect(first).toBeInstanceOf(PersistenceBacklogFullError);
		expect(second).toBeInstanceOf(PersistenceBacklogFullError);
		expect(writesWhileBlocked).toBe(1);
		expect(thoughtNumbers(persistence)).toEqual([1]);
		expect(harness.buffer.pendingThoughtCount).toBe(0);
	});

	it('upgrades a background generation so a retained failure not yet due is retried in the same pass', async () => {
		// Given
		const sessionId = asSessionId('limit-upgrade');
		const other = asSessionId('limit-upgrade-other');
		const gate = createDeferred();
		let recovered = false;
		const persistence = new RecordingPersistence({
			thought: async ({ sessionId: owner }) => {
				if (owner === other) await gate.promise;
				else if (!recovered) throw new ExpectedWriteError('terminal');
			},
		});
		const harness = createHarness({
			persistence,
			maxRetries: 0,
			flushInterval: 100,
			maxPendingThoughtsPerSession: 1,
			clock: { now: () => 0 },
		});
		acceptThought(harness, sessionId, 1);
		await settle(drain(harness.buffer));
		acceptThought(harness, other, 1);
		harness.buffer.startFlushTimer();
		await vi.advanceTimersByTimeAsync(100);
		harness.buffer.stopFlushTimer();
		recovered = true;

		// When
		const rejection = thrownBy(() => harness.buffer.assertThoughtBacklogAvailable(sessionId));
		gate.resolve();
		await vi.advanceTimersByTimeAsync(0);

		// Then
		expect(rejection).toBeInstanceOf(PersistenceBacklogFullError);
		expect(persistence.thoughtWrites.map((write) => write.sessionId)).toEqual([
			sessionId,
			other,
			sessionId,
		]);
		expect(harness.buffer.pendingThoughtCount).toBe(0);
		expect(harness.buffer.isFlushing).toBe(false);
	});

	it('leaves other sessions admissible while one session is at its limit', async () => {
		// Given
		const full = asSessionId('limit-full');
		const other = asSessionId('limit-other');
		const gate = createDeferred();
		const persistence = new RecordingPersistence({ thought: async () => gate.promise });
		const harness = limitedHarness(persistence, 1);
		acceptThought(harness, full, 1);
		acceptThought(harness, other, 1);

		// When
		const fullRejection = thrownBy(() => harness.buffer.assertThoughtBacklogAvailable(full));
		const otherBelowLimit = thrownBy(() =>
			harness.buffer.assertThoughtBacklogAvailable(asSessionId('limit-idle'))
		);
		const otherAtLimit = thrownBy(() => harness.buffer.assertThoughtBacklogAvailable(other));
		gate.resolve();
		await harness.buffer.drain();

		// Then
		expect(fullRejection).toMatchObject({ sessionId: full, pending: 1, limit: 1 });
		expect(otherBelowLimit).toBeUndefined();
		expect(otherAtLimit).toMatchObject({ sessionId: other, pending: 1, limit: 1 });
	});

	it('admits a replacement once a successful session reset discards the backlog', async () => {
		// Given
		const sessionId = asSessionId('limit-reset');
		const persistence = failingBackend(() => true);
		const harness = limitedHarness(persistence, 2);
		acceptThought(harness, sessionId, 1);
		acceptThought(harness, sessionId, 2);
		await settle(drain(harness.buffer));
		const failedReset = await settle(
			harness.buffer.withSessionResetBarrier(sessionId, async () =>
				Promise.reject(new ExpectedWriteError('delete failed'))
			)
		);
		const afterFailedReset = thrownBy(() =>
			harness.buffer.assertThoughtBacklogAvailable(sessionId)
		);
		await settle(drain(harness.buffer));

		// When
		await harness.buffer.withSessionResetBarrier(sessionId, async () => undefined);

		// Then
		expect(failedReset.status).toBe('rejected');
		expect(afterFailedReset).toBeInstanceOf(PersistenceBacklogFullError);
		expect(() => harness.buffer.assertThoughtBacklogAvailable(sessionId)).not.toThrow();
		expect(() => acceptThought(harness, sessionId, 3)).not.toThrow();
		expect(harness.buffer.pendingThoughtCount).toBe(1);
	});

	it('never throws from bufferThought or bufferBacktrack because the check runs before mutation', () => {
		// Given
		const sessionId = asSessionId('limit-never-throws');
		const harness = limitedHarness(new RecordingPersistence(), 1);
		acceptThought(harness, sessionId, 1);

		// When
		const overflowThought = (): void => acceptThought(harness, sessionId, 2);
		const overflowBacktrack = (): void =>
			harness.buffer.bufferBacktrack(
				sessionId,
				createTestThought({ id: 'limit-never-throws-3', session_id: sessionId, thought_number: 3 }),
				asThoughtId('limit-never-throws-thought-1')
			);

		// Then
		expect(overflowThought).not.toThrow();
		expect(overflowBacktrack).not.toThrow();
		expect(harness.buffer.pendingThoughtCount).toBe(3);
	});

	it('observes the rejection of the drain it starts so a dead backend cannot leak an unhandled rejection', async () => {
		// Given
		const sessionId = asSessionId('limit-observed');
		const unhandled: unknown[] = [];
		const record = (reason: unknown): void => {
			unhandled.push(reason);
		};
		const harness = limitedHarness(
			failingBackend(() => true),
			1
		);
		acceptThought(harness, sessionId, 1);
		process.on('unhandledRejection', record);

		// When
		try {
			expect(() => harness.buffer.assertThoughtBacklogAvailable(sessionId)).toThrow(
				PersistenceBacklogFullError
			);
			await vi.runAllTimersAsync();
			await flushMicrotasks();
		} finally {
			process.off('unhandledRejection', record);
		}

		// Then
		expect(unhandled).toEqual([]);
	});

	it('defaults to the durable history cap of 10000 pending thoughts per session', () => {
		// Given
		const sessionId = asSessionId('limit-default');
		const neverSettles = new Promise<void>(() => undefined);
		const persistence = new RecordingPersistence({ thought: async () => neverSettles });
		const harness = createHarness({ persistence, bufferSize: 10_000 });
		for (let thoughtNumber = 1; thoughtNumber <= 9_999; thoughtNumber += 1) {
			acceptThought(harness, sessionId, thoughtNumber);
		}
		const belowDefault = thrownBy(() => harness.buffer.assertThoughtBacklogAvailable(sessionId));
		acceptThought(harness, sessionId, 10_000);

		// When
		const atDefault = thrownBy(() => harness.buffer.assertThoughtBacklogAvailable(sessionId));

		// Then
		expect(belowDefault).toBeUndefined();
		expect(atDefault).toMatchObject({ sessionId, pending: 10_000, limit: 10_000 });
	});
});

describe('PersistenceBuffer backlog view', () => {
	const EMPTY_VIEW = {
		globalQuarantined: false,
		quarantinedSessionCount: 0,
		evictionRetrySessionCount: 0,
		blockedSessionCount: 0,
		retainedFailureCount: 0,
		pendingThoughtCount: 0,
	};

	it('reports an empty backlog before any work is accepted', () => {
		// Given
		const harness = createHarness({ persistence: new RecordingPersistence() });

		// When
		const view = harness.buffer.getBacklogView();

		// Then
		expect(view).toEqual(EMPTY_VIEW);
	});

	it('counts accepted thoughts as pending until they are acknowledged', async () => {
		// Given
		const sessionId = asSessionId('view-pending');
		const harness = createHarness({ persistence: new RecordingPersistence() });
		acceptThought(harness, sessionId, 1);
		acceptThought(harness, sessionId, 2);

		// When
		const beforeDrain = harness.buffer.getBacklogView();
		await drain(harness.buffer);
		const afterDrain = harness.buffer.getBacklogView();

		// Then
		expect(beforeDrain).toEqual({ ...EMPTY_VIEW, pendingThoughtCount: 2 });
		expect(afterDrain).toEqual(EMPTY_VIEW);
	});

	it('counts a retained terminal failure and its blocked session without quarantining anything', async () => {
		// Given
		const sessionId = asSessionId('view-failure');
		const persistence = new RecordingPersistence({
			thought: async ({ thought }) => {
				if (thought.thought_number === 1) throw new ExpectedWriteError('terminal');
			},
		});
		const harness = createHarness({ persistence, maxRetries: 0 });
		acceptThought(harness, sessionId, 1);
		acceptThought(harness, sessionId, 2);

		// When
		const outcome = await settle(drain(harness.buffer));

		// Then
		expect(outcome.status).toBe('rejected');
		expect(harness.buffer.getBacklogView()).toEqual({
			...EMPTY_VIEW,
			blockedSessionCount: 1,
			retainedFailureCount: 1,
			pendingThoughtCount: 2,
		});
	});

	it('counts a session once when both a reset and an eviction barrier quarantined it', async () => {
		// Given
		const resetOnly = asSessionId('view-reset-only');
		const both = asSessionId('view-both');
		const harness = createHarness({ persistence: new RecordingPersistence() });
		const fail = async (): Promise<void> => {
			throw new ExpectedWriteError('barrier failed');
		};

		// When
		await settle(harness.buffer.withSessionResetBarrier(resetOnly, fail));
		const afterOne = harness.buffer.getBacklogView();
		await settle(harness.buffer.withSessionEvictionBarrier(both, fail));
		await settle(harness.buffer.withSessionResetBarrier(both, fail));

		// Then
		expect(afterOne).toEqual({ ...EMPTY_VIEW, quarantinedSessionCount: 1 });
		expect(harness.buffer.getBacklogView()).toEqual({ ...EMPTY_VIEW, quarantinedSessionCount: 2 });
	});

	it('reports global quarantine after a failed global reset until a reset succeeds', async () => {
		// Given
		const harness = createHarness({ persistence: new RecordingPersistence() });
		const failed = await settle(
			harness.buffer.withGlobalResetBarrier(async () => {
				throw new ExpectedWriteError('global reset failed');
			})
		);

		// When
		const quarantined = harness.buffer.getBacklogView();
		await harness.buffer.withGlobalResetBarrier(async () => undefined);
		const recovered = harness.buffer.getBacklogView();

		// Then
		expect(failed.status).toBe('rejected');
		expect(quarantined).toEqual({ ...EMPTY_VIEW, globalQuarantined: true });
		expect(recovered).toEqual(EMPTY_VIEW);
	});

	it('returns a frozen snapshot that later work does not change', () => {
		// Given
		const harness = createHarness({ persistence: new RecordingPersistence() });
		const view = harness.buffer.getBacklogView();

		// When
		acceptThought(harness, asSessionId('view-snapshot'), 1);

		// Then
		expect(Object.isFrozen(view)).toBe(true);
		expect(view.pendingThoughtCount).toBe(0);
		expect(harness.buffer.getBacklogView().pendingThoughtCount).toBe(1);
	});
});

describe('PersistenceBuffer ordered durable writes', () => {
	const ORDER_A = asSessionId('ordered-a');
	const ORDER_B = asSessionId('ordered-b');

	function loggingBackend(
		events: string[],
		fails: (event: string) => boolean
	): RecordingPersistence {
		const record = async (event: string): Promise<void> => {
			events.push(event);
			if (fails(event)) throw new ExpectedWriteError(event);
		};
		return new RecordingPersistence({
			thought: ({ sessionId, thought }) => record(`thought:${sessionId}:${thought.thought_number}`),
			backtrack: ({ sessionId, thought }) =>
				record(`backtrack:${sessionId}:${thought.thought_number}`),
			branch: ({ sessionId, branchId }) => record(`branch:${sessionId}:${branchId}`),
			edges: ({ sessionId, snapshot }) => record(`edges:${sessionId}:${snapshot.length}`),
			summaries: ({ sessionId }) => record(`summaries:${sessionId}`),
		});
	}

	function eventsOf(events: readonly string[], sessionId: SessionId): string[] {
		return events.filter((event) => event.includes(`:${sessionId}`));
	}

	it('keeps other sessions draining in accepted order while timer drains hold a failed session', async () => {
		// Given
		const events: string[] = [];
		let down = true;
		const persistence = loggingBackend(events, (event) => down && event === `thought:${ORDER_A}:2`);
		const harness = createHarness({ persistence, flushInterval: 100 });
		for (const thoughtNumber of [1, 2, 3]) {
			acceptThought(harness, ORDER_A, thoughtNumber);
			acceptThought(harness, ORDER_B, thoughtNumber);
		}
		harness.buffer.startFlushTimer();

		// When
		await vi.advanceTimersByTimeAsync(100);
		const duringOutage = [...events];
		const viewDuringOutage = harness.buffer.getBacklogView();
		down = false;
		await vi.advanceTimersByTimeAsync(100);

		// Then
		expect(duringOutage).toEqual([
			`thought:${ORDER_A}:1`,
			`thought:${ORDER_B}:1`,
			`thought:${ORDER_A}:2`,
			`thought:${ORDER_B}:2`,
			`thought:${ORDER_B}:3`,
		]);
		expect(viewDuringOutage).toMatchObject({ blockedSessionCount: 1, pendingThoughtCount: 2 });
		expect(eventsOf(events, ORDER_A)).toEqual([
			`thought:${ORDER_A}:1`,
			`thought:${ORDER_A}:2`,
			`thought:${ORDER_A}:2`,
			`thought:${ORDER_A}:3`,
		]);
		expect(harness.buffer.getBacklogView()).toMatchObject({
			blockedSessionCount: 0,
			pendingThoughtCount: 0,
		});
	});

	it('holds snapshots accepted after a failed thought and writes only their latest versions', async () => {
		// Given
		const events: string[] = [];
		let down = true;
		const persistence = loggingBackend(events, (event) => down && event === `thought:${ORDER_A}:1`);
		const harness = createHarness({ persistence });
		acceptBranch(harness.buffer, ORDER_A, asBranchId('early'), []);
		acceptThought(harness, ORDER_A, 1);
		acceptBranch(harness.buffer, ORDER_A, asBranchId('late'), []);
		acceptEdges(harness, ORDER_A, [edge(ORDER_A, 'v1', 1)]);
		acceptSummaries(harness.buffer, ORDER_A, [summary(ORDER_A, 'held')]);
		acceptEdges(harness, ORDER_A, [edge(ORDER_A, 'v1', 1), edge(ORDER_A, 'v2', 2)]);
		acceptEdges(harness, ORDER_B, [edge(ORDER_B, 'free', 1)]);

		// When
		const failed = await settle(drain(harness.buffer));
		const duringOutage = [...events];
		down = false;
		const recovered = await settle(drain(harness.buffer));

		// Then
		expect(failed).toMatchObject({
			status: 'rejected',
			reason: { failures: [{ kind: 'thought', sessionId: ORDER_A }] },
		});
		expect(duringOutage).toEqual([
			`branch:${ORDER_A}:early`,
			`thought:${ORDER_A}:1`,
			`edges:${ORDER_B}:1`,
		]);
		expect(recovered).toEqual({ status: 'fulfilled' });
		expect(events.slice(duringOutage.length)).toEqual([
			`thought:${ORDER_A}:1`,
			`branch:${ORDER_A}:late`,
			`summaries:${ORDER_A}`,
			`edges:${ORDER_A}:2`,
		]);
		expect(harness.buffer.sessionEvictionState(ORDER_A)).toBe('quiescent');
	});

	it('holds a session behind a failed backtrack', async () => {
		// Given
		const events: string[] = [];
		const persistence = loggingBackend(events, (event) => event.startsWith('backtrack:'));
		const harness = createHarness({ persistence });
		harness.buffer.bufferBacktrack(
			ORDER_A,
			createTestThought({ id: 'held-backtrack', session_id: ORDER_A, thought_number: 1 }),
			asThoughtId('held-target')
		);
		acceptThought(harness, ORDER_A, 2);

		// When
		const outcome = await settle(drain(harness.buffer));

		// Then
		expect(outcome).toMatchObject({
			status: 'rejected',
			reason: { failures: [{ kind: 'backtrack', sessionId: ORDER_A }] },
		});
		expect(events).toEqual([`backtrack:${ORDER_A}:1`]);
		expect(harness.buffer.getBacklogView()).toMatchObject({ blockedSessionCount: 1 });
	});

	it('does not hold a session behind a failed branch, edge or summary snapshot', async () => {
		// Given
		const events: string[] = [];
		const persistence = loggingBackend(events, (event) => !event.startsWith('thought:'));
		const harness = createHarness({ persistence });
		acceptBranch(harness.buffer, ORDER_A, asBranchId('failing'), []);
		acceptEdges(harness, ORDER_A, [edge(ORDER_A, 'failing', 1)]);
		acceptSummaries(harness.buffer, ORDER_A, [summary(ORDER_A, 'failing')]);
		acceptThought(harness, ORDER_A, 1);
		acceptThought(harness, ORDER_A, 2);

		// When
		const outcome = await settle(drain(harness.buffer));

		// Then
		expect(outcome).toMatchObject({
			status: 'rejected',
			reason: { failures: [{ kind: 'branch' }, { kind: 'edge' }, { kind: 'summary' }] },
		});
		expect(events.filter((event) => event.startsWith('thought:'))).toEqual([
			`thought:${ORDER_A}:1`,
			`thought:${ORDER_A}:2`,
		]);
		expect(harness.buffer.getBacklogView()).toMatchObject({
			blockedSessionCount: 0,
			retainedFailureCount: 3,
		});
	});

	it('never resolves a session barrier as quiescent while held work is queued', async () => {
		// Given
		const events: string[] = [];
		let down = true;
		const persistence = loggingBackend(events, (event) => down && event === `thought:${ORDER_A}:1`);
		const harness = createHarness({ persistence });
		acceptThought(harness, ORDER_A, 1);
		acceptThought(harness, ORDER_A, 2);
		acceptEdges(harness, ORDER_A, [edge(ORDER_A, 'held', 1)]);
		await settle(drain(harness.buffer));
		const callback = async (): Promise<void> => {
			events.push('callback');
		};

		// When
		const blocked = await settle(harness.buffer.withSessionBarrier(ORDER_A, callback));
		const eventsWhileBlocked = [...events];
		down = false;
		const released = await settle(harness.buffer.withSessionBarrier(ORDER_A, callback));

		// Then
		expect(blocked).toMatchObject({
			status: 'rejected',
			reason: {
				name: 'PersistenceDrainError',
				failures: [{ kind: 'thought', sessionId: ORDER_A, attempts: 1 }],
			},
		});
		expect(eventsWhileBlocked).toEqual([`thought:${ORDER_A}:1`, `thought:${ORDER_A}:1`]);
		expect(released).toEqual({ status: 'fulfilled' });
		expect(events.slice(eventsWhileBlocked.length)).toEqual([
			`thought:${ORDER_A}:1`,
			`thought:${ORDER_A}:2`,
			`edges:${ORDER_A}:1`,
			'callback',
		]);
	});

	it('keeps eviction quarantine sticky while background drains recover the session', async () => {
		// Given
		const events: string[] = [];
		let down = true;
		const persistence = loggingBackend(events, (event) => down && event === `thought:${ORDER_A}:1`);
		const harness = createHarness({ persistence, flushInterval: 100 });
		acceptThought(harness, ORDER_A, 1);
		acceptThought(harness, ORDER_A, 2);
		const evicted = await settle(
			harness.buffer.withSessionEvictionBarrier(ORDER_A, async () => {})
		);
		harness.buffer.startFlushTimer();
		down = false;

		// When
		await vi.advanceTimersByTimeAsync(100);
		const recoveredView = harness.buffer.getBacklogView();
		const stateAfterRecovery = harness.buffer.sessionEvictionState(ORDER_A);
		const admission = (): void => acceptThought(harness, ORDER_A, 3);
		const admissionError = (() => {
			try {
				admission();
			} catch (error) {
				return error;
			}
			return undefined;
		})();
		await harness.buffer.withSessionEvictionBarrier(ORDER_A, async () => {});

		// Then
		expect(evicted.status).toBe('rejected');
		expect(events).toEqual([
			`thought:${ORDER_A}:1`,
			`thought:${ORDER_A}:1`,
			`thought:${ORDER_A}:2`,
		]);
		expect(recoveredView).toEqual({
			globalQuarantined: false,
			quarantinedSessionCount: 0,
			evictionRetrySessionCount: 1,
			blockedSessionCount: 0,
			retainedFailureCount: 0,
			pendingThoughtCount: 0,
		});
		expect(stateAfterRecovery).toBe('failed');
		expect(admissionError).toMatchObject({ name: 'PersistenceSessionAdmissionClosedError' });
		expect(harness.buffer.sessionEvictionState(ORDER_A)).toBe('quiescent');
		expect(harness.buffer.getBacklogView()).toMatchObject({
			quarantinedSessionCount: 0,
			evictionRetrySessionCount: 0,
		});
	});

	it('discards held work and its retry state when a blocked session is reset', async () => {
		// Given
		const events: string[] = [];
		const persistence = loggingBackend(events, (event) => event === `thought:${ORDER_A}:1`);
		const harness = createHarness({ persistence, flushInterval: 100 });
		acceptThought(harness, ORDER_A, 1);
		acceptThought(harness, ORDER_A, 2);
		acceptEdges(harness, ORDER_A, [edge(ORDER_A, 'held', 1)]);
		acceptThought(harness, ORDER_B, 1);
		await settle(drain(harness.buffer));
		harness.buffer.startFlushTimer();

		// When
		await harness.buffer.withSessionResetBarrier(ORDER_A, async () => undefined);
		const eventsAtReset = events.length;
		const viewAfterReset = harness.buffer.getBacklogView();
		await vi.advanceTimersByTimeAsync(1_000);
		const eventsAfterIdleTicks = events.length;
		acceptThought(harness, ORDER_A, 2);
		await vi.advanceTimersByTimeAsync(100);

		// Then
		expect(events.slice(0, eventsAtReset)).toEqual([
			`thought:${ORDER_A}:1`,
			`thought:${ORDER_B}:1`,
			`thought:${ORDER_A}:1`,
		]);
		expect(viewAfterReset).toMatchObject({
			blockedSessionCount: 0,
			retainedFailureCount: 0,
			pendingThoughtCount: 0,
		});
		expect(eventsAfterIdleTicks).toBe(eventsAtReset);
		expect(events.slice(eventsAtReset)).toEqual([`thought:${ORDER_A}:2`]);
	});

	it('emits persistenceError when a background write is first retained, not on every retry', async () => {
		// Given
		const errors: Error[] = [];
		const persistence = new RecordingPersistence({
			thought: async () => {
				throw new ExpectedWriteError('terminal');
			},
		});
		const harness = createHarness({
			persistence,
			flushInterval: 100,
			eventEmitter: {
				emit(_event, payload) {
					errors.push(payload.error);
					return true;
				},
			},
		});
		acceptThought(harness, ORDER_A, 1);
		harness.buffer.startFlushTimer();

		// When
		await vi.advanceTimersByTimeAsync(1_000);
		const backgroundAttempts = persistence.thoughtWrites.length;
		const backgroundErrors = errors.length;
		await settle(drain(harness.buffer));

		// Then
		expect(backgroundAttempts).toBe(4);
		expect(backgroundErrors).toBe(1);
		expect(errors).toHaveLength(2);
	});
});

describe('PersistenceBuffer eviction retry after a failed eviction', () => {
	const RETRIED = asSessionId('retry-evicted');
	const FAILING = asSessionId('retry-other-failing');

	function errorRecorder(errors: Error[]): PersistenceEventEmitter {
		return {
			emit(_event, payload) {
				errors.push(payload.error);
				return true;
			},
		};
	}

	it('retries with background selection and resends no retained write before its backoff', async () => {
		// Given
		const errors: Error[] = [];
		const persistence = new RecordingPersistence({
			thought: async ({ sessionId }) => {
				if (sessionId === FAILING) throw new ExpectedWriteError('other session down');
			},
		});
		const harness = createHarness({ persistence, eventEmitter: errorRecorder(errors) });
		harness.buffer.quarantineFailedSession(RETRIED, 'eviction_failed');
		acceptThought(harness, FAILING, 1);
		await settle(drain(harness.buffer));
		const writesBeforeRetry = persistence.thoughtWrites.length;
		const errorsBeforeRetry = errors.length;
		const cleanup = vi.fn(async () => undefined);

		// When
		const ready = harness.buffer.canRetryEviction(RETRIED);
		await harness.buffer.withSessionEvictionBarrier(RETRIED, cleanup, { retry: true });

		// Then
		expect(ready).toBe(true);
		expect(cleanup).toHaveBeenCalledOnce();
		expect(persistence.thoughtWrites).toHaveLength(writesBeforeRetry);
		expect(errors).toHaveLength(errorsBeforeRetry);
		expect(harness.buffer.getBacklogView()).toMatchObject({
			evictionRetrySessionCount: 0,
			retainedFailureCount: 1,
		});
	});

	it('defers a retry while the session holds a retained failure, never lifted by background recovery', async () => {
		// Given
		let down = true;
		const persistence = new RecordingPersistence({
			thought: async () => {
				if (down) throw new ExpectedWriteError('backend down');
			},
		});
		const harness = createHarness({ persistence, flushInterval: 100 });
		acceptThought(harness, RETRIED, 1);
		const evicted = await settle(
			harness.buffer.withSessionEvictionBarrier(RETRIED, async () => undefined)
		);
		const readyDuringOutage = harness.buffer.canRetryEviction(RETRIED);

		// When
		down = false;
		harness.buffer.startFlushTimer();
		await vi.advanceTimersByTimeAsync(100);

		// Then
		expect(evicted.status).toBe('rejected');
		expect(readyDuringOutage).toBe(false);
		expect(harness.buffer.canRetryEviction(RETRIED)).toBe(true);
		expect(harness.buffer.getBacklogView()).toMatchObject({
			evictionRetrySessionCount: 1,
			retainedFailureCount: 0,
		});
		expect(harness.buffer.sessionEvictionState(RETRIED)).toBe('failed');
	});

	it('defers a retry of every session while a timed-out backend call is pending', async () => {
		// Given
		const stalled = createDeferred();
		const persistence = new RecordingPersistence({
			thought: async ({ sessionId }) => {
				if (sessionId === FAILING) await stalled.promise;
			},
		});
		const harness = createHarness({ persistence, writeTimeout: 100 });
		harness.buffer.quarantineFailedSession(RETRIED, 'eviction_failed');
		acceptThought(harness, FAILING, 1);
		const drained = settle(drain(harness.buffer));

		// When
		await vi.advanceTimersByTimeAsync(100);
		const readyWhileStalled = harness.buffer.canRetryEviction(RETRIED);
		stalled.resolve();
		await drained;
		await vi.advanceTimersByTimeAsync(0);

		// Then
		expect(readyWhileStalled).toBe(false);
		expect(harness.buffer.canRetryEviction(RETRIED)).toBe(true);
	});

	it('counts a session also quarantined by a failed reset as reset-quarantined only', async () => {
		// Given
		const evictionOnly = asSessionId('retry-eviction-only');
		const both = asSessionId('retry-both');
		const harness = createHarness({ persistence: new RecordingPersistence() });
		harness.buffer.quarantineFailedSession(evictionOnly, 'eviction_failed');
		harness.buffer.quarantineFailedSession(both, 'eviction_failed');

		// When
		const beforeReset = harness.buffer.getBacklogView();
		await settle(
			harness.buffer.withSessionResetBarrier(both, async () => {
				throw new ExpectedWriteError('clear failed');
			})
		);

		// Then
		expect(beforeReset).toMatchObject({ quarantinedSessionCount: 0, evictionRetrySessionCount: 2 });
		expect(harness.buffer.getBacklogView()).toMatchObject({
			quarantinedSessionCount: 1,
			evictionRetrySessionCount: 1,
		});
		expect(harness.buffer.canRetryEviction(both)).toBe(false);
		await harness.buffer.withSessionResetBarrier(both, async () => undefined);
		expect(harness.buffer.getBacklogView()).toMatchObject({
			quarantinedSessionCount: 0,
			evictionRetrySessionCount: 1,
		});
	});
});

describe('PersistenceBuffer recorded backend call order', () => {
	const ORDER_SESSIONS = [asSessionId('a'), asSessionId('b'), asSessionId('c')] as const;
	const ORDER_FLUSH_MS = 100;

	type AcceptStep = 'thought' | 'backtrack' | 'branch' | 'branchDelete' | 'edges' | 'summaries';
	type Step = AcceptStep | 'advance' | 'drain' | 'barrier' | 'reset' | 'resetAll';

	interface Script {
		readonly seed: number;
		readonly steps: number;
		readonly weights: Readonly<Partial<Record<Step, number>>>;
		readonly maxRetries?: number;
		readonly timer?: boolean;
		/** What a backend call does while it is in flight. */
		readonly inFlight?: 'accept' | 'joinExplicitDrain';
	}

	const ACCEPT_WEIGHTS: Readonly<Record<AcceptStep, number>> = {
		thought: 8,
		backtrack: 1,
		branch: 3,
		branchDelete: 1,
		edges: 2,
		summaries: 2,
	};

	/** Mulberry32: one seed always scripts the same sequence. */
	function seededRandom(seed: number): () => number {
		let state = seed;
		return () => {
			state = (state + 0x6d2b79f5) | 0;
			let mixed = Math.imul(state ^ (state >>> 15), 1 | state);
			mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed;
			return ((mixed ^ (mixed >>> 14)) >>> 0) / 4_294_967_296;
		};
	}

	/**
	 * Plays a seeded script against a buffer and records every backend call as `session:write`, with
	 * `!` for a call that failed. Writes are named by kind (t thought, k backtrack, x and y branches,
	 * e edges, s summaries) and the number of the accept step, so a replaced snapshot shows which
	 * version was sent. Failures belong to the accepted write, never to the position of a call.
	 */
	class SequenceRecorder {
		public readonly calls: string[] = [];
		private readonly _random: () => number;
		private readonly _failuresLeft = new Map<string, number>();
		private readonly _persistence: RecordingPersistence;
		private readonly _harness: Harness;
		private _accepted = 0;

		public constructor(private readonly _script: Script) {
			this._random = seededRandom(_script.seed);
			const branchLabel = (write: BranchDelete, version: string): string =>
				`${write.sessionId}:${write.branchId}${version}`;
			this._persistence = new RecordingPersistence({
				thought: ({ sessionId, thought }) => this._call(`${sessionId}:t${thought.thought_number}`),
				backtrack: ({ sessionId, thought }) =>
					this._call(`${sessionId}:k${thought.thought_number}`),
				branch: (write) =>
					this._call(branchLabel(write, `${write.thoughts[0]?.thought_number ?? 0}`)),
				branchDelete: (write) => this._call(branchLabel(write, '-')),
				edges: ({ sessionId, snapshot }) => this._call(`${sessionId}:e${snapshot[0]?.createdAt}`),
				summaries: ({ sessionId, snapshot }) =>
					this._call(`${sessionId}:s${snapshot[0]?.createdAt}`),
				clearSession: (sessionId) => this._call(`${sessionId}:clear`),
			});
			this._harness = createHarness({
				persistence: this._persistence,
				maxRetries: _script.maxRetries ?? 0,
				flushInterval: ORDER_FLUSH_MS,
			});
		}

		public async play(): Promise<readonly string[]> {
			const { buffer } = this._harness;
			if (this._script.timer === true) buffer.startFlushTimer();
			for (let step = 0; step < this._script.steps; step += 1) await this._run(this._pickStep());
			buffer.stopFlushTimer();
			await this._finish(buffer.drain());
			return this.calls;
		}

		private _pick<T>(items: readonly T[]): T {
			const item = items[Math.floor(this._random() * items.length)];
			if (item === undefined) throw new Error('nothing to pick from');
			return item;
		}

		private _pickStep(): Step {
			const weights = { ...ACCEPT_WEIGHTS, ...this._script.weights };
			const steps: Step[] = [];
			for (const [step, weight] of Object.entries(weights) as [Step, number][]) {
				steps.push(...Array<Step>(weight).fill(step));
			}
			return this._pick(steps);
		}

		private async _run(step: Step): Promise<void> {
			const { buffer } = this._harness;
			const sessionId = this._pick(ORDER_SESSIONS);
			switch (step) {
				case 'advance':
					await vi.advanceTimersByTimeAsync(20 + Math.floor(this._random() * 200));
					return;
				case 'drain':
					return this._finish(buffer.drain());
				case 'barrier':
					return this._finish(buffer.withSessionBarrier(sessionId, async () => undefined));
				case 'reset':
					return this._finish(
						buffer.withSessionResetBarrier(sessionId, () =>
							this._persistence.clearSession(sessionId)
						)
					);
				case 'resetAll':
					return this._finish(buffer.withGlobalResetBarrier(() => this._call('all:clear')));
				default:
					this._accept(step, sessionId);
			}
		}

		/** Runs one operation to its end, moving fake time only while it waits for a retry delay. */
		private async _finish(operation: Promise<void>): Promise<void> {
			const settled = settlementProbe(operation);
			await flushMicrotasks();
			for (let waits = 0; !settled() && waits < 1_000; waits += 1) {
				await vi.advanceTimersByTimeAsync((this._script.maxRetries ?? 0) > 0 ? 50 : 0);
			}
			expect(settled()).toBe(true);
		}

		private _accept(step: AcceptStep, sessionId: SessionId): void {
			const { buffer } = this._harness;
			this._accepted += 1;
			const number = this._accepted;
			const thought = createTestThought({
				id: `${sessionId}-${number}`,
				session_id: sessionId,
				thought_number: number,
			});
			const branch = this._pick(['x', 'y']);
			const failures = this._pick([0, 0, 0, 0, 0, 0, 1, 1, 2, 3]);
			const fail = (write: string): Map<string, number> =>
				this._failuresLeft.set(`${sessionId}:${write}`, failures);
			switch (step) {
				case 'thought':
					fail(`t${number}`);
					return buffer.bufferThought(sessionId, thought);
				case 'backtrack':
					fail(`k${number}`);
					return buffer.bufferBacktrack(sessionId, thought, asThoughtId('target'));
				case 'branch':
					fail(`${branch}${number}`);
					return buffer.bufferBranch(sessionId, asBranchId(branch), [thought]);
				case 'branchDelete':
					fail(`${branch}-`);
					return buffer.deleteBranch(sessionId, asBranchId(branch));
				case 'edges':
					fail(`e${number}`);
					return buffer.bufferEdges(sessionId, [edge(sessionId, `${number}`, number)]);
				case 'summaries':
					fail(`s${number}`);
					return buffer.bufferSummaries(sessionId, [
						{ ...summary(sessionId, `${number}`), createdAt: number },
					]);
			}
		}

		private async _call(write: string): Promise<void> {
			const failuresLeft = this._failuresLeft.get(write) ?? 0;
			this._failuresLeft.set(write, Math.max(0, failuresLeft - 1));
			this.calls.push(failuresLeft > 0 ? `${write}!` : write);
			this._actInFlight();
			if (failuresLeft > 0) throw new ExpectedWriteError(write);
		}

		private _actInFlight(): void {
			const { inFlight } = this._script;
			if (inFlight === undefined || this._random() < 0.5) return;
			if (inFlight === 'joinExplicitDrain') {
				void settle(this._harness.buffer.drain());
			} else {
				this._accept(
					this._pick(['thought', 'branch', 'branchDelete', 'edges', 'summaries']),
					this._pick(ORDER_SESSIONS)
				);
			}
		}
	}

	/**
	 * Recorded from the queue that scanned every entry for each write. The two sequences with a retry
	 * wait were recorded again when other sessions started to write during that wait, the time-based
	 * retry when a snapshot started to take over the backoff of the failed one it replaces, and the joined
	 * background drain when a late explicit join started to retry what had failed before it.
	 */
	const RECORDED_ORDERS: readonly (Script & { name: string; calls: readonly string[] })[] = [
		{
			name: 'explicit drains',
			seed: 11,
			steps: 60,
			weights: { drain: 2 },
			calls: [
				'b:s2 c:t4 a:t5 a:y6 c:t7! b:t8 a:s11! a:t12! b:k15 b:k16! c:t7 c:e9 a:s11! a:t12!',
				'b:k16 c:t17 c:t18 b:x19 c:t20! b:t22! a:s11 a:t12 c:t20 c:t21 b:t22! a:t32! c:y34',
				'c:e37! b:t22 b:t23 b:t27! a:t32! c:t44!',
			],
		},
		{
			name: 'time-based retry',
			seed: 12,
			steps: 60,
			weights: { advance: 5 },
			timer: true,
			calls: [
				'a:t1! c:x-! b:t4! c:t6 c:t14 c:y- c:e19! c:t20! a:t1! b:t4 b:t13! c:t20! b:t13!',
				'a:t1! c:t20 c:x31 c:e32! c:s41 c:t43! b:t13 b:t16 b:t28 b:t30 b:e36! b:y39! b:t42',
				'c:t43 b:t45 b:s46! b:x47 c:e32! b:e36 b:y39 b:s46! b:e49 a:t1 a:t2! c:e32 b:s46 b:t50',
				'b:t52!',
			],
		},
		{
			name: 'accepted while in flight',
			seed: 13,
			steps: 50,
			weights: { drain: 2 },
			inFlight: 'accept',
			calls: [
				'a:t2 c:y3! a:t4 b:x5! b:k6 b:e7 a:t8! c:t9 c:t10 c:t13 c:t14! b:t15! b:x5 a:t8!',
				'c:t14 b:t15 c:s17 c:e19! c:x20! c:t27 b:t31! c:y34 c:e35 a:t8! b:t31 b:s37 c:e38',
				'b:t39! c:x41 c:y44 c:t50! a:t8 a:t11 a:t12 a:t16! b:t39 b:e42 b:x43! b:t49 c:t50!',
				'b:t51 b:s59 a:t16 a:t21 a:t22 a:t25 a:t29! b:x43! c:t50! b:e60 b:x62 a:t29! c:t50',
				'c:s52 c:t54! b:x64! a:t29! c:t54 c:t55 c:t57 c:x58 b:x64 b:t66 b:e69! b:s71! a:t29',
				'a:e36 a:t48 a:x-! a:t63! b:e69 b:s71 b:x- b:y- c:e77 b:t78 b:s80',
			],
		},
		{
			name: 'barrier and reset',
			seed: 14,
			steps: 70,
			weights: { drain: 2, barrier: 1, reset: 2, resetAll: 1 },
			calls: [
				'b:y1 c:clear b:t2 a:k3 b:t4! c:y6! a:t7! c:t9! b:t4! a:t7 a:t8 c:t9 c:y11 a:y12',
				'a:s16 b:t4! a:x- b:clear c:e18 c:x19 c:clear a:e20 b:k21 b:t22! a:t23! b:t22 a:t23!',
				'all:clear c:x- all:clear a:t25! a:t25! b:t26 c:t27! c:clear a:t25 a:t28 c:t29! a:t30',
				'b:e33! b:y-! b:clear c:t29 c:e31! c:t35 b:e36 c:x37 a:t38 a:e39 a:t40! c:t41 a:clear',
				'c:s42 c:e31 a:t43! b:x44 a:t43! b:t45! a:t43 b:t45 b:t46! a:t47 a:y50 all:clear',
				'all:clear',
			],
		},
		{
			name: 'joined background drain',
			seed: 15,
			steps: 60,
			weights: { advance: 5 },
			timer: true,
			inFlight: 'joinExplicitDrain',
			calls: [
				'b:t1 b:t2 b:t3 c:t4 c:t5! a:t6 c:t5! a:k7 a:t10! b:e11 b:s13 a:t10 c:t5 c:t9 c:s12!',
				'c:k14 c:s12! a:t17 c:x18 c:s15 b:t19! a:x20 b:t19! b:t19! c:s23! c:t24! b:t19 b:t22',
				'c:s23! a:x- c:t24 c:s23 b:t26! a:t27! b:t26! a:t27! c:y-! b:t26 a:t27! b:x28! b:t29!',
				'b:x28 b:t29! a:t27 b:t29! a:t30! c:y- c:s36 a:t30! a:t30! b:t29 b:t32 a:t30 a:t31',
				'a:t34 b:t35 a:t37 b:t38 a:t39! b:t40 a:t39 a:t41 a:k42',
			],
		},
		{
			name: 'explicit retry wait',
			seed: 16,
			steps: 50,
			weights: { drain: 2 },
			maxRetries: 1,
			calls: [
				'a:y1 a:t2 c:t3 b:t4! a:e6! b:t4! a:e6 a:t8 b:t4 b:t5 b:y7! c:s12 a:t13 a:x14 c:e23',
				'c:t24 c:t26 c:x-! a:t29 a:t30 a:t32! b:y7 b:t15 b:t16! c:x- c:y31 a:t32! b:t16 b:t17',
				'b:t18 b:t20! b:t20! b:t20! a:t32! b:t20 b:e25! a:t32 b:e25 b:k33 c:s34! b:s35! a:s42',
				'a:y44! c:s34 c:t36! b:s35! b:e40! a:y44! a:t46 c:t36! b:e40! b:t43! b:t43!',
			],
		},
		{
			name: 'background retry wait',
			seed: 17,
			steps: 50,
			weights: { advance: 5 },
			timer: true,
			maxRetries: 1,
			calls: [
				'c:t2 c:t3 a:t4! b:t5! c:t9! a:t4 a:t7 a:t10 a:t13 a:s14! b:t5 b:y8 b:e17! c:t9!',
				'a:s14! a:e16! b:e17! b:s18! a:e16 b:s18 b:t20 b:x21 c:t9! a:s14! b:e17 b:t23 b:y24',
				'c:t9 c:k11! a:s14 a:t22 b:y- c:k11 c:t12 c:x-! a:k26 a:t28 a:e29! c:x- a:e29 b:x30!',
				'a:y32! c:y36 c:t37! b:x30! b:t31 b:e33 a:y32! a:k34 a:t35 a:x38 a:t39 a:t42! c:t37',
				'c:x- c:t41 a:t42!',
			],
		},
	];

	it.each(RECORDED_ORDERS)('sends the $name sequence in the recorded order', async (recorded) => {
		const sent = await new SequenceRecorder(recorded).play();

		expect(sent.join(' ')).toBe(recorded.calls.join(' '));
	});

	it('sends a replaced snapshot from the back of the accepted order', async () => {
		// Given: edges accepted first, then a thought and the edges of another session
		const calls: string[] = [];
		const persistence = new RecordingPersistence({
			thought: async ({ thought }) => void calls.push(`t${thought.thought_number}`),
			edges: async ({ snapshot }) => void calls.push(`e${snapshot[0]?.createdAt}`),
		});
		const harness = createHarness({ persistence });
		const [first, second] = ORDER_SESSIONS;
		acceptEdges(harness, first, [edge(first, 'old', 1)]);
		acceptThought(harness, first, 2);
		acceptEdges(harness, second, [edge(second, 'other', 3)]);

		// When: the oldest snapshot is replaced before the drain
		acceptEdges(harness, first, [edge(first, 'new', 4)]);
		await settle(drain(harness.buffer));

		// Then: only the replacement is sent, behind everything accepted before it
		expect(calls).toEqual(['t2', 'e3', 'e4']);
	});
});

describe('PersistenceBuffer queue bookkeeping', () => {
	const SMALL_QUEUE = 20;
	const LARGE_QUEUE = 400;
	const TARGET = asSessionId('target');

	/** Counts every read of accepted work, because an entry cannot be inspected without one. */
	function countWorkReads(): { total: number } {
		const counter = { total: 0 };
		const freeze = Object.freeze;
		vi.spyOn(Object, 'freeze').mockImplementation(<T>(value: T): Readonly<T> => {
			const frozen = freeze(value);
			if (typeof frozen !== 'object' || frozen === null) return frozen;
			if (!('token' in frozen) || 'attempts' in frozen) return frozen;
			return new Proxy(frozen, {
				get: (target, key) => {
					counter.total += 1;
					return Reflect.get(target, key);
				},
			});
		});
		return counter;
	}

	afterEach(() => {
		vi.restoreAllMocks();
	});

	interface Workload {
		readonly name: string;
		/** Writes that the backend refuses. */
		readonly refuses?: (write: { sessionId: SessionId }) => boolean;
		/** Fills the queue with `size` entries; may drain to retain failures. */
		readonly fill: (harness: Harness, size: number) => Promise<void>;
	}

	const sessionAt = (index: number): SessionId => asSessionId(`session-${index}`);
	const WORKLOADS: readonly Workload[] = [
		{
			name: 'one session',
			fill: async (harness, size) => {
				for (let n = 1; n <= size; n += 1) acceptThought(harness, TARGET, n);
			},
		},
		{
			name: 'many sessions',
			fill: async (harness, size) => {
				for (let n = 1; n <= size; n += 1) acceptThought(harness, sessionAt(n), n);
			},
		},
		{
			name: 'a session held behind a retained failure',
			refuses: ({ sessionId }) => sessionId !== TARGET,
			fill: async (harness, size) => {
				for (let n = 1; n <= size; n += 1) acceptThought(harness, sessionAt(1), n);
				await settle(drain(harness.buffer));
				await settle(drain(harness.buffer));
				for (let n = 1; n <= 10; n += 1) acceptThought(harness, TARGET, n);
			},
		},
		{
			name: 'many sessions with retained failures',
			refuses: ({ sessionId }) => sessionId !== TARGET,
			fill: async (harness, size) => {
				for (let n = 1; n <= size; n += 1) {
					acceptEdges(harness, sessionAt(n), [edge(sessionAt(n), `${n}`, n)]);
				}
				await settle(drain(harness.buffer));
				await settle(drain(harness.buffer));
				for (let n = 1; n <= 10; n += 1) acceptThought(harness, TARGET, n);
			},
		},
		{
			name: 'one session with many failing branches',
			refuses: () => true,
			fill: async (harness, size) => {
				for (let n = 1; n <= size; n += 1) {
					acceptBranch(harness.buffer, TARGET, asBranchId(`branch-${n}`), [
						createTestThought({ session_id: TARGET, thought_number: n }),
					]);
				}
			},
		},
	];

	/** @returns The most work reads between two consecutive backend calls of one drain. */
	async function readsPerWrite(
		workload: Workload,
		size: number,
		start: 'explicit' | 'background'
	): Promise<number> {
		const counter = countWorkReads();
		const reads: number[] = [];
		const record = async (write: { sessionId: SessionId }): Promise<void> => {
			reads.push(counter.total);
			if (workload.refuses?.(write) === true) throw new ExpectedWriteError('refused');
		};
		const persistence = new RecordingPersistence({
			thought: record,
			branch: record,
			edges: record,
		});
		const { buffer } = createHarness({ persistence, bufferSize: 100_000, flushInterval: 100 });
		await workload.fill({ buffer }, size);
		reads.length = 0;

		if (start === 'explicit') {
			await settle(drain(buffer));
		} else {
			buffer.startFlushTimer();
			await vi.advanceTimersByTimeAsync(99);
			expect(reads).toEqual([]);
			await vi.advanceTimersByTimeAsync(1);
			buffer.stopFlushTimer();
			for (let turn = 0; buffer.isFlushing && turn < 1_000; turn += 1) {
				await vi.advanceTimersByTimeAsync(0);
			}
			expect(buffer.isFlushing).toBe(false);
		}
		vi.restoreAllMocks();
		expect(reads.length).toBeGreaterThanOrEqual(10);
		return Math.max(...reads.slice(1).map((total, index) => total - (reads[index] ?? 0)));
	}

	it.each(WORKLOADS)(
		'inspects as many entries per write in a large queue as in a small one: $name',
		async (workload) => {
			for (const start of ['explicit', 'background'] as const) {
				const small = await readsPerWrite(workload, SMALL_QUEUE, start);
				const large = await readsPerWrite(workload, LARGE_QUEUE, start);

				expect({ start, reads: large }).toEqual({ start, reads: small });
			}
		}
	);

	it('answers questions about one session without inspecting the entries of others', () => {
		const readsFor = (others: number): Record<string, number> => {
			const counter = countWorkReads();
			const queue = new PersistenceWorkQueue();
			const acceptOthers = (first: number): void => {
				for (let n = first; n < others; n += 2) {
					queue.enqueueThought(sessionAt(n % 7), createTestThought({ thought_number: n + 1 }));
					queue.replaceEdges(asSessionId(`edges-${n}`), []);
				}
			};
			acceptOthers(0);
			const failed = queue.enqueueThought(TARGET, createTestThought({ session_id: TARGET }));
			queue.replaceEdges(TARGET, [edge(TARGET, 'target', 1)]);
			acceptOthers(1);
			const { token, sessionId } = failed;
			const failure = { kind: 'thought', token, sessionId, attempts: 1, cause: 'down' } as const;
			queue.acknowledgeFailure(failed, failure);
			const questions: Record<string, () => unknown> = {
				hasSessionWork: () => queue.hasSessionWork(TARGET),
				currentFailures: () => queue.currentFailures(undefined, TARGET).length === 1,
				hasSessionTerminalFailure: () => queue.hasSessionTerminalFailure(TARGET),
				blockingFailure: () => queue.blockingFailure(TARGET)?.token === token,
				hasEligibleWork: () => queue.hasEligibleWork(new Set(), 'explicit', TARGET),
				nothingEligible: () => !queue.hasEligibleWork(new Set([token]), 'explicit', TARGET),
				discardSession: () => {
					queue.discardSession(TARGET);
					return !queue.hasSessionWork(TARGET);
				},
			};
			const reads = Object.entries(questions).map(([name, ask]) => {
				const before = counter.total;
				expect({ name, answer: ask() }).toEqual({ name, answer: true });
				return [name, counter.total - before] as const;
			});
			vi.restoreAllMocks();
			return Object.fromEntries(reads);
		};

		expect(readsFor(LARGE_QUEUE)).toEqual(readsFor(SMALL_QUEUE));
	});

	it('keeps no entry for a session after acknowledge, discard and reset', async () => {
		// Given: one session of each way to leave the queue
		const [acknowledged, discarded, reset] = ['acknowledged', 'discarded', 'reset'].map(
			asSessionId
		);
		if (!acknowledged || !discarded || !reset) throw new Error('three sessions expected');
		const persistence = new RecordingPersistence({
			edges: async ({ sessionId }) => {
				if (sessionId !== acknowledged) throw new ExpectedWriteError('refused');
			},
		});
		const { buffer } = createHarness({ persistence });
		const queue = buffer['_queue'];
		for (const sessionId of [acknowledged, discarded, reset]) {
			acceptThought({ buffer }, sessionId, 1);
			acceptEdges({ buffer }, sessionId, [edge(sessionId, sessionId, 1)]);
			acceptBranch(buffer, sessionId, asBranchId('branch'), [createTestThought()]);
			acceptSummaries(buffer, sessionId, [summary(sessionId, sessionId)]);
		}

		// When: everything but two edge snapshots is written, then those two are given up
		await settle(drain(buffer));
		expect([...queue['_sessions'].keys()]).toEqual([discarded, reset]);
		queue.discardSession(discarded);
		expect([...queue['_sessions'].keys()]).toEqual([reset]);
		await buffer.withSessionResetBarrier(reset, async () => undefined);

		// Then
		expect(queue['_sessions'].size).toBe(0);
		expect(queue.pendingWorkCount).toBe(0);
		expect(queue.pendingThoughtCount).toBe(0);
	});
});

describe('PersistenceBuffer event loop turns', () => {
	const WRITES = 99;
	const [A, B] = [asSessionId('turn-a'), asSessionId('turn-b')];

	/** Scheduler whose turns end only when the test ends them. */
	function heldTurns(): { readonly yieldTurn: () => Promise<void>; readonly turns: Deferred[] } {
		const turns: Deferred[] = [];
		const yieldTurn = (): Promise<void> => {
			const turn = createDeferred();
			turns.push(turn);
			return turn.promise;
		};
		return { yieldTurn, turns };
	}

	it.each([
		{ timers: 'real', install: () => vi.useRealTimers() },
		{ timers: 'fake', install: () => vi.useFakeTimers() },
	])(
		'lets work scheduled before a drain of synchronous writes run during it ($timers timers)',
		async ({ install }) => {
			// Given
			install();
			const persistence = new RecordingPersistence();
			const harness = createHarness({ persistence, bufferSize: 1_000, yieldTurn: 'production' });
			for (let n = 1; n <= WRITES; n += 1) acceptThought(harness, A, n);
			const writesBeforeImmediate = new Promise<number>((resolve) => {
				realSetImmediate(() => resolve(persistence.thoughtWrites.length));
			});

			// When
			await drain(harness.buffer);
			const seen = await writesBeforeImmediate;
			vi.useFakeTimers();

			// Then
			expect(persistence.thoughtWrites).toHaveLength(WRITES);
			expect(seen).toBeLessThan(WRITES);
		}
	);

	it('lets a whole event loop iteration pass between two writes', async () => {
		// Given: an immediate set by another immediate runs after the loop has looked at its timers
		const order: string[] = [];
		const persistence = new RecordingPersistence({
			thought: async ({ thought: { thought_number: n } }) => {
				order.push(`write ${n}`);
				realSetImmediate(() => {
					realSetImmediate(() => order.push(`iteration after ${n}`));
				});
			},
		});
		const harness = createHarness({ persistence, yieldTurn: 'production' });
		for (const n of [1, 2, 3]) acceptThought(harness, A, n);

		// When
		await drain(harness.buffer);
		await eventLoopTurns();

		// Then: a timer that came due during a write runs before the next one
		expect(order).toEqual([
			'write 1',
			'iteration after 1',
			'write 2',
			'iteration after 2',
			'write 3',
			'iteration after 3',
		]);
	});
	it('takes one turn per write, after waiters heard of it and before the next write', async () => {
		// Given
		const { yieldTurn, turns } = heldTurns();
		const persistence = new RecordingPersistence();
		const harness = createHarness({ persistence, yieldTurn });
		acceptThought(harness, A, 1);
		acceptThought(harness, B, 2);
		const barrierOfA = settlementProbe(harness.buffer.withSessionBarrier(A, async () => undefined));

		// When: the first write is acknowledged and its turn has not ended
		await vi.advanceTimersByTimeAsync(0);

		// Then
		expect(turns).toHaveLength(1);
		expect(persistence.thoughtWrites.map(({ sessionId }) => sessionId)).toEqual([A]);
		expect(harness.buffer.pendingThoughtCount).toBe(1);
		expect(barrierOfA()).toBe(true);

		turns[0]?.resolve();
		await vi.advanceTimersByTimeAsync(0);
		expect(persistence.thoughtWrites.map(({ sessionId }) => sessionId)).toEqual([A, B]);
	});

	it('sends nothing after a turn in which a reset started, until its clear has ended', async () => {
		// Given
		const { yieldTurn, turns } = heldTurns();
		const clear = createDeferred();
		const persistence = new RecordingPersistence({ clearSession: () => clear.promise });
		const harness = createHarness({ persistence, yieldTurn });
		acceptThought(harness, A, 1);
		acceptThought(harness, B, 2);
		const draining = settle(drain(harness.buffer));
		await vi.advanceTimersByTimeAsync(0);

		// When: A is reset while the drain is between two writes
		const reset = harness.buffer.withSessionResetBarrier(A, () => persistence.clearSession(A));
		await vi.advanceTimersByTimeAsync(0);
		turns[0]?.resolve();
		await vi.advanceTimersByTimeAsync(0);
		const writesDuringClear = persistence.thoughtWrites.length;
		clear.resolve();
		await reset;
		await vi.advanceTimersByTimeAsync(0);
		turns[1]?.resolve();

		// Then
		expect(writesDuringClear).toBe(1);
		expect(await draining).toEqual({ status: 'fulfilled' });
		expect(persistence.thoughtWrites.map(({ sessionId }) => sessionId)).toEqual([A, B]);
	});

	it('sends nothing after a turn in which the write gate closed', async () => {
		// Given
		const { yieldTurn, turns } = heldTurns();
		const persistence = new RecordingPersistence();
		const harness = createHarness({ persistence, yieldTurn });
		acceptThought(harness, A, 1);
		acceptThought(harness, B, 2);
		const draining = settle(drain(harness.buffer));
		await vi.advanceTimersByTimeAsync(0);
		const lateOutcome = Promise.withResolvers<{ kind: 'fulfilled' }>();
		const stalledClear = new PersistenceWriteTimeoutError(
			10,
			{ kind: 'clearSession', sessionId: A },
			lateOutcome.promise
		);

		// When: a reset clear outlives its deadline while the drain is between two writes
		const reset = settle(
			harness.buffer.withSessionResetBarrier(A, () => Promise.reject(stalledClear))
		);
		await vi.advanceTimersByTimeAsync(0);
		turns[0]?.resolve();

		// Then
		expect(await draining).toEqual({ status: 'rejected', reason: stalledClear });
		expect(await reset).toEqual({ status: 'rejected', reason: stalledClear });
		expect(persistence.thoughtWrites.map(({ sessionId }) => sessionId)).toEqual([A]);
		lateOutcome.resolve({ kind: 'fulfilled' });
	});
});

interface RetryHarness extends Harness {
	readonly persistence: RecordingPersistence;
	/** Records a backend call and settles it as `failures` and `held` say. */
	readonly call: (label: string) => Promise<void>;
	/** Backend calls in order, as `session:write`; `!` marks one that failed. */
	readonly calls: string[];
	/** Retry delays in the order they started; resolving one makes its retry due. */
	readonly delays: (Deferred & { readonly ms: number })[];
	/** Attempts each write still fails, by label. */
	readonly failures: Map<string, number>;
	/** Holds the call of a label until the test resolves it. */
	readonly held: Map<string, Deferred>;
	readonly inFlight: { now: number; most: number };
}

function createRetryHarness(options: Partial<HarnessOptions> = {}): RetryHarness {
	const calls: string[] = [];
	const delays: (Deferred & { readonly ms: number })[] = [];
	const failures = new Map<string, number>();
	const held = new Map<string, Deferred>();
	const inFlight = { now: 0, most: 0 };
	const call = async (label: string): Promise<void> => {
		inFlight.now += 1;
		inFlight.most = Math.max(inFlight.most, inFlight.now);
		const failuresLeft = failures.get(label) ?? 0;
		failures.set(label, failuresLeft - 1);
		calls.push(failuresLeft > 0 ? `${label}!` : label);
		try {
			await held.get(label)?.promise;
			if (failuresLeft > 0) throw new ExpectedWriteError(`${label} attempt ${calls.length}`);
		} finally {
			inFlight.now -= 1;
		}
	};
	const persistence = new RecordingPersistence({
		thought: ({ sessionId, thought }) => call(`${sessionId}:t${thought.thought_number}`),
		backtrack: ({ sessionId, thought }) => call(`${sessionId}:k${thought.thought_number}`),
		branch: ({ sessionId, branchId }) => call(`${sessionId}:${branchId}`),
		branchDelete: ({ sessionId, branchId }) => call(`${sessionId}:${branchId}-`),
		edges: ({ sessionId, snapshot }) => call(`${sessionId}:e${snapshot[0]?.createdAt}`),
		summaries: ({ sessionId }) => call(`${sessionId}:s`),
		clearSession: (sessionId) => call(`${sessionId}:clear`),
	});
	const { buffer } = createHarness({
		persistence,
		maxRetries: 3,
		delay: (ms) => {
			const delay = { ...createDeferred(), ms };
			delays.push(delay);
			return delay.promise;
		},
		...options,
	});
	return { buffer, persistence, call, calls, delays, failures, held, inFlight };
}

const retained = ({ buffer }: Harness, sessionId: SessionId): unknown =>
	buffer['_queue'].currentFailures(undefined, sessionId);
const settleTurns = (): Promise<void> => eventLoopTurns(10);

describe('PersistenceBuffer retry waits', () => {
	const [A, B, C] = [asSessionId('wait-a'), asSessionId('wait-b'), asSessionId('wait-c')];

	it.each([
		{ when: 'before the drain', late: false },
		{ when: 'during the wait', late: true },
	])("sends another session's write queued $when before the second attempt", async ({ late }) => {
		// Given
		const harness = createRetryHarness({ yieldTurn: 'production' });
		harness.failures.set('wait-a:t1', 1);
		acceptThought(harness, A, 1);
		if (!late) acceptThought(harness, B, 2);
		const draining = settle(drain(harness.buffer));
		await settleTurns();

		// When: A's retry is not due yet
		if (late) acceptThought(harness, B, 2);
		await settleTurns();
		const duringWait = [...harness.calls];
		harness.delays[0]?.resolve();

		// Then
		expect(await draining).toEqual({ status: 'fulfilled' });
		expect(duringWait).toEqual(['wait-a:t1!', 'wait-b:t2']);
		expect(harness.calls).toEqual(['wait-a:t1!', 'wait-b:t2', 'wait-a:t1']);
		expect(harness.inFlight.most).toBe(1);
	});

	it.each(['t1', 'k1', 'x', 'y-', 'e1', 's'])(
		'holds later writes of every kind behind a waiting %s and keeps the order of the others',
		async (waiting) => {
			// Given
			const harness = createRetryHarness();
			const { buffer, calls, delays, failures } = harness;
			const accept: Record<string, () => void> = {
				t1: () => acceptThought(harness, A, 1),
				k1: () =>
					buffer.bufferBacktrack(A, createTestThought({ thought_number: 1 }), asThoughtId('t')),
				x: () => acceptBranch(buffer, A, asBranchId('x'), []),
				'y-': () => acceptBranchDelete(buffer, A, asBranchId('y')),
				e1: () => acceptEdges(harness, A, [edge(A, 'first', 1)]),
				s: () => acceptSummaries(buffer, A, [summary(A, 'first')]),
			};
			failures.set(`wait-a:${waiting}`, 1);
			accept[waiting]?.();
			const later = Object.keys(accept).filter((write) => write !== waiting);
			for (const write of later) accept[write]?.();
			for (const [sessionId, n] of [
				[B, 1],
				[C, 2],
				[B, 3],
			] as const)
				acceptThought(harness, sessionId, n);

			// When
			const draining = settle(drain(buffer));
			await settleTurns();
			const duringWait = [...calls];
			expect(buffer.sessionEvictionState(A)).toBe('pending');
			delays[0]?.resolve();

			// Then
			const others = ['wait-b:t1', 'wait-c:t2', 'wait-b:t3'];
			expect(await draining).toEqual({ status: 'fulfilled' });
			expect(duringWait).toEqual([`wait-a:${waiting}!`, ...others]);
			expect(calls.slice(duringWait.length)).toEqual(
				[waiting, ...later].map((write) => `wait-a:${write}`)
			);
		}
	);

	it('finishes the attempts of a waiting snapshot before it sends its replacement', async () => {
		// Given
		const harness = createRetryHarness();
		harness.failures.set('wait-a:e1', 2);
		acceptEdges(harness, A, [edge(A, 'old', 1)]);
		const draining = settle(drain(harness.buffer));
		await settleTurns();

		// When
		acceptEdges(harness, A, [edge(A, 'new', 2)]);
		await settleTurns();
		harness.delays[0]?.resolve();
		await settleTurns();
		harness.delays[1]?.resolve();

		// Then
		expect(await draining).toEqual({ status: 'fulfilled' });
		expect(harness.calls).toEqual(['wait-a:e1!', 'wait-a:e1!', 'wait-a:e1', 'wait-a:e2']);
		expect(harness.buffer['_queue']['_sessions'].size).toBe(0);
	});

	it('keeps attempts, delays and the reported failure while other sessions write', async () => {
		// Given
		const harness = createRetryHarness();
		harness.failures.set('wait-a:t1', 4);
		acceptThought(harness, A, 1);
		const drained = settle(drain(harness.buffer));
		const probe = settlementProbe(harness.buffer.drain());

		// When: another session writes during every wait
		for (const [index, n] of [11, 12, 13].entries()) {
			await settleTurns();
			acceptThought(harness, B, n);
			await settleTurns();
			expect(probe()).toBe(false);
			harness.delays[index]?.resolve();
		}

		// Then
		expect(await drained).toMatchObject({
			status: 'rejected',
			reason: {
				failures: [
					{ kind: 'thought', sessionId: A, attempts: 4, cause: { message: 'wait-a:t1 attempt 7' } },
				],
			},
		});
		expect(harness.delays.map(({ ms }) => ms)).toEqual([100, 500, 2000]);
		expect(harness.calls).toEqual([
			'wait-a:t1!',
			'wait-b:t11',
			'wait-a:t1!',
			'wait-b:t12',
			'wait-a:t1!',
			'wait-b:t13',
			'wait-a:t1!',
		]);
		expect(harness.inFlight.most).toBe(1);
	});

	it('sends retries that are due together one at a time, each after a turn, in the order they came due', async () => {
		// Given
		const turns: number[] = [];
		const harness = createRetryHarness({
			yieldTurn: async () => {
				turns.push(harness.calls.length);
			},
		});
		for (const [sessionId, n] of [
			[A, 1],
			[B, 2],
			[C, 3],
		] as const) {
			harness.failures.set(`${sessionId}:t${n}`, 1);
			acceptThought(harness, sessionId, n);
		}
		const draining = settle(drain(harness.buffer));
		await settleTurns();
		const gate = createDeferred();
		harness.held.set('wait-c:t3', gate);

		// When: C's retry is in flight while the other two come due
		for (const session of [2, 1, 0]) {
			harness.delays[session]?.resolve();
			await settleTurns();
		}
		const whileHeld = harness.calls.slice(3);
		gate.resolve();

		// Then
		expect(await draining).toEqual({ status: 'fulfilled' });
		expect(whileHeld).toEqual(['wait-c:t3']);
		expect(harness.calls.slice(3)).toEqual(['wait-c:t3', 'wait-b:t2', 'wait-a:t1']);
		expect(turns).toEqual([1, 2, 3, 4, 5]);
		expect(harness.inFlight.most).toBe(1);
	});

	it('sends a due retry before work that was never sent', async () => {
		// Given: B is being written while A's retry comes due and C's write waits in the queue
		const harness = createRetryHarness();
		const gate = createDeferred();
		harness.failures.set('wait-a:t1', 1);
		harness.held.set('wait-b:t2', gate);
		acceptThought(harness, A, 1);
		acceptThought(harness, B, 2);
		const draining = settle(drain(harness.buffer));
		await settleTurns();

		// When
		acceptThought(harness, C, 3);
		harness.delays[0]?.resolve();
		await settleTurns();
		gate.resolve();

		// Then
		expect(await draining).toEqual({ status: 'fulfilled' });
		expect(harness.calls).toEqual(['wait-a:t1!', 'wait-b:t2', 'wait-a:t1', 'wait-c:t3']);
	});

	it('ends the wait of a session that is reset and sends nothing for it afterwards', async () => {
		// Given
		const harness = createRetryHarness();
		harness.failures.set('wait-a:t1', 3);
		harness.held.set('wait-a:clear', createDeferred());
		acceptThought(harness, A, 1);
		acceptThought(harness, A, 2);
		const draining = settle(drain(harness.buffer));
		await settleTurns();

		// When
		const reset = settle(
			harness.buffer.withSessionResetBarrier(A, () => harness.persistence.clearSession(A))
		);
		await settleTurns();
		const retainedDuringClear = retained(harness, A);
		harness.delays[0]?.resolve();
		await settleTurns();
		harness.held.get('wait-a:clear')?.resolve();

		// Then
		expect(retainedDuringClear).toMatchObject([
			{ attempts: 1, cause: { message: 'wait-a:t1 attempt 1' } },
		]);
		expect(await reset).toEqual({ status: 'fulfilled' });
		await draining;
		await settle(drain(harness.buffer));
		expect(harness.calls).toEqual(['wait-a:t1!', 'wait-a:clear']);
		expect(harness.buffer.pendingThoughtCount).toBe(0);
	});

	it('keeps the ended write as failed when the reset fails', async () => {
		// Given
		const harness = createRetryHarness();
		harness.failures.set('wait-a:t1', 3);
		harness.failures.set('wait-a:clear', 1);
		acceptThought(harness, A, 1);
		const draining = settle(drain(harness.buffer));
		await settleTurns();
		harness.delays[0]?.resolve();
		await settleTurns();

		// When: the reset arrives during the second wait
		const reset = await settle(
			harness.buffer.withSessionResetBarrier(A, () => harness.persistence.clearSession(A))
		);

		// Then
		const failure = { attempts: 2, cause: { message: 'wait-a:t1 attempt 2' } };
		expect(reset).toMatchObject({ status: 'rejected' });
		expect(await draining).toMatchObject({ reason: { failures: [failure] } });
		expect(retained(harness, A)).toMatchObject([failure]);
		expect(harness.calls).toEqual(['wait-a:t1!', 'wait-a:t1!', 'wait-a:clear!']);
	});

	it('does not retry an attempt that fails while its session is being reset', async () => {
		// Given: the first attempt is in flight when the reset arrives
		const harness = createRetryHarness();
		const gate = createDeferred();
		harness.failures.set('wait-a:t1', 3);
		harness.held.set('wait-a:t1', gate);
		acceptThought(harness, A, 1);
		const draining = settle(drain(harness.buffer));
		await settleTurns();

		// When
		const reset = settle(
			harness.buffer.withSessionResetBarrier(A, () => harness.persistence.clearSession(A))
		);
		await settleTurns();
		const callsDuringAttempt = [...harness.calls];
		gate.resolve();

		// Then: the reset goes on although the retry delay never ends
		expect(await reset).toEqual({ status: 'fulfilled' });
		await draining;
		expect(callsDuringAttempt).toEqual(['wait-a:t1!']);
		expect(harness.calls).toEqual(['wait-a:t1!', 'wait-a:clear']);
	});
	it.each([
		{ scope: 'session', label: 'wait-a:clear' },
		{ scope: 'global', label: 'all:clear' },
	])(
		'starts the clear of a $scope reset only after a write that another drain sent again',
		async ({ scope, label }) => {
			// The second drain starts in every microtask between the end of the first and the clear.
			for (let microtasks = 0; microtasks < 16; microtasks += 1) {
				// Given: A's write fails while the reset waits for it
				const harness = createRetryHarness();
				const [first, second] = [createDeferred(), createDeferred()];
				harness.failures.set('wait-a:t1', 9);
				harness.held.set('wait-a:t1', first);
				acceptThought(harness, A, 1);
				const draining = settle(drain(harness.buffer));
				await settleTurns();
				const clear = (): Promise<void> => harness.call(label);
				const reset = settle(
					scope === 'global'
						? harness.buffer.withGlobalResetBarrier(clear)
						: harness.buffer.withSessionResetBarrier(A, clear)
				);
				await settleTurns();
				harness.held.set('wait-a:t1', second);
				first.resolve();

				// When: an explicit drain sends the retained write again before the clear starts
				for (let turn = 0; turn < microtasks; turn += 1) await Promise.resolve();
				const again = settle(drain(harness.buffer));
				await settleTurns();
				second.resolve();
				await settleTurns();
				for (const delay of harness.delays) delay.resolve();

				// Then: nothing runs beside the clear and nothing of A follows it
				expect(await reset).toEqual({ status: 'fulfilled' });
				await Promise.all([draining, again]);
				expect(harness.inFlight.most).toBe(1);
				expect(harness.calls.at(-1)).toBe(label);
				expect(harness.buffer.pendingThoughtCount).toBe(0);
			}
		}
	);
	it('ends every wait for a global reset and starts none until it is over', async () => {
		// Given
		const harness = createRetryHarness();
		for (const [sessionId, n] of [
			[A, 1],
			[B, 2],
		] as const) {
			harness.failures.set(`${sessionId}:t${n}`, 9);
			acceptThought(harness, sessionId, n);
		}
		const draining = settle(drain(harness.buffer));
		await settleTurns();
		const callsAtClear: string[][] = [];

		// When
		await harness.buffer.withGlobalResetBarrier(async () => {
			callsAtClear.push([...harness.calls]);
		});
		await draining;
		for (const delay of harness.delays) delay.resolve();
		await settle(drain(harness.buffer));

		// Then
		expect(callsAtClear).toEqual([harness.calls]);
		expect(harness.buffer.pendingThoughtCount).toBe(0);
	});

	it('retries a retained failure at once when an explicit drain joins during a wait', async () => {
		// Given: B's write is retained as failed, then a background drain waits for A's retry
		const harness = createRetryHarness({ flushInterval: 1_000, clock: { now: () => 0 } });
		harness.failures.set('wait-b:t1', 4);
		acceptThought(harness, B, 1);
		const failing = settle(drain(harness.buffer));
		for (const attempt of [0, 1, 2]) {
			await settleTurns();
			harness.delays[attempt]?.resolve();
		}
		await failing;
		harness.failures.set('wait-a:t2', 1);
		acceptThought(harness, A, 2);
		harness.buffer.startFlushTimer();
		await vi.advanceTimersByTimeAsync(1_000);
		await settleTurns();
		const callsInBackground = harness.calls.slice(4);

		// When
		const joined = settle(drain(harness.buffer));
		await settleTurns();
		const callsAfterJoin = harness.calls.slice(4);
		harness.delays[3]?.resolve();

		// Then
		expect(await joined).toEqual({ status: 'fulfilled' });
		expect(callsInBackground).toEqual(['wait-a:t2!']);
		expect(callsAfterJoin).toEqual(['wait-a:t2!', 'wait-b:t1']);
		expect(harness.calls.slice(4)).toEqual(['wait-a:t2!', 'wait-b:t1', 'wait-a:t2']);
	});
	it('makes an eviction wait for the pending retry', async () => {
		// Given
		const harness = createRetryHarness();
		harness.failures.set('wait-a:t1', 1);
		acceptThought(harness, A, 1);
		const draining = settle(drain(harness.buffer));
		await settleTurns();

		// When
		const evicted = vi.fn(async () => undefined);
		const eviction = settle(harness.buffer.withSessionEvictionBarrier(A, evicted));
		await settleTurns();
		const evictedDuringWait = evicted.mock.calls.length;
		harness.delays[0]?.resolve();

		// Then
		expect(await eviction).toEqual({ status: 'fulfilled' });
		expect(await draining).toEqual({ status: 'fulfilled' });
		expect(evictedDuringWait).toBe(0);
		expect(harness.calls).toEqual(['wait-a:t1!', 'wait-a:t1']);
	});

	it('ends the wait with its own cause when another write stalls', async () => {
		// Given
		const harness = createRetryHarness({ writeTimeout: 50 });
		harness.failures.set('wait-a:t1', 1);
		harness.held.set('wait-b:t2', createDeferred());
		acceptThought(harness, A, 1);
		acceptThought(harness, B, 2);
		const draining = settle(drain(harness.buffer));
		await settleTurns();

		// When
		await vi.advanceTimersByTimeAsync(50);

		// Then: A's retry delay has not ended
		expect(await draining).toMatchObject({
			reason: {
				failures: [
					{ sessionId: A, attempts: 1, cause: { message: 'wait-a:t1 attempt 1' } },
					{ sessionId: B, attempts: 1, cause: { name: 'PersistenceWriteTimeoutError' } },
				],
			},
		});
		expect(harness.calls).toEqual(['wait-a:t1!', 'wait-b:t2']);
	});

	it('closes a faulted generation only after every other write has ended', async () => {
		// Given: A and C wait for a retry, and A's scheduler breaks while B is being written
		const fault = Promise.withResolvers<void>();
		const waits = [fault.promise, createDeferred().promise];
		const harness = createRetryHarness({ delay: () => waits.shift() ?? Promise.resolve() });
		const gate = createDeferred();
		harness.failures.set('wait-a:t1', 1);
		harness.failures.set('wait-c:t2', 1);
		harness.held.set('wait-b:t3', gate);
		acceptThought(harness, A, 1);
		acceptThought(harness, C, 2);
		acceptThought(harness, B, 3);
		const draining = drain(harness.buffer);
		const settled = settlementProbe(draining);
		await settleTurns();

		// When
		fault.reject(new CoordinatorFault());
		await settleTurns();
		const settledDuringCall = settled();
		gate.resolve();

		// Then: A was never decided, C is kept as failed, and the next drain sends both
		expect(settledDuringCall).toBe(false);
		await expect(draining).rejects.toBeInstanceOf(CoordinatorFault);
		expect(retained(harness, A)).toEqual([]);
		expect(retained(harness, C)).toMatchObject([
			{ attempts: 1, cause: { message: 'wait-c:t2 attempt 2' } },
		]);
		await expect(drain(harness.buffer)).resolves.toBeUndefined();
		expect(harness.calls).toEqual([
			'wait-a:t1!',
			'wait-c:t2!',
			'wait-b:t3',
			'wait-a:t1',
			'wait-c:t2',
		]);
		expect(harness.inFlight.most).toBe(1);
	});
});

describe('PersistenceBuffer work withheld after a failed reset', () => {
	const [Q, B, C] = [asSessionId('kept-q'), asSessionId('kept-b'), asSessionId('kept-c')];
	const BRANCH = asBranchId('x');
	/** Flush interval that lets every backoff end, so a timer drain sends whatever it may. */
	const FLUSH_MS = 60_000;

	const ACCEPT: Record<string, (harness: Harness) => void> = {
		thought: (harness) => acceptThought(harness, Q, 1),
		backtrack: ({ buffer }) => buffer.bufferBacktrack(Q, createTestThought(), asThoughtId('old')),
		'branch save': ({ buffer }) => acceptBranch(buffer, Q, BRANCH, []),
		'branch delete': ({ buffer }) => acceptBranchDelete(buffer, Q, BRANCH),
		edge: (harness) => acceptEdges(harness, Q, [edge(Q, 'kept', 1)]),
		summary: ({ buffer }) => acceptSummaries(buffer, Q, [summary(Q, 'kept')]),
	};
	const WITHHELD = { code: 'PERSISTENCE_DRAIN', withheldSessions: [Q] };

	function createKeptHarness(options: Partial<HarnessOptions> = {}) {
		const events: Error[] = [];
		const harness = createRetryHarness({
			maxRetries: 0,
			flushInterval: FLUSH_MS,
			eventEmitter: { emit: (_event, { error }) => events.push(error) > 0 },
			...options,
		});
		return { ...harness, events };
	}

	/** Makes the backend refuse every write of Q until {@link recover}. */
	function breakWritesOfQ({ failures }: RetryHarness): void {
		for (const write of ['t1', 't2', 't3', 't4', 'k1', 'x', 'x-', 'e1', 's']) {
			failures.set(`${Q}:${write}`, Number.POSITIVE_INFINITY);
		}
	}

	/** Lets the backend work again, and starts a new record of its calls. */
	function recover({ failures, calls }: RetryHarness): void {
		failures.clear();
		calls.length = 0;
	}

	const refuse = (): Promise<never> => Promise.reject(new ExpectedWriteError('clear failed'));

	function failReset({ buffer }: Harness, scope: 'session' | 'global' = 'session') {
		return settle(
			scope === 'global'
				? buffer.withGlobalResetBarrier(refuse)
				: buffer.withSessionResetBarrier(Q, refuse)
		);
	}

	/** What a caller can see of the work of Q that is still queued. */
	function kept({ buffer }: Harness) {
		return {
			work: buffer['_queue'].hasSessionWork(Q),
			evictionState: buffer.sessionEvictionState(Q),
			view: buffer.getBacklogView(),
		};
	}

	const TRIGGERS: readonly {
		trigger: string;
		bufferSize?: number;
		send: (buffer: PersistenceBuffer) => Promise<unknown>;
		outcome: object | undefined;
	}[] = [
		{
			trigger: 'a timer drain',
			send: async (buffer) => {
				buffer.startFlushTimer();
				await vi.advanceTimersByTimeAsync(3 * FLUSH_MS);
				buffer.stopFlushTimer();
			},
			outcome: undefined,
		},
		{
			trigger: 'a size drain',
			bufferSize: 1,
			send: async () => void (await vi.advanceTimersByTimeAsync(0)),
			outcome: undefined,
		},
		{
			trigger: 'an explicit drain',
			send: (buffer) => settle(drain(buffer)),
			outcome: { status: 'rejected', reason: WITHHELD },
		},
		{
			trigger: 'a drain of the healthy session',
			send: (buffer) => settle(drainSession(buffer, B)),
			outcome: { status: 'fulfilled' },
		},
		{
			trigger: 'a barrier of the healthy session',
			send: (buffer) => settle(buffer.withSessionBarrier(B, async () => undefined)),
			outcome: { status: 'fulfilled' },
		},
		{
			trigger: 'an eviction of the healthy session',
			send: (buffer) => settle(buffer.withSessionEvictionBarrier(B, async () => undefined)),
			outcome: { status: 'fulfilled' },
		},
		{
			trigger: 'the shutdown drain',
			send: (buffer) => settle(buffer.closeForShutdown()),
			outcome: { status: 'rejected', reason: WITHHELD },
		},
		{
			trigger: 'the bounded shutdown drain',
			send: (buffer) => settle(buffer.closeForShutdown(1_000)),
			outcome: { status: 'rejected', reason: WITHHELD },
		},
	];

	it.each(TRIGGERS.flatMap((row) => Object.keys(ACCEPT).map((kind) => ({ ...row, kind }))))(
		'keeps the $kind of a session with a failed reset back from $trigger',
		async ({ kind, bufferSize, send, outcome }) => {
			// Given: the write fails, the reset of its session fails, and then the backend recovers
			const harness = createKeptHarness({ bufferSize });
			breakWritesOfQ(harness);
			ACCEPT[kind]?.(harness);
			expect(await failReset(harness)).toMatchObject({ reason: { message: 'clear failed' } });
			await vi.advanceTimersByTimeAsync(FLUSH_MS);
			recover(harness);
			const before = kept(harness);

			// When
			acceptThought(harness, B, 1);
			const result = await send(harness.buffer);

			// Then: only the healthy session is saved, and the work stays visible
			expect(harness.calls).toEqual(['kept-b:t1']);
			if (outcome === undefined) expect(result).toBeUndefined();
			else expect(result).toMatchObject(outcome);
			expect(before).toMatchObject({ work: true, evictionState: 'failed' });
			expect(before.view).toMatchObject({ retainedFailureCount: 1, quarantinedSessionCount: 1 });
			expect(kept(harness)).toEqual(before);
		}
	);

	it.each(TRIGGERS)(
		'keeps writes that were never tried back from $trigger',
		async ({ bufferSize, send, outcome }) => {
			// Given: an invalid reset quarantines the session before any barrier runs
			const harness = createKeptHarness();
			for (const accept of Object.values(ACCEPT)) accept(harness);
			harness.buffer.quarantineFailedSession(Q, 'reset_failed');
			const before = kept(harness);

			// When
			acceptThought(harness, B, 1);
			if (bufferSize !== undefined) harness.buffer['_triggerBackgroundDrain']();
			const result = await send(harness.buffer);

			// Then
			expect(harness.calls).toEqual(['kept-b:t1']);
			if (outcome === undefined) expect(result).toBeUndefined();
			else expect(result).toMatchObject(outcome);
			expect(before.view).toMatchObject({ pendingThoughtCount: 2, retainedFailureCount: 0 });
			expect(kept(harness)).toEqual(before);
		}
	);

	it('keeps the writes back that wait behind a failed thought', async () => {
		// Given
		const harness = createKeptHarness();
		breakWritesOfQ(harness);
		for (const n of [1, 2, 3]) acceptThought(harness, Q, n);
		acceptBranch(harness.buffer, Q, BRANCH, []);
		await failReset(harness);
		recover(harness);

		// When
		const outcomes = [await settle(drain(harness.buffer)), await settle(drain(harness.buffer))];

		// Then: every drain says which session and why, also the second one
		expect(harness.calls).toEqual([]);
		for (const outcome of outcomes) {
			expect(outcome).toMatchObject({
				reason: {
					...WITHHELD,
					message: expect.stringContaining(`'${Q}'`),
					failures: [{ kind: 'thought', sessionId: Q }],
					heldWrites: 3,
					cause: expect.any(ExpectedWriteError),
				},
			});
		}
		expect(harness.buffer.getBacklogView()).toMatchObject({
			blockedSessionCount: 1,
			pendingThoughtCount: 3,
		});
	});

	it('refuses a drain and a barrier of the quarantined session itself', async () => {
		// Given
		const harness = createKeptHarness();
		acceptEdges(harness, Q, [edge(Q, 'kept', 1)]);
		harness.buffer.quarantineFailedSession(Q, 'reset_failed');
		const operation = vi.fn(async () => undefined);

		// When
		const outcomes = [
			await settle(drainSession(harness.buffer, Q)),
			await settle(harness.buffer.withSessionBarrier(Q, operation)),
		];

		// Then
		for (const outcome of outcomes) {
			expect(outcome).toMatchObject({ reason: { ...WITHHELD, failures: [] } });
		}
		expect(operation).not.toHaveBeenCalled();
		expect(harness.calls).toEqual([]);
	});

	it.each([
		{ scope: 'its own reset', global: false },
		{ scope: 'a reset of all sessions', global: true },
	])('discards the work with $scope and sends none of it first', async ({ global }) => {
		// Given
		const harness = createKeptHarness();
		breakWritesOfQ(harness);
		for (const accept of Object.values(ACCEPT)) accept(harness);
		await failReset(harness);
		recover(harness);

		// When
		const clear = () => harness.call('clear');
		await (global
			? harness.buffer.withGlobalResetBarrier(clear)
			: harness.buffer.withSessionResetBarrier(Q, clear));
		const afterReset = [...harness.calls];
		acceptThought(harness, Q, 2);
		await drain(harness.buffer);

		// Then
		expect(afterReset).toEqual(['clear']);
		expect(harness.calls).toEqual(['clear', 'kept-q:t2']);
		expect(harness.buffer.getBacklogView()).toMatchObject({
			quarantinedSessionCount: 0,
			retainedFailureCount: 0,
			pendingThoughtCount: 0,
		});
	});

	it('still sends the work of a session whose eviction failed', async () => {
		// Given
		const harness = createKeptHarness();
		breakWritesOfQ(harness);
		acceptThought(harness, Q, 1);
		acceptBranch(harness.buffer, Q, BRANCH, []);
		await settle(harness.buffer.withSessionEvictionBarrier(Q, async () => undefined));
		recover(harness);
		expect(harness.buffer.getBacklogView().evictionRetrySessionCount).toBe(1);

		// When, Then
		await expect(drain(harness.buffer)).resolves.toBeUndefined();
		expect(harness.calls).toEqual(['kept-q:t1', 'kept-q:x']);
	});

	it.each(TRIGGERS.filter(({ trigger }) => !trigger.includes('healthy')))(
		'keeps the work of every session back from $trigger after a failed reset of all sessions',
		async ({ bufferSize, send, outcome }) => {
			// Given
			const harness = createKeptHarness();
			breakWritesOfQ(harness);
			harness.failures.set('kept-b:t1', 1);
			harness.failures.set('kept-c:e1', 1);
			for (const accept of Object.values(ACCEPT)) accept(harness);
			acceptThought(harness, B, 1);
			acceptEdges(harness, C, [edge(C, 'kept', 1)]);
			await failReset(harness, 'global');
			await vi.advanceTimersByTimeAsync(FLUSH_MS);
			recover(harness);
			const before = kept(harness);

			// When
			if (bufferSize !== undefined) harness.buffer['_triggerBackgroundDrain']();
			const result = await send(harness.buffer);

			// Then: the message stays short however many sessions there are
			expect(harness.calls).toEqual([]);
			if (outcome === undefined) expect(result).toBeUndefined();
			else {
				expect(result).toMatchObject({ reason: { withheldSessions: [Q, B, C] } });
				expect(result).toMatchObject({
					reason: { message: expect.stringContaining(`'${Q}' and 2 others`) },
				});
			}
			expect(before.view).toMatchObject({ globalQuarantined: true, pendingThoughtCount: 3 });
			expect(kept(harness)).toEqual(before);

			// When, Then: only another reset of all sessions discards the work
			if (harness.buffer['_shutdownSealed']) return;
			await harness.buffer.withGlobalResetBarrier(() => harness.call('clear'));
			await expect(drain(harness.buffer)).resolves.toBeUndefined();
			expect(harness.calls).toEqual(['clear']);
		}
	);

	it.each(['session', 'global'] as const)(
		'sends nothing in the drain that waits while the clear of a %s reset fails',
		async (scope) => {
			// Given: the clear is running when an explicit drain starts
			const harness = createKeptHarness();
			const gate = Promise.withResolvers<never>();
			breakWritesOfQ(harness);
			acceptThought(harness, Q, 1);
			acceptBranch(harness.buffer, Q, BRANCH, []);
			const reset = settle(
				scope === 'global'
					? harness.buffer.withGlobalResetBarrier(() => gate.promise)
					: harness.buffer.withSessionResetBarrier(Q, () => gate.promise)
			);
			await settleTurns();
			recover(harness);
			if (scope === 'session') acceptThought(harness, B, 1);
			const draining = settle(drain(harness.buffer));
			await settleTurns();
			expect(harness.calls).toEqual([]);

			// When
			gate.reject(new ExpectedWriteError('clear failed'));

			// Then
			expect(await reset).toMatchObject({ reason: { message: 'clear failed' } });
			expect(await draining).toMatchObject({ reason: WITHHELD });
			expect(harness.calls).toEqual(scope === 'session' ? ['kept-b:t1'] : []);
		}
	);

	it('ends the retry wait of a write whose session a failed reset quarantines', async () => {
		// Given: a thought waits for its second attempt
		const harness = createKeptHarness({ maxRetries: 3 });
		harness.failures.set('kept-q:t1', 1);
		acceptThought(harness, Q, 1);
		const draining = settle(drain(harness.buffer));
		await settleTurns();
		expect(harness.delays).toHaveLength(1);

		// When: an invalid reset fails before any barrier runs, and later the retry comes due
		harness.buffer.quarantineFailedSession(Q, 'reset_failed');
		const outcome = await draining;
		harness.delays[0]?.resolve();
		await settleTurns();

		// Then
		expect(outcome).toMatchObject({ reason: { ...WITHHELD, failures: [{ attempts: 1 }] } });
		expect(harness.calls).toEqual(['kept-q:t1!']);
	});

	it('sends no late fragment of a session whose timed-out clear succeeds afterwards', async () => {
		// Given: three thoughts are stored, the fourth fails, and the clear outlives its deadline
		const harness = createKeptHarness();
		for (const n of [1, 2, 3]) acceptThought(harness, Q, n);
		await drain(harness.buffer);
		breakWritesOfQ(harness);
		acceptThought(harness, Q, 4);
		const late = Promise.withResolvers<{ kind: 'fulfilled' }>();
		const stalled = new PersistenceWriteTimeoutError(
			10,
			{ kind: 'clearSession', sessionId: Q },
			late.promise
		);
		const reset = await settle(
			harness.buffer.withSessionResetBarrier(Q, () => Promise.reject(stalled))
		);
		expect(reset).toEqual({ status: 'rejected', reason: stalled });

		// When: the clear succeeds and the backend recovers
		recover(harness);
		late.resolve({ kind: 'fulfilled' });
		harness.buffer.startFlushTimer();
		await vi.advanceTimersByTimeAsync(3 * FLUSH_MS);

		// Then
		expect(harness.calls).toEqual([]);
		expect(await settle(drain(harness.buffer))).toMatchObject({ reason: WITHHELD });
		expect(harness.calls).toEqual([]);
	});

	it('reports a failed write, and not again that its session is withheld', async () => {
		// Given: an explicit drain and the drain of the reset report the failing thought
		const harness = createKeptHarness();
		breakWritesOfQ(harness);
		acceptThought(harness, Q, 1);
		await failReset(harness);
		recover(harness);
		harness.events.length = 0;

		// When: nothing is tried
		await settle(drain(harness.buffer));
		const withoutFailure = [...harness.events];
		harness.failures.set('kept-b:t1', 1);
		acceptThought(harness, B, 1);
		await settle(drain(harness.buffer));

		// Then: the report of the next failed write names the withheld session as well
		expect(withoutFailure).toEqual([]);
		expect(harness.events).toMatchObject([
			{ ...WITHHELD, failures: [{ sessionId: B }, { sessionId: Q }] },
		]);
	});

	it('does not list the old failure again in the report of a timer drain', async () => {
		// Given
		const harness = createKeptHarness();
		breakWritesOfQ(harness);
		acceptThought(harness, Q, 1);
		await failReset(harness);
		recover(harness);
		harness.events.length = 0;

		// When: the timer drain fails a write of a healthy session
		harness.failures.set('kept-b:t1', 1);
		acceptThought(harness, B, 1);
		harness.buffer.startFlushTimer();
		await vi.advanceTimersByTimeAsync(FLUSH_MS);

		// Then
		expect(harness.events).toMatchObject([{ failures: [{ sessionId: B }], withheldSessions: [] }]);
	});

	it('rejects with the timeout of a pending call before it names a withheld session', async () => {
		// Given: a call for replaced edges hangs next to withheld work
		const harness = createKeptHarness({ writeTimeout: 50 });
		acceptThought(harness, Q, 1);
		harness.buffer.quarantineFailedSession(Q, 'reset_failed');
		harness.held.set('kept-b:e1', createDeferred());
		acceptEdges(harness, B, [edge(B, 'old', 1)]);
		const draining = settle(drain(harness.buffer));
		await settleTurns();
		acceptEdges(harness, B, [edge(B, 'new', 2)]);

		// When
		await vi.advanceTimersByTimeAsync(50);

		// Then
		expect(await draining).toMatchObject({
			reason: { code: 'PERSISTENCE_WRITE_TIMEOUT', call: { kind: 'work', sessionId: B } },
		});
	});
});

describe('PersistenceWorkQueue withheld sessions', () => {
	const [Q, B] = [asSessionId('queue-kept'), asSessionId('queue-free')];

	function createWithholdingQueue() {
		const withheld = new Set<SessionId>();
		const schedule = { now: () => 0, backoffAfter: () => 0 };
		const queue = new PersistenceWorkQueue(100, true, schedule, (id) => withheld.has(id));
		return { queue, withheld };
	}

	it('offers no work of a withheld session and names it while it has some', () => {
		// Given
		const { queue, withheld } = createWithholdingQueue();
		const kept = queue.enqueueThought(Q, createTestThought());
		const free = queue.enqueueThought(B, createTestThought());
		expect(queue.withheldSessions()).toEqual([]);

		// When
		withheld.add(Q);
		const selected = new Set<string>();

		// Then
		expect(queue.hasEligibleWork(selected, 'explicit', Q)).toBe(false);
		expect(queue.nextEligibleWork(selected, 'explicit', Q)).toBeUndefined();
		expect(queue.nextEligibleWork(selected, 'explicit')).toBe(free);
		expect(queue.nextEligibleWork(selected, 'explicit')).toBeUndefined();
		expect(selected.has(kept.token)).toBe(false);
		expect(queue.withheldSessions()).toEqual([Q]);
		expect(queue.pendingWorkCount).toBe(2);

		// When: the reset succeeds
		queue.discardSession(Q);
		withheld.delete(Q);

		// Then
		expect(queue.withheldSessions()).toEqual([]);
		const next = queue.enqueueThought(Q, createTestThought());
		expect(queue.nextEligibleWork(selected, 'explicit')).toBe(next);
	});

	it('grants no extra attempt to the failed write of a withheld session', () => {
		// Given
		const { queue, withheld } = createWithholdingQueue();
		const kept = queue.enqueueThought(Q, createTestThought());
		const selected = new Set<string>();
		queue.nextEligibleWork(selected, 'explicit');
		queue.acknowledgeFailure(kept, createWorkFailure(kept, 1, 'refused'));

		// When, Then
		withheld.add(Q);
		expect(queue.rearmFailures(selected)).toBe(false);
		expect(queue.nextEligibleWork(selected, 'explicit')).toBeUndefined();
	});
});

describe('HistoryManager branch work in the drain', () => {
	const SESSION = asSessionId('branch-work');
	const HOLDER = asBranchId('holder');
	const FAILED = asBranchId('failed');
	const SAVED = asBranchId('saved');
	const managers = new Set<HistoryManager>();

	afterEach(async () => {
		for (const manager of managers) await manager.shutdown();
		managers.clear();
	});

	/** One thought in each branch over a custom backend whose saves of `failing` branches fail. */
	function branchedSession(failing: Set<BranchId>) {
		const calls: string[] = [];
		const persistence = new RecordingPersistence({
			backtrack: async ({ targetThoughtId }) => void calls.push(`backtrack:${targetThoughtId}`),
			branch: async ({ branchId, thoughts }) => {
				const marks = thoughts.map((thought) => (thought.retracted === true ? 'marked' : 'plain'));
				calls.push(`branch:${branchId}:${marks.join()}`);
				if (failing.has(branchId)) throw new ExpectedWriteError(`save of ${branchId} failed`);
			},
		});
		const manager = new HistoryManager({
			persistence,
			persistenceMaxRetries: 0,
			persistenceBufferSize: 1_000,
			persistenceFlushInterval: 60_000,
		});
		managers.add(manager);
		const add = (id: string, number: number, fields: Partial<ThoughtData> = {}): void =>
			manager.addThought(
				createTestThought({ id, session_id: SESSION, thought_number: number, ...fields })
			);
		add('root', 1);
		for (const [index, branchId] of [HOLDER, FAILED, SAVED].entries()) {
			add(`in-${branchId}`, index + 2, { branch_id: branchId, branch_from_thought: 1 });
		}
		const backOut = (): void =>
			add('back-out', 5, { thought_type: 'backtrack', backtrack_target: 2 });
		return { backOut, calls, manager };
	}

	it('queues no branch for a backtrack once every branch is saved', async () => {
		// Given
		const { backOut, calls, manager } = branchedSession(new Set());
		await manager._flushBuffer();
		calls.length = 0;

		// When
		backOut();
		await manager._flushBuffer();

		// Then
		expect(calls).toEqual(['backtrack:in-holder']);
	});

	it('replaces the failed snapshot of the holder only and keeps the other retry', async () => {
		// Given
		const failing = new Set([HOLDER, FAILED]);
		const { backOut, calls, manager } = branchedSession(failing);
		await expect(manager._flushBuffer()).rejects.toMatchObject({ code: 'PERSISTENCE_DRAIN' });
		failing.clear();
		calls.length = 0;

		// When
		backOut();
		await manager._flushBuffer();

		// Then: the untouched failure keeps its place in front of the backtrack.
		expect(calls).toEqual(['branch:failed:plain', 'backtrack:in-holder', 'branch:holder:marked']);
	});

	it('replaces the queued snapshot of the holder and leaves the other ones queued', async () => {
		// Given
		const { backOut, calls, manager } = branchedSession(new Set());

		// When
		backOut();
		await manager._flushBuffer();

		// Then
		expect(calls).toEqual([
			'branch:failed:plain',
			'branch:saved:plain',
			'backtrack:in-holder',
			'branch:holder:marked',
		]);
	});
});

describe('PersistenceBuffer barrier ownership', () => {
	const OWNED = asSessionId('owned-barrier');
	const NESTED = asSessionId('nested-barrier');
	const BARRIERS = [
		'withSessionBarrier',
		'withSessionEvictionBarrier',
		'withSessionResetBarrier',
	] as const;

	it.each(BARRIERS)('ends with the release of %s and not before', async (barrier) => {
		// Given
		const { buffer } = createHarness({ persistence: new RecordingPersistence() });
		const entered = vi.fn(async () => undefined);
		let inherited = <T>(work: () => T): T => work();
		let nested: PromiseOutcome | undefined;

		// When
		await buffer[barrier](OWNED, async () => {
			inherited = AsyncLocalStorage.snapshot();
			nested = await settle(buffer[barrier](OWNED, entered));
		});

		// Then
		expect(nested).toEqual({
			status: 'rejected',
			reason: expect.any(PersistenceSessionBarrierReentrancyError),
		});
		expect(entered).not.toHaveBeenCalled();
		for (const later of BARRIERS) await inherited(() => buffer[later](OWNED, entered));
		expect(entered).toHaveBeenCalledTimes(BARRIERS.length);
	});

	it('ends for each nested barrier on its own', async () => {
		// Given
		const { buffer } = createHarness({ persistence: new RecordingPersistence() });
		const entered: string[] = [];
		let inherited = <T>(work: () => T): T => work();
		const acquire = (sessionId: SessionId): Promise<PromiseOutcome> =>
			inherited(() =>
				settle(buffer.withSessionBarrier(sessionId, async () => void entered.push(sessionId)))
			);
		const outcomes: PromiseOutcome[] = [];

		// When
		await buffer.withSessionBarrier(OWNED, async () => {
			await buffer.withSessionBarrier(NESTED, async () => {
				inherited = AsyncLocalStorage.snapshot();
				outcomes.push(await acquire(OWNED), await acquire(NESTED));
			});
			outcomes.push(await acquire(OWNED), await acquire(NESTED));
		});
		outcomes.push(await acquire(OWNED), await acquire(NESTED));

		// Then
		expect(outcomes.map((outcome) => outcome.status)).toEqual([
			'rejected',
			'rejected',
			'rejected',
			'fulfilled',
			'fulfilled',
			'fulfilled',
		]);
		expect(entered).toEqual([NESTED, OWNED, NESTED]);
	});
});

describe('persistenceError listener of a finished thought', () => {
	const SESSION = asSessionId('listener-session');
	const managers = new Set<HistoryManager>();

	afterEach(async () => {
		await Promise.allSettled(Array.from(managers, (manager) => manager.shutdown()));
		managers.clear();
	});

	/** The write of the first thought starts inside `addThought` and fails after it has returned. */
	function failingFirstWrite(onError: (manager: HistoryManager) => Promise<void>) {
		const reactions: Promise<void>[] = [];
		const reacted = Promise.withResolvers<void>();
		const cleared: SessionId[] = [];
		const persistence = new RecordingPersistence({
			thought: async ({ thought }) => {
				if (thought.id === 'refused') throw new ExpectedWriteError('disk full');
			},
			clearSession: async (sessionId) => void cleared.push(sessionId),
		});
		const manager = new HistoryManager({
			persistence,
			persistenceMaxRetries: 0,
			persistenceBufferSize: 1,
			persistenceFlushInterval: 60_000,
			eventEmitter: {
				emit: () => {
					reactions.push(onError(manager));
					reacted.resolve(reactions[0]);
					return true;
				},
			},
		});
		managers.add(manager);
		manager.addThought(createTestThought({ id: 'refused', session_id: SESSION }));
		return { cleared, manager, persistence, reacted: reacted.promise, reactions };
	}

	it('can reset the session, which then accepts and saves new thoughts', async () => {
		// Given
		const { cleared, manager, persistence, reacted, reactions } = failingFirstWrite((failed) =>
			failed.resetSession(SESSION)
		);

		// When: the reset sends the write once more, and its second failure is reported as well
		await reacted;
		await Promise.all(reactions);

		// Then
		expect(new Set(cleared)).toEqual(new Set([SESSION]));
		expect(manager.getHistory(SESSION)).toEqual([]);
		manager.addThought(createTestThought({ id: 'accepted', session_id: SESSION }));
		await manager.shutdown();
		expect(persistence.thoughtWrites.map(({ thought }) => thought.id)).toEqual([
			'refused',
			'refused',
			'accepted',
		]);
	});

	it('can stop the manager, which reports the write it could not save', async () => {
		// When
		const { manager, reacted } = failingFirstWrite((failed) => failed.shutdown());

		// Then
		await expect(reacted).rejects.toMatchObject({ code: 'PERSISTENCE_DRAIN' });
		expect(() =>
			manager.addThought(createTestThought({ id: 'late', session_id: SESSION }))
		).toThrow(expect.objectContaining({ code: 'SESSION_LIFECYCLE_CLOSED' }));
	});
});

describe('PersistenceBuffer late explicit joins', () => {
	const [A, B, C] = [asSessionId('late-a'), asSessionId('late-b'), asSessionId('late-c')];
	const FLUSH_MS = 1_000;
	const FAILS_ALWAYS = 1_000;

	/** Starts a background drain with the flush timer and lets it go on until a call is held. */
	async function startBackgroundDrain({ buffer }: Harness): Promise<void> {
		buffer.startFlushTimer();
		await vi.advanceTimersByTimeAsync(FLUSH_MS);
		buffer.stopFlushTimer();
		await settleTurns();
	}

	function hold(harness: RetryHarness, label: string): Deferred {
		const gate = createDeferred();
		harness.held.set(label, gate);
		return gate;
	}

	function recordEvents(): { events: Error[]; eventEmitter: PersistenceEventEmitter } {
		const events: Error[] = [];
		return { events, eventEmitter: { emit: (_event, { error }) => events.push(error) > 0 } };
	}

	it.each(['background', 'explicit'] as const)(
		'attempts a write once more when a caller joins the %s drain that failed it',
		async (startedBy) => {
			// Given: A's write failed, and the same drain still writes for B
			const { events, eventEmitter } = recordEvents();
			const harness = createRetryHarness({ maxRetries: 0, eventEmitter });
			const { buffer, calls } = harness;
			harness.failures.set('late-a:t1', 1);
			const gate = hold(harness, 'late-b:t1');
			acceptThought(harness, A, 1);
			acceptThought(harness, B, 1);
			const started = startedBy === 'explicit' ? drain(buffer) : undefined;
			if (started === undefined) await startBackgroundDrain(harness);
			await settleTurns();
			const callsBeforeJoin = [...calls];

			// When: the backend has recovered
			const joined = drain(buffer);
			gate.resolve();

			// Then
			await expect(joined).resolves.toBeUndefined();
			if (started !== undefined) expect(joined).toBe(started);
			expect(callsBeforeJoin).toEqual(['late-a:t1!', 'late-b:t1']);
			expect(calls).toEqual([...callsBeforeJoin, 'late-a:t1']);
			expect(buffer.pendingThoughtCount).toBe(0);
			expect(events).toEqual([]);
		}
	);

	it('rejects every joined caller with one failure after one extra attempt cycle', async () => {
		// Given: both attempts for A failed, and the same background drain writes for C
		const { events, eventEmitter } = recordEvents();
		const harness = createRetryHarness({ maxRetries: 1, eventEmitter });
		const { buffer, calls, delays } = harness;
		harness.failures.set('late-a:t1', FAILS_ALWAYS);
		const [first, second] = [hold(harness, 'late-b:t1'), hold(harness, 'late-c:t1')];
		acceptThought(harness, A, 1);
		acceptThought(harness, B, 1);
		await startBackgroundDrain(harness);
		acceptThought(harness, C, 1);
		delays[0]?.resolve();
		first.resolve();
		await settleTurns();
		const callsBeforeJoin = [...calls];

		// When: callers join before the extra cycle, in its retry wait and before its last attempt
		const joined = [drain(buffer), drain(buffer)];
		second.resolve();
		await settleTurns();
		expect(calls).toEqual([...callsBeforeJoin, 'late-a:t1!']);
		joined.push(drain(buffer));
		delays[1]?.resolve();
		joined.push(drain(buffer));
		const outcomes = await Promise.all(joined.map(settle));

		// Then
		expect(new Set(joined).size).toBe(1);
		expect(outcomes[0]).toMatchObject({
			status: 'rejected',
			reason: { code: 'PERSISTENCE_DRAIN', failures: [{ sessionId: A, attempts: 2 }] },
		});
		expect(callsBeforeJoin).toEqual(['late-a:t1!', 'late-b:t1', 'late-a:t1!', 'late-c:t1']);
		expect(calls).toEqual([...callsBeforeJoin, 'late-a:t1!', 'late-a:t1!']);
		expect(events).toHaveLength(1);
	});

	it('ends while a session at its backlog limit keeps joining', async () => {
		// Given
		const harness = createRetryHarness({ maxRetries: 0, maxPendingThoughtsPerSession: 1 });
		const { buffer, calls } = harness;
		harness.failures.set('late-a:t1', FAILS_ALWAYS);
		acceptThought(harness, A, 1);
		for (const n of [1, 2, 3]) acceptThought(harness, B, n);
		const drained = settle(drain(buffer));

		// When: a client sends another thought to A in every microtask of that drain
		let rejections = 0;
		while (buffer.isFlushing && rejections < 1_000) {
			expect(() => buffer.assertThoughtBacklogAvailable(A)).toThrow(PersistenceBacklogFullError);
			rejections += 1;
			await Promise.resolve();
		}

		// Then: A had its attempt and one more
		expect(buffer.isFlushing).toBe(false);
		expect(rejections).toBeGreaterThan(calls.length);
		expect(calls).toEqual(['late-a:t1!', 'late-a:t1!', 'late-b:t1', 'late-b:t2', 'late-b:t3']);
		expect(await drained).toMatchObject({ reason: { failures: [{ sessionId: A }] } });
	});

	it('does not repeat the extra cycle for a write that fails after it was granted', async () => {
		// Given: the join grants A its extra attempt while B's first one is in flight
		const harness = createRetryHarness({ maxRetries: 0 });
		const { buffer, calls } = harness;
		for (const label of ['late-a:t1', 'late-b:t1']) harness.failures.set(label, FAILS_ALWAYS);
		const [first, second] = [hold(harness, 'late-b:t1'), hold(harness, 'late-c:t1')];
		for (const sessionId of [A, B, C]) acceptThought(harness, sessionId, 1);
		await startBackgroundDrain(harness);
		const joined = settle(drain(buffer));
		first.resolve();
		await settleTurns();

		// When: another caller joins after both have failed again
		void settle(drain(buffer));
		second.resolve();

		// Then
		expect(await joined).toMatchObject({
			reason: { failures: [{ sessionId: A }, { sessionId: B }] },
		});
		expect(calls).toEqual(['late-a:t1!', 'late-b:t1!', 'late-a:t1!', 'late-c:t1']);
	});

	it('continues a held session in accepted order once its write succeeds', async () => {
		// Given
		const harness = createRetryHarness({ maxRetries: 0 });
		harness.failures.set('late-a:t1', 1);
		const gate = hold(harness, 'late-b:t1');
		acceptThought(harness, A, 1);
		acceptThought(harness, A, 2);
		acceptEdges(harness, A, [edge(A, 'held', 3)]);
		acceptThought(harness, B, 1);
		acceptThought(harness, A, 4);
		await startBackgroundDrain(harness);

		// When
		const joined = settle(drain(harness.buffer));
		gate.resolve();

		// Then
		expect(await joined).toEqual({ status: 'fulfilled' });
		expect(harness.calls).toEqual([
			'late-a:t1!',
			'late-b:t1',
			'late-a:t1',
			'late-a:t2',
			'late-a:e3',
			'late-a:t4',
		]);
	});

	it('sends the newest snapshot once when the failed one is replaced after the join', async () => {
		// Given
		const harness = createRetryHarness({ maxRetries: 0 });
		harness.failures.set('late-a:e1', FAILS_ALWAYS);
		harness.failures.set('late-a:e2', FAILS_ALWAYS);
		const gate = hold(harness, 'late-b:t1');
		acceptEdges(harness, A, [edge(A, 'old', 1)]);
		acceptThought(harness, B, 1);
		await startBackgroundDrain(harness);

		// When
		const joined = settle(drain(harness.buffer));
		acceptEdges(harness, A, [edge(A, 'new', 2)]);
		gate.resolve();

		// Then
		expect(await joined).toMatchObject({
			reason: { failures: [{ kind: 'edge', sessionId: A, version: 2 }] },
		});
		expect(harness.calls).toEqual(['late-a:e1!', 'late-b:t1', 'late-a:e2!']);
	});

	it('grants the extra cycle in the event loop turn between two writes', async () => {
		// Given: the caller joins in the turn after A's failed write
		const joined: Promise<PromiseOutcome>[] = [];
		const harness = createRetryHarness({
			maxRetries: 0,
			yieldTurn: async () => {
				if (joined.length === 0) joined.push(settle(drain(harness.buffer)));
			},
		});
		harness.failures.set('late-a:t1', 1);
		acceptThought(harness, A, 1);
		acceptThought(harness, B, 1);

		// When
		await startBackgroundDrain(harness);

		// Then
		expect(await Promise.all(joined)).toEqual([{ status: 'fulfilled' }]);
		expect(harness.calls).toEqual(['late-a:t1!', 'late-a:t1', 'late-b:t1']);
	});

	it('keeps the extra cycle for the first join that finds a failed write', async () => {
		// Given: the first caller joins while A waits for its retry, so no write has failed yet
		const harness = createRetryHarness({ maxRetries: 1 });
		const { buffer, calls, delays } = harness;
		harness.failures.set('late-a:t1', FAILS_ALWAYS);
		const [first, second] = [hold(harness, 'late-b:t1'), hold(harness, 'late-c:t1')];
		acceptThought(harness, A, 1);
		acceptThought(harness, B, 1);
		await startBackgroundDrain(harness);
		const early = drain(buffer);
		acceptThought(harness, C, 1);
		delays[0]?.resolve();
		first.resolve();
		await settleTurns();
		const callsForFirstJoin = [...calls];

		// When
		const late = drain(buffer);
		second.resolve();
		await settleTurns();
		delays[1]?.resolve();
		const outcome = await settle(late);

		// Then: the write that failed after the first join is not sent again for that caller
		expect(late).toBe(early);
		expect(callsForFirstJoin).toEqual(['late-a:t1!', 'late-b:t1', 'late-a:t1!', 'late-c:t1']);
		expect(calls).toEqual([...callsForFirstJoin, 'late-a:t1!', 'late-a:t1!']);
		expect(outcome.status).toBe('rejected');
	});

	it.each(['in flight', 'in its retry wait'])(
		'does not send a retained failure twice when its own retry is %s at the join',
		async (state) => {
			// Given: a failure of an earlier drain, sent again by a background drain
			const waits = state === 'in its retry wait';
			const harness = createRetryHarness({ maxRetries: waits ? 1 : 0 });
			const { buffer, calls, delays } = harness;
			harness.failures.set('late-a:t1', FAILS_ALWAYS);
			acceptThought(harness, A, 1);
			const failing = settle(drain(buffer));
			await settleTurns();
			delays[0]?.resolve();
			await failing;
			const attempts = calls.length;
			const gate = waits ? undefined : hold(harness, 'late-a:t1');
			await startBackgroundDrain(harness);
			expect(calls).toHaveLength(attempts + 1);

			// When
			const joined = settle(drain(buffer));
			gate?.resolve();
			delays[1]?.resolve();

			// Then
			expect((await joined).status).toBe('rejected');
			expect(calls).toHaveLength(2 * attempts);
		}
	);

	it('retries nothing before its backoff while only background triggers join', async () => {
		// Given: a clock that stands still, so no backoff elapses
		const harness = createRetryHarness({ maxRetries: 0, bufferSize: 2, clock: { now: () => 0 } });
		harness.failures.set('late-a:t1', FAILS_ALWAYS);
		const gate = hold(harness, 'late-b:t1');
		acceptThought(harness, A, 1);
		harness.buffer.startFlushTimer();

		// When: size and timer triggers join the running drain, and more drains follow it
		for (const n of [1, 2, 3]) acceptThought(harness, B, n);
		await vi.advanceTimersByTimeAsync(3 * FLUSH_MS);
		gate.resolve();
		await vi.advanceTimersByTimeAsync(3 * FLUSH_MS);

		// Then
		expect(harness.calls).toEqual(['late-a:t1!', 'late-b:t1', 'late-b:t2', 'late-b:t3']);
		expect(harness.buffer.pendingThoughtCount).toBe(1);
	});

	it('runs a session barrier that joins late after the extra attempt', async () => {
		// Given
		const harness = createRetryHarness({ maxRetries: 0 });
		harness.failures.set('late-a:t1', 1);
		const gate = hold(harness, 'late-b:t1');
		acceptThought(harness, A, 1);
		acceptThought(harness, B, 1);
		await startBackgroundDrain(harness);

		// When
		const operation = vi.fn(async () => [...harness.calls]);
		const barrier = harness.buffer.withSessionBarrier(A, operation);
		await settleTurns();
		const startedEarly = operation.mock.calls.length;
		gate.resolve();

		// Then
		expect(await barrier).toEqual(['late-a:t1!', 'late-b:t1', 'late-a:t1']);
		expect(startedEarly).toBe(0);
	});

	it.each(['the flush bound', 'a timed-out write'])(
		'still names the failed write when %s prevents its extra attempt',
		async (cause) => {
			// Given: the extra attempt waits behind B's write
			const bounded = cause === 'the flush bound';
			const harness = createRetryHarness({
				maxRetries: 0,
				writeTimeout: bounded ? undefined : 500,
			});
			const { buffer, calls } = harness;
			harness.failures.set('late-a:t1', FAILS_ALWAYS);
			const gate = hold(harness, 'late-b:t1');
			acceptThought(harness, A, 1);
			acceptThought(harness, B, 1);
			await startBackgroundDrain(harness);
			const joined = settle(drain(buffer));
			const closed = bounded ? settle(buffer.closeForShutdown(500)) : undefined;

			// When
			await vi.advanceTimersByTimeAsync(500);
			const closedAtBound = closed && (await closed);
			gate.resolve();
			await settleTurns();

			// Then
			const timedOut = { sessionId: B, cause: { code: 'PERSISTENCE_WRITE_TIMEOUT' } };
			const failures = [{ sessionId: A, attempts: 1 }, ...(bounded ? [] : [timedOut])];
			expect(await joined).toMatchObject({ reason: { code: 'PERSISTENCE_DRAIN', failures } });
			if (bounded) expect(closedAtBound).toMatchObject({ reason: { phase: 'flush', pending: 2 } });
			expect(calls).toEqual(['late-a:t1!', 'late-b:t1']);
		}
	);
});

describe('PersistenceBuffer replaced failed snapshots', () => {
	const [A, B] = [asSessionId('carry-a'), asSessionId('carry-b')];
	const BRANCH = asBranchId('carried');
	const FLUSH_MS = 10_000;

	type Snapshot = 'edges' | 'branch' | 'branch deletion' | 'summaries';
	const SNAPSHOTS: readonly Snapshot[] = ['edges', 'branch', 'branch deletion', 'summaries'];

	/** Accepts snapshot number `n` of its kind, which replaces the one before it. */
	function acceptSnapshot(harness: Harness, kind: Snapshot, n: number): void {
		switch (kind) {
			case 'edges':
				return acceptEdges(harness, A, [edge(A, 'carried', n)]);
			case 'branch':
				return acceptBranch(harness.buffer, A, BRANCH, [createTestThought({ thought_number: n })]);
			case 'branch deletion':
				return acceptBranchDelete(harness.buffer, A, BRANCH);
			case 'summaries':
				return acceptSummaries(harness.buffer, A, [{ ...summary(A, 'carried'), createdAt: n }]);
		}
	}

	interface CarryHarness extends Harness {
		readonly persistence: RecordingPersistence;
		/** Snapshot calls as `number@milliseconds`; a branch deletion has the number 0. */
		readonly calls: string[];
		readonly events: Error[];
		/** Lines at level `error`. */
		readonly errorLine: MockInstance;
		/** Settles the call for a snapshot number. */
		readonly store: { answer: (n: number) => Promise<void> };
	}

	const refuse = async (): Promise<void> => {
		throw new ExpectedWriteError('snapshot store down');
	};

	function createCarryHarness(options: Partial<HarnessOptions> = {}): CarryHarness {
		const calls: string[] = [];
		const events: Error[] = [];
		const store: CarryHarness['store'] = { answer: refuse };
		const startedAt = Date.now();
		const call = (n = 0): Promise<void> => {
			calls.push(`${n}@${Date.now() - startedAt}`);
			return store.answer(n);
		};
		const persistence = new RecordingPersistence({
			branch: ({ thoughts }) => call(thoughts[0]?.thought_number),
			branchDelete: () => call(),
			edges: ({ snapshot }) => call(snapshot[0]?.createdAt),
			summaries: ({ snapshot }) => call(snapshot[0]?.createdAt),
		});
		const eventEmitter: PersistenceEventEmitter = {
			emit(_event, payload) {
				events.push(payload.error);
				return true;
			},
		};
		const logger = new NullLogger();
		const errorLine = vi.spyOn(logger, 'error');
		const { buffer } = createHarness({
			persistence,
			flushInterval: FLUSH_MS,
			eventEmitter,
			logger,
			...options,
		});
		return { buffer, persistence, calls, events, errorLine, store };
	}

	const EACH_OUTCOME = (['fails', 'succeeds'] as const).flatMap((outcome) =>
		SNAPSHOTS.map((kind) => ({ kind, outcome }))
	);

	/** What barriers, eviction planning and readiness see of the session. */
	const seen = ({ buffer }: Harness): unknown => ({
		state: buffer.sessionEvictionState(A),
		retainedFailures: buffer.getBacklogView().retainedFailureCount,
		mayRetryEviction: buffer.canRetryEviction(A),
	});
	const FAILED = { state: 'failed', retainedFailures: 1, mayRetryEviction: false };
	const PENDING = { state: 'pending', retainedFailures: 0, mayRetryEviction: true };

	it.each(SNAPSHOTS)(
		'backs off and reports once while twenty thoughts replace the failing %s',
		async (kind) => {
			// Given
			const harness = createCarryHarness();
			harness.buffer.startFlushTimer();

			// When: every flush interval brings a thought with a newer snapshot
			for (let n = 1; n <= 20; n += 1) {
				acceptThought(harness, A, n);
				acceptSnapshot(harness, kind, n);
				await vi.advanceTimersByTimeAsync(FLUSH_MS);
			}

			// Then: the pauses are those of one write that is never replaced, one minute at most
			const number = (n: number): number => (kind === 'branch deletion' ? 0 : n);
			expect(harness.calls).toEqual(
				[1, 2, 4, 8, 14, 20].map((n) => `${number(n)}@${n * FLUSH_MS}`)
			);
			expect(harness.events).toHaveLength(1);
			expect(harness.persistence.thoughtWrites).toHaveLength(20);
			expect(harness.buffer.getBacklogView().retainedFailureCount).toBe(1);
		}
	);

	it.each(SNAPSHOTS)(
		'treats a session as failed while a failure is carried for its %s',
		async (kind) => {
			// Given
			const harness = createCarryHarness();
			const { buffer, calls } = harness;
			acceptSnapshot(harness, kind, 1);
			await settle(drain(buffer));

			// When
			acceptSnapshot(harness, kind, 2);

			// Then: readiness, eviction planning and a session drain see the failure
			expect(buffer.getBacklogView().retainedFailureCount).toBe(1);
			expect(buffer.sessionEvictionState(A)).toBe('failed');
			expect(buffer.canRetryEviction(A)).toBe(false);
			expect(await settle(drainSession(buffer, A))).toMatchObject({
				reason: { failures: [{ sessionId: A, attempts: 1 }] },
			});
			expect(calls).toHaveLength(2);

			// Then: so does an eviction that must not send anything before the retry is due
			acceptSnapshot(harness, kind, 3);
			const evicted = vi.fn(async () => undefined);
			const eviction = buffer.withSessionEvictionBarrier(A, evicted, { retry: true });
			await expect(eviction).rejects.toMatchObject({ code: 'PERSISTENCE_DRAIN' });
			expect(evicted).not.toHaveBeenCalled();
			expect(calls).toHaveLength(2);
		}
	);

	it('sends the newest snapshot at once in an explicit drain, and one success resets the backoff', async () => {
		// Given: three failures, so the next background retry is four flush intervals away
		const harness = createCarryHarness();
		harness.buffer.startFlushTimer();
		acceptSnapshot(harness, 'edges', 1);
		await vi.advanceTimersByTimeAsync(4 * FLUSH_MS);
		acceptSnapshot(harness, 'edges', 2);

		// When
		harness.store.answer = async () => undefined;
		const outcome = await settle(drain(harness.buffer));
		const retainedAfterSuccess = harness.buffer.getBacklogView().retainedFailureCount;
		harness.store.answer = refuse;
		acceptSnapshot(harness, 'edges', 3);
		await vi.advanceTimersByTimeAsync(2 * FLUSH_MS);

		// Then
		expect(outcome).toEqual({ status: 'fulfilled' });
		expect(retainedAfterSuccess).toBe(0);
		expect(harness.calls).toEqual([
			'1@10000',
			'1@20000',
			'1@40000',
			'2@40000',
			'3@50000',
			'3@60000',
		]);
		expect(harness.events).toHaveLength(2);
	});

	it('reports a failure whose snapshot is replaced before the drain that retained it ends', async () => {
		// Given: the edges fail while the same background drain still writes B's thought
		const gate = createDeferred();
		const harness = createCarryHarness({
			persistence: new RecordingPersistence({ edges: refuse, thought: () => gate.promise }),
		});
		harness.buffer.startFlushTimer();
		acceptSnapshot(harness, 'edges', 1);
		acceptThought(harness, B, 1);
		await vi.advanceTimersByTimeAsync(FLUSH_MS);

		// When
		acceptSnapshot(harness, 'edges', 2);
		gate.resolve();
		await vi.advanceTimersByTimeAsync(0);
		const eventsAfterDrain = [...harness.events];
		await vi.advanceTimersByTimeAsync(FLUSH_MS);

		// Then: the failure names the replacement, and its own retry adds no second report
		expect(eventsAfterDrain).toMatchObject([{ failures: [{ kind: 'edge', version: 2 }] }]);
		expect(harness.events).toHaveLength(1);
	});

	it.each([
		{ when: 'is in flight', maxRetries: 0, held: 2, calls: ['1@10000', '1@20000', '2@20000'] },
		{
			when: 'is in flight before a retry wait',
			maxRetries: 1,
			held: 3,
			calls: ['1@10000', '1@10000', '1@20000', '1@20000', '2@20000'],
		},
		{
			when: 'is in flight after a retry wait',
			maxRetries: 1,
			held: 4,
			calls: ['1@10000', '1@10000', '1@20000', '1@20000', '2@20000'],
		},
	])(
		'starts a snapshot clean when the retry of the one it replaces $when',
		async ({ maxRetries, held, calls }) => {
			// Given: a call for a retained failure does not return yet
			const release = createDeferred();
			const harness = createCarryHarness({ maxRetries, delay: () => Promise.resolve() });
			harness.store.answer = async (n) => {
				if (n !== 1) return;
				if (harness.calls.length === held) await release.promise;
				await refuse();
			};
			harness.buffer.startFlushTimer();
			acceptSnapshot(harness, 'edges', 1);
			await vi.advanceTimersByTimeAsync(2 * FLUSH_MS);
			const failedBefore = seen(harness);

			// When
			acceptSnapshot(harness, 'edges', 2);
			const replaced = seen(harness);
			release.resolve();
			await vi.advanceTimersByTimeAsync(0);

			// Then: the old write ends as a failure of its own version, and the new one is sent at once
			expect(failedBefore).toEqual(FAILED);
			expect(replaced).toEqual(PENDING);
			expect(harness.calls).toEqual(calls);
			expect(harness.buffer.sessionEvictionState(A)).toBe('quiescent');
			expect(harness.events).toHaveLength(1);
		}
	);

	describe('during a retry wait', () => {
		/** Twenty thoughts during an outage, with the default retries and a flush every second. */
		async function sufferOutage(kind: Snapshot, gapMs: number, replaces: boolean) {
			const harness = createCarryHarness({ maxRetries: 3, flushInterval: 1_000 });
			harness.buffer.startFlushTimer();
			for (let n = 1; n <= 20; n += 1) {
				acceptThought(harness, A, n);
				if (n === 1 || replaces) acceptSnapshot(harness, kind, n);
				await vi.advanceTimersByTimeAsync(gapMs);
			}
			harness.buffer.stopFlushTimer();
			return {
				attemptedAt: harness.calls.map((call) => Number(call.split('@')[1])),
				events: harness.events.length,
				errorLines: harness.errorLine.mock.calls.length,
			};
		}

		it.each(SNAPSHOTS.flatMap((kind) => [2_500, 4_000].map((gapMs) => ({ kind, gapMs }))))(
			'costs no more $kind attempts and reports than one unreplaced write, $gapMs ms apart',
			async ({ kind, gapMs }) => {
				// When
				const unreplaced = await sufferOutage(kind, gapMs, false);
				const replaced = await sufferOutage(kind, gapMs, true);

				// Then: the same attempts at the same times, whichever snapshot they send
				expect(replaced).toEqual(unreplaced);
				expect(unreplaced).toMatchObject({ events: 1, errorLines: 1 });
				expect(unreplaced.attemptedAt.slice(0, 5)).toEqual([1_000, 1_100, 1_600, 3_600, 5_000]);
			}
		);

		it.each(SNAPSHOTS)(
			'reports nothing for %s that the second attempt saves, and sends the replacement at once',
			async (kind) => {
				// Given
				const harness = createCarryHarness({ maxRetries: 3 });
				const answers = [refuse];
				harness.store.answer = async () => answers.shift()?.();
				harness.buffer.startFlushTimer();
				acceptSnapshot(harness, kind, 1);
				await vi.advanceTimersByTimeAsync(FLUSH_MS + 50);

				// When
				acceptSnapshot(harness, kind, 2);
				await vi.advanceTimersByTimeAsync(50);

				// Then
				const [first, second] = kind === 'branch deletion' ? [0, 0] : [1, 2];
				expect(harness.calls).toEqual([`${first}@10000`, `${first}@10100`, `${second}@10100`]);
				expect(harness.events).toEqual([]);
				expect(harness.errorLine).not.toHaveBeenCalled();
				expect(harness.buffer.sessionEvictionState(A)).toBe('quiescent');
			}
		);

		it.each(SNAPSHOTS)(
			'gives the failure of the waiting %s to the newest of several replacements',
			async (kind) => {
				// Given
				const harness = createCarryHarness({ maxRetries: 3 });
				harness.buffer.startFlushTimer();
				acceptSnapshot(harness, kind, 1);
				await vi.advanceTimersByTimeAsync(FLUSH_MS + 50);

				// When: three thoughts arrive in one wait, and the write then uses up its attempts
				for (const n of [2, 3, 4]) acceptSnapshot(harness, kind, n);
				const waiting = seen(harness);
				await vi.advanceTimersByTimeAsync(2_550);

				// Then
				const [first, newest] = kind === 'branch deletion' ? [0, 0] : [1, 4];
				const attempts = [10_000, 10_100, 10_600, 12_600].map((at) => `${first}@${at}`);
				expect(waiting).toEqual(PENDING);
				expect(harness.calls).toEqual(attempts);
				expect(harness.events).toMatchObject([
					{ failures: [{ sessionId: A, version: 4, attempts: 4 }] },
				]);
				expect(harness.errorLine).toHaveBeenCalledTimes(1);
				expect(seen(harness)).toEqual(FAILED);

				// Then: the newest one is sent on the first tick after the first backoff
				await vi.advanceTimersByTimeAsync(3 * FLUSH_MS - 12_600);
				expect(harness.calls).toEqual([...attempts, `${newest}@30000`]);
			}
		);

		it.each(EACH_OUTCOME)(
			'keeps the session failed until the retry of its replaced $kind $outcome',
			async ({ kind, outcome }) => {
				// Given: a reported failure, whose background retry waits for its second attempt
				const harness = createCarryHarness({ maxRetries: 1 });
				harness.buffer.startFlushTimer();
				acceptSnapshot(harness, kind, 1);
				await vi.advanceTimersByTimeAsync(3 * FLUSH_MS + 50);

				// When
				acceptSnapshot(harness, kind, 2);
				const waiting = seen(harness);
				if (outcome === 'succeeds') {
					harness.store.answer = async () => {
						harness.store.answer = refuse;
					};
				}
				await vi.advanceTimersByTimeAsync(50);

				// Then: a second failure doubles the backoff, a success starts the new snapshot clean
				const [first, second] = kind === 'branch deletion' ? [0, 0] : [1, 2];
				const attempts = [10_000, 10_100, 30_000, 30_100].map((at) => `${first}@${at}`);
				expect(waiting).toEqual(FAILED);
				if (outcome === 'fails') {
					expect(harness.calls).toEqual(attempts);
					expect(seen(harness)).toEqual(FAILED);
					await vi.advanceTimersByTimeAsync(3 * FLUSH_MS - 100);
					expect(harness.calls).toEqual([...attempts, `${second}@60000`]);
					expect(harness.events).toHaveLength(1);
					expect(harness.errorLine).toHaveBeenCalledTimes(1);
					return;
				}
				expect(harness.calls).toEqual([...attempts, `${second}@30100`]);
				expect(seen(harness)).toEqual(PENDING);
				await vi.advanceTimersByTimeAsync(2 * FLUSH_MS - 100);
				expect(harness.calls.slice(5)).toEqual([`${second}@30200`, `${second}@50000`]);
				expect(harness.events).toHaveLength(2);
				expect(harness.errorLine).toHaveBeenCalledTimes(2);
			}
		);

		it('makes an eviction retry wait for the replaced write and then reject without another call', async () => {
			// Given
			const harness = createCarryHarness({ maxRetries: 1 });
			harness.buffer.startFlushTimer();
			acceptSnapshot(harness, 'edges', 1);
			await vi.advanceTimersByTimeAsync(3 * FLUSH_MS + 50);
			acceptSnapshot(harness, 'edges', 2);

			// When
			const evicted = vi.fn(async () => undefined);
			const eviction = settle(
				harness.buffer.withSessionEvictionBarrier(A, evicted, { retry: true })
			);
			await vi.advanceTimersByTimeAsync(50);

			// Then
			expect(harness.calls).toEqual(['1@10000', '1@10100', '1@30000', '1@30100']);
			expect(await eviction).toMatchObject({
				reason: { code: 'PERSISTENCE_DRAIN', failures: [{ version: 2, attempts: 2 }] },
			});
			expect(evicted).not.toHaveBeenCalled();
		});

		it('sends the newest snapshot in the explicit drain that the waiting write fails in', async () => {
			// Given
			const harness = createCarryHarness({ maxRetries: 1 });
			acceptSnapshot(harness, 'edges', 1);
			const drained = settle(drainSession(harness.buffer, A));
			await vi.advanceTimersByTimeAsync(50);

			// When
			acceptSnapshot(harness, 'edges', 2);
			await vi.advanceTimersByTimeAsync(150);

			// Then: one report, with the attempts of the newest one
			expect(harness.calls).toEqual(['1@0', '1@100', '2@100', '2@200']);
			expect(await drained).toMatchObject({
				reason: { failures: [{ sessionId: A, version: 2, attempts: 2 }] },
			});
			expect(harness.events).toHaveLength(1);
			expect(harness.errorLine).toHaveBeenCalledTimes(1);
		});

		it.each([
			{ first: 'the wait', then: 'the call after it', at: [10_050, 10_150] },
			{ first: 'the call', then: 'the wait after it', at: [9_999, 10_050] },
		])(
			'gives the failure to the newest snapshot when one comes in $first and one in $then',
			async ({ at }) => {
				// Given: a store that needs 100 ms to refuse, two attempts, and 100 ms between them
				const harness = createCarryHarness({ maxRetries: 1 });
				harness.store.answer = async () => {
					await new Promise((resolve) => setTimeout(resolve, 100));
					await refuse();
				};
				const callStart = at[0] === 9_999 ? 1 : 100;
				harness.buffer.startFlushTimer();
				acceptSnapshot(harness, 'edges', 1);
				await vi.advanceTimersByTimeAsync(FLUSH_MS + callStart);

				// When
				for (const n of [2, 3]) {
					acceptSnapshot(harness, 'edges', n);
					await vi.advanceTimersByTimeAsync(100);
				}
				await vi.advanceTimersByTimeAsync(100);

				// Then
				expect(harness.calls).toEqual(['1@10000', '1@10200']);
				expect(harness.events).toMatchObject([{ failures: [{ version: 3, attempts: 2 }] }]);
				expect(harness.errorLine).toHaveBeenCalledTimes(1);
				expect(seen(harness)).toEqual(FAILED);
			}
		);

		it('names the newest snapshot, with the attempts made, when the flush bound ends the wait', async () => {
			// Given
			const harness = createCarryHarness({ maxRetries: 3 });
			acceptSnapshot(harness, 'edges', 1);
			const drained = settle(drain(harness.buffer));
			await vi.advanceTimersByTimeAsync(50);
			acceptSnapshot(harness, 'edges', 2);

			// When
			const closed = settle(harness.buffer.closeForShutdown(20));
			await vi.advanceTimersByTimeAsync(20);

			// Then
			expect(await closed).toMatchObject({ reason: { phase: 'flush', pending: 1 } });
			expect(await drained).toMatchObject({
				reason: { code: 'PERSISTENCE_DRAIN', failures: [{ version: 2, attempts: 1 }] },
			});
			expect(harness.calls).toEqual(['1@0']);
		});
	});
});

describe('PersistenceWorkQueue replaced failed snapshots', () => {
	const SESSION = asSessionId('queue-carry');
	const BRANCH = asBranchId('queue-branch');

	type Accept = (queue: PersistenceWorkQueue) => PersistenceWork;
	const save: Accept = (queue) => queue.replaceBranch(SESSION, BRANCH, []);
	const remove: Accept = (queue) => queue.deleteBranch(SESSION, BRANCH);
	const REPLACEMENTS: readonly { name: string; first: Accept; second: Accept }[] = [
		{ name: 'replaceBranch', first: save, second: save },
		{ name: 'replaceBranch after deleteBranch', first: remove, second: save },
		{ name: 'deleteBranch', first: remove, second: remove },
		{ name: 'deleteBranch after replaceBranch', first: save, second: remove },
		{
			name: 'replaceEdges',
			first: (queue) => queue.replaceEdges(SESSION, []),
			second: (queue) => queue.replaceEdges(SESSION, [edge(SESSION, 'new', 1)]),
		},
		{
			name: 'replaceSummaries',
			first: (queue) => queue.replaceSummaries(SESSION, []),
			second: (queue) => queue.replaceSummaries(SESSION, [summary(SESSION, 'new')]),
		},
	];

	/** Queue whose clock is `time.now` and whose n-th failure waits n times 100 ms. */
	function createQueue(): { queue: PersistenceWorkQueue; time: { now: number } } {
		const time = { now: 0 };
		const schedule = { now: () => time.now, backoffAfter: (failures: number) => failures * 100 };
		return { queue: new PersistenceWorkQueue(100, true, schedule), time };
	}

	function fail(queue: PersistenceWorkQueue, work: PersistenceWork, cause: string): boolean {
		return queue.acknowledgeFailure(work, createWorkFailure(work, 4, cause));
	}

	/** @returns Everything that `root` still refers to, directly or not. */
	function reachable(root: object): ReadonlySet<unknown> {
		const found = new Set<unknown>([root]);
		for (const value of found) {
			if (typeof value !== 'object' || value === null) continue;
			const entries = value instanceof Map || value instanceof Set ? value.entries() : [];
			for (const child of [...Object.values(value), ...[...entries].flat()]) found.add(child);
		}
		return found;
	}

	it.each(REPLACEMENTS)(
		'$name takes over the failure, its count and the next retry time',
		({ first, second }) => {
			// Given: two failures, so the next background retry is due at 200
			const { queue, time } = createQueue();
			const old = first(queue);
			fail(queue, old, 'once');
			fail(queue, old, 'twice');

			// When
			const work = second(queue);

			// Then: the failure names the new write
			expect(queue.currentFailures()).toEqual([createWorkFailure(work, 4, 'twice')]);
			expect(queue.currentFailures(undefined, SESSION)).toHaveLength(1);
			expect(queue.retainedFailureCount).toBe(1);
			expect(queue.isRetainedFailure(work)).toBe(true);
			expect(queue.hasSessionTerminalFailure(SESSION)).toBe(true);
			expect(queue.pendingWorkCount).toBe(1);

			// Then: a background selection waits as long as it would have waited for the old write
			time.now = 199;
			expect(queue.nextEligibleWork(new Set(), 'background')).toBeUndefined();
			expect(queue.hasEligibleWork(new Set(), 'background', SESSION)).toBe(false);
			time.now = 200;
			expect(queue.nextEligibleWork(new Set(), 'background')).toBe(work);

			// Then: its own failure is the third in a row, not a new one
			expect(fail(queue, work, 'third')).toBe(false);
			expect(queue.retainedFailureCount).toBe(1);
			time.now = 499;
			expect(queue.hasEligibleWork(new Set(), 'background')).toBe(false);
			time.now = 500;
			expect(queue.hasEligibleWork(new Set(), 'background')).toBe(true);

			// Then: a success clears the state
			queue.acknowledgeSuccess(work);
			expect(queue.retainedFailureCount).toBe(0);
			expect(fail(queue, first(queue), 'after success')).toBe(true);
		}
	);

	it.each(REPLACEMENTS)('ignores late results of a write after $name', ({ first, second }) => {
		// Given
		const { queue, time } = createQueue();
		const old = first(queue);
		fail(queue, old, 'kept');
		const work = second(queue);

		// When
		queue.replaceFailureCause(old, 'late');
		const retained = fail(queue, old, 'late');
		queue.acknowledgeSuccess(old);

		// Then
		expect(retained).toBe(false);
		expect(queue.isRetainedFailure(old)).toBe(false);
		expect(queue.currentFailures()).toEqual([createWorkFailure(work, 4, 'kept')]);
		time.now = 99;
		expect(queue.hasEligibleWork(new Set(), 'background')).toBe(false);
		time.now = 100;
		expect(queue.nextEligibleWork(new Set(), 'background')).toBe(work);
	});

	it.each(REPLACEMENTS)('$name inherits nothing from a write in flight', ({ first, second }) => {
		// Given: a background generation sends a retained failure again
		const { queue, time } = createQueue();
		const old = first(queue);
		fail(queue, old, 'retained');
		time.now = 100;
		const selected = new Set<string>();
		expect(queue.nextEligibleWork(selected, 'background')).toBe(old);

		// When
		const work = second(queue);

		// Then
		expect(queue.retainedFailureCount).toBe(0);
		expect(queue.hasSessionTerminalFailure(SESSION)).toBe(false);
		expect(fail(queue, old, 'stale')).toBe(false);
		expect(queue.nextEligibleWork(selected, 'background')).toBe(work);
		expect(fail(queue, work, 'its own')).toBe(true);
	});

	it.each(REPLACEMENTS)(
		'$name during a retry wait takes over the failure of the waiting write',
		({ first, second }) => {
			// Given: a background generation waits before the next attempt of a write
			const { queue, time } = createQueue();
			const old = first(queue);
			const selected = new Set<string>();
			queue.nextEligibleWork(selected, 'background');
			queue.beginRetryWait(old);

			// When: two snapshots arrive, and the next attempt is the last one
			second(queue);
			const work = second(queue);
			expect(queue.hasSessionTerminalFailure(SESSION)).toBe(false);
			expect(queue.nextEligibleWork(selected, 'explicit')).toBeUndefined();
			queue.resumeRetry(SESSION);
			expect(fail(queue, old, 'refused')).toBe(true);
			expect(queue.isRetainedFailure(old)).toBe(true);
			queue.endRetryWait(SESSION);

			// Then: the failure names the new write, and the generation that attempted the old one
			const failure = createWorkFailure(work, 4, 'refused');
			expect(queue.currentFailures(selected)).toEqual([failure]);
			expect(queue.currentFailures(new Set())).toEqual([]);
			expect(queue.isRetainedFailure(work)).toBe(true);
			expect(queue.isRetainedFailure(old)).toBe(false);

			// Then: its first backoff counts from that failure, and late results change nothing
			queue.acknowledgeSuccess(old);
			queue.replaceFailureCause(old, 'late');
			expect(fail(queue, old, 'late')).toBe(false);
			expect(queue.currentFailures()).toEqual([failure]);
			time.now = 99;
			expect(queue.nextEligibleWork(new Set(), 'background')).toBeUndefined();
			time.now = 100;
			expect(queue.nextEligibleWork(new Set(), 'background')).toBe(work);
		}
	);

	it('hands a waiting write over only to a snapshot of its own coordinate', () => {
		// Given: edges wait for their next attempt next to a queued branch snapshot
		const { queue } = createQueue();
		const edges = queue.replaceEdges(SESSION, []);
		save(queue);
		expect(queue.nextEligibleWork(new Set(), 'explicit')).toBe(edges);
		queue.beginRetryWait(edges);

		// When: only the branch is replaced during the wait, and the edges during the next attempt
		save(queue);
		queue.resumeRetry(SESSION);
		queue.replaceEdges(SESSION, [edge(SESSION, 'new', 1)]);

		// Then
		expect(fail(queue, edges, 'stale')).toBe(false);
		expect(queue.retainedFailureCount).toBe(0);
	});

	it('hands over no late result of a write older than the waiting one', () => {
		// Given: edges that replaced older ones wait for their next attempt and are replaced
		const { queue } = createQueue();
		const older = queue.replaceEdges(SESSION, []);
		const waiting = queue.replaceEdges(SESSION, [edge(SESSION, 'waiting', 1)]);
		queue.nextEligibleWork(new Set(), 'explicit');
		queue.beginRetryWait(waiting);
		queue.replaceEdges(SESSION, [edge(SESSION, 'newest', 2)]);

		// When, Then
		expect(fail(queue, older, 'late')).toBe(false);
		expect(queue.isRetainedFailure(older)).toBe(false);
		expect(queue.retainedFailureCount).toBe(0);
		expect(fail(queue, waiting, 'its own')).toBe(true);
	});

	it('keeps the accepted order when the retry of a replaced failure succeeds', () => {
		// Given: failed edges wait for their next attempt while newer work arrives
		const { queue } = createQueue();
		const old = queue.replaceEdges(SESSION, []);
		fail(queue, old, 'refused');
		const before = queue.enqueueThought(SESSION, createTestThought({ thought_number: 1 }));
		const selected = new Set<string>();
		expect(queue.nextEligibleWork(selected, 'explicit')).toBe(old);
		queue.beginRetryWait(old);
		const edges = queue.replaceEdges(SESSION, [edge(SESSION, 'new', 1)]);
		const after = queue.enqueueThought(SESSION, createTestThought({ thought_number: 2 }));
		expect(queue.retainedFailureCount).toBe(1);

		// When
		queue.resumeRetry(SESSION);
		queue.acknowledgeSuccess(old);
		queue.endRetryWait(SESSION);

		// Then
		expect(queue.retainedFailureCount).toBe(0);
		expect(queue.hasSessionTerminalFailure(SESSION)).toBe(false);
		const next = (sessionId?: SessionId) =>
			queue.nextEligibleWork(selected, 'background', sessionId);
		expect([next(), next(SESSION), next()]).toEqual([before, edges, after]);
		expect(fail(queue, edges, 'its own')).toBe(true);
	});

	it('attributes a carried failure to the generation that attempted the replaced write', () => {
		// Given: an explicit generation tries the edges, which fail
		const { queue } = createQueue();
		const old = queue.replaceEdges(SESSION, []);
		const selected = new Set<string>();
		queue.nextEligibleWork(selected, 'explicit');
		fail(queue, old, 'refused');

		// When
		const work = queue.replaceEdges(SESSION, [edge(SESSION, 'new', 1)]);

		// Then: another generation has no part in it, and this one may send the replacement at once
		const failure = createWorkFailure(work, 4, 'refused');
		expect(queue.currentFailures(selected)).toEqual([failure]);
		expect(queue.currentFailures(selected, SESSION)).toEqual([failure]);
		expect(queue.currentFailures(new Set())).toEqual([]);
		expect(queue.nextEligibleWork(selected, 'explicit')).toBe(work);
		queue.acknowledgeSuccess(work);
		expect(queue.currentFailures(selected)).toEqual([]);
	});

	it('keeps a carried failure behind the failed thought that holds its session', () => {
		// Given: failed edges, then a failed thought
		const { queue, time } = createQueue();
		fail(queue, queue.replaceEdges(SESSION, []), 'edges');
		const thought = queue.enqueueThought(SESSION, createTestThought());
		fail(queue, thought, 'thought');

		// When: the newer edges are accepted after that thought
		const edges = queue.replaceEdges(SESSION, [edge(SESSION, 'new', 1)]);
		time.now = 1_000;
		const selected = new Set<string>();

		// Then
		expect(queue.nextEligibleWork(selected, 'background')).toBe(thought);
		expect(queue.nextEligibleWork(selected, 'background')).toBeUndefined();
		queue.acknowledgeSuccess(thought);
		expect(queue.nextEligibleWork(selected, 'background')).toBe(edges);
	});

	it('does not keep a replaced snapshot until its retry would have been due', () => {
		// Given: a background selection has filed the failure under its retry time
		const { queue } = createQueue();
		const old = queue.replaceEdges(SESSION, [edge(SESSION, 'old', 1)]);
		fail(queue, old, 'refused');
		expect(queue.nextEligibleWork(new Set(), 'background')).toBeUndefined();
		expect(reachable(queue).has(old)).toBe(true);

		// When
		queue.replaceEdges(SESSION, [edge(SESSION, 'new', 2)]);

		// Then
		expect(reachable(queue).has(old)).toBe(false);
	});
});

describe('PersistenceBuffer failure log', () => {
	const [A, B] = [asSessionId('log-a'), asSessionId('log-b')];
	const FLUSH_MS = 1_000;
	const MARKER = 'MARKER-thought-text';

	interface LogLine {
		readonly level: LogLevel;
		readonly message: string;
		readonly meta?: Record<string, unknown>;
	}

	interface LogHarness extends Harness {
		readonly lines: LogLine[];
		readonly events: Error[];
		readonly errorLines: () => LogLine[];
		/** Rejects every backend write with `reason` while it is set. */
		readonly backend: { failure: { readonly reason: unknown } | null };
	}

	function diskFull(): Error & { code: string } {
		return Object.assign(new Error('ENOSPC: no space left on device, write'), { code: 'ENOSPC' });
	}

	function createLogHarness(options: Partial<HarnessOptions> = {}): LogHarness {
		const lines: LogLine[] = [];
		const events: Error[] = [];
		const backend: LogHarness['backend'] = { failure: { reason: diskFull() } };
		const write = async (): Promise<void> => {
			if (backend.failure !== null) throw backend.failure.reason;
		};
		const record =
			(level: LogLevel): Logger['info'] =>
			(message, meta) => {
				lines.push({ level, message, meta });
			};
		const { buffer } = createHarness({
			persistence: new RecordingPersistence({
				thought: write,
				backtrack: write,
				branch: write,
				branchDelete: write,
				edges: write,
				summaries: write,
			}),
			flushInterval: FLUSH_MS,
			delay: () => Promise.resolve(),
			logger: {
				debug: record('debug'),
				info: record('info'),
				warn: record('warn'),
				error: record('error'),
				setLevel: () => undefined,
				getLevel: () => 'debug',
			},
			eventEmitter: { emit: (_event, { error }) => events.push(error) > 0 },
			...options,
		});
		const errorLines = (): LogLine[] => lines.filter(({ level }) => level === 'error');
		return { buffer, lines, events, errorLines, backend };
	}

	it('names the cause once for one failed thought that holds fifty later writes', async () => {
		// Given
		const harness = createLogHarness({ maxRetries: 3 });
		const { buffer, backend, errorLines } = harness;
		const failure = diskFull();
		backend.failure = { reason: failure };
		for (let n = 1; n <= 51; n += 1) acceptThought(harness, A, n);

		// When: background drains try the write again and again, then an explicit one does
		buffer.startFlushTimer();
		await vi.advanceTimersByTimeAsync(20 * FLUSH_MS);
		buffer.stopFlushTimer();
		const outcome = await settle(drain(buffer));

		// Then
		expect(errorLines()).toEqual([
			{
				level: 'error',
				message: 'Persistence write failed; it is kept and retried',
				meta: {
					sessionId: A,
					kind: 'thought',
					attempts: 4,
					heldWrites: 50,
					code: 'ENOSPC',
					error: expect.any(Error),
				},
			},
		]);
		expect(errorLines()[0]?.meta?.['error']).toMatchObject({
			name: 'Error',
			message: 'ENOSPC: no space left on device, write',
			code: 'ENOSPC',
		});
		const reason = outcome.status === 'rejected' ? outcome.reason : undefined;
		expect(reason).toMatchObject({ code: 'PERSISTENCE_DRAIN', heldWrites: 50 });
		expect(reason).toMatchObject({ failures: [{ kind: 'thought', sessionId: A, attempts: 4 }] });
		expect(reason instanceof PersistenceDrainError && reason.cause).toBe(failure);
		expect(harness.events).toHaveLength(2);

		// When: the write succeeds, and a later one fails
		backend.failure = null;
		await drain(buffer);
		backend.failure = { reason: failure };
		acceptThought(harness, A, 52);
		await settle(drain(buffer));

		// Then
		expect(errorLines()).toHaveLength(2);
		expect(errorLines()[1]?.meta).toMatchObject({ heldWrites: 0 });
	});

	it.each([
		{ kind: 'thought', heldWrites: 1 },
		{ kind: 'backtrack', heldWrites: 1 },
		{ kind: 'branch', heldWrites: 0 },
		{ kind: 'edge', heldWrites: 0 },
		{ kind: 'summary', heldWrites: 0 },
	])('names a failed $kind write and what it holds', async ({ kind, heldWrites }) => {
		// Given
		const harness = createLogHarness();
		const { buffer } = harness;
		const accept: Record<string, () => void> = {
			thought: () => acceptThought(harness, A, 1),
			backtrack: () => buffer.bufferBacktrack(A, createTestThought(), asThoughtId('target')),
			branch: () => acceptBranchDelete(buffer, A, asBranchId('gone')),
			edge: () => acceptEdges(harness, A, [edge(A, 'logged', 1)]),
			summary: () => acceptSummaries(buffer, A, [summary(A, 'logged')]),
		};
		accept[kind]?.();
		acceptThought(harness, A, 2);

		// When
		await settle(drain(buffer));

		// Then
		expect(harness.errorLines()[0]?.meta).toMatchObject({ kind, attempts: 1, heldWrites });
	});

	it('counts the writes behind each failed thought, of every kind and per session', async () => {
		// Given: failed edges and a failed thought in A, and a failed thought in B
		const harness = createLogHarness();
		const { buffer } = harness;
		acceptEdges(harness, A, [edge(A, 'old', 1)]);
		for (const n of [1, 2]) acceptThought(harness, A, n);
		acceptBranch(buffer, A, asBranchId('held'), []);
		for (const n of [1, 2]) acceptThought(harness, B, n);
		await settle(drain(buffer));
		const logged = harness.errorLines().map(({ meta }) => [meta?.['kind'], meta?.['heldWrites']]);

		// When: newer edges replace the failed ones, so they now wait behind A's thought
		acceptEdges(harness, A, [edge(A, 'new', 2)]);
		const [all, session, barrier] = [
			await settle(drain(buffer)),
			await settle(drainSession(buffer, A)),
			await settle(buffer.withSessionBarrier(A, async () => undefined)),
		];

		// Then
		const failed = (sessionId: SessionId): object => ({ kind: 'thought', sessionId });
		expect(logged).toEqual([
			['edge', 0],
			['thought', 2],
			['thought', 1],
		]);
		expect(all).toMatchObject({ reason: { failures: [failed(A), failed(B)], heldWrites: 4 } });
		expect(session).toMatchObject({ reason: { failures: [failed(A)], heldWrites: 3 } });
		expect(barrier).toMatchObject({ reason: { failures: [failed(A)], heldWrites: 3 } });
	});

	it('counts only what the session accepted after the failed write', () => {
		// Given: a write fails while an older one of its session was not tried yet
		const queue = new PersistenceWorkQueue();
		const [older, failed] = [1, 2, 3].map(() => queue.enqueueThought(A, createTestThought()));
		if (older === undefined || failed === undefined) throw new Error('nothing accepted');
		queue.enqueueThought(B, createTestThought());

		// When
		const failure = createWorkFailure(failed, 1, 'refused');
		queue.acknowledgeFailure(failed, failure);

		// Then
		expect(queue.heldWriteCount(failure)).toBe(1);
		expect(queue.heldWriteCount(createWorkFailure(older, 1, 'refused'))).toBe(0);
	});

	it('logs no second line for a failure that a newer snapshot took over', async () => {
		// Given
		const harness = createLogHarness();
		harness.buffer.startFlushTimer();

		// When: each flush interval brings a newer edge snapshot, and all of them fail
		for (let n = 1; n <= 10; n += 1) {
			acceptEdges(harness, A, [edge(A, 'carried', n)]);
			await vi.advanceTimersByTimeAsync(FLUSH_MS);
		}
		await settle(drain(harness.buffer));

		// Then
		expect(harness.errorLines()).toHaveLength(1);
	});

	it('logs no second line for the extra attempt cycle of a late explicit join', async () => {
		// Given: the caller joins in the turn after the failed write
		const joined: Promise<PromiseOutcome>[] = [];
		const harness = createLogHarness({
			yieldTurn: async () => {
				if (joined.length === 0) joined.push(settle(drain(harness.buffer)));
			},
		});
		acceptEdges(harness, A, [edge(A, 'joined', 1)]);
		acceptEdges(harness, B, [edge(B, 'other', 1)]);

		// When
		harness.buffer.startFlushTimer();
		await vi.advanceTimersByTimeAsync(FLUSH_MS);
		const [outcome] = await Promise.all(joined);

		// Then
		expect(outcome).toMatchObject({ reason: { failures: [{ attempts: 1 }, { attempts: 1 }] } });
		expect(harness.errorLines().map(({ meta }) => meta?.['sessionId'])).toEqual([A, B]);
	});

	it.each([
		{ wrapper: 'a publication error', wrap: (cause: Error) => cause },
		{
			wrapper: 'an aggregate of a publication and a cleanup error',
			wrap: (cause: Error) =>
				new PersistencePublicationError(
					'/data/a.json',
					'cleanup',
					new AggregateError([cause, new Error('EIO: i/o error, unlink')])
				),
		},
	])('finds the code of a full disk inside $wrapper', async ({ wrap }) => {
		// Given
		const harness = createLogHarness();
		const wrapped = new PersistencePublicationError('/data/a.json', 'temporary-write', diskFull());
		harness.backend.failure = { reason: wrap(wrapped) };
		acceptThought(harness, A, 1);

		// When
		await settle(drain(harness.buffer));

		// Then: the whole chain stays readable
		const meta = harness.errorLines()[0]?.meta;
		expect(meta).toMatchObject({ code: 'ENOSPC', error: { code: 'PERSISTENCE_PUBLICATION' } });
		expect(inspect(meta, { depth: 20 })).toContain('ENOSPC: no space left on device, write');
	});

	it.each<{ name: string; reason: (payload: ThoughtData) => unknown; shown: string }>([
		{ name: 'has no payload', reason: () => diskFull(), shown: 'ENOSPC: no space left' },
		{
			name: 'carries the payload in other fields',
			reason: (payload) =>
				Object.assign(diskFull(), { params: [JSON.stringify(payload)], input: payload }),
			shown: 'ENOSPC: no space left',
		},
		{
			name: 'has a cause that carries the payload',
			reason: (payload) =>
				new Error('insert failed', {
					cause: Object.assign(new Error('constraint'), { issues: [{ input: payload }] }),
				}),
			shown: 'constraint',
		},
		{
			name: 'has the payload as its cause',
			reason: (payload) => new Error('insert failed', { cause: payload }),
			shown: 'insert failed',
		},
		{ name: 'is the payload itself', reason: (payload) => payload, shown: 'not an error' },
		{ name: 'is the payload as text', reason: JSON.stringify, shown: 'not an error' },
		{
			name: 'quotes stored text that is no longer valid JSON',
			reason: ({ thought }) => {
				try {
					return JSON.parse(thought);
				} catch (cause) {
					return new Error('snapshot is corrupt', { cause });
				}
			},
			shown: 'snapshot is corrupt',
		},
		{
			name: 'quotes a stored value that does not match its schema',
			reason: ({ thought }) => {
				try {
					return v.parse(v.number(), thought);
				} catch (cause) {
					return new Error('row is corrupt', { cause });
				}
			},
			shown: 'row is corrupt',
		},
		{
			name: 'refers back to itself',
			reason: () => {
				const error: Error = new Error('circular');
				error.cause = error;
				return error;
			},
			shown: 'circular',
		},
	])('keeps thought text out of every line when the rejection $name', async ({ reason, shown }) => {
		// Given
		const harness = createLogHarness();
		const payload = createTestThought({ id: 'logged', session_id: A, thought: MARKER });
		harness.backend.failure = { reason: reason(payload) };
		acceptThoughtData(harness, A, payload);
		acceptBranch(harness.buffer, B, asBranchId('logged'), [payload]);

		// When
		const outcome = await settle(drain(harness.buffer));

		// Then
		const written = inspect(harness.lines, { depth: Number.POSITIVE_INFINITY, showHidden: true });
		const message = outcome.status === 'rejected' && getErrorMessage(outcome.reason);
		expect(harness.errorLines()).toHaveLength(2);
		expect(written).toContain(shown);
		expect(written).not.toContain(MARKER);
		expect(message).toBe('Persistence drain failed with 2 terminal failures');
	});
});

describe('PersistenceWorkQueue shared snapshot records', () => {
	const SESSION = asSessionId('shared-records');
	const BRANCH = asBranchId('shared-branch');

	/** Live records of one kind and the snapshots a queue takes of them. */
	interface LiveRecords {
		readonly records: object[];
		readonly grow: () => void;
		readonly takeSnapshot: () => readonly object[];
	}

	function liveRecords<T extends object>(
		create: (index: number) => T,
		replace: (queue: PersistenceWorkQueue, records: readonly T[]) => PersistenceWork
	) {
		return (queue: PersistenceWorkQueue, size: number): LiveRecords => {
			const records = Array.from({ length: size }, (_, index) => create(index));
			return {
				records,
				grow: () => void records.push(create(records.length)),
				takeSnapshot: () => {
					const work = replace(queue, records);
					return 'snapshot' in work ? work.snapshot : [];
				},
			};
		};
	}

	const thoughtAt = (index: number): ThoughtData =>
		createTestThought({
			id: `thought-${index}`,
			session_id: SESSION,
			thought_number: index + 1,
			branch_id: BRANCH,
			available_mcp_tools: ['search'],
		});
	const KINDS = [
		{
			kind: 'edge',
			open: liveRecords(
				(index) => ({ ...edge(SESSION, String(index), index), metadata: { hops: [index] } }),
				(queue, edges: readonly Edge[]) => queue.replaceEdges(SESSION, edges)
			),
		},
		{
			kind: 'branch',
			open: liveRecords(thoughtAt, (queue, thoughts: readonly ThoughtData[]) =>
				queue.replaceBranch(SESSION, BRANCH, thoughts)
			),
		},
		{
			kind: 'summary',
			open: liveRecords(
				(index) => summary(SESSION, String(index)),
				(queue, summaries: readonly Summary[]) => queue.replaceSummaries(SESSION, summaries)
			),
		},
	];

	it.each(KINDS.flatMap((entry) => [100, 5_000].map((size) => ({ ...entry, size }))))(
		'clones only the new record of a $kind snapshot with $size older ones',
		({ open, size }) => {
			// Given
			const live = open(new PersistenceWorkQueue(), size);
			const earlier = live.takeSnapshot();
			live.grow();

			// When
			let later: readonly object[] = [];
			const cloned = countClonedRecords(() => (later = live.takeSnapshot()));

			// Then
			expect(cloned).toBe(1);
			expect(later).toEqual(live.records);
			expect(later.filter((record, index) => record === earlier[index])).toHaveLength(size);
			expect(later.some((record) => live.records.includes(record))).toBe(false);
			expect(isDeepFrozen(later)).toBe(true);
		}
	);

	it.each(KINDS)('keeps a queued $kind snapshot when the live list is trimmed', ({ open }) => {
		// Given
		const live = open(new PersistenceWorkQueue(), 4);
		const all = [...live.records];
		const queued = live.takeSnapshot();

		// When
		live.records.splice(0, 3);
		let trimmed: readonly object[] = [];
		const cloned = countClonedRecords(() => (trimmed = live.takeSnapshot()));

		// Then
		expect(cloned).toBe(0);
		expect(queued).toEqual(all);
		expect(trimmed).toEqual(all.slice(3));
	});

	it('clones a thought again after it changed in place, and no other one', () => {
		// Given
		const queue = new PersistenceWorkQueue();
		const thoughts = [0, 1, 2].map(thoughtAt);
		const [, changed] = thoughts;
		if (changed === undefined) throw new Error('missing thought');
		const live = liveRecords(
			(index) => thoughts[index] ?? thoughtAt(index),
			(target, branch: readonly ThoughtData[]) => target.replaceBranch(SESSION, BRANCH, branch)
		)(queue, 3);
		const queued = live.takeSnapshot();

		// When
		changed.retracted = true;
		queue.forgetThoughtCopy(changed);
		let corrected: readonly object[] = [];
		const cloned = countClonedRecords(() => (corrected = live.takeSnapshot()));

		// Then
		expect(cloned).toBe(1);
		expect(queued).toEqual([0, 1, 2].map(thoughtAt));
		expect(corrected).toEqual(thoughts);
		expect(corrected.map((record, index) => record === queued[index])).toEqual([true, false, true]);
	});

	it('puts the prepared copy of a thought into the snapshot of its branch', () => {
		// Given
		const queue = new PersistenceWorkQueue();
		const thought = thoughtAt(0);
		const prepared = queue.prepareThought(thought);
		queue.shareThoughtCopy(thought, prepared);

		// When
		let work: PersistenceWork | undefined;
		const cloned = countClonedRecords(
			() => (work = queue.replaceBranch(SESSION, BRANCH, [thought]))
		);

		// Then
		expect(cloned).toBe(0);
		expect(work).toMatchObject({ snapshot: [thought] });
		expect(work !== undefined && 'snapshot' in work && work.snapshot[0]).toBe(prepared);
	});

	it.each(KINDS)('drops a $kind copy with its record and the last snapshot', async ({ open }) => {
		// Given
		const queue = new PersistenceWorkQueue();
		const live = open(queue, 3);
		const copies = live.takeSnapshot().map((record) => new WeakRef(record));
		const save = (): void => {
			const work = queue.nextEligibleWork(new Set(), 'explicit');
			if (work !== undefined) queue.acknowledgeSuccess(work);
		};

		// When, Then: a saved record that is still live keeps its copy for the next snapshot
		save();
		expect(await countRetained(copies)).toBe(3);

		live.takeSnapshot();
		live.records.length = 0;
		expect(await countRetained(copies)).toBe(3);

		save();
		expect(await countRetained(copies)).toBe(0);
		expect(queue.nextEligibleWork(new Set(), 'explicit')).toBeUndefined();
	});
});
