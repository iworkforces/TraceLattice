/** Writes the line that reports how many lines before it were dropped. */
export type DropReport = (dropped: number) => string;

/**
 * Writes log lines to a stream whose reader may be slow, absent or gone, without ever blocking.
 *
 * Every line goes to the stream at once, so the stream keeps the order. A stream such as
 * `process.stderr` holds in memory what its reader has not taken, without a limit of its own. This
 * class counts those bytes, from the write until its callback, and drops new lines once they would
 * pass the limit. `console.error` is no alternative: under Bun it blocks the process or cuts lines
 * when the pipe is full.
 */
export class LogLineWriter {
	private readonly _stream: NodeJS.WritableStream;
	private readonly _maxPendingBytes: number;
	private _pendingBytes = 0;
	private _dropped = 0;
	private _reportDrops: DropReport = String;
	private readonly _flushWaiters = new Set<() => void>();

	constructor(stream: NodeJS.WritableStream, maxPendingBytes: number) {
		this._stream = stream;
		this._maxPendingBytes = maxPendingBytes;
		// A closed reader also ends in the write callback, which gives the bytes back. Without a
		// listener the event would end the process.
		stream.on('error', () => undefined);
	}

	/**
	 * Writes one line, given without its newline, or drops it. After a drop every line is dropped
	 * until half of the limit is free; then one line from `reportDrops` marks the gap.
	 */
	write(line: string, reportDrops: DropReport): void {
		const fits = this._pendingBytes + byteLengthOf(line) <= this._maxPendingBytes;
		if (this._dropped === 0 && fits) {
			this._send(line);
			return;
		}
		this._dropped += 1;
		this._reportDrops = reportDrops;
		this._resume();
	}

	/** Resolves when no line is pending any more, and after `timeoutMs` at the latest. */
	async flush(timeoutMs: number): Promise<void> {
		if (this._pendingBytes === 0) return;
		const { promise, resolve } = Promise.withResolvers<void>();
		const timer = setTimeout(resolve, timeoutMs);
		this._flushWaiters.add(resolve);
		await promise;
		clearTimeout(timer);
		this._flushWaiters.delete(resolve);
	}

	private _send(line: string): void {
		const bytes = byteLengthOf(line);
		this._pendingBytes += bytes;
		this._stream.write(`${line}\n`, () => {
			this._pendingBytes -= bytes;
			this._resume();
			if (this._pendingBytes > 0) return;
			for (const resolve of this._flushWaiters) resolve();
		});
	}

	private _resume(): void {
		if (this._dropped === 0 || this._pendingBytes > this._maxPendingBytes / 2) return;
		const report = this._reportDrops(this._dropped);
		this._dropped = 0;
		this._send(report);
	}
}

function byteLengthOf(line: string): number {
	return Buffer.byteLength(line) + 1;
}
