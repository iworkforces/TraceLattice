import { AsyncLocalStorage } from 'node:async_hooks';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { asSessionId } from '../../contracts/ids.js';
import { SessionLifecycleCoordinator } from '../../core/SessionLifecycleCoordinator.js';
import { SessionLifecycleClosedError } from '../../core/SessionErrors.js';

interface Deferred {
	readonly promise: Promise<void>;
	readonly resolve: () => void;
}

function deferred(): Deferred {
	const result = Promise.withResolvers<void>();
	return { promise: result.promise, resolve: result.resolve };
}

async function flushMicrotasks(): Promise<void> {
	await Promise.resolve();
	await Promise.resolve();
}

describe('SessionLifecycleCoordinator admission', () => {
	it('counts a pre-close operation until completion and rejects post-close work before callback', async () => {
		// Given
		const sessionId = asSessionId('admission-session');
		const coordinator = new SessionLifecycleCoordinator();
		const operationGate = deferred();
		const resetStarted = deferred();
		const operation = coordinator.runOperation(sessionId, async () => operationGate.promise);
		const rejectedCallback = vi.fn(async () => undefined);

		// When
		const reset = coordinator.withSessionReset(sessionId, async () => {
			resetStarted.resolve();
		});
		const rejected = coordinator.runOperation(sessionId, rejectedCallback);
		await flushMicrotasks();

		// Then
		expect(coordinator.phaseFor(sessionId)).toBe('resetting');
		expect(coordinator.isIdle(sessionId)).toBe(false);
		await expect(rejected).rejects.toBeInstanceOf(SessionLifecycleClosedError);
		expect(rejectedCallback).not.toHaveBeenCalled();
		let resetEntered = false;
		void resetStarted.promise.then(() => {
			resetEntered = true;
		});
		await flushMicrotasks();
		expect(resetEntered).toBe(false);

		operationGate.resolve();
		await operation;
		await reset;
		expect(coordinator.phaseFor(sessionId)).toBe('open');
		expect(coordinator.isIdle(sessionId)).toBe(true);
	});

	it('reuses a same-session lifecycle context for nested synchronous mutation', async () => {
		// Given
		const sessionId = asSessionId('nested-mutation');
		const coordinator = new SessionLifecycleCoordinator();
		const events: string[] = [];

		// When
		await coordinator.runOperation(sessionId, async () => {
			coordinator.runMutation(sessionId, () => events.push('nested'));
		});

		// Then
		expect(events).toEqual(['nested']);
		expect(coordinator.isIdle(sessionId)).toBe(true);
	});

	it('rejects an ordinary-operation to exclusive upgrade without deadlocking', async () => {
		// Given
		const sessionId = asSessionId('upgrade-session');
		const coordinator = new SessionLifecycleCoordinator();
		const exclusiveCallback = vi.fn(async () => undefined);

		// When
		const result = coordinator.runOperation(sessionId, async () =>
			coordinator.withSessionReset(sessionId, exclusiveCallback)
		);

		// Then
		await expect(result).rejects.toThrow(
			"Cannot upgrade an admitted operation for session 'upgrade-session' to reset"
		);
		expect(exclusiveCallback).not.toHaveBeenCalled();
		expect(coordinator.phaseFor(sessionId)).toBe('open');
	});
});

