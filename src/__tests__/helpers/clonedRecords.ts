import { setFlagsFromString } from 'node:v8';
import { runInNewContext } from 'node:vm';
import { vi } from 'vitest';
import { eventLoopTurns } from './timers.js';

/** Runs `action` and counts the records it clones. A cloned array counts once per record in it. */
export function countClonedRecords(action: () => void): number {
	const clone = vi.spyOn(globalThis, 'structuredClone');
	try {
		action();
		return clone.mock.calls
			.map(([value]) => (Array.isArray(value) ? value.length : 1))
			.reduce((total, records) => total + records, 0);
	} finally {
		clone.mockRestore();
	}
}

/**
 * Counts the objects that something still refers to, after a full garbage collection. The turn
 * before it ends the job that created or read the references, which would keep their targets alive.
 */
export async function countRetained(targets: readonly WeakRef<object>[]): Promise<number> {
	setFlagsFromString('--expose-gc');
	const collectGarbage: () => void = runInNewContext('gc');
	await eventLoopTurns(1);
	collectGarbage();
	return targets.filter((target) => target.deref() !== undefined).length;
}

export function isDeepFrozen(value: unknown): boolean {
	if (typeof value !== 'object' || value === null) return true;
	return Object.isFrozen(value) && Object.values(value).every(isDeepFrozen);
}
