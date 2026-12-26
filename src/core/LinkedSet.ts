/**
 * Insertion-ordered set with a constant-time front.
 *
 * @module core/LinkedSet
 */

type Link<T> = {
	readonly value: T;
	previous: Link<T> | undefined;
	next: Link<T> | undefined;
};

/**
 * Set that is read in insertion order. Use it instead of `Set` for a queue that is consumed from the
 * front: engines step over the deleted slots of a `Set` one by one, which makes emptying a long one
 * quadratic.
 *
 * @example
 * ```ts
 * const queue = new LinkedSet<string>();
 * queue.add('first');
 * queue.add('second');
 * queue.delete('first');
 * for (const value of queue) console.log(value); // 'second'
 * ```
 */
export class LinkedSet<T> implements Iterable<T> {
	private readonly _links = new Map<T, Link<T>>();
	private _first: Link<T> | undefined;
	private _last: Link<T> | undefined;

	public get size(): number {
		return this._links.size;
	}

	/** Appends `value` unless the set already contains it. */
	public add(value: T): void {
		if (this._links.has(value)) return;
		const link: Link<T> = { value, previous: this._last, next: undefined };
		this._links.set(value, link);
		if (this._last === undefined) this._first = link;
		else this._last.next = link;
		this._last = link;
	}

	/** @returns Whether the set contained `value`. */
	public delete(value: T): boolean {
		const link = this._links.get(value);
		if (link === undefined) return false;
		this._links.delete(value);
		if (link.previous === undefined) this._first = link.next;
		else link.previous.next = link.next;
		if (link.next === undefined) this._last = link.previous;
		else link.next.previous = link.previous;
		return true;
	}

	public *[Symbol.iterator](): Iterator<T> {
		for (let link = this._first; link !== undefined; link = link.next) yield link.value;
	}

	/** Reads the values that were added after `value`; none when the set does not contain it. */
	public *after(value: T): Generator<T> {
		for (let link = this._links.get(value)?.next; link !== undefined; link = link.next) {
			yield link.value;
		}
	}
}