describe('SessionLifecycleCoordinator exclusives', () => {
	it('retains reset failure state and permits one explicit reset retry', async () => {
		// Given
		const sessionId = asSessionId('reset-retry');
		const coordinator = new SessionLifecycleCoordinator();
		const failure = new Error('reset failed');

		// When
		await expect(
			coordinator.withSessionReset(sessionId, async () => Promise.reject(failure))
		).rejects.toBe(failure);
		const retry = coordinator.withSessionReset(sessionId, async () => 'reset');

		// Then
		expect(coordinator.phaseFor(sessionId)).toBe('resetting');
		await expect(retry).resolves.toBe('reset');
		expect(coordinator.phaseFor(sessionId)).toBe('open');
	});

	it('reuses the owning same-session reset exclusive for reset internals', async () => {
		// Given
		const sessionId = asSessionId('reset-internals');
		const coordinator = new SessionLifecycleCoordinator();
		const events: string[] = [];

		// When
		await coordinator.withSessionReset(sessionId, async () => {
			events.push('outer');
			await coordinator.withSessionReset(sessionId, async () => {
				events.push('inner');
			});
		});

		// Then
		expect(events).toEqual(['outer', 'inner']);
		expect(coordinator.phaseFor(sessionId)).toBe('open');
	});

	it('rejects a different-session exclusive before invoking its callback', async () => {
		// Given
		const sessionA = asSessionId('exclusive-session-a');
		const sessionB = asSessionId('exclusive-session-b');
		const coordinator = new SessionLifecycleCoordinator();
		const nestedCallback = vi.fn(async () => undefined);
		let nested: Promise<void> | undefined;

		// When
		await coordinator.withSessionReset(sessionA, async () => {
			nested = coordinator.withSessionEviction(sessionB, nestedCallback);
		});

		// Then
		await expect(nested).rejects.toBeInstanceOf(TypeError);
		expect(nestedCallback).not.toHaveBeenCalled();
		expect(coordinator.phaseFor(sessionA)).toBe('open');
		expect(coordinator.phaseFor(sessionB)).toBe('open');
	});

	it('retains eviction failure and requires retryFailed for the later retry', async () => {
		// Given
		const sessionId = asSessionId('eviction-retry');
		const coordinator = new SessionLifecycleCoordinator();
		const failure = new Error('eviction failed');

		// When
		await expect(
			coordinator.withSessionEviction(sessionId, async () => Promise.reject(failure))
		).rejects.toBe(failure);
		const implicitRetry = coordinator.withSessionEviction(sessionId, async () => undefined);

		// Then
		await expect(implicitRetry).rejects.toBeInstanceOf(SessionLifecycleClosedError);
		await expect(
			coordinator.withSessionEviction(sessionId, async () => 'evicted', { retryFailed: true })
		).resolves.toBe('evicted');
		expect(coordinator.phaseFor(sessionId)).toBe('open');
	});

	it('gives a session exclusive one owner while it waits for admitted work', async () => {
		// Given
		const sessionId = asSessionId('single-owner');
		const coordinator = new SessionLifecycleCoordinator();
		const operationGate = deferred();
		const operation = coordinator.runOperation(sessionId, async () => operationGate.promise);
		const first = coordinator.withSessionReset(sessionId, async () => undefined);

		// When
		const second = coordinator.withSessionReset(sessionId, async () => undefined);

		// Then
		await expect(second).rejects.toBeInstanceOf(SessionLifecycleClosedError);
		operationGate.resolve();
		await Promise.all([operation, first]);
	});

	it('global reset closes admission, waits for all pre-close work, and has one owner', async () => {
		// Given
		const coordinator = new SessionLifecycleCoordinator();
		const sessionA = asSessionId('global-a');
		const gate = deferred();
		const operation = coordinator.runOperation(sessionA, async () => gate.promise);
		const resetCallback = vi.fn(async () => 'reset');

		// When
		const reset = coordinator.withGlobalReset(resetCallback);
		const competing = coordinator.withGlobalReset(async () => undefined);
		await flushMicrotasks();

		// Then
		expect(coordinator.globalPhase).toBe('resetting');
		expect(resetCallback).not.toHaveBeenCalled();
		await expect(competing).rejects.toBeInstanceOf(SessionLifecycleClosedError);
		await expect(
			coordinator.runOperation(asSessionId('global-b'), async () => undefined)
		).rejects.toBeInstanceOf(SessionLifecycleClosedError);
		gate.resolve();
		await operation;
		await expect(reset).resolves.toBe('reset');
		expect(coordinator.globalPhase).toBe('open');
	});

	it('rejects a session-exclusive to global-exclusive upgrade without self-waiting', async () => {
		// Given
		const coordinator = new SessionLifecycleCoordinator();
		const sessionId = asSessionId('exclusive-upgrade');
		let upgrade: Promise<void> | undefined;

		// When
		await coordinator.withSessionReset(sessionId, async () => {
			upgrade = coordinator.withGlobalReset(async () => undefined);
		});

		// Then
		await expect(upgrade).rejects.toThrow(
			'Cannot upgrade an active lifecycle context to global reset'
		);
		expect(coordinator.globalPhase).toBe('open');
	});
});

describe('SessionLifecycleCoordinator shutdown and atomic idle eviction', () => {
	it('memoizes one successful shutdown settlement', async () => {
		// Given
		const coordinator = new SessionLifecycleCoordinator();
		const operation = vi.fn(async () => undefined);

		// When
		const first = coordinator.shutdown(operation);
		const second = coordinator.shutdown(operation);

		// Then
		expect(first).toBe(second);
		await expect(first).resolves.toBeUndefined();
		expect(operation).toHaveBeenCalledOnce();
		expect(coordinator.globalPhase).toBe('stopped');
	});

	it('memoizes a failed shutdown and never retries its callback', async () => {
		// Given
		const coordinator = new SessionLifecycleCoordinator();
		const failure = new Error('shutdown failed');
		const operation = vi.fn(async () => Promise.reject(failure));

		// When
		const first = coordinator.shutdown(operation);
		const second = coordinator.shutdown(async () => undefined);

		// Then
		expect(first).toBe(second);
		await expect(first).rejects.toBe(failure);
		expect(operation).toHaveBeenCalledOnce();
		expect(coordinator.globalPhase).toBe('shutdown_failed');
	});

	it('allows shutdown to own the coordinator after a failed global reset', async () => {
		// Given
		const coordinator = new SessionLifecycleCoordinator();
		await expect(
			coordinator.withGlobalReset(async () => Promise.reject(new Error('reset failed')))
		).rejects.toThrow('reset failed');

		// When
		const result = coordinator.shutdown(async () => undefined);

		// Then
		await expect(result).resolves.toBeUndefined();
		expect(coordinator.globalPhase).toBe('stopped');
	});

	it('prevalidates a complete idle set before one synchronous eviction callback', () => {
		// Given
		const coordinator = new SessionLifecycleCoordinator();
		const idle = asSessionId('idle');
		const active = asSessionId('active');
		const gate = deferred();
		const activeOperation = coordinator.runOperation(active, async () => gate.promise);
		const cleanup = vi.fn((_sessionIds: readonly (typeof idle)[]) => undefined);

		// When
		const evicted = coordinator.tryEvictIdleSessions([idle, active], cleanup);

		// Then
		expect(evicted).toBe(false);
		expect(cleanup).not.toHaveBeenCalled();
		expect(coordinator.phaseFor(idle)).toBe('open');
		gate.resolve();
		return activeOperation;
	});

	it('leaves every selected session failed when atomic idle cleanup throws', () => {
		// Given
		const coordinator = new SessionLifecycleCoordinator();
		const sessionA = asSessionId('idle-a');
		const sessionB = asSessionId('idle-b');
		const failure = new Error('cleanup failed');

		// When
		const cleanup = (): void => {
			throw failure;
		};

		// Then
		expect(() => coordinator.tryEvictIdleSessions([sessionA, sessionB], cleanup)).toThrow(failure);
		expect(coordinator.phaseFor(sessionA)).toBe('eviction_failed');
		expect(coordinator.phaseFor(sessionB)).toBe('eviction_failed');
	});
});

