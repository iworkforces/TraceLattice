import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import type { PersistenceBackend } from '../../contracts/PersistenceBackend.js';
import { asBranchId, asEdgeId, asThoughtId, type SessionId } from '../../contracts/ids.js';
import type { Edge } from '../../core/graph/Edge.js';
import { PersistenceBuffer } from '../../core/PersistenceBuffer.js';
import {
	PersistenceDrainError,
	PersistenceWriteTimeoutError,
} from '../../core/PersistenceBufferErrors.js';
import type { ThoughtData } from '../../core/thought.js';
import { ServerStopTimeoutError } from '../../errors.js';
import { NullLogger } from '../../logger/NullLogger.js';
import { FilePersistence } from '../../persistence/FilePersistence.js';
import { nodeFileWriterOperations } from '../../persistence/FileWriter.js';
import { MemoryPersistence } from '../../persistence/MemoryPersistence.js';
import { createTestSessionId, createTestThought } from '../helpers/factories.js';
import { advanceTimeAsync, useFakeTimers, useRealTimers } from '../helpers/timers.js';

const A = createTestSessionId('a');
const B = createTestSessionId('b');
const BRANCH = asBranchId('side');
const TIMEOUT_MS = 1_000;

/** Reads `[a1 a2]` for one call that saves several thoughts and `a1` for one that saves a single one. */
type Call = string;

/**
 * Memory backend that can save several thoughts in one call. `answer` runs at the start of every
 * write and clear: it may wait or throw, and the call takes effect only after it has returned.
 */
class BatchingPersistence extends MemoryPersistence {
	public readonly calls: Call[] = [];
	public answer: (call: Call) => Promise<void> | void = () => undefined;

	public override async saveThoughtForSession(
		sessionId: SessionId,
		thought: ThoughtData
	): Promise<void> {
		await this._start(`${thought.id}`);
		await super.saveThoughtForSession(sessionId, thought);
	}

	public async saveThoughtsForSession(
		sessionId: SessionId,
		thoughts: readonly ThoughtData[]
	): Promise<void> {
		await this._start(`[${thoughts.map(({ id }) => id).join(' ')}]`);
		for (const thought of thoughts) await super.saveThoughtForSession(sessionId, thought);
	}

	public override async saveBacktrackForSession(
		...backtrack: Parameters<MemoryPersistence['saveBacktrackForSession']>
	): Promise<void> {
		await this._start(`backtrack ${backtrack[1].id}`);
		await super.saveBacktrackForSession(...backtrack);
	}

	public override async saveBranchForSession(
		...branch: Parameters<MemoryPersistence['saveBranchForSession']>
	): Promise<void> {
		await this._start('branch');
		await super.saveBranchForSession(...branch);
	}

	public override async saveEdges(sessionId: SessionId, edges: readonly Edge[]): Promise<void> {
		await this._start('edges');
		await super.saveEdges(sessionId, edges);
	}

	public override async clearSession(sessionId: SessionId): Promise<void> {
		await this._start('clear');
		await super.clearSession(sessionId);
	}

	private async _start(call: Call): Promise<void> {
		this.calls.push(call);
		await this.answer(call);
	}
}

type Outcome =
	| { readonly status: 'pending' }
	| { readonly status: 'fulfilled' }
	| { readonly status: 'rejected'; readonly reason: unknown };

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

