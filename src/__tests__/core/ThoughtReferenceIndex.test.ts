import { describe, expect, it, vi } from 'vitest';

import { asSessionId, asThoughtId } from '../../contracts/ids.js';
import type { ThoughtData } from '../../core/thought.js';
import { ThoughtReferenceIndex } from '../../core/ThoughtReferenceIndex.js';
import { createTestThought } from '../helpers/factories.js';

const SESSION = asSessionId('indexed');

describe('ThoughtReferenceIndex', () => {
	it('ref-counts repeated stable ids and removes identity only at zero', () => {
		const index = new ThoughtReferenceIndex();
		const thought = createTestThought({ id: 'same', thought_number: 5 });
		index.add(SESSION, thought);
		index.add(SESSION, thought);

		index.remove(SESSION, thought);
		expect(index.resolve(SESSION, 5)).toEqual({
			kind: 'unique',
			thoughtId: asThoughtId('same'),
		});
		index.remove(SESSION, thought);
		expect(index.resolve(SESSION, 5)).toEqual({ kind: 'missing' });
	});

	it('removing an unknown record leaves existing resolution unchanged', () => {
		const index = new ThoughtReferenceIndex();
		index.add(SESSION, createTestThought({ id: 'kept', thought_number: 2 }));

		index.remove(SESSION, createTestThought({ id: 'unknown', thought_number: 2 }));
		expect(index.resolve(SESSION, 2)).toEqual({
			kind: 'unique',
			thoughtId: asThoughtId('kept'),
		});
	});

	it('replaceSession discards stale buckets and skips idless records', () => {
		const index = new ThoughtReferenceIndex();
		index.add(SESSION, createTestThought({ id: 'stale', thought_number: 1 }));
		const idless = createTestThought({ thought_number: 8 });
		delete idless.id;

		index.replaceSession(SESSION, [idless, createTestThought({ id: 'fresh', thought_number: 9 })]);
		expect(index.resolve(SESSION, 1)).toEqual({ kind: 'missing' });
		expect(index.resolve(SESSION, 8)).toEqual({ kind: 'missing' });
		expect(index.resolve(SESSION, 9)).toEqual({
			kind: 'unique',
			thoughtId: asThoughtId('fresh'),
		});
	});

	it('keeps the prior session index when replacement iteration fails', () => {
		const index = new ThoughtReferenceIndex();
		index.add(SESSION, createTestThought({ id: 'prior', thought_number: 3 }));
		function* failingReplacement() {
			yield createTestThought({ id: 'partial', thought_number: 4 });
			throw new Error('controlled iteration failure');
		}

		expect(() => index.replaceSession(SESSION, failingReplacement())).toThrow(
			'controlled iteration failure'
		);
		expect(index.resolve(SESSION, 3)).toEqual({
			kind: 'unique',
			thoughtId: asThoughtId('prior'),
		});
		expect(index.resolve(SESSION, 4)).toEqual({ kind: 'missing' });
	});

	it('clearSession preserves other session buckets', () => {
		const index = new ThoughtReferenceIndex();
		const other = asSessionId('other');
		index.add(SESSION, createTestThought({ id: 'one', thought_number: 1 }));
		index.add(other, createTestThought({ id: 'two', thought_number: 1 }));

		index.clearSession(SESSION);
		expect(index.resolve(SESSION, 1)).toEqual({ kind: 'missing' });
		expect(index.resolve(other, 1).kind).toBe('unique');
	});

	it('clearAll removes every session bucket', () => {
		const index = new ThoughtReferenceIndex();
		const other = asSessionId('other');
		index.add(SESSION, createTestThought({ id: 'one', thought_number: 1 }));
		index.add(other, createTestThought({ id: 'two', thought_number: 2 }));

		index.clearAll();
		expect(index.resolve(SESSION, 1)).toEqual({ kind: 'missing' });
		expect(index.resolve(other, 2)).toEqual({ kind: 'missing' });
	});

	it('lists every retained copy of an id and tells whether a branch holds one', () => {
		const index = new ThoughtReferenceIndex();
		const id = asThoughtId('shared');
		const inHistory = createTestThought({ id, thought_number: 2 });
		const [inFirst, inSecond] = [{ ...inHistory }, { ...inHistory }];

		index.replaceSession(SESSION, [inHistory], [inFirst, inSecond]);
		expect(index.copies(SESSION, id)).toEqual([inHistory, inFirst, inSecond]);
		expect(index.copies(SESSION, id)[1]).toBe(inFirst);

		index.remove(SESSION, inFirst, true);
		expect(index.hasInBranch(SESSION, id)).toBe(true);
		index.remove(SESSION, inSecond, true);
		expect(index.hasInBranch(SESSION, id)).toBe(false);
		expect(index.has(SESSION, id)).toBe(true);
		expect(index.copies(SESSION, id)).toEqual([inHistory]);

		index.add(SESSION, inHistory, true);
		index.remove(SESSION, inHistory);
		expect(index.hasInBranch(SESSION, id)).toBe(true);
		expect(index.resolve(SESSION, 2)).toEqual({ kind: 'unique', thoughtId: id });

		index.remove(SESSION, inHistory, true);
		expect(index.has(SESSION, id)).toBe(false);
		expect(index.hasInBranch(SESSION, id)).toBe(false);
		expect(index.copies(SESSION, id)).toEqual([]);
		expect(index.resolve(SESSION, 2)).toEqual({ kind: 'missing' });
	});

	it('keeps the copies of an id when a record that is not one of them is removed', () => {
		const index = new ThoughtReferenceIndex();
		const kept = createTestThought({ id: 'kept', thought_number: 2 });
		index.add(SESSION, kept);

		index.remove(SESSION, { ...kept });

		expect(index.copies(SESSION, asThoughtId('kept'))).toEqual([kept]);
		expect(index.resolve(SESSION, 2).kind).toBe('unique');
	});

	describe('candidates of an ambiguous number', () => {
		const candidate = (id: string, thoughtNumber = 1): ThoughtData =>
			createTestThought({ id, thought_number: thoughtNumber });

		/** Counts how often the action sorts an array that holds the candidate `b`. */
		function sortsDuring(action: () => void): number {
			let sorts = 0;
			const sort = Array.prototype.sort;
			const spy = vi.spyOn(Array.prototype, 'sort').mockImplementation(function (
				this: unknown[],
				compare
			) {
				if (this.includes('b')) sorts++;
				return sort.call(this, compare);
			});
			try {
				action();
			} finally {
				spy.mockRestore();
			}
			return sorts;
		}

		it('are sorted once until they change', () => {
			// Given
			const index = new ThoughtReferenceIndex();
			const [a, b, c, d] = ['a', 'b', 'c', 'd'].map((id) => candidate(id)) as [
				ThoughtData,
				ThoughtData,
				ThoughtData,
				ThoughtData,
			];
			for (const thought of [c, b, a]) index.add(SESSION, thought);
			const resolveOften = (ids: string[]): number =>
				sortsDuring(() => {
					for (let lookup = 0; lookup < 1_000; lookup++) {
						expect(index.resolve(SESSION, 1)).toEqual({ kind: 'ambiguous', thoughtIds: ids });
					}
				});

			// Then
			expect(resolveOften(['a', 'b', 'c'])).toBe(1);
			expect(resolveOften(['a', 'b', 'c'])).toBe(0);

			// When: another copy of a candidate and other numbers change no candidate.
			index.add(SESSION, b, true);
			index.add(SESSION, candidate('other', 2));
			index.remove(SESSION, b);
			expect(resolveOften(['a', 'b', 'c'])).toBe(0);

			// When: a candidate joins, one leaves, and the session is replaced.
			index.add(SESSION, d);
			expect(resolveOften(['a', 'b', 'c', 'd'])).toBe(1);
			index.remove(SESSION, a);
			expect(resolveOften(['b', 'c', 'd'])).toBe(1);
			index.replaceSession(SESSION, [d, b]);
			expect(resolveOften(['b', 'd'])).toBe(1);

			// When: one candidate is left.
			index.remove(SESSION, d);
			expect(index.resolve(SESSION, 1)).toEqual({ kind: 'unique', thoughtId: 'b' });
		});

		it('are handed out in lists that stay as they were', () => {
			const index = new ThoughtReferenceIndex();
			const [first, second] = [candidate('b'), candidate('a')];
			index.add(SESSION, first);
			index.add(SESSION, second);

			const before = index.resolve(SESSION, 1);
			index.add(SESSION, candidate('0'));
			const grown = index.resolve(SESSION, 1);
			index.remove(SESSION, first);

			expect(before).toEqual({ kind: 'ambiguous', thoughtIds: ['a', 'b'] });
			expect(grown).toEqual({ kind: 'ambiguous', thoughtIds: ['0', 'a', 'b'] });
			for (const resolution of [before, grown]) {
				expect(Object.isFrozen(resolution)).toBe(true);
				expect(resolution.kind === 'ambiguous' && Object.isFrozen(resolution.thoughtIds)).toBe(
					true
				);
			}
		});
	});
});