function useTimersOnly(): void {
	vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
}

function rejectionOf(promise: Promise<unknown>): Promise<unknown> {
	return promise.then(
		() => null,
		(error: unknown) => error
	);
}

function aggregateErrors(failure: unknown): readonly unknown[] {
	if (!(failure instanceof AggregateError)) throw new TypeError('Expected an aggregate failure');
	return failure.errors;
}

describe('SessionLifecycleCoordinator bounded idle', () => {
	afterEach(() => {
		vi.useRealTimers();
	});

	it('waits for admitted work without a bound when no idle timeout is given', async () => {
		// Given
		useTimersOnly();
		const coordinator = new SessionLifecycleCoordinator();
		const gate = deferred();
		const held = coordinator.runOperation(asSessionId('unbounded'), async () => gate.promise);
		const operation = vi.fn(async () => undefined);

		// When
		const stopping = coordinator.shutdown(operation);
		await vi.advanceTimersByTimeAsync(60_000);

		// Then
		expect(operation).not.toHaveBeenCalled();
		expect(vi.getTimerCount()).toBe(0);
		expect(coordinator.globalPhase).toBe('shutting_down');
		gate.resolve();
		await held;
		await expect(stopping).resolves.toBeUndefined();
		expect(coordinator.globalPhase).toBe('stopped');
	});

	it('runs the operation at the bound and rejects with the operations timeout', async () => {
		// Given
		useTimersOnly();
		const coordinator = new SessionLifecycleCoordinator();
		const gate = deferred();
		const held = coordinator.runOperation(asSessionId('held'), async () => gate.promise);
		const operation = vi.fn(async (_idle: unknown) => undefined);
		const outcome = rejectionOf(coordinator.shutdown(operation, { idleTimeoutMs: 100 }));

		// When
		await vi.advanceTimersByTimeAsync(99);
		const callsBeforeBound = operation.mock.calls.length;
		await vi.advanceTimersByTimeAsync(1);

		// Then
		expect(callsBeforeBound).toBe(0);
		expect(operation).toHaveBeenCalledExactlyOnceWith({
			timedOut: true,
			admissionClosedSettled: true,
		});
		expect(aggregateErrors(await outcome)).toEqual([
			expect.objectContaining({
				code: 'SERVER_STOP_TIMEOUT',
				phase: 'operations',
				timeoutMs: 100,
				pending: 1,
			}),
		]);
		expect(coordinator.globalPhase).toBe('shutdown_failed');
		expect(vi.getTimerCount()).toBe(0);
		gate.resolve();
		await held;
	});

	it('counts a held session reset as pending maintenance', async () => {
		// Given
		useTimersOnly();
		const coordinator = new SessionLifecycleCoordinator();
		const operationGate = deferred();
		const resetGate = deferred();
		const held = coordinator.runOperation(asSessionId('op'), async () => operationGate.promise);
		const reset = coordinator.withSessionReset(asSessionId('reset'), async () => resetGate.promise);
		const outcome = rejectionOf(
			coordinator.shutdown(async () => undefined, { idleTimeoutMs: 100 })
		);

		// When
		await vi.advanceTimersByTimeAsync(100);

		// Then
		expect(aggregateErrors(await outcome)).toEqual([
			expect.objectContaining({ code: 'SERVER_STOP_TIMEOUT', pending: 2 }),
		]);
		operationGate.resolve();
		resetGate.resolve();
		await Promise.all([held, reset]);
		expect(coordinator.hasMaintenance).toBe(false);
	});

	it('refuses the mutation of an operation abandoned at the bound', async () => {
		// Given
		useTimersOnly();
		const coordinator = new SessionLifecycleCoordinator();
		const sessionId = asSessionId('abandoned');
		const gate = deferred();
		const mutation = vi.fn(() => 'mutated');
		const held = rejectionOf(
			coordinator.runOperation(sessionId, async () => {
				await gate.promise;
				return coordinator.runMutation(sessionId, mutation);
			})
		);
		const outcome = rejectionOf(
			coordinator.shutdown(async () => undefined, { idleTimeoutMs: 100 })
		);
		await vi.advanceTimersByTimeAsync(100);
		await outcome;

		// When
		gate.resolve();

		// Then
		const failure = await held;
		expect(failure).toBeInstanceOf(SessionLifecycleClosedError);
		expect(failure).toMatchObject({ sessionId, phase: 'shutdown_failed' });
		expect(mutation).not.toHaveBeenCalled();
		expect(coordinator.isIdle(sessionId)).toBe(true);
	});

	it('refuses the same-session exclusive re-entry of an abandoned reset', async () => {
		// Given
		useTimersOnly();
		const coordinator = new SessionLifecycleCoordinator();
		const sessionId = asSessionId('abandoned-reset');
		const gate = deferred();
		const inner = vi.fn(async () => undefined);
		const reset = rejectionOf(
			coordinator.withSessionReset(sessionId, async () => {
				await gate.promise;
				await coordinator.withSessionReset(sessionId, inner);
			})
		);
		const outcome = rejectionOf(
			coordinator.shutdown(async () => undefined, { idleTimeoutMs: 100 })
		);
		await vi.advanceTimersByTimeAsync(100);
		await outcome;

		// When
		gate.resolve();

		// Then
		expect(await reset).toBeInstanceOf(SessionLifecycleClosedError);
		expect(inner).not.toHaveBeenCalled();
		expect(coordinator.hasMaintenance).toBe(false);
	});

	it('never starts a session exclusive that was still waiting for its session at the bound', async () => {
		// Given
		useTimersOnly();
		const coordinator = new SessionLifecycleCoordinator();
		const sessionId = asSessionId('queued-reset');
		const gate = deferred();
		const resetCallback = vi.fn(async () => undefined);
		const held = coordinator.runOperation(sessionId, async () => gate.promise);
		const reset = rejectionOf(coordinator.withSessionReset(sessionId, resetCallback));
		const outcome = rejectionOf(
			coordinator.shutdown(async () => undefined, { idleTimeoutMs: 100 })
		);
		await vi.advanceTimersByTimeAsync(100);
		await outcome;

		// When
		gate.resolve();
		await held;

		// Then
		expect(await reset).toBeInstanceOf(SessionLifecycleClosedError);
		expect(resetCallback).not.toHaveBeenCalled();
		expect(coordinator.hasMaintenance).toBe(false);
	});

	it('stops cleanly and clears its timer when work finishes inside the bound', async () => {
		// Given
		useTimersOnly();
		const coordinator = new SessionLifecycleCoordinator();
		const gate = deferred();
		const held = coordinator.runOperation(asSessionId('quick'), async () => gate.promise);
		const operation = vi.fn(async (_idle: unknown) => undefined);
		const stopping = coordinator.shutdown(operation, { idleTimeoutMs: 100 });

		// When
		await vi.advanceTimersByTimeAsync(50);
		gate.resolve();
		await held;

		// Then
		await expect(stopping).resolves.toBeUndefined();
		expect(operation).toHaveBeenCalledExactlyOnceWith({
			timedOut: false,
			admissionClosedSettled: true,
		});
		expect(coordinator.globalPhase).toBe('stopped');
		expect(vi.getTimerCount()).toBe(0);
	});

	it.each([
		{ label: 'an aggregate', flattened: true },
		{ label: 'a single failure', flattened: false },
	])('aggregates $label from the operation after the timeout error', async ({ flattened }) => {
		// Given
		useTimersOnly();
		const coordinator = new SessionLifecycleCoordinator();
		const gate = deferred();
		const first = new Error('first cleanup failure');
		const second = new Error('second cleanup failure');
		const failure = flattened ? new AggregateError([first, second], 'cleanup') : first;
		const held = coordinator.runOperation(asSessionId('failing'), async () => gate.promise);
		const outcome = rejectionOf(
			coordinator.shutdown(async () => Promise.reject(failure), { idleTimeoutMs: 100 })
		);

		// When
		await vi.advanceTimersByTimeAsync(100);

		// Then
		expect(aggregateErrors(await outcome)).toEqual([
			expect.objectContaining({ code: 'SERVER_STOP_TIMEOUT' }),
			...(flattened ? [first, second] : [first]),
		]);
		expect(coordinator.globalPhase).toBe('shutdown_failed');
		gate.resolve();
		await held;
	});
});

