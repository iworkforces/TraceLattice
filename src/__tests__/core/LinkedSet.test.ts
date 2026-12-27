import { describe, expect, it } from 'vitest';
import { LinkedSet } from '../../core/LinkedSet.js';

describe('LinkedSet', () => {
	it('reads values in insertion order and ignores a repeated add', () => {
		const set = new LinkedSet<string>();
		for (const value of ['a', 'b', 'c', 'a']) set.add(value);

		expect([...set]).toEqual(['a', 'b', 'c']);
		expect(set.size).toBe(3);
	});

	it.each([
		{ position: 'first', value: 'a', left: ['b', 'c'] },
		{ position: 'middle', value: 'b', left: ['a', 'c'] },
		{ position: 'last', value: 'c', left: ['a', 'b'] },
	])('removes the $position value and appends after the rest', ({ value, left }) => {
		const set = new LinkedSet<string>();
		for (const initial of ['a', 'b', 'c']) set.add(initial);

		expect(set.delete(value)).toBe(true);
		expect(set.delete(value)).toBe(false);
		set.add('d');

		expect([...set]).toEqual([...left, 'd']);
	});

	it('reads on after a value it contains', () => {
		const set = new LinkedSet<string>();
		for (const value of ['a', 'b', 'c']) set.add(value);

		expect([...set.after('a')]).toEqual(['b', 'c']);
		expect([...set.after('c')]).toEqual([]);
		expect([...set.after('other')]).toEqual([]);
	});

	it('starts over after its only value is removed', () => {
		const set = new LinkedSet<string>();
		set.add('a');
		set.delete('a');
		set.add('b');

		expect([...set]).toEqual(['b']);
		expect(set.size).toBe(1);
	});
});
