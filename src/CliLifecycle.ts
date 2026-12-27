import { DEFAULT_SHUTDOWN_DEADLINE_MS } from './config/CliTransportConfig.js';
import { CliShutdownTimeoutError, TransportStopTimeoutError } from './errors.js';

export const CLI_SHUTDOWN_DEADLINE_MS = DEFAULT_SHUTDOWN_DEADLINE_MS;

export interface CliOwnedResource {
	/** Stops within `timeoutMs`, the budget from `serverStopBudgetMs` of the total deadline. */
	stop(timeoutMs: number): void | Promise<void>;
}

export interface CliTransportResource {
	stop(timeoutMs: number): void | Promise<void>;
}

export interface CliShutdownBoundary {
	reportFailure(error: unknown): void | Promise<void>;
	exit(code: 0 | 1): void | Promise<void>;
}

export interface CliLifecycleOptions {
	readonly deadlineMs?: number;
	readonly clock?: CliLifecycleClock;
}

export interface CliLifecycleClock {
	setTimeout(callback: () => void, delayMs: number): NodeJS.Timeout;
	clearTimeout(handle: NodeJS.Timeout): void;
}

const SYSTEM_CLOCK: CliLifecycleClock = {
	setTimeout: (callback, delayMs) => setTimeout(callback, delayMs),
	clearTimeout: (handle) => clearTimeout(handle),
};

const SHUTDOWN_FAILURE_MESSAGE = 'CLI shutdown did not complete cleanly';

/** Stands for the server of a start that failed: whoever created it has released what it opened. */
const NO_SERVER: CliOwnedResource = { stop: () => undefined };

export function transportStopSliceMs(totalMs: number): number {
	return Math.max(1, Math.floor(totalMs / 2));
}

/** The end of the deadline that the server stop leaves free, so that its own error comes first. */
function serverStopReserveMs(totalMs: number): number {
	return Math.min(1000, Math.floor(totalMs / 10));
}

/**
 * The server stop's own budget inside a total shutdown deadline: what is left after the transport
 * slice and a reserve of a tenth of the deadline (at most 1000 ms). The total timer is armed before
 * the transport phase and the server's timers only after it, so a budget of `total - slice` could
 * never expire first; the reserve lets a server that honours its budget report its own typed error
 * before the total deadline, and also absorbs event-loop lag on the slice guard. Below roughly
 * 100 ms the reserve is smaller than timer lag, so the total deadline can win and report
 * `CLI_SHUTDOWN_TIMEOUT`, as before this budget existed.
 */
export function serverStopBudgetMs(totalMs: number): number {
	return Math.max(1, totalMs - transportStopSliceMs(totalMs) - serverStopReserveMs(totalMs));
}

function appendFailure(failures: unknown[], failure: unknown): void {
	if (failure instanceof AggregateError) {
		for (const nestedFailure of failure.errors) appendFailure(failures, nestedFailure);
		return;
	}
	failures.push(failure);
}

function collectFailures(first: readonly unknown[], second: readonly unknown[]): unknown[] {
	const failures: unknown[] = [];
	for (const failure of [...first, ...second]) appendFailure(failures, failure);
	return failures;
}

async function invoke(stop: () => void | Promise<void>): Promise<void> {
	await stop();
}

/**
 * Starts `stop` at once, then arms a guard that rejects with `TransportStopTimeoutError` when
 * `stop` has not settled after `timeoutMs`. The guard is armed second so that a stopper with its
 * own timer of the same length settles first and its typed error wins.
 */
export function stopWithin(
	stop: () => void | Promise<void>,
	timeoutMs: number,
	clock: CliLifecycleClock = SYSTEM_CLOCK
): Promise<void> {
	const guard = Promise.withResolvers<void>();
	const stopping = invoke(stop);
	const timer = clock.setTimeout(
		() => guard.reject(new TransportStopTimeoutError(timeoutMs, null)),
		timeoutMs
	);
	return Promise.race([stopping, guard.promise]).finally(() => clock.clearTimeout(timer));
}

/**
 * The transport phase of one shutdown. `settled` never rejects and resolves when the transport
 * stopped, failed, or overran its slice; `failures()` reports the transport's own failure once it
 * has rejected and the slice guard's error otherwise, so an overrun slice stays a failure even
 * when the transport stops cleanly afterwards.
 */
class TransportStopRun {
	readonly settled: Promise<void>;
	private _real: readonly unknown[] | null = null;
	private _guard: readonly unknown[] = [];

	constructor(transport: CliTransportResource, sliceMs: number, clock: CliLifecycleClock) {
		this.settled = stopWithin(
			async () => {
				try {
					await transport.stop(sliceMs);
					this._real = [];
				} catch (error) {
					this._real = [error];
					throw error;
				}
			},
			sliceMs,
			clock
		).then(
			() => undefined,
			(error: unknown) => {
				if (this._real === null) this._guard = [error];
			}
		);
	}

	failures(): readonly unknown[] {
		return this._real !== null && this._real.length > 0 ? this._real : this._guard;
	}
}

/**
 * The single owner of what a CLI process has to stop. The server may still be on its way: pass the
 * promise of it, and a shutdown waits for the server, stops it, and gives up at the deadline.
 */