describe('SessionLifecycleCoordinator admission-closed callback', () => {
	afterEach(() => {
		vi.useRealTimers();
	});

	it('calls the callback once, synchronously, after admission closes', async () => {
		// Given
		const coordinator = new SessionLifecycleCoordinator();
		const phases: string[] = [];
		const onAdmissionClosed = vi.fn(async () => {
			phases.push(coordinator.globalPhase);
		});

		// When
		const first = coordinator.shutdown(async () => undefined, { onAdmissionClosed });
		const second = coordinator.shutdown(async () => undefined, { onAdmissionClosed });

		// Then
		expect(phases).toEqual(['shutting_down']);
		expect(onAdmissionClosed).toHaveBeenCalledOnce();
		expect(second).toBe(first);
		await expect(first).resolves.toBeUndefined();
	});

	it('does not call the callback when a global reset refuses the shutdown', async () => {
		// Given
		const coordinator = new SessionLifecycleCoordinator();
		const gate = deferred();
		const reset = coordinator.withGlobalReset(async () => gate.promise);
		const onAdmissionClosed = vi.fn(async () => undefined);

		// When
		const refused = coordinator.shutdown(async () => undefined, { onAdmissionClosed });

		// Then
		await expect(refused).rejects.toBeInstanceOf(SessionLifecycleClosedError);
		expect(onAdmissionClosed).not.toHaveBeenCalled();
		gate.resolve();
		await reset;
	});

	it('waits for the callback before the operation when no bound is given', async () => {
		// Given
		const coordinator = new SessionLifecycleCoordinator();
		const callbackGate = deferred();
		const operation = vi.fn(async (_idle: unknown) => undefined);

		// When
		const stopping = coordinator.shutdown(operation, {
			onAdmissionClosed: () => callbackGate.promise,
		});
		await flushMicrotasks();

		// Then
		expect(operation).not.toHaveBeenCalled();
		callbackGate.resolve();
		await expect(stopping).resolves.toBeUndefined();
		expect(operation).toHaveBeenCalledExactlyOnceWith({
			timedOut: false,
			admissionClosedSettled: true,
		});
	});

	it('runs the operation without an operations error when only the callback is pending', async () => {
		// Given
		useTimersOnly();
		const coordinator = new SessionLifecycleCoordinator();
		const operation = vi.fn(async (_idle: unknown) => undefined);
		const stopping = coordinator.shutdown(operation, {
			idleTimeoutMs: 100,
			onAdmissionClosed: () => new Promise<void>(() => {}),
		});

		// When
		await vi.advanceTimersByTimeAsync(100);

		// Then
		await expect(stopping).resolves.toBeUndefined();
		expect(operation).toHaveBeenCalledExactlyOnceWith({
			timedOut: true,
			admissionClosedSettled: false,
		});
		expect(coordinator.globalPhase).toBe('stopped');
		expect(vi.getTimerCount()).toBe(0);
	});

	it('never leaves a rejected callback promise unhandled', async () => {
		// Given
		useTimersOnly();
		const unhandledRejections: unknown[] = [];
		const record = (reason: unknown): void => {
			unhandledRejections.push(reason);
		};
		process.on('unhandledRejection', record);
		try {
			const coordinator = new SessionLifecycleCoordinator();
			const operation = vi.fn(async (_idle: unknown) => undefined);

			// When
			await coordinator.shutdown(operation, {
				idleTimeoutMs: 100,
				onAdmissionClosed: async () => Promise.reject(new Error('discovery teardown failed')),
			});
			await new Promise<void>((resolve) => setImmediate(resolve));

			// Then
			expect(unhandledRejections).toEqual([]);
			expect(operation).toHaveBeenCalledExactlyOnceWith({
				timedOut: false,
				admissionClosedSettled: true,
			});
		} finally {
			process.off('unhandledRejection', record);
		}
	});

	it('returns one bounded settlement to every caller and runs one operation', async () => {
		// Given
		useTimersOnly();
		const coordinator = new SessionLifecycleCoordinator();
		const gate = deferred();
		const held = coordinator.runOperation(asSessionId('shared'), async () => gate.promise);
		const operation = vi.fn(async () => undefined);
		const later = vi.fn(async () => undefined);

		// When
		const first = coordinator.shutdown(operation, { idleTimeoutMs: 100 });
		const second = coordinator.shutdown(later, { idleTimeoutMs: 5 });
		const outcome = rejectionOf(first);
		await vi.advanceTimersByTimeAsync(100);

		// Then
		expect(second).toBe(first);
		expect(aggregateErrors(await outcome)).toHaveLength(1);
		expect(operation).toHaveBeenCalledOnce();
		expect(later).not.toHaveBeenCalled();
		gate.resolve();
		await held;
	});
});

