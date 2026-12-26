import type { SessionId } from '../contracts/ids.js';
import type {
	PersistenceWork,
	PersistenceWorkFailure,
	PersistenceWorkToken,
} from '../contracts/persistence-work.js';
import { ERROR_CODES, SequentialThinkingError } from '../errors.js';
import { assertNever } from '../utils.js';
import type { PersistenceCallOutcome } from './PersistenceCallDeadline.js';

/** Names one withheld session and counts the others, so the message stays short. */
function describeDrainFailure(failures: number, withheld: readonly SessionId[]): string {
	const failed = `failed with ${failures} terminal ${failures === 1 ? 'failure' : 'failures'}`;
	const [first, ...others] = withheld;
	if (first === undefined) return `Persistence drain ${failed}`;
	const more = others.length === 1 ? ' and 1 other' : ` and ${others.length} others`;
	const sessions = `'${first}'${others.length === 0 ? '' : more}`;
	const kept = `sent no queued writes of session ${sessions}, because a reset failed and must be retried`;
	return `Persistence drain ${failures === 0 ? kept : `${failed} and ${kept}`}`;
}

/**
 * Error raised when an explicit persistence drain leaves accepted writes unsaved: they failed for
 * good, or they are withheld because the reset of their session, or of all sessions, failed.
 */
export class PersistenceDrainError extends SequentialThinkingError {
	/** Failures captured when the drain generation settled, those of withheld sessions included. */
	public readonly failures: readonly PersistenceWorkFailure[];
	/** Accepted writes of every kind that wait until the failed ones before them succeed. */
	public readonly heldWrites: number;
	/**
	 * Sessions with queued writes that are not sent because their reset, or one of all sessions,
	 * failed. Only another reset ends this, and it discards the writes.
	 */
	public readonly withheldSessions: readonly SessionId[];
	/** Cause of the first failure. */
	public override readonly cause: unknown;

	constructor(
		failures: readonly PersistenceWorkFailure[],
		heldWrites = 0,
		withheldSessions: readonly SessionId[] = []
	) {
		super(describeDrainFailure(failures.length, withheldSessions), ERROR_CODES.PERSISTENCE_DRAIN);
		this.name = 'PersistenceDrainError';
		this.failures = Object.freeze([...failures]);
		this.heldWrites = heldWrites;
		this.withheldSessions = Object.freeze([...withheldSessions]);
		this.cause = failures[0]?.cause;
	}
}

/** Errors inside each other that the log follows: a backend may link its causes in a circle. */
const MAX_LOGGED_CAUSES = 8;

/** Shown instead of the message of errors that quote the stored text they refuse, by error name. */
const REPLACED_MESSAGES = new Map([
	['SyntaxError', 'Stored data is malformed'],
	['ValiError', 'Stored data does not match its schema'],
]);

/**
 * What the log may show of the reason for a failed write: name, message and code of each error in
 * its chain of causes. Never log the reason itself. An error can carry the refused value in another
 * field, as a validation error does, and a backend can reject with that value instead of an error.
 * A message that quotes the refused text is replaced, see `REPLACED_MESSAGES`.
 */
export class LoggedPersistenceCause extends Error {
	/** Code of this error, for example `ENOSPC`. */
	public readonly code?: string | number;

	private constructor(message: string, source?: Error, cause?: LoggedPersistenceCause) {
		super(message, cause && { cause });
		if (source === undefined) return;
		this.name = source.name;
		// A stack starts with the message.
		if (message === source.message) this.stack = source.stack;
		const code: unknown = Reflect.get(source, 'code');
		if (typeof code === 'string' || typeof code === 'number') this.code = code;
	}

	public static from(reason: unknown, depth = MAX_LOGGED_CAUSES): LoggedPersistenceCause {
		if (!(reason instanceof Error)) {
			return new LoggedPersistenceCause('Backend rejected with a value that is not an error');
		}
		// An aggregate without a cause of its own lists the primary error first.
		const first: unknown = reason instanceof AggregateError ? reason.errors[0] : undefined;
		const cause = reason.cause ?? first;
		const inner = cause === undefined || depth === 1 ? undefined : this.from(cause, depth - 1);
		const message = REPLACED_MESSAGES.get(reason.name) ?? reason.message;
		return new LoggedPersistenceCause(message, reason, inner);
	}

