import type { IMetrics } from '../contracts/interfaces.js';
import { getErrorMessage } from '../errors.js';
import type { Logger } from '../logger/StructuredLogger.js';

/** Label values of the call time histogram. All built-in backends share them; File has `save_thoughts`. */
export type PersistenceOperation =
	| 'clear_all'
	| 'clear_session'
	| 'delete_branch'
	| 'health_check'
	| 'list_branches'
	| 'list_sessions'
	| 'load_branch'
	| 'load_edges'
	| 'load_history'
	| 'load_restore'
	| 'load_summaries'
	| 'save_backtrack'
	| 'save_branch'
	| 'save_edges'
	| 'save_summaries'
	| 'save_thought'
	| 'save_thoughts';

/** What the server lends a backend. Configuration cannot set or replace any of it. */
export interface PersistenceBackendServices {
	readonly logger?: Logger | undefined;
	readonly metrics?: IMetrics | undefined;
}

/**
 * Records how long the calls of one backend take, including the wait for an earlier call.
 *
 * The operation name is the only label: a session id or a path would add a series per value.
 */
export class PersistenceTimer {
	private readonly _logger: Logger | undefined;
	private readonly _metrics: IMetrics | undefined;
	private _reportedFailure = false;

	constructor(services: PersistenceBackendServices = {}) {
		this._logger = services.logger;
		this._metrics = services.metrics;
	}

	/** Runs `action` and times it whether it succeeds or fails. Its outcome passes through. */
	public async time<T>(operation: PersistenceOperation, action: () => T | Promise<T>): Promise<T> {
		const startedAt = performance.now();
		try {
			return await action();
		} finally {
			this._record(operation, (performance.now() - startedAt) / 1000);
		}
	}

	/** Never throws: a saved thought must not be reported as failed because of its measurement. */
	private _record(operation: PersistenceOperation, seconds: number): void {
		try {
			this._metrics?.histogram('persistence_op_duration_seconds', seconds, { operation });
		} catch (error) {
			if (this._reportedFailure) return;
			this._reportedFailure = true;
			this._logger?.warn('Could not record the duration of persistence calls', {
				error: getErrorMessage(error),
			});
		}
	}
}