function createHarness<T extends PersistenceBackend = BatchingPersistence>(
	options: {
		persistence?: T;
		maxRetries?: number;
		writeTimeout?: number;
		bufferSize?: number;
	} = {}
) {
	const persistence = options.persistence ?? new BatchingPersistence();
	const events: Error[] = [];
	const delays: number[] = [];
	const logger = new NullLogger();
	const debug = vi.spyOn(logger, 'debug');
	const error = vi.spyOn(logger, 'error');
	const buffer = new PersistenceBuffer({
		persistence,
		bufferSize: options.bufferSize ?? 10_000,
		flushInterval: 60_000,
		maxRetries: options.maxRetries ?? 0,
		writeTimeout: options.writeTimeout,
		delay: async (milliseconds) => {
			delays.push(milliseconds);
		},
		eventEmitter: { emit: (_event, payload) => events.push(payload.error) > 0 },
		logger,
		yieldTurn: () => Promise.resolve(),
	});
	const accept = (sessionId: SessionId, ...numbers: number[]): void => {
		for (const number of numbers) buffer.bufferThought(sessionId, thought(sessionId, number));
	};
	const stored = async (sessionId: SessionId): Promise<string> =>
		(await persistence.loadHistoryForSession(sessionId)).map(({ id }) => id).join(' ');
	return { persistence, buffer, events, delays, debug, error, accept, stored };
}

function thought(sessionId: SessionId, number: number): ThoughtData {
	return createTestThought({
		id: `${sessionId}${number}`,
		session_id: sessionId,
		thought_number: number,
	});
}

function edge(sessionId: SessionId): Edge {
	return {
		id: asEdgeId('edge'),
		from: asThoughtId('from'),
		to: asThoughtId('to'),
		kind: 'sequence',
		sessionId,
		createdAt: 1,
	};
}

function diskFull(): Error {
	return Object.assign(new Error('ENOSPC: no space left on device, write'), { code: 'ENOSPC' });
}

/** Makes the next call wait until the test settles it; calls after that one succeed at once. */
function holdNextCall(persistence: BatchingPersistence): PromiseWithResolvers<void> {
	const held = Promise.withResolvers<void>();
	persistence.answer = () => {
		persistence.answer = () => undefined;
		return held.promise;
	};
	return held;
}

const range = (count: number): number[] => Array.from({ length: count }, (_, index) => index + 1);

beforeEach(() => {
	useFakeTimers();
});

afterEach(() => {
	vi.clearAllTimers();
	useRealTimers();
});

