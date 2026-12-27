import { describe, expect, it } from 'vitest';
import { MinHeap } from '../../core/MinHeap.js';

describe('MinHeap', () => {
	it('returns values by ascending key while more are pushed', () => {
		const heap = new MinHeap<string>();
		for (const key of [5, 1, 4, 1, 3]) heap.push(key, `v${key}`);

		expect(heap.minKey).toBe(1);
		expect([heap.pop(), heap.pop(), heap.peek()]).toEqual(['v1', 'v1', 'v3']);

		heap.push(2, 'v2');
		heap.push(Number.POSITIVE_INFINITY, 'never');
		expect(Array.from({ length: 6 }, () => heap.pop())).toEqual([
			'v2',
			'v3',
			'v4',
			'v5',
			'never',
			undefined,
		]);
	});

	it('sorts a long scrambled sequence', () => {
		const heap = new MinHeap<number>();
		const keys = Array.from({ length: 1_000 }, (_, index) => (index * 7_919) % 1_009);
		for (const key of keys) heap.push(key, key);

		const popped = keys.map(() => heap.pop());

		expect(popped).toEqual([...keys].sort((left, right) => left - right));
		expect(heap.minKey).toBeUndefined();
	});

	it('forgets everything on clear', () => {
		const heap = new MinHeap<string>();
		heap.push(1, 'first');
		heap.clear();

		expect(heap.peek()).toBeUndefined();
		expect(heap.pop()).toBeUndefined();
	});
});
