/**
 * Bounded persistence dispatch for one accepted work item.
 *
 * @module PersistenceWriter
 */

import type { PersistenceBackend } from '../contracts/PersistenceBackend.js';
import type {
	PersistenceWork,
	PersistenceWorkFailure,
	ThoughtWork,
} from '../contracts/persistence-work.js';
import { assertNever, MAX_TIMER_DELAY_MS } from '../utils.js';
import { callWithinDeadline, type PersistenceCallOutcome } from './PersistenceCallDeadline.js';
import { PersistenceWriteTimeoutError } from './PersistenceBufferErrors.js';
import { createWorkFailure } from './PersistenceWorkFailure.js';

const DEFAULT_RETRY_DELAYS = [100, 500, 2000] as const;

/** Async scheduler used between persistence attempts. */
export type PersistenceDelay = (milliseconds: number) => Promise<void>;

/**
 * Answer to a retry admission: `true` admits, `false` refuses, and a promise means the answer is
 * not known yet and the writer asks again once it settles.
 */
export type PersistenceRetryAdmission = boolean | Promise<void>;

/** Immutable dependencies and retry policy for {@link PersistenceWriter}. */
export type PersistenceWriterConfig = {
	readonly persistence: PersistenceBackend;
	readonly maxRetries: number;
	readonly retryDelays?: readonly number[];
	readonly delay?: PersistenceDelay;
	/** Per-call deadline in milliseconds; `undefined` waits on every call without a deadline. */
	readonly writeTimeout?: number;
	/**
	 * Takes over the wait between two attempts. Called in the step in which an attempt failed and
	 * another one is left, with the promise of the retry delay. The writer goes on once the returned
	 * promise settles; a rejection rejects the write. The default waits for the delay.
	 */
	readonly waitForRetry?: (work: PersistenceWork, delay: Promise<void>) => Promise<void>;
	/**
	 * Lists the queued thoughts that the first call for `work` may save as well. Asked in the step
	 * that makes the call, and only if the backend has `saveThoughtsForSession`.
	 */
	readonly followersOf?: (work: PersistenceWork) => readonly ThoughtWork[];
	/** Told of a refused call that carried followers; the write goes on alone afterwards. */
	readonly onBatchRefused?: (
		work: PersistenceWork,
		followers: readonly ThoughtWork[],
		reason: unknown
	) => void;
	/**
	 * Consulted after each retry wait and after a refused call with followers, never before the first
	 * call. On `true` the retry is dispatched in the same synchronous step as the answer, so nothing
	 * runs between the decision and the backend call. `false` ends the write without another dispatch:
	 * the failure keeps the attempts made and the cause of the last call. A promise makes the writer
	 * wait and ask again. `undefined` admits every retry without an extra await.
	 */
	readonly admitRetry?: (work: PersistenceWork) => PersistenceRetryAdmission;
};

/** What became of one write. */
export type PersistenceWriteResult = {
	/** Terminal failure of the write; missing when it was written. */
	readonly failure?: PersistenceWorkFailure;
	/**
	 * Thoughts that the last call carried as well. They were written together with the write. After a
	 * timeout they share the late outcome of that call.
	 */
	readonly followers: readonly ThoughtWork[];
};

type AttemptOutcome =
	| PersistenceCallOutcome
	| { readonly kind: 'timedOut'; readonly error: PersistenceWriteTimeoutError };

function defaultDelay(milliseconds: number): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

/**
 * Writes one sealed persistence item with a bounded retry policy.
 *
 * The writer owns no queue or generation state. Each call preserves the work
 * coordinates and delegates retention or error aggregation to its caller.
 *
 * With `writeTimeout`, an attempt that has not settled by the deadline ends the write:
 * the failure's cause is a {@link PersistenceWriteTimeoutError} whose `lateOutcome`
 * reports the same backend call, and no further attempt is dispatched.
 *
 * With `waitForRetry`, the caller decides when a write that failed an attempt goes on, so it can
 * send other work meanwhile. The writer keeps the number of attempts and their delays.
 *
 * With `admitRetry`, the writer asks after that wait, and after a refused call with followers,
 * whether it may go on. The next call starts in the same synchronous step as the admission; without
 * one the write ends as a failure of the attempts already made.
 *
 * With `followersOf`, the first call for a thought saves the thoughts queued behind it as well, if
 * the backend can.
 *
 * @example
 * ```ts
 * const writer = new PersistenceWriter({ persistence, maxRetries: 0 });
 * const { failure } = await writer.write(work);
 * if (failure !== undefined) failures.push(failure);
 * ```
 */
export class PersistenceWriter {
	private readonly _persistence: PersistenceBackend;
	private readonly _maxRetries: number;
	private readonly _retryDelays: readonly number[];
	private readonly _delay: PersistenceDelay;
	private readonly _writeTimeout: number | undefined;
	private readonly _waitForRetry: PersistenceWriterConfig['waitForRetry'];
	private readonly _admitRetry: PersistenceWriterConfig['admitRetry'];
	private readonly _followersOf: PersistenceWriterConfig['followersOf'];
	private readonly _onBatchRefused: PersistenceWriterConfig['onBatchRefused'];