export class CliLifecycle {
	private readonly _creation: Promise<CliOwnedResource>;
	/** Null while the server is still being created. */
	private _server: CliOwnedResource | null;
	private _startupFailed = false;
	private readonly _deadlineMs: number;
	private readonly _clock: CliLifecycleClock;
	private _transport: CliTransportResource | null = null;
	private _shutdownPromise: Promise<void> | null = null;
	private _expiresAt: number | null = null;

	constructor(
		server: CliOwnedResource | Promise<CliOwnedResource>,
		options: CliLifecycleOptions = {}
	) {
		this._server = server instanceof Promise ? null : server;
		// The caller awaits the same promise and reports why the server could not be created.
		this._creation = Promise.resolve(server).catch(() => {
			this._startupFailed = true;
			return NO_SERVER;
		});
		void this._creation.then((created) => {
			this._server = created;
		});
		this._deadlineMs = options.deadlineMs ?? CLI_SHUTDOWN_DEADLINE_MS;
		this._clock = options.clock ?? SYSTEM_CLOCK;
	}

	/** Whether a shutdown has begun; a start still in progress then has to end without serving. */
	get isShuttingDown(): boolean {
		return this._shutdownPromise !== null;
	}

	/** Whether the start failed, so that its error decides the report and the exit code. */
	get startupFailed(): boolean {
		return this._startupFailed;
	}

	attachTransport(transport: CliTransportResource): void {
		if (this._transport) throw new TypeError('CLI transport owner is already attached');
		this._transport = transport;
	}

	shutdown(): Promise<void> {
		if (this._shutdownPromise) return this._shutdownPromise;
		this._expiresAt = performance.now() + this._deadlineMs;
		const completion = Promise.withResolvers<void>();
		this._shutdownPromise = completion.promise;
		void this._stopAll().then(completion.resolve, completion.reject);
		return this._shutdownPromise;
	}

	/** What is left of the deadline of a started shutdown, else the whole deadline. */
	remainingMs(): number {
		if (this._expiresAt === null) return this._deadlineMs;
		return Math.max(0, this._expiresAt - performance.now());
	}

	async rollbackStartup(startupFailure: unknown): Promise<never> {
		this._startupFailed = true;
		const rollbackFailure = await this.shutdown().then(
			() => null,
			(error: unknown) => error
		);
		if (rollbackFailure === null) throw startupFailure;
		const failures = [startupFailure];
		appendFailure(failures, rollbackFailure);
		throw new AggregateError(failures, 'CLI startup failed and rollback did not complete cleanly');
	}

	private async _stopAll(): Promise<void> {
		const expiry = Promise.withResolvers<void>();
		const timer = this._clock.setTimeout(() => expiry.resolve(), this._deadlineMs);
		const transportRun = this._transport
			? new TransportStopRun(this._transport, transportStopSliceMs(this._deadlineMs), this._clock)
			: null;
		try {
			await this._stopWithinBudget(transportRun, expiry.promise);
		} finally {
			this._clock.clearTimeout(timer);
		}
	}

	private async _stopWithinBudget(
		transportRun: TransportStopRun | null,
		expired: Promise<void>
	): Promise<void> {
		if (transportRun) await Promise.race([transportRun.settled, expired]);
		const serverStopped = this._stopServer().then(
			() => [],
			(error: unknown) => [error]
		);
		const serverFailures = await Promise.race([serverStopped, expired.then(() => null)]);
		const transportFailures = transportRun?.failures() ?? [];
		if (serverFailures === null) throw this._timeoutFailure(transportFailures);
		const failures = collectFailures(transportFailures, serverFailures);
		if (failures.length > 0) throw new AggregateError(failures, SHUTDOWN_FAILURE_MESSAGE);
	}

	private async _stopServer(): Promise<void> {
		const budgetMs = serverStopBudgetMs(this._deadlineMs);
		if (this._server) return this._server.stop(budgetMs);
		const server = await this._creation;
		// The wait has used up a part of the deadline that the fixed budget does not know about.
		const leftMs = this.remainingMs() - serverStopReserveMs(this._deadlineMs);
		await server.stop(Math.max(1, Math.min(budgetMs, Math.floor(leftMs))));
	}

	private _timeoutFailure(transportFailures: readonly unknown[]): Error {
		const timeout = new CliShutdownTimeoutError(this._deadlineMs);
		if (transportFailures.length === 0) return timeout;
		return new AggregateError(
			collectFailures(transportFailures, [timeout]),
			SHUTDOWN_FAILURE_MESSAGE
		);
	}
}

/**
 * Creates the one handler for every shutdown trigger. When the start has failed, the report and the
 * exit belong to the caller of `rollbackStartup`, and the handler only joins the shutdown.
 */
export function createCliShutdownHandler(
	lifecycle: CliLifecycle,
	boundary: CliShutdownBoundary
): () => Promise<void> {
	let handlerPromise: Promise<void> | null = null;
	return (): Promise<void> => {
		if (handlerPromise) return handlerPromise;
		handlerPromise = lifecycle.shutdown().then(
			async () => {
				if (!lifecycle.startupFailed) await boundary.exit(0);
			},
			async (error: unknown) => {
				if (lifecycle.startupFailed) return;
				await boundary.reportFailure(error);
				await boundary.exit(1);
			}
		);
		return handlerPromise;
	};
}
