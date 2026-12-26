/**
 * Frozen copies of live records for queued snapshots.
 *
 * @module core/FrozenCopies
 */

function deepFreeze<T>(value: T): T {
	if (value !== null && typeof value === 'object') {
		for (const nested of Object.values(value)) deepFreeze(nested);
		Object.freeze(value);
	}
	return value;
}

/** @returns A deeply frozen copy that shares nothing with `value`. */
export function freezeClone<T>(value: T): T {
	return deepFreeze(structuredClone(value));
}

/**
 * Copies each live record once and shares the copy between all snapshots that list the record.
 *
 * A record that changes in place keeps its old copy until {@link forget} is called for it; earlier
 * snapshots keep that copy either way. Copies are held weakly by their live record, so one is freed
 * as soon as neither the record nor a snapshot is in use.
 */
export class FrozenCopies<T extends object> {
	private readonly _copies = new WeakMap<T, T>();

	/** @returns A frozen list of the records as they are now; only records without a copy are cloned. */
	public snapshot(records: readonly T[]): readonly T[] {
		return Object.freeze(records.map((record) => this._copyOf(record)));
	}

	/** Uses `copy`, a frozen copy the caller already has, for every later snapshot of `record`. */
	public share(record: T, copy: T): void {
		this._copies.set(record, copy);
	}

	/** The next snapshot copies `record` again. Needed after every change of the record itself. */
	public forget(record: T): void {
		this._copies.delete(record);
	}

	private _copyOf(record: T): T {
		const known = this._copies.get(record);
		if (known !== undefined) return known;
		const copy = freezeClone(record);
		this._copies.set(record, copy);
		return copy;
	}
}