	/**
	 * Creates a bounded writer.
	 *
	 * @param config - Persistence dependency, retry bound, cadence, delay scheduler, and deadline.
	 * @throws {RangeError} When `maxRetries` is not a non-negative safe integer, or when
	 * `writeTimeout` is not a finite number above 0 and at most 2147483647.
	 */
	public constructor(config: PersistenceWriterConfig) {
		if (!Number.isSafeInteger(config.maxRetries) || config.maxRetries < 0) {
			throw new RangeError('maxRetries must be a non-negative safe integer');
		}
		const timeout = config.writeTimeout;
		if (timeout !== undefined && !(timeout > 0 && timeout <= MAX_TIMER_DELAY_MS)) {
			throw new RangeError(`writeTimeout must be above 0 and at most ${MAX_TIMER_DELAY_MS}`);
		}

		this._persistence = config.persistence;
		this._maxRetries = config.maxRetries;
		this._retryDelays = [...(config.retryDelays ?? DEFAULT_RETRY_DELAYS)];
		this._delay = config.delay ?? defaultDelay;
		this._writeTimeout = timeout;
		this._waitForRetry = config.waitForRetry;
		this._admitRetry = config.admitRetry;
		this._followersOf = config.followersOf;
		this._onBatchRefused = config.onBatchRefused;
	}

	/**
	 * Writes one item once initially and at most `maxRetries` additional times.
	 *
	 * The first call also carries the followers of the item, if there are any and the backend can
	 * save several thoughts at once. A backend that refuses such a call has stored nothing. The item
	 * then goes on alone, without a delay and with all of its attempts, and its followers stay with
	 * the caller.
	 *
	 * @param work - Sealed persistence item selected by the coordinator.
	 * @returns The followers of the last call, and the failure of the item if it was not written.
	 */
	public async write(work: PersistenceWork): Promise<PersistenceWriteResult> {
		const admitRetry = this._admitRetry;
		let followers = this._followersOfFirstCall(work);
		let called = false;
		/** Calls that carried the item alone. */
		let attempts = 0;
		let finalCause: unknown;

		while (attempts <= this._maxRetries) {
			if (attempts > 0) {
				const delay = this._delay(this._retryDelay(attempts - 1));
				await (this._waitForRetry?.(work, delay) ?? delay);
			}
			if (called && admitRetry !== undefined) {
				// No await may sit between a `true` answer and the dispatch below.
				let admission = admitRetry(work);
				while (typeof admission !== 'boolean') {
					await admission;
					admission = admitRetry(work);
				}
				if (!admission) return this._failed(work, Math.max(attempts, 1), finalCause);
			}

			const carried = followers;
			followers = [];
			called = true;
			const timeoutMs = this._writeTimeout;
			if (timeoutMs === undefined) {
				try {
					await this._dispatch(work, carried);
					return { followers: carried };
				} catch (cause) {
					finalCause = cause;
				}
			} else {
				const outcome = await this._attemptWithinDeadline(work, carried, timeoutMs);
				if (outcome.kind === 'fulfilled') return { followers: carried };
				if (outcome.kind === 'timedOut') {
					return this._failed(work, attempts + 1, outcome.error, carried);
				}
				finalCause = outcome.reason;
			}
			if (carried.length === 0) attempts += 1;
			else this._onBatchRefused?.(work, carried, finalCause);
		}

		return this._failed(work, attempts, finalCause);
	}

	private _followersOfFirstCall(work: PersistenceWork): readonly ThoughtWork[] {
		if (this._persistence.saveThoughtsForSession === undefined) return [];
		return this._followersOf?.(work) ?? [];
	}

	private _failed(
		work: PersistenceWork,
		attempts: number,
		cause: unknown,
		followers: readonly ThoughtWork[] = []
	): PersistenceWriteResult {
		return { followers, failure: createWorkFailure(work, attempts, cause) };
	}

	private _retryDelay(retryIndex: number): number {
		return this._retryDelays[retryIndex] ?? this._retryDelays.at(-1) ?? 0;
	}

	private async _attemptWithinDeadline(
		work: PersistenceWork,
		followers: readonly ThoughtWork[],
		timeoutMs: number
	): Promise<AttemptOutcome> {
		const outcome = await callWithinDeadline(() => this._dispatch(work, followers), timeoutMs);
		if (outcome.kind !== 'timedOut') return outcome;
		const call = {
			kind: 'work',
			operation: work.kind,
			token: work.token,
			sessionId: work.sessionId,
		} as const;
		return {
			kind: 'timedOut',
			error: new PersistenceWriteTimeoutError(timeoutMs, call, outcome.lateOutcome),
		};
	}

	private async _dispatch(work: PersistenceWork, followers: readonly ThoughtWork[]): Promise<void> {
		switch (work.kind) {
			case 'thought':
				if (followers.length > 0 && this._persistence.saveThoughtsForSession !== undefined) {
					const thoughts = [work, ...followers].map(({ thought }) => thought);
					return this._persistence.saveThoughtsForSession(work.sessionId, thoughts);
				}
				return this._persistence.saveThoughtForSession(work.sessionId, work.thought);
			case 'backtrack':
				return this._persistence.saveBacktrackForSession(
					work.sessionId,
					work.thought,
					work.targetThoughtId
				);
			case 'branch':
				if (work.operation === 'delete') {
					return this._persistence.deleteBranchForSession(work.sessionId, work.key);
				}
				return this._persistence.saveBranchForSession(work.sessionId, work.key, work.snapshot);
			case 'edge':
				return this._persistence.saveEdges(work.sessionId, work.snapshot);
			case 'summary':
				return this._persistence.saveSummaries(work.sessionId, work.snapshot);
			default:
				return assertNever(work);
		}
	}
}
