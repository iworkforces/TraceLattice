import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';

import { asBranchId, asSessionId, asThoughtId, type SessionId } from '../../contracts/ids.js';
import { InMemorySummaryStore } from '../../core/compression/InMemorySummaryStore.js';
import { EdgeStore } from '../../core/graph/EdgeStore.js';
import type { HistoryManager, HistoryManagerConfig } from '../../core/HistoryManager.js';
import { PersistenceBuffer } from '../../core/PersistenceBuffer.js';
import {
	PersistenceDrainError,
	PersistenceWriteTimeoutError,
} from '../../core/PersistenceBufferErrors.js';
import type { SessionLifecycleCoordinator } from '../../core/SessionLifecycleCoordinator.js';
import type { SessionLike, SessionManager } from '../../core/SessionManager.js';
import {
	SessionResetCoordinator,
	type ReplacementSlot,
} from '../../core/SessionResetCoordinator.js';
import type { ThoughtData } from '../../core/thought.js';
import { NullLogger } from '../../logger/NullLogger.js';
import { MemoryPersistence } from '../../persistence/MemoryPersistence.js';
import { createTestThought } from '../helpers/factories.js';
import { StallingPersistence } from '../helpers/StallingPersistence.js';
import { advanceTimeAsync, useFakeTimers, useRealTimers } from '../helpers/timers.js';
import { expiryHarness, owned, responseBody, seed } from '../integration/SessionExpiryHarness.js';

interface TestSessionState {
	readonly owner: string | undefined;
}

type CoordinatorOptions = {
	readonly durable?: boolean;
	readonly runLiveReplacement?: (sessionId: SessionId, replace: () => void) => void;
	readonly edgeStore?: EdgeStore;
	readonly summaryStore?: InMemorySummaryStore;
	readonly holdReplacementSlot?: () => ReplacementSlot;
	readonly barrierError?: Error;
};

const FREE_SLOT: ReplacementSlot = { claim: () => undefined, release: () => undefined };

function createCoordinator(options: CoordinatorOptions = {}): {
	coordinator: SessionResetCoordinator<TestSessionState>;
	persistence: MemoryPersistence;
	sessions: Map<ReturnType<typeof asSessionId>, TestSessionState>;
} {
	const persistence = new MemoryPersistence();
	const sessions = new Map<ReturnType<typeof asSessionId>, TestSessionState>();
	const barrier = {
		withSessionResetBarrier: async (_sessionId: SessionId, operation: () => Promise<void>) => {
			if (options.barrierError !== undefined) throw options.barrierError;
			await operation();
		},
		withGlobalResetBarrier: async (operation: () => Promise<void>) => await operation(),
	};
	const durability =
		options.durable === false ? { persistence: null, barrier: null } : { persistence, barrier };
	const coordinator = new SessionResetCoordinator({
		...durability,
		runLiveReplacement: options.runLiveReplacement,
		edgeStore: options.edgeStore,
		summaryStore: options.summaryStore,
		sessions,
		createSessionState: (owner) => ({ owner }),
		holdReplacementSlot: options.holdReplacementSlot ?? (() => FREE_SLOT),
		logger: new NullLogger(),
	});
	return { coordinator, persistence, sessions };
}

describe('SessionResetCoordinator', () => {
	it('clears persistent and live session state through the durable barrier', async () => {
		const { coordinator, persistence, sessions } = createCoordinator();
		const sessionId = asSessionId('session-a');
		sessions.set(sessionId, { owner: 'owner-a' });
		const clearSession = vi.spyOn(persistence, 'clearSession');

		await coordinator.resetSession(sessionId, 'owner-a');

		expect(clearSession).toHaveBeenCalledWith(sessionId);
		expect(sessions.get(sessionId)).toEqual({ owner: 'owner-a' });
	});

	it.each([{ durable: true }, { durable: false }])(
		'rejects with the error of runLiveReplacement and leaves live state untouched (durable $durable)',
		async ({ durable }) => {
			// Given
			const sessionId = asSessionId('session-a');
			const abandoned = new Error('reset abandoned');
			const edgeStore = new EdgeStore();
			const summaryStore = new InMemorySummaryStore();
			const clearEdges = vi.spyOn(edgeStore, 'clearSession');
			const clearSummaries = vi.spyOn(summaryStore, 'clearSession');
			const { coordinator, persistence, sessions } = createCoordinator({
				durable,
				runLiveReplacement: () => {
					throw abandoned;
				},
				edgeStore,
				summaryStore,
			});
			const original = { owner: 'owner-a' };
			sessions.set(sessionId, original);
			const clearAuxiliaryState = vi.fn();
			const clearSession = vi.spyOn(persistence, 'clearSession');

			// When
			const reset = coordinator.resetSession(sessionId, 'owner-a', clearAuxiliaryState);

			// Then
			await expect(reset).rejects.toBe(abandoned);
			expect(clearSession).toHaveBeenCalledTimes(durable ? 1 : 0);
			expect(sessions.get(sessionId)).toBe(original);
			expect(clearEdges).not.toHaveBeenCalled();
			expect(clearSummaries).not.toHaveBeenCalled();
			expect(clearAuxiliaryState).not.toHaveBeenCalled();
		}
	);

	const abandonedReset = new Error('reset abandoned');
	it.each([
		{ exit: 'success', during: ['hold', 'clear'], after: ['claim', 'release'] },
		{
			exit: 'success without persistence',
			durable: false,
			during: ['hold', 'claim', 'release'],
			after: [],
		},
		{
			exit: 'a refused barrier',
			barrierError: new Error('barrier refused'),
			during: ['hold'],
			after: ['release'],
		},
		{
			exit: 'a failed clear',
			clearError: new Error('clear failed'),
			during: ['hold', 'clear'],
			after: ['release'],
		},
		{
			exit: 'an abandoned shutdown',
			runLiveReplacement: () => {
				throw abandonedReset;
			},
			during: ['hold', 'clear'],
			after: ['release'],
		},
	])(
		'holds the replacement slot from before the delete until $exit',
		async ({ during, after, clearError, barrierError, ...options }) => {
			// Given
			const seen: string[] = [];
			const settled = Promise.withResolvers<void>();
			const { coordinator, persistence } = createCoordinator({
				...options,
				barrierError,
				holdReplacementSlot: () => {
					seen.push('hold');
					return { claim: () => seen.push('claim'), release: () => seen.push('release') };
				},
			});
			vi.spyOn(persistence, 'clearSession').mockImplementation(async () => {
				seen.push('clear');
				await settled.promise;
				if (clearError !== undefined) throw clearError;
			});

			// When
			const reset = coordinator.resetSession(asSessionId('session-a'), undefined);
			const beforeSettling = [...seen];
			settled.resolve();
			const [outcome] = await Promise.allSettled([reset]);

			// Then
			expect(beforeSettling).toEqual(during);
			expect(seen).toEqual([...during, ...after]);
			const failure = barrierError ?? clearError ?? (options.runLiveReplacement && abandonedReset);
			expect(outcome).toEqual(
				failure === undefined
					? { status: 'fulfilled', value: undefined }
					: { status: 'rejected', reason: failure }
			);
		}
	);

	it('deletes nothing when no slot can be held', async () => {
		// Given
		const full = new Error('no slot');
		const { coordinator, persistence, sessions } = createCoordinator({
			holdReplacementSlot: () => {
				throw full;
			},
		});
		const clearSession = vi.spyOn(persistence, 'clearSession');

		// When
		const reset = coordinator.resetSession(asSessionId('session-a'), undefined);

		// Then
		await expect(reset).rejects.toBe(full);
		expect(clearSession).not.toHaveBeenCalled();
		expect(sessions).toHaveLength(0);
	});

	it('clears all persistent and live state through the durable barrier', async () => {
		const { coordinator, persistence, sessions } = createCoordinator();
		sessions.set(asSessionId('session-a'), { owner: 'owner-a' });
		const clearAll = vi.spyOn(persistence, 'clearAll');

		await coordinator.resetAll();

		expect(clearAll).toHaveBeenCalledOnce();
		expect(sessions).toHaveLength(0);
	});
});

