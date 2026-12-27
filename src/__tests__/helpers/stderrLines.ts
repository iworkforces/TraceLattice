import { type Mock, vi } from 'vitest';

type WriteCallback = (error?: Error | null) => void;

/** One `process.stderr.write` call whose line has not left the process yet. */
export interface HeldWrite {
	readonly text: string;
	/** Reports the write as done, as the stream does once the reader took the line. */
	readonly written: WriteCallback;
}

function spyOnStderr(take: (write: HeldWrite) => boolean): void {
	vi.spyOn(process.stderr, 'write').mockImplementation(
		(
			chunk: string | Uint8Array,
			encodingOrCallback?: BufferEncoding | WriteCallback,
			callback?: WriteCallback
		): boolean =>
			take({
				text: String(chunk),
				written:
					(typeof encodingOrCallback === 'function' ? encodingOrCallback : callback) ?? (() => {}),
			})
	);
}

/**
 * Stands in for a stderr that takes every line at once. The returned mock is called once per line,
 * without its newline. `vi.restoreAllMocks()` gives stderr back.
 */
export function captureLogLines(): Mock<(line: string) => void> {
	const lines = vi.fn<(line: string) => void>();
	spyOnStderr(({ text, written }) => {
		lines(text.replace(/\n$/, ''));
		written();
		return true;
	});
	return lines;
}

/** Stands in for a stderr whose pipe is full: it keeps every line until the test reports it done. */
export function holdLogLines(): HeldWrite[] {
	const held: HeldWrite[] = [];
	spyOnStderr((write) => {
		held.push(write);
		return false;
	});
	return held;
}
