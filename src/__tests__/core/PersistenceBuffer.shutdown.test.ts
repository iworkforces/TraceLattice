import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SessionId } from '../../contracts/ids.js';
import { PersistenceBuffer, type PersistenceYield } from '../../core/PersistenceBuffer.js';
import { SessionLifecycleClosedError } from '../../core/SessionErrors.js';
import type { ThoughtData } from '../../core/thought.js';
import { ServerStopTimeoutError } from '../../errors.js';
import { createTestSessionId, createTestThought } from '../helpers/factories.js';
import { StallingPersistence } from '../helpers/StallingPersistence.js';
import { advanceTimeAsync, useFakeTimers, useRealTimers } from '../helpers/timers.js';

const WRITE_TIMEOUT_MS = 1000;
const FLUSH_BOUND_MS = 400;
const A = createTestSessionId('shutdown-a');
const B = createTestSessionId('shutdown-b');

type Outcome =
	| { readonly status: 'pending' }
	| { readonly status: 'fulfilled' }
	| { readonly status: 'rejected'; readonly reason: unknown };

type Harness = { readonly persistence: StallingPersistence; readonly buffer: PersistenceBuffer };

const harnesses = new Set<Harness>();

function createHarness(
	options: {
		readonly writeTimeout?: number;
		readonly bufferSize?: number;
		readonly maxRetries?: number;
		readonly yieldTurn?: PersistenceYield;
	} = {}
): Harness {
	const persistence = new StallingPersistence();
	const buffer = new PersistenceBuffer({
		persistence,
		bufferSize: options.bufferSize ?? 100,
		flushInterval: 60_000,
		maxRetries: options.maxRetries ?? 0,
		writeTimeout: options.writeTimeout,
		yieldTurn: options.yieldTurn,
	});
	const harness = { persistence, buffer };
	harnesses.add(harness);
	return harness;
}