const TIMEOUT_MS = 1000;
const SESSION_A = asSessionId('clear-deadline-a');
const SESSION_B = asSessionId('clear-deadline-b');
const SESSION_C = asSessionId('clear-deadline-c');

type DeadlineHarness = {
	readonly coordinator: SessionResetCoordinator<TestSessionState>;
	readonly persistence: StallingPersistence;
	readonly buffer: PersistenceBuffer;
	readonly sessions: Map<SessionId, TestSessionState>;
	readonly warn: MockInstance;
};

type Outcome =
	| { readonly status: 'pending' }
	| { readonly status: 'fulfilled' }
	| { readonly status: 'rejected'; readonly reason: unknown };

const deadlineHarnesses = new Set<DeadlineHarness>();

function createDeadlineHarness(
	timeoutMs: number | undefined,
	flushInterval = 60_000,
	maxRetries = 0
): DeadlineHarness {
	const persistence = new StallingPersistence();
	const logger = new NullLogger();
	const warn = vi.spyOn(logger, 'warn');
	const buffer = new PersistenceBuffer({
		persistence,
		bufferSize: 100,
		flushInterval,
		maxRetries,
		writeTimeout: timeoutMs,
		logger,
	});
	const sessions = new Map<SessionId, TestSessionState>();
	const coordinator = new SessionResetCoordinator({
		persistence,
		barrier: buffer,
		persistenceWriteTimeout: timeoutMs,
		sessions,
		createSessionState: (owner) => ({ owner }),
		holdReplacementSlot: () => FREE_SLOT,
		logger,
	});
	const harness = { coordinator, persistence, buffer, sessions, warn };
	deadlineHarnesses.add(harness);
	return harness;
}

function track(promise: Promise<unknown>): () => Outcome {
	let outcome: Outcome = { status: 'pending' };
	promise.then(
		() => {
			outcome = { status: 'fulfilled' };
		},
		(reason: unknown) => {
			outcome = { status: 'rejected', reason };
		}
	);
	return () => outcome;
}

function reasonOf(outcome: Outcome): unknown {
	return outcome.status === 'rejected' ? outcome.reason : undefined;
}

function thought(sessionId: SessionId, thoughtNumber: number): ThoughtData {
	return createTestThought({
		id: `${sessionId}-${thoughtNumber}`,
		thought_number: thoughtNumber,
		session_id: sessionId,
	});
}

const FLUSH_MS = 100;

/**
 * Retains a failed write for SESSION_A, starts its reset with the clear held, then makes the
 * backend healthy, accepts a write for SESSION_B and starts the flush timer.
 *
 * @returns The reset outcome and the thought attempts made before the clear started.
 */
async function holdClearBehindRetainedFailure(
	harness: DeadlineHarness
): Promise<{ readonly reset: () => Outcome; readonly attemptsAtClear: number }> {
	harness.persistence.down = true;
	harness.buffer.bufferThought(SESSION_A, thought(SESSION_A, 1));
	await harness.buffer.drain().catch(() => undefined);
	harness.persistence.holdClears = true;
	const reset = track(harness.coordinator.resetSession(SESSION_A, 'owner-a'));
	await advanceTimeAsync(0);
	const attemptsAtClear = harness.persistence.thoughtAttempts;
	harness.persistence.down = false;
	harness.buffer.bufferThought(SESSION_B, thought(SESSION_B, 1));
	harness.buffer.startFlushTimer();
	return { reset, attemptsAtClear };
}

/**
 * Makes SESSION_A's first write attempt reject, so its retry delay is running, then starts a
 * reset of SESSION_B whose clear is held.
 */