	/** Code of the innermost error that has one: a backend may wrap the error that says what broke. */
	public get rootCode(): string | number | undefined {
		const inner = this.cause instanceof LoggedPersistenceCause ? this.cause.rootCode : undefined;
		return inner ?? this.code;
	}
}

/** Error raised when persistence work is submitted while a lifecycle owner holds the session. */
export class PersistenceSessionAdmissionClosedError extends SequentialThinkingError {
	/** Session whose persistence admission is closed. */
	public readonly sessionId: SessionId;

	constructor(sessionId: SessionId) {
		super(
			`Persistence admission for session '${sessionId}' is closed by a lifecycle barrier`,
			ERROR_CODES.PERSISTENCE_SESSION_ADMISSION_CLOSED
		);
		this.name = 'PersistenceSessionAdmissionClosedError';
		this.sessionId = sessionId;
	}
}

/** Error raised when an owning async call chain tries to reacquire its session barrier. */
export class PersistenceSessionBarrierReentrancyError extends SequentialThinkingError {
	/** Session already owned by the current async call chain. */
	public readonly sessionId: SessionId;

	constructor(sessionId: SessionId) {
		super(
			`Persistence lifecycle barrier for session '${sessionId}' is not reentrant`,
			ERROR_CODES.PERSISTENCE_SESSION_BARRIER_REENTRANCY
		);
		this.name = 'PersistenceSessionBarrierReentrancyError';
		this.sessionId = sessionId;
	}
}

/** Error raised when a session already holds its limit of unacknowledged thought writes. */
export class PersistenceBacklogFullError extends SequentialThinkingError {
	/** Session whose persistence backlog is full. */
	public readonly sessionId: SessionId;
	/** Unacknowledged thought and backtrack writes at the time of rejection. */
	public readonly pending: number;
	/** Configured per-session limit. */
	public readonly limit: number;

	constructor(sessionId: SessionId, pending: number, limit: number) {
		super(
			`Persistence backlog for session '${sessionId}' is full: ${pending} of ${limit} thought writes are unacknowledged. Retry after the persistence backend recovers.`,
			ERROR_CODES.PERSISTENCE_BACKLOG_FULL
		);
		this.name = 'PersistenceBacklogFullError';
		this.sessionId = sessionId;
		this.pending = pending;
		this.limit = limit;
	}
}

/** Backend call reported by a {@link PersistenceWriteTimeoutError}. */
export type PersistenceTimedOutCall =
	| {
			readonly kind: 'work';
			readonly operation: PersistenceWork['kind'];
			readonly token: PersistenceWorkToken;
			readonly sessionId: SessionId;
	  }
	| { readonly kind: 'clearSession'; readonly sessionId: SessionId }
	| { readonly kind: 'clearAll' }
	| { readonly kind: 'close' };

function describeTimedOutCall(call: PersistenceTimedOutCall): string {
	switch (call.kind) {
		case 'work':
			return `${call.operation} write ${call.token} for session '${call.sessionId}'`;
		case 'clearSession':
			return `clearSession for session '${call.sessionId}'`;
		case 'clearAll':
			return 'clearAll';
		case 'close':
			return 'backend close';
		default:
			return assertNever(call);
	}
}

/**
 * Error raised when a persistence backend call outlives `persistenceWriteTimeout`.
 *
 * The call itself keeps running: `lateOutcome` settles once with its real outcome and
 * never rejects, so the caller can apply that outcome instead of sending the work again.
 */
export class PersistenceWriteTimeoutError extends SequentialThinkingError {
	/** Deadline the call exceeded, in milliseconds. */
	public readonly timeoutMs: number;
	/** Identity of the backend call that did not settle in time. */
	public readonly call: PersistenceTimedOutCall;
	/** Eventual outcome of the same backend call. */
	public readonly lateOutcome: Promise<PersistenceCallOutcome>;

	constructor(
		timeoutMs: number,
		call: PersistenceTimedOutCall,
		lateOutcome: Promise<PersistenceCallOutcome>
	) {
		super(
			`Persistence ${describeTimedOutCall(call)} did not settle within ${timeoutMs}ms`,
			ERROR_CODES.PERSISTENCE_WRITE_TIMEOUT
		);
		this.name = 'PersistenceWriteTimeoutError';
		this.timeoutMs = timeoutMs;
		this.call = Object.freeze({ ...call });
		this.lateOutcome = lateOutcome;
	}
}