function thought(sessionId: SessionId, thoughtNumber: number): ThoughtData {
	return createTestThought({
		id: `${sessionId}-${thoughtNumber}`,
		thought_number: thoughtNumber,
		session_id: sessionId,
	});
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

beforeEach(() => {
	useFakeTimers();
});

afterEach(async () => {
	for (const { persistence } of harnesses) {
		persistence.holdWrites = false;
		while (persistence.heldCallCount > 0) persistence.releaseHeldCall();
	}
	await advanceTimeAsync(0);
	harnesses.clear();
	vi.clearAllTimers();
	useRealTimers();
});

describe('PersistenceBuffer shutdown seal', () => {
	it('refuses buffering, size triggers and barriers once sealed without touching the queue', async () => {
		// Given
		const { persistence, buffer } = createHarness({ bufferSize: 1 });
		await buffer.closeForShutdown();

		// When
		const buffered = (): void => buffer.bufferThought(A, thought(A, 1));
		const barrier = track(buffer.withSessionBarrier(A, async () => undefined));
		await advanceTimeAsync(0);

		// Then
		expect(buffered).toThrow(SessionLifecycleClosedError);
		expect(buffered).toThrow(expect.objectContaining({ phase: 'shutting_down', sessionId: A }));
		expect(() => buffer.assertThoughtBacklogAvailable(A)).toThrow(SessionLifecycleClosedError);
		expect(reasonOf(barrier())).toBeInstanceOf(SessionLifecycleClosedError);
		expect(buffer.pendingThoughtCount).toBe(0);
		expect(buffer.isFlushing).toBe(false);
		expect(persistence.thoughtAttempts).toBe(0);
	});

	it('rejects at the flush bound with the pending count and dispatches nothing afterwards', async () => {
		// Given
		const { persistence, buffer } = createHarness({ writeTimeout: WRITE_TIMEOUT_MS });
		persistence.holdWrites = true;
		buffer.bufferThought(A, thought(A, 1));
		buffer.bufferThought(B, thought(B, 1));

		// When
		const closed = track(buffer.closeForShutdown(FLUSH_BOUND_MS));
		await advanceTimeAsync(FLUSH_BOUND_MS - 1);
		const beforeBound = closed();
		await advanceTimeAsync(1);

		// Then
		expect(beforeBound).toEqual({ status: 'pending' });
		const reason = reasonOf(closed());
		expect(reason).toBeInstanceOf(ServerStopTimeoutError);
		expect(reason).toMatchObject({
			code: 'SERVER_STOP_TIMEOUT',
			phase: 'flush',
			timeoutMs: FLUSH_BOUND_MS,
			pending: 2,
		});
		persistence.releaseHeldCall();
		await advanceTimeAsync(WRITE_TIMEOUT_MS);
		expect(persistence.thoughtAttempts).toBe(1);
		expect(buffer.pendingThoughtCount).toBe(1);
		expect(buffer.isFlushing).toBe(false);
		expect(vi.getTimerCount()).toBe(0);
	});

	it('never settles a generation stopped by the seal as a success for unsent work', async () => {
		// Given
		const { persistence, buffer } = createHarness({ writeTimeout: WRITE_TIMEOUT_MS });
		persistence.holdWrites = true;
		buffer.bufferThought(A, thought(A, 1));
		buffer.bufferThought(B, thought(B, 1));
		const abandoned = track(buffer.drain());
		const closed = track(buffer.closeForShutdown(FLUSH_BOUND_MS));
		await advanceTimeAsync(FLUSH_BOUND_MS);

		// When
		persistence.releaseHeldCall();
		await advanceTimeAsync(0);

		// Then
		expect(reasonOf(closed())).toBeInstanceOf(ServerStopTimeoutError);
		expect(reasonOf(abandoned())).toBeInstanceOf(SessionLifecycleClosedError);
		expect(persistence.thoughtAttempts).toBe(1);
		expect(await persistence.loadHistoryForSession(A)).toHaveLength(1);
		expect(await persistence.loadHistoryForSession(B)).toEqual([]);
	});

	it('lets a write that times out after the bound close the gate harmlessly', async () => {
		// Given
		const { persistence, buffer } = createHarness({ writeTimeout: WRITE_TIMEOUT_MS });
		persistence.holdWrites = true;
		buffer.bufferThought(A, thought(A, 1));
		buffer.bufferThought(B, thought(B, 1));
		const closed = track(buffer.closeForShutdown(FLUSH_BOUND_MS));

		// When
		await advanceTimeAsync(WRITE_TIMEOUT_MS);

		// Then
		expect(reasonOf(closed())).toMatchObject({ phase: 'flush', pending: 2 });
		expect(persistence.thoughtAttempts).toBe(1);
		expect(buffer.isFlushing).toBe(false);
		expect(vi.getTimerCount()).toBe(0);
	});

	it('waits without a bound when no timeout is given', async () => {
		// Given
		const { persistence, buffer } = createHarness();
		persistence.holdWrites = true;
		buffer.bufferThought(A, thought(A, 1));
		buffer.bufferThought(B, thought(B, 1));

		// When
		const closed = track(buffer.closeForShutdown());
		await advanceTimeAsync(60_000);
		const whileHeld = closed();
		persistence.holdWrites = false;
		persistence.releaseHeldCall();
		await advanceTimeAsync(0);

		// Then
		expect(whileHeld).toEqual({ status: 'pending' });
		expect(closed()).toEqual({ status: 'fulfilled' });
		expect(persistence.thoughtAttempts).toBe(2);
		expect(buffer.pendingThoughtCount).toBe(0);
	});

	it('resolves a drain that finishes inside the bound and leaves no timer', async () => {
		// Given
		const { persistence, buffer } = createHarness({ writeTimeout: WRITE_TIMEOUT_MS });
		buffer.bufferThought(A, thought(A, 1));

		// When
		await buffer.closeForShutdown(FLUSH_BOUND_MS);

		// Then
		expect(vi.getTimerCount()).toBe(0);
		expect(buffer.pendingThoughtCount).toBe(0);
		expect(await persistence.loadHistoryForSession(A)).toHaveLength(1);
	});

	it('refuses a retry attempt that comes due after the bounded flush settled', async () => {
		// Given
		const { persistence, buffer } = createHarness({ maxRetries: 3 });
		persistence.down = true;
		buffer.bufferThought(A, thought(A, 1));

		// When
		const closed = track(buffer.closeForShutdown(FLUSH_BOUND_MS));
		// The turn after the first attempt ends before the clock moves on.
		await advanceTimeAsync(0);
		await advanceTimeAsync(FLUSH_BOUND_MS);
		const attemptsAtSeal = persistence.thoughtAttempts;
		await advanceTimeAsync(3000);

		// Then
		expect(reasonOf(closed())).toMatchObject({ phase: 'flush' });
		expect(attemptsAtSeal).toBe(2);
		expect(persistence.thoughtAttempts).toBe(attemptsAtSeal);
		expect(buffer.pendingThoughtCount).toBe(1);
		expect(buffer.isFlushing).toBe(false);
		expect(vi.getTimerCount()).toBe(0);
	});

	it('stops a drain of synchronous writes within its bound plus one write', async () => {
		// Given: a write blocks the event loop for 50 ms, so timers fire only in the turn after it
		const writeMs = 50;
		const { persistence, buffer } = createHarness({ yieldTurn: () => advanceTimeAsync(writeMs) });
		const writes = 99;
		for (let n = 1; n <= writes; n += 1) buffer.bufferThought(A, thought(A, n));

		// When
		const abandoned = track(buffer.drain());
		const closed = track(buffer.closeForShutdown(FLUSH_BOUND_MS + writeMs / 2));
		await buffer.drain().catch(() => undefined);

		// Then: the ninth write was under way when the bound of 425 ms passed
		expect(reasonOf(closed())).toBeInstanceOf(ServerStopTimeoutError);
		expect(reasonOf(closed())).toMatchObject({ phase: 'flush', pending: writes - 9 });
		expect(persistence.thoughtAttempts).toBe(9);
		expect(reasonOf(abandoned())).toBeInstanceOf(SessionLifecycleClosedError);
		await advanceTimeAsync(10 * FLUSH_BOUND_MS);
		expect(persistence.thoughtAttempts).toBe(9);
		expect(buffer.isFlushing).toBe(false);
		expect(vi.getTimerCount()).toBe(0);
	});

	it('counts the first write against the bound when it blocks the event loop', async () => {
		// Given: every write keeps the event loop busy for 50 ms before it returns
		const { persistence, buffer } = createHarness({ yieldTurn: () => Promise.resolve() });
		const writes = 99;
		const saveThought = persistence.saveThoughtForSession.bind(persistence);
		vi.spyOn(persistence, 'saveThoughtForSession').mockImplementation((sessionId, value) => {
			vi.advanceTimersByTime(50);
			return saveThought(sessionId, value);
		});
		for (let n = 1; n <= writes; n += 1) buffer.bufferThought(A, thought(A, n));

		// When
		const closed = track(buffer.closeForShutdown(425));
		await buffer.drain().catch(() => undefined);

		// Then: the bound passes in the ninth write, which still counts as pending
		expect(reasonOf(closed())).toMatchObject({ phase: 'flush', pending: writes - 8 });
		expect(persistence.thoughtAttempts).toBe(9);
		expect(vi.getTimerCount()).toBe(0);
	});

	it('ends a retry wait at the flush bound and keeps the write with its real cause', async () => {
		// Given: A is refused once and waits 100 ms and then 500 ms; B is healthy
		const { persistence, buffer } = createHarness({ maxRetries: 3 });
		const saveThought = persistence.saveThoughtForSession.bind(persistence);
		const attempts: SessionId[] = [];
		vi.spyOn(persistence, 'saveThoughtForSession').mockImplementation(async (sessionId, value) => {
			attempts.push(sessionId);
			if (sessionId === A) throw new Error(`refused ${attempts.length}`);
			await saveThought(sessionId, value);
		});
		buffer.bufferThought(A, thought(A, 1));
		buffer.bufferThought(B, thought(B, 1));
		buffer.bufferThought(A, thought(A, 2));
		const abandoned = track(buffer.drain());
		await advanceTimeAsync(0);

		// When
		const closed = track(buffer.closeForShutdown(FLUSH_BOUND_MS));
		await advanceTimeAsync(FLUSH_BOUND_MS - 1);
		const beforeBound = closed();
		await advanceTimeAsync(1);

		// Then
		expect(beforeBound).toEqual({ status: 'pending' });
		expect(reasonOf(closed())).toBeInstanceOf(ServerStopTimeoutError);
		expect(reasonOf(closed())).toMatchObject({ phase: 'flush', pending: 2 });
		const failure = { sessionId: A, attempts: 2, cause: { message: 'refused 3' } };
		expect(buffer['_queue'].currentFailures()).toMatchObject([failure]);
		expect(reasonOf(abandoned())).toMatchObject({ failures: [failure] });
		expect(buffer.isFlushing).toBe(false);
		await advanceTimeAsync(10_000);
		expect(attempts).toEqual([A, B, A]);
		expect(await persistence.loadHistoryForSession(B)).toHaveLength(1);
	});

	it('ends a due retry at the bound even while it waits for a held clear', async () => {
		// Given
		const { persistence, buffer } = createHarness({ maxRetries: 3 });
		persistence.down = true;
		persistence.holdClears = true;
		buffer.bufferThought(A, thought(A, 1));
		const draining = track(buffer.drain());
		await advanceTimeAsync(0);
		const reset = track(buffer.withSessionResetBarrier(B, () => persistence.clearSession(B)));
		await advanceTimeAsync(100);

		// When: the retry has come due behind the clear before the shutdown starts
		const closed = track(buffer.closeForShutdown(FLUSH_BOUND_MS));
		await advanceTimeAsync(FLUSH_BOUND_MS);

		// Then
		const failure = { sessionId: A, attempts: 1, cause: { message: 'backend down' } };
		expect(reasonOf(closed())).toMatchObject({ phase: 'flush', pending: 1 });
		expect(buffer['_queue'].currentFailures()).toMatchObject([failure]);
		persistence.releaseHeldCall();
		await advanceTimeAsync(0);
		expect(reset().status).toBe('fulfilled');
		expect(reasonOf(draining())).toMatchObject({ failures: [failure] });
		expect(persistence.thoughtAttempts).toBe(1);
	});

	it('refuses a reset clear that waited behind another clear across the seal', async () => {
		// Given
		const { persistence, buffer } = createHarness();
		persistence.holdClears = true;
		const clearOf = (sessionId: SessionId) => () => persistence.clearSession(sessionId);
		const operationOfB = vi.fn(clearOf(B));
		const resetA = track(buffer.withSessionResetBarrier(A, clearOf(A)));
		const resetB = track(buffer.withSessionResetBarrier(B, operationOfB));
		await advanceTimeAsync(0);

		// When
		const closed = track(buffer.closeForShutdown(FLUSH_BOUND_MS));
		await advanceTimeAsync(FLUSH_BOUND_MS);
		persistence.releaseHeldCall();
		await advanceTimeAsync(0);

		// Then
		expect(reasonOf(closed())).toMatchObject({ phase: 'flush' });
		expect(resetA().status).toBe('fulfilled');
		expect(operationOfB).not.toHaveBeenCalled();
		expect(persistence.clearCalls).toBe(1);
		expect(reasonOf(resetB())).toBeInstanceOf(SessionLifecycleClosedError);
		expect(reasonOf(resetB())).toMatchObject({ phase: 'shutting_down', sessionId: B });
		expect(buffer.getBacklogView().quarantinedSessionCount).toBe(1);
	});
});