describe('SessionLifecycleCoordinator eviction_failed recovery', () => {
	async function failEviction(
		coordinator: SessionLifecycleCoordinator,
		sessionId: ReturnType<typeof asSessionId>
	): Promise<void> {
		await expect(
			coordinator.withSessionEviction(sessionId, async () =>
				Promise.reject(new Error('eviction barrier failed'))
			)
		).rejects.toThrow('eviction barrier failed');
	}

	it('admits a reset from eviction_failed and reopens the session on success', async () => {
		// Given
		const sessionId = asSessionId('reset-after-eviction');
		const coordinator = new SessionLifecycleCoordinator();
		await failEviction(coordinator, sessionId);

		// When
		const reset = coordinator.withSessionReset(sessionId, async () => 'reset');

		// Then
		expect(coordinator.phaseFor(sessionId)).toBe('resetting');
		await expect(reset).resolves.toBe('reset');
		expect(coordinator.phaseFor(sessionId)).toBe('open');
		await expect(coordinator.runOperation(sessionId, async () => 'admitted')).resolves.toBe(
			'admitted'
		);
	});

	it('admits a reset of a session that capacity eviction left in eviction_failed', async () => {
		// Given
		const sessionId = asSessionId('capacity-failed');
		const coordinator = new SessionLifecycleCoordinator();
		expect(() =>
			coordinator.tryEvictIdleSessions([sessionId], () => {
				throw new Error('capacity cleanup failed');
			})
		).toThrow('capacity cleanup failed');

		// When
		await coordinator.withSessionReset(sessionId, async () => undefined);

		// Then
		expect(coordinator.phaseFor(sessionId)).toBe('open');
	});

	it('leaves a failed reset of an eviction_failed session in reset_failed for reset only', async () => {
		// Given
		const sessionId = asSessionId('reset-fails-after-eviction');
		const coordinator = new SessionLifecycleCoordinator();
		await failEviction(coordinator, sessionId);

		// When
		await expect(
			coordinator.withSessionReset(sessionId, async () => Promise.reject(new Error('clear failed')))
		).rejects.toThrow('clear failed');
		const evictionRetry = rejectionOf(
			coordinator.withSessionEviction(sessionId, async () => undefined, { retryFailed: true })
		);

		// Then
		expect(await evictionRetry).toMatchObject({
			code: 'SESSION_LIFECYCLE_CLOSED',
			phase: 'reset_failed',
		});
		expect(coordinator.sessionsInPhase('eviction_failed')).toEqual([]);
		expect(coordinator.sessionsInPhase('reset_failed')).toEqual([sessionId]);
		await coordinator.withSessionReset(sessionId, async () => undefined);
		expect(coordinator.phaseFor(sessionId)).toBe('open');
	});

	it('notifies failure listeners for every session a failed exclusive leaves behind', async () => {
		// Given
		const coordinator = new SessionLifecycleCoordinator();
		const listener = vi.fn();
		coordinator.onSessionExclusiveFailed(listener);
		const evicted = asSessionId('listener-evicted');
		const capacityA = asSessionId('listener-capacity-a');
		const capacityB = asSessionId('listener-capacity-b');

		// When
		await failEviction(coordinator, evicted);
		await rejectionOf(
			coordinator.withSessionReset(evicted, async () => Promise.reject(new Error()))
		);
		expect(() =>
			coordinator.tryEvictIdleSessions([capacityA, capacityB], () => {
				throw new Error('capacity cleanup failed');
			})
		).toThrow('capacity cleanup failed');

		// Then
		expect(listener.mock.calls).toEqual([
			[evicted, 'eviction_failed'],
			[evicted, 'reset_failed'],
			[capacityA, 'eviction_failed'],
			[capacityB, 'eviction_failed'],
		]);
		expect(coordinator.sessionsInPhase('eviction_failed')).toEqual([capacityA, capacityB]);
	});
});

