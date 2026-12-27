/**
 * Attribution of a terminal write failure to the accepted work it belongs to.
 *
 * @module core/PersistenceWorkFailure
 */

import type { PersistenceWork, PersistenceWorkFailure } from '../contracts/persistence-work.js';
import { assertNever } from '../utils.js';

/**
 * @param work - Work the failure is attributed to; its payload is not copied.
 * @param attempts - Number of failed attempts. A refused call that carried several thoughts counts
 * only if no attempt followed it.
 * @param cause - Reason of the last failed call.
 * @returns A failure that matches `work` in the queue's token and version checks.
 */
export function createWorkFailure(
	work: PersistenceWork,
	attempts: number,
	cause: unknown
): PersistenceWorkFailure {
	switch (work.kind) {
		case 'thought':
		case 'backtrack':
			return { kind: work.kind, token: work.token, sessionId: work.sessionId, attempts, cause };
		case 'branch':
			return {
				kind: work.kind,
				operation: work.operation,
				token: work.token,
				sessionId: work.sessionId,
				key: work.key,
				version: work.version,
				attempts,
				cause,
			};
		case 'edge':
			return {
				kind: work.kind,
				token: work.token,
				sessionId: work.sessionId,
				key: work.key,
				version: work.version,
				attempts,
				cause,
			};
		case 'summary':
			return {
				kind: work.kind,
				token: work.token,
				sessionId: work.sessionId,
				key: work.key,
				version: work.version,
				attempts,
				cause,
			};
		default:
			return assertNever(work);
	}
}