async function holdClearDuringRetryDelay(
	harness: DeadlineHarness
): Promise<{ readonly drained: () => Outcome; readonly reset: () => Outcome }> {
	harness.persistence.down = true;
	harness.buffer.bufferThought(SESSION_A, thought(SESSION_A, 1));
	const drained = track(harness.buffer.drain());
	await advanceTimeAsync(0);
	harness.persistence.holdClears = true;
	const reset = track(harness.coordinator.resetSession(SESSION_B, 'owner-b'));
	await advanceTimeAsync(0);
	return { drained, reset };
}

const hungClears = [
	{
		clear: 'clearSession',
		reset: (harness: DeadlineHarness, clearAux: () => void) =>
			harness.coordinator.resetSession(SESSION_A, 'owner-a', clearAux),
		call: { kind: 'clearSession', sessionId: SESSION_A },
		quarantine: { globalQuarantined: false, quarantinedSessionCount: 1 },
	},
	{
		clear: 'clearAll',
		reset: (harness: DeadlineHarness, clearAux: () => void) =>
			harness.coordinator.resetAll(clearAux),
		call: { kind: 'clearAll' },
		quarantine: { globalQuarantined: true, quarantinedSessionCount: 0 },
	},
] as const;

describe('SessionResetCoordinator clear deadline', () => {
	beforeEach(() => {
		useFakeTimers();
	});

	afterEach(async () => {
		for (const { buffer, persistence } of deadlineHarnesses) {
			buffer.stopFlushTimer();
			persistence.holdWrites = false;
			persistence.holdClears = false;
			while (persistence.heldCallCount > 0) persistence.releaseHeldCall();
		}
		await advanceTimeAsync(0);
		deadlineHarnesses.clear();
		vi.clearAllTimers();
		useRealTimers();
	});

	it.each(hungClears)(
		'fails the reset at the deadline when $clear never settles and keeps live state',
		async ({ reset, call, quarantine }) => {
			// Given
			const harness = createDeadlineHarness(TIMEOUT_MS);
			const original = { owner: 'owner-a' };
			harness.sessions.set(SESSION_A, original);
			harness.persistence.holdClears = true;
			const clearAux = vi.fn();

			// When
			const outcome = track(reset(harness, clearAux));
			await advanceTimeAsync(TIMEOUT_MS - 1);
			const beforeDeadline = outcome();
			await advanceTimeAsync(1);
			const atDeadline = outcome();
			harness.persistence.releaseHeldCall(new Error('late clear failure'));
			await advanceTimeAsync(0);

			// Then
			expect(beforeDeadline.status).toBe('pending');
			const reason = atDeadline.status === 'rejected' ? atDeadline.reason : undefined;
			expect(reason).toBeInstanceOf(PersistenceWriteTimeoutError);
			expect(reason).toMatchObject({
				code: 'PERSISTENCE_WRITE_TIMEOUT',
				timeoutMs: TIMEOUT_MS,
				call,
			});
			expect(harness.buffer.getBacklogView()).toMatchObject(quarantine);
			expect(harness.sessions.get(SESSION_A)).toBe(original);
			expect(clearAux).not.toHaveBeenCalled();
			expect(harness.persistence.clearCalls).toBe(1);
			expect(harness.warn).toHaveBeenCalledTimes(1);
		}
	);

	it.each(hungClears)(
		'sends no second $clear while the timed-out one is pending and clears again once it settles',
		async ({ reset, call }) => {
			// Given
			const harness = createDeadlineHarness(TIMEOUT_MS);
			harness.sessions.set(SESSION_A, { owner: 'owner-a' });
			harness.persistence.holdClears = true;
			const first = track(reset(harness, () => undefined));
			await advanceTimeAsync(TIMEOUT_MS);

			// When
			const retry = track(reset(harness, () => undefined));
			await advanceTimeAsync(0);
			const clearsWhilePending = harness.persistence.clearCalls;
			harness.persistence.holdClears = false;
			harness.persistence.releaseHeldCall();
			await advanceTimeAsync(0);
			const afterSettle = track(reset(harness, () => undefined));
			await advanceTimeAsync(0);

			// Then
			expect(reasonOf(first())).toMatchObject({ code: 'PERSISTENCE_WRITE_TIMEOUT', call });
			expect(reasonOf(retry())).toBeInstanceOf(PersistenceWriteTimeoutError);
			expect(reasonOf(retry())).toMatchObject({ call });
			expect(clearsWhilePending).toBe(1);
			expect(afterSettle().status).toBe('fulfilled');
			expect(harness.persistence.clearCalls).toBe(2);
			expect(harness.buffer.getBacklogView()).toMatchObject({
				globalQuarantined: false,
				quarantinedSessionCount: 0,
			});
		}
	);

	it.each([
		{ late: 'success', failure: undefined },
		{ late: 'failure', failure: new Error('late clear failure') },
	])(
		'keeps the gate closed until a timed-out clear settles and the reset failed after a late $late',
		async ({ failure }) => {
			// Given
			const harness = createDeadlineHarness(TIMEOUT_MS);
			const original = { owner: 'owner-a' };
			harness.sessions.set(SESSION_A, original);
			harness.persistence.holdClears = true;
			const clearAux = vi.fn();
			const reset = track(harness.coordinator.resetSession(SESSION_A, 'owner-a', clearAux));
			await advanceTimeAsync(TIMEOUT_MS);

			// When
			const drainWhilePending = track(harness.buffer.drain());
			await advanceTimeAsync(0);
			harness.persistence.releaseHeldCall(failure);
			await advanceTimeAsync(0);
			const drainAfterSettle = track(harness.buffer.drain());
			await advanceTimeAsync(0);

			// Then
			expect(reasonOf(reset())).toBeInstanceOf(PersistenceWriteTimeoutError);
			expect(reasonOf(drainWhilePending())).toBe(reasonOf(reset()));
			expect(drainAfterSettle().status).toBe('fulfilled');
			expect(harness.buffer.getBacklogView().quarantinedSessionCount).toBe(1);
			expect(harness.buffer.sessionEvictionState(SESSION_A)).toBe('failed');
			expect(harness.sessions.get(SESSION_A)).toBe(original);
			expect(clearAux).not.toHaveBeenCalled();
		}
	);

	it('reports the oldest stall while a write and a clear are both pending and reopens after both', async () => {
		// Given
		const harness = createDeadlineHarness(TIMEOUT_MS);
		harness.persistence.holdWrites = true;
		harness.persistence.holdClears = true;
		harness.buffer.bufferThought(SESSION_B, thought(SESSION_B, 1));
		void harness.buffer.drain().catch(() => undefined);
		await advanceTimeAsync(0);
		const reset = track(harness.coordinator.resetSession(SESSION_A, 'owner-a'));
		await advanceTimeAsync(TIMEOUT_MS);

		// When
		const withBoth = track(harness.buffer.drain());
		await advanceTimeAsync(0);
		harness.persistence.holdWrites = false;
		harness.persistence.releaseHeldCall();
		await advanceTimeAsync(0);
		const withClear = track(harness.buffer.drain());
		await advanceTimeAsync(0);
		harness.persistence.releaseHeldCall();
		await advanceTimeAsync(0);
		const withNone = track(harness.buffer.drain());
		await advanceTimeAsync(0);

		// Then
		expect(harness.persistence.clearCalls).toBe(1);
		expect(reasonOf(reset())).toMatchObject({ call: { kind: 'clearSession' } });
		expect(reasonOf(withBoth())).toMatchObject({ call: { kind: 'work', sessionId: SESSION_B } });
		expect(reasonOf(withClear())).toBe(reasonOf(reset()));
		expect(withNone().status).toBe('fulfilled');
		expect(await harness.persistence.loadHistoryForSession(SESSION_B)).toHaveLength(1);
	});

	it.each([
		{ clear: 'clearSession', otherSession: 'fulfilled' },
		{ clear: 'clearAll', otherSession: 'rejected' },
	] as const)(
		'rejects drainSession for every session a pending $clear stall belongs to',
		async ({ clear, otherSession }) => {
			// Given
			const harness = createDeadlineHarness(TIMEOUT_MS);
			harness.persistence.holdClears = true;
			const reset = track(
				clear === 'clearSession'
					? harness.coordinator.resetSession(SESSION_A, 'owner-a')
					: harness.coordinator.resetAll()
			);
			await advanceTimeAsync(TIMEOUT_MS);

			// When
			const resetSession = track(harness.buffer.drainSession(SESSION_A));
			const other = track(harness.buffer.drainSession(SESSION_B));
			await advanceTimeAsync(0);

			// Then
			expect(reasonOf(resetSession())).toBe(reasonOf(reset()));
			expect(other().status).toBe(otherSession);
		}
	);

	it('dispatches no write while a reset clear is held, even a due retry of the reset session', async () => {
		// Given
		const harness = createDeadlineHarness(undefined, FLUSH_MS);
		const { reset, attemptsAtClear } = await holdClearBehindRetainedFailure(harness);

		// When
		await advanceTimeAsync(20 * FLUSH_MS);
		const attemptsWhileHeld = harness.persistence.thoughtAttempts;
		const drainWhileHeld = track(harness.buffer.drain());
		await advanceTimeAsync(FLUSH_MS);
		const drainStatusWhileHeld = drainWhileHeld().status;
		harness.persistence.releaseHeldCall();
		await advanceTimeAsync(FLUSH_MS);

		// Then
		expect(harness.persistence.clearCalls).toBe(1);
		expect(attemptsWhileHeld).toBe(attemptsAtClear);
		expect(drainStatusWhileHeld).toBe('pending');
		expect(reset().status).toBe('fulfilled');
		expect(drainWhileHeld().status).toBe('fulfilled');
		expect(await harness.persistence.loadHistoryForSession(SESSION_A)).toHaveLength(0);
		expect(await harness.persistence.loadHistoryForSession(SESSION_B)).toHaveLength(1);
		expect(harness.persistence.maxConcurrentCalls).toBe(1);
	});

	it('keeps dispatch held from the start of a clear until its timed-out call settles', async () => {
		// Given
		const harness = createDeadlineHarness(TIMEOUT_MS, FLUSH_MS);
		const { reset, attemptsAtClear } = await holdClearBehindRetainedFailure(harness);

		// When
		await advanceTimeAsync(TIMEOUT_MS - 1);
		const attemptsBeforeDeadline = harness.persistence.thoughtAttempts;
		await advanceTimeAsync(10 * FLUSH_MS);
		const attemptsWhileStalled = harness.persistence.thoughtAttempts;
		harness.persistence.releaseHeldCall();
		await advanceTimeAsync(FLUSH_MS);

		// Then
		expect(reasonOf(reset())).toMatchObject({ call: { kind: 'clearSession' } });
		expect(attemptsBeforeDeadline).toBe(attemptsAtClear);
		expect(attemptsWhileStalled).toBe(attemptsAtClear);
		expect(await harness.persistence.loadHistoryForSession(SESSION_B)).toHaveLength(1);
		expect(harness.persistence.maxConcurrentCalls).toBe(1);
	});

	it('starts one reset clear at a time when two sessions reset together', async () => {
		// Given
		const harness = createDeadlineHarness(undefined);
		harness.persistence.holdClears = true;

		// When
		const resetA = track(harness.coordinator.resetSession(SESSION_A, 'owner-a'));
		const resetB = track(harness.coordinator.resetSession(SESSION_B, 'owner-b'));
		await advanceTimeAsync(0);
		const clearsWhileFirstHeld = harness.persistence.clearCalls;
		harness.persistence.releaseHeldCall();
		await advanceTimeAsync(0);
		const clearsAfterFirst = harness.persistence.clearCalls;
		harness.persistence.releaseHeldCall();
		await advanceTimeAsync(0);

		// Then
		expect(clearsWhileFirstHeld).toBe(1);
		expect(clearsAfterFirst).toBe(2);
		expect(resetA().status).toBe('fulfilled');
		expect(resetB().status).toBe('fulfilled');
		expect(harness.persistence.maxConcurrentCalls).toBe(1);
	});

	it('rejects a drain that waited for a clear with that clear once it times out', async () => {
		// Given
		const harness = createDeadlineHarness(TIMEOUT_MS);
		harness.persistence.holdClears = true;
		const reset = track(harness.coordinator.resetSession(SESSION_A, 'owner-a'));
		await advanceTimeAsync(0);
		harness.buffer.bufferThought(SESSION_B, thought(SESSION_B, 1));

		// When
		const drained = track(harness.buffer.drain());
		await advanceTimeAsync(TIMEOUT_MS);

		// Then
		expect(reasonOf(reset())).toBeInstanceOf(PersistenceWriteTimeoutError);
		expect(reasonOf(drained())).toBe(reasonOf(reset()));
		expect(harness.persistence.thoughtAttempts).toBe(0);
	});

	it('waits for a held clear and replaces live state when no deadline is configured', async () => {
		// Given
		const harness = createDeadlineHarness(undefined);
		const original = { owner: 'owner-a' };
		harness.sessions.set(SESSION_A, original);
		harness.persistence.holdClears = true;

		// When
		const outcome = track(harness.coordinator.resetSession(SESSION_A, 'owner-a'));
		await advanceTimeAsync(100 * TIMEOUT_MS);
		const whileHeld = outcome();
		harness.persistence.releaseHeldCall();
		await advanceTimeAsync(0);

		// Then
		expect(whileHeld.status).toBe('pending');
		expect(outcome().status).toBe('fulfilled');
		expect(harness.sessions.get(SESSION_A)).not.toBe(original);
		expect(harness.buffer.getBacklogView().quarantinedSessionCount).toBe(0);
		expect(harness.warn).not.toHaveBeenCalled();
	});

	it("holds another session's due retry behind a held clear and sends it once the clear ends", async () => {
		// Given
		const harness = createDeadlineHarness(undefined, FLUSH_MS, 3);
		const { drained, reset } = await holdClearDuringRetryDelay(harness);
		const attemptsAtClear = harness.persistence.thoughtAttempts;
		harness.persistence.down = false;

		// When
		await advanceTimeAsync(TIMEOUT_MS);
		const attemptsWhileHeld = harness.persistence.thoughtAttempts;
		const drainedWhileHeld = drained().status;
		harness.persistence.releaseHeldCall();
		await advanceTimeAsync(0);

		// Then
		expect(attemptsAtClear).toBe(1);
		expect(attemptsWhileHeld).toBe(1);
		expect(drainedWhileHeld).toBe('pending');
		expect(reset().status).toBe('fulfilled');
		expect(drained().status).toBe('fulfilled');
		expect(harness.persistence.thoughtAttempts).toBe(2);
		expect(await harness.persistence.loadHistoryForSession(SESSION_A)).toHaveLength(1);
		expect(harness.persistence.maxConcurrentCalls).toBe(1);
	});

	it('sends a retry that waited on a clear before a reset queued behind that clear starts its own', async () => {
		// Given
		const harness = createDeadlineHarness(undefined, FLUSH_MS, 3);
		const { drained } = await holdClearDuringRetryDelay(harness);
		await advanceTimeAsync(TIMEOUT_MS);
		const queuedReset = track(harness.coordinator.resetSession(SESSION_C, 'owner-c'));
		await advanceTimeAsync(0);
		harness.persistence.down = false;

		// When
		harness.persistence.releaseHeldCall();
		await advanceTimeAsync(0);
		const attemptsAfterFirstClear = harness.persistence.thoughtAttempts;
		const clearsAfterFirstClear = harness.persistence.clearCalls;
		harness.persistence.releaseHeldCall();
		await advanceTimeAsync(0);

		// Then
		expect(attemptsAfterFirstClear).toBe(2);
		expect(clearsAfterFirstClear).toBe(2);
		expect(harness.persistence.writesStartedDuringClear).toBe(0);
		expect(drained().status).toBe('fulfilled');
		expect(queuedReset().status).toBe('fulfilled');
		expect(await harness.persistence.loadHistoryForSession(SESSION_A)).toHaveLength(1);
	});

	it('keeps a due retry waiting while a reset queued before it runs its clear', async () => {
		// Given
		const harness = createDeadlineHarness(undefined, FLUSH_MS, 3);
		const { drained } = await holdClearDuringRetryDelay(harness);
		const queuedReset = track(harness.coordinator.resetSession(SESSION_C, 'owner-c'));
		await advanceTimeAsync(0);
		await advanceTimeAsync(TIMEOUT_MS);
		harness.persistence.down = false;

		// When
		harness.persistence.releaseHeldCall();
		await advanceTimeAsync(0);
		const attemptsWhileSecondHeld = harness.persistence.thoughtAttempts;
		const clearsWhileSecondHeld = harness.persistence.clearCalls;
		harness.persistence.releaseHeldCall();
		await advanceTimeAsync(0);

		// Then
		expect(attemptsWhileSecondHeld).toBe(1);
		expect(clearsWhileSecondHeld).toBe(2);
		expect(harness.persistence.thoughtAttempts).toBe(2);
		expect(harness.persistence.writesStartedDuringClear).toBe(0);
		expect(harness.persistence.maxConcurrentCalls).toBe(1);
		expect(drained().status).toBe('fulfilled');
		expect(queuedReset().status).toBe('fulfilled');
	});

	it('ends a write whose retry came due behind a clear that timed out, and resends it only after the clear settles', async () => {
		// Given
		const harness = createDeadlineHarness(TIMEOUT_MS, FLUSH_MS, 3);
		const { drained, reset } = await holdClearDuringRetryDelay(harness);

		// When
		await advanceTimeAsync(TIMEOUT_MS);
		const attemptsAtTimeout = harness.persistence.thoughtAttempts;
		await advanceTimeAsync(20 * FLUSH_MS);
		const drainWhileStalled = track(harness.buffer.drain());
		await advanceTimeAsync(0);
		const attemptsWhileStalled = harness.persistence.thoughtAttempts;
		harness.persistence.down = false;
		harness.persistence.holdClears = false;
		harness.persistence.releaseHeldCall();
		await advanceTimeAsync(0);
		const drainAfterSettle = track(harness.buffer.drain());
		await advanceTimeAsync(0);

		// Then
		expect(reasonOf(reset())).toBeInstanceOf(PersistenceWriteTimeoutError);
		expect(reasonOf(drained())).toBeInstanceOf(PersistenceDrainError);
		expect(reasonOf(drained())).toMatchObject({
			failures: [{ sessionId: SESSION_A, attempts: 1, cause: new Error('backend down') }],
		});
		expect(attemptsAtTimeout).toBe(1);
		expect(attemptsWhileStalled).toBe(1);
		expect(reasonOf(drainWhileStalled())).toBe(reasonOf(reset()));
		expect(drainAfterSettle().status).toBe('fulfilled');
		expect(harness.persistence.thoughtAttempts).toBe(2);
		expect(await harness.persistence.loadHistoryForSession(SESSION_A)).toHaveLength(1);
		expect(harness.persistence.maxConcurrentCalls).toBe(1);
	});
});