describe('SessionLifecycleCoordinator record retention', () => {
	const NAMES = 2000;

	afterEach(() => {
		vi.useRealTimers();
	});

	it('holds no record after rejected and finished operations under different names', async () => {
		// Given
		const coordinator = new SessionLifecycleCoordinator();
		const rejection = new Error('validation failed');

		// When
		for (let index = 0; index < NAMES; index++) {
			const rejected = asSessionId(`rejected-${index}`);
			await expect(
				coordinator.runOperation(rejected, async () => Promise.reject(rejection))
			).rejects.toBe(rejection);
			await coordinator.runOperation(asSessionId(`finished-${index}`), async () => undefined);
			expect(() =>
				coordinator.runMutation(asSessionId(`mutation-${index}`), () => {
					throw rejection;
				})
			).toThrow(rejection);
		}

		// Then
		expect(coordinator.trackedSessionCount).toBe(0);
		expect(coordinator.phaseFor(asSessionId('rejected-0'))).toBe('open');
		expect(coordinator.isIdle(asSessionId('rejected-0'))).toBe(true);
		expect(coordinator.sessionsInPhase('open')).toEqual([]);
	});

	it('holds no record for exclusives refused by a closed global phase', async () => {
		// Given
		const coordinator = new SessionLifecycleCoordinator();
		await coordinator.shutdown(async () => undefined);

		// When
		const refused = Array.from({ length: 50 }, (_unused, index) => {
			const sessionId = asSessionId(`refused-${index}`);
			return index % 2 === 0
				? coordinator.withSessionReset(sessionId, async () => undefined)
				: coordinator.withSessionEviction(sessionId, async () => undefined);
		});

		// Then
		for (const result of refused) {
			await expect(result).rejects.toBeInstanceOf(SessionLifecycleClosedError);
		}
		expect(coordinator.trackedSessionCount).toBe(0);
	});

	it('shares one record between overlapping operations until the last one ends', async () => {
		// Given
		const sessionId = asSessionId('overlapping');
		const coordinator = new SessionLifecycleCoordinator();
		const firstGate = deferred();
		const secondGate = deferred();
		const first = coordinator.runOperation(sessionId, async () => firstGate.promise);
		const second = coordinator.runOperation(sessionId, async () => secondGate.promise);

		// When
		expect(coordinator.trackedSessionCount).toBe(1);
		firstGate.resolve();
		await first;

		// Then
		expect(coordinator.trackedSessionCount).toBe(1);
		expect(coordinator.isIdle(sessionId)).toBe(false);
		secondGate.resolve();
		await second;
		expect(coordinator.trackedSessionCount).toBe(0);
		expect(coordinator.isIdle(sessionId)).toBe(true);
	});

	it('wakes a waiting reset exactly once and drops the record when it succeeds', async () => {
		// Given
		const sessionId = asSessionId('waiting-reset');
		const coordinator = new SessionLifecycleCoordinator();
		const gates = [deferred(), deferred()];
		const operations = gates.map((gate) =>
			coordinator.runOperation(sessionId, async () => gate.promise)
		);
		const resetBody = vi.fn(async () => undefined);
		const reset = coordinator.withSessionReset(sessionId, resetBody);

		// When
		gates[0]?.resolve();
		await operations[0];
		await flushMicrotasks();
		expect(resetBody).not.toHaveBeenCalled();
		expect(coordinator.phaseFor(sessionId)).toBe('resetting');
		gates[1]?.resolve();
		await operations[1];
		await reset;

		// Then
		expect(resetBody).toHaveBeenCalledTimes(1);
		expect(coordinator.trackedSessionCount).toBe(0);
	});

	it('keeps the records of both failure phases through refused operations', async () => {
		// Given
		const resetFailed = asSessionId('kept-reset-failed');
		const evictionFailed = asSessionId('kept-eviction-failed');
		const coordinator = new SessionLifecycleCoordinator();
		const failure = new Error('backend refused');
		await expect(
			coordinator.withSessionReset(resetFailed, async () => Promise.reject(failure))
		).rejects.toBe(failure);
		await expect(
			coordinator.withSessionEviction(evictionFailed, async () => Promise.reject(failure))
		).rejects.toBe(failure);

		// When
		for (const sessionId of [resetFailed, evictionFailed]) {
			await expect(
				coordinator.runOperation(sessionId, async () => undefined)
			).rejects.toBeInstanceOf(SessionLifecycleClosedError);
		}
		await coordinator.runOperation(asSessionId('unrelated'), async () => undefined);

		// Then
		expect(coordinator.trackedSessionCount).toBe(2);
		expect(coordinator.sessionsInPhase('reset_failed')).toEqual([resetFailed]);
		expect(coordinator.sessionsInPhase('eviction_failed')).toEqual([evictionFailed]);
		await coordinator.withSessionReset(resetFailed, async () => undefined);
		await coordinator.withSessionEviction(evictionFailed, async () => undefined, {
			retryFailed: true,
		});
		expect(coordinator.trackedSessionCount).toBe(0);
	});

	it('leaves no record or negative count when an operation outlives an overrun shutdown', async () => {
		// Given
		vi.useFakeTimers();
		const open = asSessionId('outlived-open');
		const resetting = asSessionId('outlived-reset');
		const coordinator = new SessionLifecycleCoordinator();
		const gate = deferred();
		const operations = [open, resetting].map((sessionId) =>
			coordinator.runOperation(sessionId, async () => gate.promise)
		);
		const reset = coordinator.withSessionReset(resetting, async () => undefined);
		const resetRefused = expect(reset).rejects.toBeInstanceOf(SessionLifecycleClosedError);
		const stopped = expect(
			coordinator.shutdown(async () => undefined, { idleTimeoutMs: 10 })
		).rejects.toBeInstanceOf(AggregateError);
		await vi.advanceTimersByTimeAsync(10);
		await stopped;

		// When
		gate.resolve();
		await Promise.all(operations);
		await resetRefused;

		// Then
		expect(coordinator.trackedSessionCount).toBe(1);
		expect(coordinator.phaseFor(resetting)).toBe('reset_failed');
		expect(coordinator.isIdle(open)).toBe(true);
		expect(coordinator.hasMaintenance).toBe(false);
	});
});

