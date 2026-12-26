/**
 * Binary min-heap keyed by a number.
 *
 * @module core/MinHeap
 */

type HeapNode<T> = { readonly key: number; readonly value: T };

/**
 * Keeps values retrievable by their smallest key. Pushing and popping compare keys along one path
 * of the heap; values are never looked at. Values with equal keys leave in no particular order.
 *
 * @example
 * ```ts
 * const heap = new MinHeap<string>();
 * heap.push(2, 'second');
 * heap.push(1, 'first');
 * heap.pop(); // 'first'
 * ```
 */
export class MinHeap<T> {
	private readonly _nodes: HeapNode<T>[] = [];

	/** @returns The smallest key, or `undefined` when the heap is empty. */
	public get minKey(): number | undefined {
		return this._nodes[0]?.key;
	}

	/** @returns The value with the smallest key without removing it. */
	public peek(): T | undefined {
		return this._nodes[0]?.value;
	}

	public push(key: number, value: T): void {
		let index = this._nodes.length;
		while (index > 0) {
			const parentIndex = (index - 1) >> 1;
			const parent = this._nodes[parentIndex];
			if (parent === undefined || parent.key <= key) break;
			this._nodes[index] = parent;
			index = parentIndex;
		}
		this._nodes[index] = { key, value };
	}

	/** Removes and returns the value with the smallest key. */
	public pop(): T | undefined {
		const top = this._nodes[0];
		const last = this._nodes.pop();
		if (last !== undefined && this._nodes.length > 0) this._sinkFromTop(last);
		return top?.value;
	}

	public clear(): void {
		this._nodes.length = 0;
	}

	private _sinkFromTop(node: HeapNode<T>): void {
		let index = 0;
		while (true) {
			const left = 2 * index + 1;
			const right = this._nodes[left + 1];
			let childIndex = left;
			let child = this._nodes[left];
			if (child !== undefined && right !== undefined && right.key < child.key) {
				childIndex = left + 1;
				child = right;
			}
			if (child === undefined || child.key >= node.key) break;
			this._nodes[index] = child;
			index = childIndex;
		}
		this._nodes[index] = node;
	}
}