describe('reset slot held across the delete', () => {
	const ABSENT = asSessionId('absent');
	const LIVE = asSessionId('live');
	const refused = expect.objectContaining({ code: 'MAX_SESSIONS_REACHED' });
	const openHistories = new Set<HistoryManager>();
	/** Lets held clears and held session work settle, so that a failed test can still shut down. */
	const releases = new Set<() => void>();

	afterEach(async () => {
		vi.restoreAllMocks();
		useRealTimers();
		for (const release of releases) release();
		releases.clear();
		const histories = [...openHistories];
		openHistories.clear();
		for (const history of histories) await history.shutdown();
	});

	function slotHarness(config: HistoryManagerConfig = {}) {
		const backend = new MemoryPersistence();
		const harness = expiryHarness({ persistence: backend, maxSessionsPerOwner: 1, ...config });
		openHistories.add(harness.history);
		return { ...harness, backend };
	}

	/** Holds the next `clearSession` until `finish` is called; only then does it delete. */
	function holdClear(backend: MemoryPersistence) {
		const started = Promise.withResolvers<void>();
		const settled = Promise.withResolvers<void>();
		const deleteSession = backend.clearSession.bind(backend);
		const clear = vi.spyOn(backend, 'clearSession').mockImplementationOnce(async (sessionId) => {
			started.resolve();
			await settled.promise;
			await deleteSession(sessionId);
		});
		releases.add(settled.resolve);
		return { clear, started: started.promise, finish: settled.resolve, fail: settled.reject };
	}

	/** Keeps `sessionId` busy with an admitted operation until the returned callback is called. */
	function holdWork(lifecycle: SessionLifecycleCoordinator, sessionId: SessionId): () => void {
		const work = Promise.withResolvers<void>();
		void lifecycle.runOperation(sessionId, () => work.promise);
		releases.add(work.resolve);
		return work.resolve;
	}

	function thrownBy(action: () => void): unknown {
		try {
			action();
		} catch (error) {
			return error;
		}
		return undefined;
	}

	function request(sessionId: SessionId, overrides: Partial<ThoughtData> = {}): ThoughtData {
		return createTestThought({
			session_id: sessionId,
			id: `request-${sessionId}`,
			thought_number: 4,
			total_thoughts: 20,
			next_thought_needed: true,
			...overrides,
		});
	}

	type Harness = ReturnType<typeof slotHarness>;
	async function processed(harness: Harness, thoughtInput: ThoughtData): Promise<void> {
		const result = await harness.processor.process(thoughtInput);
		if (result.isError === true) throw responseBody(result);
	}

	const resets: readonly (readonly [name: string, reset: (harness: Harness) => Promise<void>])[] = [
		['history.resetSession', async ({ history }) => await history.resetSession(ABSENT)],
		['processor.resetSession', async ({ processor }) => await processor.resetSession(ABSENT)],
		[
			'reset_state: true',
			async (harness) => await processed(harness, request(ABSENT, { reset_state: true })),
		],
	];

	it.each(resets)(
		'%s ends open and empty when others try to fill the owner limit during its delete',
		async (_name, reset) => {
			// Given: one of two places is taken by a session with work in progress.
			const harness = slotHarness({ maxSessionsPerOwner: 2 });
			const { history, lifecycle, backend } = harness;
			await backend.saveThoughtForSession(ABSENT, request(ABSENT, { id: asThoughtId('stored') }));
			owned('alice', () => seed(history, LIVE));
			await history.drainSession(LIVE);
			holdWork(lifecycle, LIVE);
			const clear = holdClear(backend);

			// When
			const resetting = owned('alice', () => reset(harness));
			await clear.started;
			const filler = asSessionId('filler');
			const added = thrownBy(() => owned('alice', () => seed(history, filler)));
			const processing = await owned('alice', () =>
				harness.processor.process(request(asSessionId('processed-filler')))
			);
			const ofBob = thrownBy(() => owned('bob', () => seed(history, asSessionId('of-bob'))));
			clear.finish();

			// Then
			await expect(resetting).resolves.toBeUndefined();
			expect(added).toEqual(refused);
			expect(responseBody(processing)).toEqual(refused);
			expect(ofBob).toBeUndefined();
			expect(history.getSessionIds()).toEqual([LIVE, 'of-bob', ABSENT]);
			expect(lifecycle.phaseFor(ABSENT)).toBe('open');
			expect(await backend.loadHistoryForSession(ABSENT)).not.toContainEqual(
				expect.objectContaining({ id: 'stored' })
			);
			expect(history.getHistory(ABSENT).map((entry) => entry.id)).not.toContain('stored');
			owned('alice', () => history.addThought(request(ABSENT, { id: asThoughtId('after-reset') })));
			expect(history.getHistory(ABSENT).at(-1)?.id).toBe('after-reset');
		}
	);

	it('ends open and empty when others try to fill the global limit during its delete', async () => {
		// Given: 99 of 100 places are taken by sessions with work in progress.
		const { history, lifecycle, backend } = slotHarness();
		for (let index = 0; index < 99; index++) {
			seed(history, asSessionId(`busy-${index}`));
			holdWork(lifecycle, asSessionId(`busy-${index}`));
		}
		const clear = holdClear(backend);

		// When
		const resetting = history.resetSession(ABSENT);
		await clear.started;
		const added = thrownBy(() => seed(history, asSessionId('filler')));
		clear.finish();

		// Then
		await expect(resetting).resolves.toBeUndefined();
		expect(added).toEqual(refused);
		expect(history.getSessionCount()).toBe(100);
		expect(history.getHistory(ABSENT)).toEqual([]);
		expect(lifecycle.phaseFor(ABSENT)).toBe('open');
	});

	const busyRequests: readonly (readonly [
		name: string,
		run: (harness: Harness) => Promise<void> | void,
	])[] = [
		['addThought', ({ history }) => history.addThought(request(LIVE))],
		['a processed thought', async (harness) => await processed(harness, request(LIVE))],
		[
			'reset_state: true',
			async (harness) => await processed(harness, request(LIVE, { reset_state: true })),
		],
		['processor.resetSession', async ({ processor }) => await processor.resetSession(LIVE)],
		['history.resetSession', async ({ history }) => await history.resetSession(LIVE)],
		[
			'registerBranch that drops a stored branch',
			({ history }) => history.registerBranch(LIVE, asBranchId('second')),
		],
	];

	it.each(busyRequests)(
		'refuses %s on the only session the reset can still evict',
		async (_name, run) => {
			// Given
			const harness = slotHarness({ maxBranches: 1 });
			const { history, lifecycle, backend } = harness;
			const branched = { id: asThoughtId('branched'), branch_id: asBranchId('first') };
			owned('alice', () => seed(history, LIVE));
			owned('alice', () =>
				history.addThought(request(LIVE, { ...branched, branch_from_thought: 3 }))
			);
			await history.drainSession(LIVE);
			const clear = holdClear(backend);
			const resetting = owned('alice', () => harness.history.resetSession(ABSENT));
			await clear.started;

			// When
			const outcome = owned('alice', async () => await run(harness));

			// Then
			await expect(outcome).rejects.toEqual(refused);
			expect(lifecycle.phaseFor(LIVE)).toBe('open');
			expect(owned('alice', () => history.getBranchIds(LIVE))).toEqual(['first']);
			expect(owned('alice', () => history.getHistoryLength(LIVE))).toBe(2);
			expect(clear.clear).toHaveBeenCalledOnce();
			clear.finish();
			await resetting;
			expect(history.getSessionIds()).toEqual([ABSENT]);
		}
	);

	it('refuses a branch for a missing session that already has work in flight', async () => {
		// Given
		const harness = slotHarness();
		const { history, lifecycle, backend } = harness;
		const starting = asSessionId('starting');
		const clear = holdClear(backend);
		const resetting = owned('alice', () => history.resetSession(ABSENT));
		await clear.started;
		holdWork(lifecycle, starting);

		// When
		const direct = thrownBy(() =>
			owned('alice', () => history.registerBranch(starting, asBranchId('named')))
		);
		const processing = await owned('alice', () =>
			harness.processor.process(
				request(starting, { register_branch_id: 'named' } as Partial<ThoughtData>)
			)
		);
		clear.finish();

		// Then
		await expect(resetting).resolves.toBeUndefined();
		expect(direct).toEqual(refused);
		expect(responseBody(processing)).toEqual(refused);
		expect(history.getSessionIds()).toEqual([ABSENT]);
	});

	it('lets a session work during the delete while another one can still be evicted', async () => {
		// Given
		const { history, backend } = slotHarness({ maxSessionsPerOwner: 2 });
		const spare = asSessionId('spare');
		owned('alice', () => seed(history, LIVE));
		owned('alice', () => seed(history, spare));
		await history.drainSession(LIVE);
		const clear = holdClear(backend);
		const resetting = owned('alice', () => history.resetSession(ABSENT));
		await clear.started;

		// When
		owned('alice', () => history.addThought(request(LIVE)));
		expect(() => owned('alice', () => history.addThought(request(spare)))).toThrowError(refused);
		clear.finish();
		await resetting;

		// Then
		expect(history.getSessionIds()).toEqual([LIVE, ABSENT]);
		expect(history.getHistoryLength(LIVE)).toBe(2);
	});

	it('holds a place for a restored session too, whose replacement counts as a live one', async () => {
		// Given: 99 of 100 places are taken, and a restored session counts for none of them.
		useFakeTimers();
		const restored = asSessionId('restored');
		const { history, processor, lifecycle, backend } = slotHarness();
		await backend.saveThoughtForSession(restored, request(restored));
		await history.loadFromPersistence();
		for (let index = 0; index < 99; index++) {
			seed(history, asSessionId(`busy-${index}`));
			holdWork(lifecycle, asSessionId(`busy-${index}`));
		}
		const clear = holdClear(backend);

		// When
		const replacing = processor.process(request(restored, { reset_state: true }));
		await clear.started;
		const second = track(history.resetSession(ABSENT));
		await advanceTimeAsync(0);
		clear.finish();
		const replaced = await replacing;
		await advanceTimeAsync(0);

		// Then
		expect(replaced.isError).not.toBe(true);
		expect(reasonOf(second())).toEqual(refused);
		expect(clear.clear).toHaveBeenCalledExactlyOnceWith(restored);
		expect(history.getSessionCount()).toBe(100);
	});

	it('refuses a second reset without a place of its own before it deletes anything', async () => {
		// Given
		const { history, backend } = slotHarness();
		owned('alice', () => seed(history, LIVE));
		await history.drainSession(LIVE);
		const clear = holdClear(backend);
		const first = owned('alice', () => history.resetSession(ABSENT));
		await clear.started;

		// When
		const second = owned('alice', () => history.resetSession('also-absent'));

		// Then
		await expect(second).rejects.toEqual(refused);
		clear.finish();
		await first;
		expect(clear.clear).toHaveBeenCalledExactlyOnceWith(ABSENT);
		expect(history.getSessionIds()).toEqual([ABSENT]);
	});

	it('refuses to bind a busy shared session to the owner whose place the reset holds', async () => {
		// Given
		const { history, lifecycle, backend } = slotHarness();
		seed(history, LIVE);
		await history.drainSession(LIVE);
		holdWork(lifecycle, LIVE);
		const clear = holdClear(backend);
		const resetting = owned('alice', () => history.resetSession(ABSENT));
		await clear.started;

		// When
		expect(() => owned('alice', () => history.getHistory(LIVE))).toThrowError(refused);

		// Then
		expect(history.getHistoryLength(LIVE)).toBe(1);
		clear.finish();
		await resetting;
		expect(history.getSessionIds()).toEqual([LIVE, ABSENT]);
		expect(() => owned('bob', () => history.getHistory(LIVE))).not.toThrow();
	});

	it.each([
		['resetAll', (history: HistoryManager) => history.resetAll()],
		['shutdown', (history: HistoryManager) => history.shutdown()],
	])('finishes when %s closes admission during the delete', async (_name, close) => {
		// Given
		const { history, backend } = slotHarness();
		owned('alice', () => seed(history, LIVE));
		await history.drainSession(LIVE);
		const clear = holdClear(backend);
		const resetting = owned('alice', () => history.resetSession(ABSENT));
		await clear.started;

		// When
		const closing = close(history);
		clear.finish();

		// Then
		await expect(resetting).resolves.toBeUndefined();
		await expect(closing).resolves.toBeUndefined();
		expect(history.getSessionIds()).toEqual([]);
	});

	it('gives the whole capacity back after a success and after a failed clear', async () => {
		// Given
		const { history, backend } = slotHarness();
		const next = asSessionId('next');

		// When
		const failing = holdClear(backend);
		const failed = owned('alice', () => history.resetSession(ABSENT));
		await failing.started;
		failing.fail(new Error('clear failed'));
		await expect(failed).rejects.toThrow('clear failed');
		owned('alice', () => seed(history, next));
		await history.drainSession(next);
		await owned('alice', () => history.resetSession(ABSENT));

		// Then
		expect(history.getSessionIds()).toEqual([ABSENT]);
		owned('alice', () => seed(history, asSessionId('another')));
		expect(history.getSessionIds()).toEqual(['another']);
	});

	it('gives the whole capacity back after a timed-out clear and a refused barrier', async () => {
		// Given
		useFakeTimers();
		const { history, backend } = slotHarness({ persistenceWriteTimeout: TIMEOUT_MS });
		const clear = holdClear(backend);

		// When
		const timedOut = track(owned('alice', () => history.resetSession(ABSENT)));
		await advanceTimeAsync(TIMEOUT_MS);
		const barred = track(owned('alice', () => history.resetSession('also-absent')));
		await advanceTimeAsync(0);

		// Then
		expect(reasonOf(timedOut())).toBeInstanceOf(PersistenceWriteTimeoutError);
		expect(reasonOf(barred())).toBeInstanceOf(PersistenceWriteTimeoutError);
		expect(clear.clear).toHaveBeenCalledOnce();
		owned('alice', () => seed(history, asSessionId('next')));
		expect(history.getSessionIds()).toEqual(['next']);
		clear.finish();
		await advanceTimeAsync(0);
	});

	it('gives the slot up when a shutdown stops waiting for a clear that never settles', async () => {
		// Given
		useFakeTimers();
		const { history, lifecycle, backend } = slotHarness();
		const slots = (history as unknown as { _sessionManager: SessionManager<SessionLike> })
			._sessionManager;
		const clear = holdClear(backend);
		const resetting = track(owned('alice', () => history.resetSession(ABSENT)));
		await advanceTimeAsync(0);
		const heldDuringDelete = slots.heldSlotCount;

		// When
		const stopped = track(
			lifecycle.shutdown(() => history.shutdownWithinLifecycle(TIMEOUT_MS), {
				idleTimeoutMs: TIMEOUT_MS,
			})
		);
		await advanceTimeAsync(2 * TIMEOUT_MS);
		const heldAfterShutdown = slots.heldSlotCount;
		const whileAbandoned = resetting();
		clear.finish();
		await advanceTimeAsync(0);

		// Then
		expect(heldDuringDelete).toBe(1);
		expect(stopped().status).toBe('rejected');
		expect(whileAbandoned.status).toBe('pending');
		expect(heldAfterShutdown).toBe(0);
		expect(reasonOf(resetting())).toMatchObject({ code: 'SESSION_LIFECYCLE_CLOSED' });
		expect(slots.heldSlotCount).toBe(0);
		expect(history.getSessionIds()).toEqual([]);
		openHistories.clear();
	});
});