describe('SessionLifecycleCoordinator context expiry', () => {
	const SESSION = asSessionId('context-session');
	const OTHER = asSessionId('context-other');
	const GLOBAL_UPGRADE = 'Cannot upgrade an active lifecycle context to';

	/** Runs work the way a timer or a promise started in the captured context would. */
	type Inherited = <T>(work: () => T) => T;

	const contexts = [
		{
			kind: 'operation',
			enter: (coordinator: SessionLifecycleCoordinator, body: () => void) =>
				coordinator.runOperation(SESSION, async () => body()),
			resetOther: "Cannot upgrade an admitted operation for session 'context-other' to reset",
		},
		{
			kind: 'synchronous mutation',
			enter: async (coordinator: SessionLifecycleCoordinator, body: () => void) =>
				coordinator.runMutation(SESSION, body),
			resetOther: "Cannot upgrade an admitted operation for session 'context-other' to reset",
		},
		{
			kind: 'session exclusive',
			enter: (coordinator: SessionLifecycleCoordinator, body: () => void) =>
				coordinator.withSessionReset(SESSION, async () => body()),
			resetOther: `${GLOBAL_UPGRADE} session reset`,
		},
		{
			kind: 'global exclusive',
			enter: (coordinator: SessionLifecycleCoordinator, body: () => void) =>
				coordinator.withGlobalReset(async () => body()),
			resetOther: "Session 'context-other' lifecycle admission is closed in phase 'resetting'",
		},
	] as const;

	afterEach(() => {
		vi.useRealTimers();
	});

	it.each(contexts)(
		'refuses resets and a stop inside a running $kind and accepts them after its end',
		async ({ enter, resetOther }) => {
			// Given
			const coordinator = new SessionLifecycleCoordinator();
			const refused: Promise<unknown>[] = [];
			const work = vi.fn(async () => 'done');
			let inherited: Inherited | undefined;
			const attempts = (): Promise<unknown>[] => [
				coordinator.withSessionReset(OTHER, work),
				coordinator.withGlobalReset(work),
				coordinator.shutdown(async () => void (await work())),
			];

			// When
			await enter(coordinator, () => {
				inherited = AsyncLocalStorage.snapshot();
				refused.push(...attempts().map(rejectionOf));
			});

			// Then: the running context is refused before any callback
			expect(await Promise.all(refused)).toMatchObject([
				{ message: resetOther },
				{ message: `${GLOBAL_UPGRADE} global reset` },
				{ message: `${GLOBAL_UPGRADE} shutdown` },
			]);
			expect(work).not.toHaveBeenCalled();

			// Then: the same code runs once the context has ended
			await expect(inherited?.(() => coordinator.withSessionReset(SESSION, work))).resolves.toBe(
				'done'
			);
			await expect(inherited?.(() => coordinator.withGlobalReset(work))).resolves.toBe('done');
			await inherited?.(() => coordinator.shutdown(async () => void (await work())));
			expect(work).toHaveBeenCalledTimes(3);
			expect(coordinator.globalPhase).toBe('stopped');
		}
	);

	it.each(contexts)('admits a mutation from an ended $kind like any other', async ({ enter }) => {
		// Given
		const coordinator = new SessionLifecycleCoordinator();
		const mutation = vi.fn(() => 'mutated');
		const inside: string[] = [];
		let inherited: Inherited | undefined;
		await enter(coordinator, () => {
			inherited = AsyncLocalStorage.snapshot();
			inside.push(coordinator.runMutation(SESSION, () => 'nested'));
		});
		const mutateLate = (): string | undefined =>
			inherited?.(() => coordinator.runMutation(SESSION, mutation));

		// When/Then: refused while another reset or eviction owns the session
		for (const exclusive of ['withSessionReset', 'withSessionEviction'] as const) {
			const gate = deferred();
			const running = coordinator[exclusive](SESSION, async () => gate.promise);
			expect(mutateLate).toThrow(
				expect.objectContaining({
					code: 'SESSION_LIFECYCLE_CLOSED',
					phase: exclusive === 'withSessionReset' ? 'resetting' : 'evicting',
				})
			);
			gate.resolve();
			await running;
		}
		expect(mutation).not.toHaveBeenCalled();

		// When/Then: admitted and released again while the session is open
		expect(inside).toEqual(['nested']);
		expect(mutateLate()).toBe('mutated');
		expect(coordinator.trackedSessionCount).toBe(0);

		// When/Then: refused after the stop
		await coordinator.shutdown(async () => undefined);
		expect(mutateLate).toThrow(SessionLifecycleClosedError);
		expect(mutation).toHaveBeenCalledOnce();
	});

	it('does not let an ended reset join a later reset of the same session', async () => {
		// Given
		const coordinator = new SessionLifecycleCoordinator();
		const gate = deferred();
		const joined = vi.fn(async () => undefined);
		let inherited: Inherited | undefined;
		await coordinator.withSessionReset(SESSION, async () => {
			inherited = AsyncLocalStorage.snapshot();
		});
		const later = coordinator.withSessionReset(SESSION, async () => gate.promise);

		// When
		const refused = inherited?.(() => coordinator.withSessionReset(SESSION, joined));

		// Then
		await expect(refused).rejects.toMatchObject({ phase: 'resetting' });
		expect(joined).not.toHaveBeenCalled();
		gate.resolve();
		await later;
	});

	it('lets a timer and a promise of an operation reset and stop only after its end', async () => {
		// Given
		const coordinator = new SessionLifecycleCoordinator();
		const firstAttempt = Promise.withResolvers<unknown>();
		const ended = deferred();
		const attempt = (): Promise<unknown> =>
			rejectionOf(coordinator.withSessionReset(SESSION, async () => undefined));
		let late: Promise<unknown[]> | undefined;

		// When
		await coordinator.runOperation(SESSION, async () => {
			late = ended.promise.then(async () => [
				await attempt(),
				await rejectionOf(coordinator.shutdown(async () => undefined)),
			]);
			setTimeout(() => firstAttempt.resolve(attempt()), 0);
			await firstAttempt.promise;
		});
		ended.resolve();

		// Then
		expect(await firstAttempt.promise).toBeInstanceOf(TypeError);
		expect(await late).toEqual([null, null]);
		expect(coordinator.globalPhase).toBe('stopped');
	});

	it('keeps the guard of the enclosing operation after a nested mutation has ended', async () => {
		// Given
		const coordinator = new SessionLifecycleCoordinator();
		const reset = vi.fn(async () => undefined);
		let inherited: Inherited | undefined;
		let refused: unknown;
		let mutated: string | undefined;

		// When
		await coordinator.runOperation(SESSION, async () => {
			coordinator.runMutation(OTHER, () => {
				inherited = AsyncLocalStorage.snapshot();
			});
			// Awaiting this reset would wait for the operation that awaits it.
			refused = await inherited?.(() => rejectionOf(coordinator.withSessionReset(SESSION, reset)));
			mutated = inherited?.(() => coordinator.runMutation(SESSION, () => 'owned'));
		});

		// Then
		expect(refused).toMatchObject({
			message: "Cannot upgrade an admitted operation for session 'context-session' to reset",
		});
		expect(mutated).toBe('owned');
		expect(reset).not.toHaveBeenCalled();
		await inherited?.(() => coordinator.withSessionReset(SESSION, reset));
		expect(reset).toHaveBeenCalledOnce();
	});

	it('refuses every request from work that an overrun stop gave up on', async () => {
		// Given
		useTimersOnly();
		const coordinator = new SessionLifecycleCoordinator();
		const gate = deferred();
		const work = vi.fn(async () => undefined);
		const mutation = vi.fn();
		const inherited: Inherited[] = [];
		const held = coordinator.runOperation(SESSION, async () => {
			inherited.push(AsyncLocalStorage.snapshot());
			coordinator.runMutation(OTHER, () => inherited.push(AsyncLocalStorage.snapshot()));
			await gate.promise;
		});
		const stopped = rejectionOf(
			coordinator.shutdown(async () => undefined, { idleTimeoutMs: 100 })
		);
		await vi.advanceTimersByTimeAsync(100);
		await stopped;
		const requests = async (run: Inherited): Promise<unknown[]> => {
			expect(() => run(() => coordinator.runMutation(SESSION, mutation))).toThrow(
				SessionLifecycleClosedError
			);
			return Promise.all([
				run(() => rejectionOf(coordinator.withSessionReset(SESSION, work))),
				run(() => rejectionOf(coordinator.withGlobalReset(work))),
			]);
		};
		const closed = [
			expect.objectContaining({ code: 'SESSION_LIFECYCLE_CLOSED', phase: 'shutdown_failed' }),
			expect.objectContaining({ code: 'SESSION_LIFECYCLE_CLOSED', phase: 'shutdown_failed' }),
		];

		// When/Then: while the abandoned operation still runs, and after its end
		for (const run of inherited) expect(await requests(run)).toEqual(closed);
		gate.resolve();
		await held;
		for (const run of inherited) expect(await requests(run)).toEqual(closed);
		expect(inherited).toHaveLength(2);
		expect(work).not.toHaveBeenCalled();
		expect(mutation).not.toHaveBeenCalled();
	});
});
