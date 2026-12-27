import { vi } from 'vitest';

/** Taken at load, so it stays the real one while fake timers are installed. */
const realSetImmediate = setImmediate;

export function useFakeTimers(): void {
	vi.useFakeTimers({ shouldAdvanceTime: false });
}

export function advanceTime(ms: number): void {
	vi.advanceTimersByTime(ms);
}

/**
 * Gives the event loop real turns, with or without fake timers. A persistence drain takes one
 * between two writes, so the default lets the few writes of a test case finish.
 */
export async function eventLoopTurns(turns = 10): Promise<void> {
	for (let turn = 0; turn < turns; turn += 1) {
		await new Promise<void>((resolve) => {
			realSetImmediate(resolve);
		});
	}
}

/** Advances the fake clock and then lets a drain that this started send its writes. */
export async function advanceTimeAsync(ms: number): Promise<void> {
	await vi.advanceTimersByTimeAsync(ms);
	await eventLoopTurns();
}

export function useRealTimers(): void {
	vi.useRealTimers();
}