describe('PersistenceBuffer with a backend that saves several thoughts at once', () => {
	it('saves the waiting thoughts of a session with one call in accepted order', async () => {
		const { persistence, buffer, accept, stored } = createHarness();
		accept(A, 1, 2, 3);

		await buffer.drain();

		expect(persistence.calls).toEqual(['[a1 a2 a3]']);
		expect(await stored(A)).toBe('a1 a2 a3');
		expect(buffer.pendingThoughtCount).toBe(0);
		expect(buffer.sessionEvictionState(A)).toBe('quiescent');
	});

	it('puts at most 500 thoughts into one call and saves a single one as before', async () => {
		const { persistence, buffer, accept, stored } = createHarness();
		accept(A, ...range(501));

		await buffer.drain();

		expect(persistence.calls.map((call) => call.split(' ').length)).toEqual([500, 1]);
		expect(persistence.calls[1]).toBe('a501');
		expect(await stored(A)).toBe(
			range(501)
				.map((number) => `a${number}`)
				.join(' ')
		);
	});

	it('saves 1,500 thoughts with three publications of a file', async () => {
		const dataDir = mkdtempSync(join(tmpdir(), 'tracelattice-batch-'));
		let publications = 0;
		const persistence = new FilePersistence({
			dataDir,
			writerOperations: {
				...nodeFileWriterOperations,
				rename: async (source, destination) => {
					publications += 1;
					await nodeFileWriterOperations.rename(source, destination);
				},
			},
		});
		onTestFinished(async () => {
			await persistence.close();
			rmSync(dataDir, { recursive: true, force: true });
		});
		const { buffer, accept } = createHarness({ persistence });
		accept(A, ...range(1_500));

		await buffer.drain();

		expect(publications).toBe(3);
		expect((await persistence.loadHistoryForSession(A)).map(({ id }) => id)).toEqual(
			range(1_500).map((number) => `a${number}`)
		);
	});

	it('leaves a thought that arrives during a call to the next one', async () => {
		const { persistence, buffer, accept } = createHarness();
		const held = holdNextCall(persistence);
		accept(A, 1, 2);
		const drained = buffer.drain();
		accept(A, 3, 4);

		held.resolve();
		await drained;

		expect(persistence.calls).toEqual(['[a1 a2]', '[a3 a4]']);
	});

	it.each<{
		by: string;
		queue: (harness: ReturnType<typeof createHarness>) => void;
		calls: Call[];
	}>([
		{
			by: 'a backtrack',
			queue: ({ buffer, accept }) => {
				accept(A, 1, 2);
				const backtrack = { thought_type: 'backtrack', backtrack_target: 1 } as const;
				buffer.bufferBacktrack(A, { ...thought(A, 3), ...backtrack }, asThoughtId('a1'));
				accept(A, 4, 5);
			},
			calls: ['[a1 a2]', 'backtrack a3', '[a4 a5]'],
		},
		{
			by: 'a branch',
			queue: ({ buffer, accept }) => {
				accept(A, 1, 2);
				buffer.bufferBranch(A, BRANCH, [thought(A, 1)]);
				accept(A, 3, 4);
			},
			calls: ['[a1 a2]', 'branch', '[a3 a4]'],
		},
		{
			by: 'edges',
			queue: ({ buffer, accept }) => {
				accept(A, 1);
				buffer.bufferEdges(A, [edge(A)]);
				accept(A, 2, 3);
			},
			calls: ['a1', 'edges', '[a2 a3]'],
		},
	])('ends a call at $by of the session', async ({ queue, calls }) => {
		const harness = createHarness();
		queue(harness);

		await harness.buffer.drain();

		expect(harness.persistence.calls).toEqual(calls);
	});

	it('keeps sessions apart and lets a call pass older thoughts of another session', async () => {
		const { persistence, buffer, accept, stored } = createHarness();
		accept(A, 1);
		accept(B, 1);
		accept(A, 2);
		accept(B, 2);

		await buffer.drain();

		expect(persistence.calls).toEqual(['[a1 a2]', '[b1 b2]']);
		expect([await stored(A), await stored(B)]).toEqual(['a1 a2', 'b1 b2']);
	});

	it('saves one by one while the session holds a failed snapshot', async () => {
		const { persistence, buffer, accept } = createHarness();
		persistence.answer = (call) => {
			if (call === 'edges') throw diskFull();
		};
		buffer.bufferEdges(A, [edge(A)]);
		await expect(buffer.drain()).rejects.toBeInstanceOf(PersistenceDrainError);
		accept(A, 1, 2);

		await expect(buffer.drain()).rejects.toBeInstanceOf(PersistenceDrainError);

		expect(persistence.calls).toEqual(['edges', 'edges', 'a1', 'a2']);
	});

	describe('that refuses such a call', () => {
		it('sends the first thought alone and the rest together in the same drain', async () => {
			const { persistence, buffer, events, delays, debug, error, accept, stored } = createHarness();
			let refusals = 1;
			persistence.answer = () => {
				if (refusals-- > 0) throw diskFull();
			};
			accept(A, 1, 2, 3);

			await buffer.drain();

			expect(persistence.calls).toEqual(['[a1 a2 a3]', 'a1', '[a2 a3]']);
			expect(await stored(A)).toBe('a1 a2 a3');
			expect(delays).toEqual([]);
			expect(events).toEqual([]);
			expect(error).not.toHaveBeenCalled();
			expect(debug.mock.calls).toEqual([
				[
					expect.any(String),
					expect.objectContaining({ sessionId: A, thoughts: 3, code: 'ENOSPC' }),
				],
			]);
		});

		it('keeps only the thought that cannot be saved and holds the later ones', async () => {
			const { persistence, buffer, accept, stored } = createHarness();
			persistence.answer = (call) => {
				if (/\ba3\b/.test(call)) throw diskFull();
			};
			accept(A, 1, 2, 3, 4, 5);

			const reason = await buffer.drain().catch((thrown: unknown) => thrown);

			expect(persistence.calls).toEqual([
				'[a1 a2 a3 a4 a5]',
				'a1',
				'[a2 a3 a4 a5]',
				'a2',
				'[a3 a4 a5]',
				'a3',
			]);
			expect(reason).toMatchObject({
				failures: [{ kind: 'thought', attempts: 1, cause: { code: 'ENOSPC' } }],
				heldWrites: 2,
			});
			expect(await stored(A)).toBe('a1 a2');

			persistence.calls.length = 0;
			persistence.answer = () => undefined;
			await buffer.drain();

			expect(persistence.calls).toEqual(['a3', '[a4 a5]']);
			expect(await stored(A)).toBe('a1 a2 a3 a4 a5');
		});

		it('still tries the first thought as often as without such a call', async () => {
			const { persistence, buffer, delays, accept } = createHarness({ maxRetries: 2 });
			persistence.answer = () => {
				throw diskFull();
			};
			accept(A, 1, 2);

			const reason = await buffer.drain().catch((thrown: unknown) => thrown);

			expect(persistence.calls).toEqual(['[a1 a2]', 'a1', 'a1', 'a1']);
			expect(delays).toEqual([100, 500]);
			expect(reason).toMatchObject({ failures: [{ attempts: 3 }], heldWrites: 1 });
		});

		it('saves everything for a drain that joined during the call', async () => {
			const { persistence, buffer, events, accept, stored } = createHarness({ bufferSize: 3 });
			const held = holdNextCall(persistence);
			accept(A, 1, 2, 3);
			accept(A, 4);
			const joined = buffer.drain();

			held.reject(diskFull());
			await joined;

			expect(persistence.calls).toEqual(['[a1 a2 a3]', 'a1', '[a2 a3 a4]']);
			expect(await stored(A)).toBe('a1 a2 a3 a4');
			expect(events).toEqual([]);
		});

		it('sends nothing more while the reset of another session clears', async () => {
			const { persistence, buffer, accept, stored } = createHarness();
			const [batch, clear] = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
			persistence.answer = (call) => {
				if (call.startsWith('[')) return batch.promise;
				if (call === 'clear') return clear.promise;
				return undefined;
			};
			accept(A, 1, 2);
			const drained = buffer.drain();
			const reset = buffer.withSessionResetBarrier(B, () => persistence.clearSession(B));
			await advanceTimeAsync(0);
			batch.reject(diskFull());
			persistence.answer = () => (persistence.calls.at(-1) === 'clear' ? clear.promise : undefined);
			await advanceTimeAsync(0);
			const beforeClearEnds = [...persistence.calls];

			clear.resolve();
			await Promise.all([drained, reset]);

			expect(beforeClearEnds).toEqual(['[a1 a2]', 'clear']);
			expect(persistence.calls).toEqual(['[a1 a2]', 'clear', 'a1', 'a2']);
			expect(await stored(A)).toBe('a1 a2');
		});
	});

	describe.each([
		{ answer: 'saves', refusal: undefined },
		{ answer: 'refuses', refusal: diskFull() },
	])('whose call $answer the thoughts', ({ refusal }) => {
		const settle = (held: PromiseWithResolvers<void>): void =>
			refusal === undefined ? held.resolve() : held.reject(refusal);

		it('clears a session whose reset came during the call and sends none of them again', async () => {
			const { persistence, buffer, accept, stored } = createHarness({ maxRetries: 3 });
			const held = holdNextCall(persistence);
			accept(A, 1, 2);
			const drained = track(buffer.drain());
			const reset = buffer.withSessionResetBarrier(A, () => persistence.clearSession(A));
			await advanceTimeAsync(0);

			settle(held);
			await reset;
			accept(A, 3, 4);
			await buffer.drain();

			expect(persistence.calls).toEqual(['[a1 a2]', 'clear', '[a3 a4]']);
			expect(await stored(A)).toBe('a3 a4');
			expect(drained().status).not.toBe('pending');
			expect(buffer.getBacklogView()).toMatchObject({
				retainedFailureCount: 0,
				pendingThoughtCount: 0,
			});
		});

		it('clears everything when a global reset came during the call', async () => {
			const { persistence, buffer, accept, stored } = createHarness({ maxRetries: 3 });
			const held = holdNextCall(persistence);
			accept(A, 1, 2);
			accept(B, 1);
			const drained = track(buffer.drain());
			const reset = buffer.withGlobalResetBarrier(async () => {
				await persistence.clearSession(A);
				await persistence.clearSession(B);
			});
			await advanceTimeAsync(0);
			const callsDuringTheFirst = [...persistence.calls];

			settle(held);
			await reset;
			accept(A, 3, 4);
			await buffer.drain();

			expect(callsDuringTheFirst).toEqual(['[a1 a2]']);
			expect(persistence.calls).toEqual(['[a1 a2]', 'b1', 'clear', 'clear', '[a3 a4]']);
			expect([await stored(A), await stored(B)]).toEqual(['a3 a4', '']);
			expect(drained().status).not.toBe('pending');
			expect(buffer.getBacklogView()).toMatchObject({
				globalQuarantined: false,
				retainedFailureCount: 0,
				pendingThoughtCount: 0,
			});
		});

		it('runs an eviction that came during the call only when all of them are saved', async () => {
			const { persistence, buffer, accept, stored } = createHarness();
			const held = holdNextCall(persistence);
			accept(A, 1, 2, 3);
			const evicted = buffer.withSessionEvictionBarrier(A, () => stored(A));
			await advanceTimeAsync(0);
			const callsDuringTheFirst = persistence.calls.length;

			settle(held);

			expect(await evicted).toBe('a1 a2 a3');
			expect(callsDuringTheFirst).toBe(1);
		});

		it('sends nothing after a shutdown whose time ran out during the call', async () => {
			const { persistence, buffer, accept } = createHarness({ maxRetries: 3 });
			const held = holdNextCall(persistence);
			accept(A, 1, 2);
			const closed = track(buffer.closeForShutdown(TIMEOUT_MS));
			await advanceTimeAsync(TIMEOUT_MS);
			expect(closed()).toMatchObject({ reason: expect.any(ServerStopTimeoutError) });
			expect(closed()).toMatchObject({ reason: { pending: 2 } });

			settle(held);
			await advanceTimeAsync(0);

			expect(persistence.calls).toEqual(['[a1 a2]']);
			expect(buffer.isFlushing).toBe(false);
			expect(buffer.getBacklogView()).toMatchObject(
				refusal === undefined
					? { pendingThoughtCount: 0, retainedFailureCount: 0 }
					: { pendingThoughtCount: 2, retainedFailureCount: 1 }
			);
		});

		it('takes over the late answer of a call that timed out', async () => {
			const { persistence, buffer, accept, stored } = createHarness({ writeTimeout: TIMEOUT_MS });
			const held = holdNextCall(persistence);
			accept(A, 1, 2, 3);
			const drained = track(buffer.drain());
			await advanceTimeAsync(TIMEOUT_MS);
			expect(drained()).toMatchObject({
				reason: { failures: [{ cause: expect.any(PersistenceWriteTimeoutError) }], heldWrites: 2 },
			});
			expect(buffer.getBacklogView()).toMatchObject({
				pendingThoughtCount: 3,
				retainedFailureCount: 1,
			});

			settle(held);
			await advanceTimeAsync(0);
			expect(buffer.getBacklogView()).toMatchObject(
				refusal === undefined
					? { pendingThoughtCount: 0, retainedFailureCount: 0 }
					: { pendingThoughtCount: 3, retainedFailureCount: 1 }
			);
			await buffer.drain();

			expect(persistence.calls).toEqual(
				refusal === undefined ? ['[a1 a2 a3]'] : ['[a1 a2 a3]', 'a1', '[a2 a3]']
			);
			expect(await stored(A)).toBe('a1 a2 a3');
		});
	});
});
