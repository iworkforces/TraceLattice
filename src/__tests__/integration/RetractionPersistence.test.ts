import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { PersistenceBackend } from '../../contracts/PersistenceBackend.js';
import { asBranchId, asSessionId, asThoughtId, type BranchId } from '../../contracts/ids.js';
import { HistoryManager } from '../../core/HistoryManager.js';
import type { ThoughtData } from '../../core/thought.js';
import { FilePersistence } from '../../persistence/FilePersistence.js';
import { nodeFileWriterOperations } from '../../persistence/FileWriter.js';
import { MemoryPersistence } from '../../persistence/MemoryPersistence.js';
import { SqlitePersistence } from '../../persistence/SqlitePersistence.js';
import { createTestThought } from '../helpers/factories.js';
import { StatefulSqliteDatabase } from '../helpers/StatefulSqliteDatabase.js';

type ReopenFixture = {
	readonly name: string;
	readonly create: (maxHistorySize?: number) => Promise<{
		readonly backend: PersistenceBackend;
		readonly reopen: () => Promise<PersistenceBackend>;
		readonly cleanup: () => Promise<void>;
	}>;
};

const sessionId = asSessionId('atomic-retraction');
const branchId = asBranchId('atomic-branch');

function target(overrides: Partial<ThoughtData> = {}): ThoughtData {
	return createTestThought({
		id: 'target-id',
		session_id: sessionId,
		thought: 'target',
		thought_number: 1,
		branch_id: branchId,
		...overrides,
	});
}

function backtrack(id: string, number = 2): ThoughtData {
	return createTestThought({
		id,
		session_id: sessionId,
		thought: `backtrack ${id}`,
		thought_number: number,
		thought_type: 'backtrack',
		backtrack_target: 1,
	});
}

const fixtures: readonly ReopenFixture[] = [
	{
		name: 'Memory',
		create: async (maxHistorySize) => {
			const backend = new MemoryPersistence({ maxHistorySize });
			return {
				backend,
				reopen: async () => backend,
				cleanup: async () => await backend.close(),
			};
		},
	},
	{
		name: 'File',
		create: async (maxHistorySize) => {
			const dataDir = await mkdtemp(join(tmpdir(), 'tracelattice-retraction-file-'));
			let current = await FilePersistence.create({ dataDir, maxHistorySize });
			return {
				backend: current,
				reopen: async () => {
					await current.close();
					current = await FilePersistence.create({ dataDir, maxHistorySize });
					return current;
				},
				cleanup: async () => {
					await current.close();
					await rm(dataDir, { recursive: true, force: true });
				},
			};
		},
	},
	{
		name: 'SQLite',
		create: async (maxHistorySize) => {
			const dataDir = await mkdtemp(join(tmpdir(), 'tracelattice-retraction-sqlite-'));
			const options = { dbPath: join(dataDir, 'history.db'), maxHistorySize };
			let current = await SqlitePersistence.create(options);
			return {
				backend: current,
				reopen: async () => {
					await current.close();
					current = await SqlitePersistence.create(options);
					return current;
				},
				cleanup: async () => {
					await current.close();
					await rm(dataDir, { recursive: true, force: true });
				},
			};
		},
	},
];

describe.each(fixtures)('$name atomic retraction persistence', ({ create }) => {
	it('publishes the backtrack and every retained target copy as one operation', async () => {
		const fixture = await create();
		try {
			const retainedTarget = target();
			const correction = backtrack('backtrack-id');
			await fixture.backend.saveThoughtForSession(sessionId, retainedTarget);
			await fixture.backend.saveBranchForSession(sessionId, branchId, [retainedTarget]);

			await fixture.backend.saveBacktrackForSession(
				sessionId,
				correction,
				asThoughtId('target-id')
			);
			const reopened = await fixture.reopen();

			expect(await reopened.loadHistoryForSession(sessionId)).toEqual([
				{ ...retainedTarget, retracted: true },
				correction,
			]);
			expect(await reopened.loadBranchForSession(sessionId, branchId)).toEqual([
				{ ...retainedTarget, retracted: true },
			]);
		} finally {
			await fixture.cleanup();
		}
	});

	it('appends when durable retention has removed every target copy', async () => {
		const fixture = await create(1);
		try {
			await fixture.backend.saveThoughtForSession(sessionId, target({ branch_id: undefined }));
			const retained = createTestThought({
				id: 'retained-id',
				session_id: sessionId,
				thought_number: 2,
			});
			await fixture.backend.saveThoughtForSession(sessionId, retained);
			const correction = backtrack('evicted-backtrack', 3);

			await fixture.backend.saveBacktrackForSession(
				sessionId,
				correction,
				asThoughtId('target-id')
			);

			expect(await fixture.backend.loadHistoryForSession(sessionId)).toEqual([correction]);
		} finally {
			await fixture.cleanup();
		}
	});

	it('corrects a branch-only target across repeated and evicted backtracks', async () => {
		const fixture = await create(1);
		try {
			const retainedTarget = target();
			await fixture.backend.saveThoughtForSession(sessionId, retainedTarget);
			await fixture.backend.saveBranchForSession(sessionId, branchId, [retainedTarget]);
			await fixture.backend.saveThoughtForSession(
				sessionId,
				createTestThought({ id: 'newer-id', session_id: sessionId, thought_number: 2 })
			);
			const first = backtrack('first-backtrack', 3);
			const second = backtrack('second-backtrack', 4);

			await fixture.backend.saveBacktrackForSession(sessionId, first, asThoughtId('target-id'));
			await fixture.backend.saveBacktrackForSession(sessionId, second, asThoughtId('target-id'));
			const afterBacktracks = createTestThought({
				id: 'after-backtracks',
				session_id: sessionId,
				thought_number: 5,
			});
			await fixture.backend.saveThoughtForSession(sessionId, afterBacktracks);

			expect(await fixture.backend.loadHistoryForSession(sessionId)).toEqual([afterBacktracks]);
			expect(await fixture.backend.loadBranchForSession(sessionId, branchId)).toEqual([
				{ ...retainedTarget, retracted: true },
			]);
		} finally {
			await fixture.cleanup();
		}
	});

	it('keeps the id of its target with every copy of a backtrack', async () => {
		const fixture = await create();
		try {
			const named = { ...backtrack('named'), backtrack_target_id: asThoughtId('target-id') };
			await fixture.backend.saveThoughtForSession(sessionId, target());
			await fixture.backend.saveBacktrackForSession(sessionId, named, asThoughtId('target-id'));
			await fixture.backend.saveBranchForSession(sessionId, branchId, [named]);
			const second = { ...backtrack('second', 3), backtrack_target: 2 };
			await fixture.backend.saveBacktrackForSession(sessionId, second, asThoughtId('named'));

			const reopened = await fixture.reopen();

			const expected = { ...named, retracted: true };
			expect(await reopened.loadHistoryForSession(sessionId)).toContainEqual(expected);
			expect(await reopened.loadBranchForSession(sessionId, branchId)).toEqual([expected]);
		} finally {
			await fixture.cleanup();
		}
	});

	it('accepts copies of a backtrack of which one lacks the id, but not two different ids', async () => {
		const fixture = await create();
		try {
			const other = asBranchId('other-branch');
			const plain = backtrack('back-out');
			const naming = (id: string) => ({ ...plain, backtrack_target_id: asThoughtId(id) });
			await fixture.backend.saveThoughtForSession(sessionId, target());
			await fixture.backend.saveBacktrackForSession(sessionId, plain, asThoughtId('target-id'));

			await fixture.backend.saveBranchForSession(sessionId, branchId, [naming('target-id')]);
			await fixture.backend.saveBranchForSession(sessionId, other, [plain]);
			await expect(
				fixture.backend.saveBranchForSession(sessionId, asBranchId('third-branch'), [
					naming('namesake'),
				])
			).rejects.toMatchObject({ code: 'PERSISTENCE_COMPATIBILITY' });

			const restarted = new HistoryManager({ persistence: await fixture.reopen() });
			await restarted.loadFromPersistence();
			expect(restarted.getHistory(sessionId)).toMatchObject([
				{ id: 'target-id', retracted: true },
				{ id: 'back-out' },
			]);
			await restarted.shutdown();
		} finally {
			await fixture.cleanup();
		}
	});
});

describe.each(fixtures)(
	'$name restart after a backed-out thought number is reused',
	({ create }) => {
		const managers: HistoryManager[] = [];

		afterEach(async () => {
			for (const manager of managers.splice(0)) await manager.shutdown();
		});

		function manage(
			persistence: PersistenceBackend,
			limits: { readonly maxHistorySize?: number; readonly maxBranches?: number } = {}
		): HistoryManager {
			const manager = new HistoryManager({
				persistence,
				persistenceFlushInterval: 60_000,
				...limits,
			});
			managers.push(manager);
			return manager;
		}

		it('retracts only the thought admitted before the backtrack and rewrites nothing', async () => {
			const fixture = await create();
			try {
				const live = manage(fixture.backend);
				live.addThought(createTestThought({ id: 'one', session_id: sessionId, thought_number: 1 }));
				live.addThought(
					createTestThought({
						id: 'first-two',
						session_id: sessionId,
						thought_number: 2,
						branch_id: branchId,
						branch_from_thought: 1,
					})
				);
				live.addThought(
					createTestThought({
						id: 'back-out',
						session_id: sessionId,
						thought_number: 3,
						thought_type: 'backtrack',
						backtrack_target: 2,
					})
				);
				live.addThought(
					createTestThought({
						id: 'second-two',
						session_id: sessionId,
						thought_number: 2,
						branch_id: branchId,
						branch_from_thought: 1,
					})
				);
				await live.shutdown();
				const reopened = await fixture.reopen();
				const stored = structuredClone(await reopened.loadAllSessionsForRestore());

				const restarted = manage(reopened);
				await restarted.loadFromPersistence();

				const marks = (thoughts: readonly ThoughtData[] | undefined) =>
					thoughts?.map((thought) => [thought.id, thought.retracted === true]);
				expect(marks(restarted.getHistory(sessionId))).toEqual([
					['one', false],
					['first-two', true],
					['back-out', false],
					['second-two', false],
				]);
				expect(marks(restarted.getBranch(branchId, sessionId))).toEqual([
					['first-two', true],
					['second-two', false],
				]);
				await restarted.shutdown();
				expect(await reopened.loadAllSessionsForRestore()).toEqual(stored);
			} finally {
				await fixture.cleanup();
			}
		});

		it('restarts when storage kept an older thought with the number that live history had dropped', async () => {
			// Given
			const fixture = await create();
			try {
				const live = manage(fixture.backend, { maxHistorySize: 5 });
				const add = (id: string, number: number, fields: Partial<ThoughtData> = {}) =>
					live.addThought(
						createTestThought({ id, session_id: sessionId, thought_number: number, ...fields })
					);
				add('dropped-two', 2);
				for (let number = 3; number <= 8; number++) add(`later-${number}`, number);
				add('second-two', 2);
				add('back-out', 9, { thought_type: 'backtrack', backtrack_target: 2 });
				await live.shutdown();

				// When
				const reopened = await fixture.reopen();
				const stored = await reopened.loadAllSessionsForRestore();
				const restarted = manage(reopened);
				await restarted.loadFromPersistence();

				// Then
				expect(
					restarted
						.getHistory(sessionId)
						.filter(({ thought_number }) => thought_number === 2)
						.map(({ id, retracted }) => [id, retracted === true])
				).toEqual([
					['dropped-two', false],
					['second-two', true],
				]);
				await restarted.shutdown();
				expect(await reopened.loadAllSessionsForRestore()).toEqual(stored);
			} finally {
				await fixture.cleanup();
			}
		});

		it.each([
			{ backtrackIn: 'the branch of its target', backtrackBranch: branchId },
			{ backtrackIn: 'a branch of its own', backtrackBranch: asBranchId('backtrack-branch') },
		])(
			'retracts the right thought when history dropped all of them and the backtrack is in $backtrackIn',
			async ({ backtrackBranch }) => {
				// Given
				const fixture = await create(5);
				try {
					const live = manage(fixture.backend);
					const add = (id: string, number: number, fields: Partial<ThoughtData> = {}) =>
						live.addThought(
							createTestThought({ id, session_id: sessionId, thought_number: number, ...fields })
						);
					const reuse = asBranchId('reuse-branch');
					add('one', 1);
					add('first-two', 2, { branch_id: branchId, branch_from_thought: 1 });
					add('back-out', 3, {
						branch_id: backtrackBranch,
						branch_from_thought: 1,
						thought_type: 'backtrack',
						backtrack_target: 2,
					});
					add('second-two', 2, { branch_id: reuse, branch_from_thought: 1 });
					for (let number = 4; number <= 9; number++) add(`later-${number}`, number);
					await live.shutdown();

					// When
					const restarted = manage(await fixture.reopen());
					await restarted.loadFromPersistence();

					// Then
					const marks = (name: BranchId) =>
						restarted
							.getBranch(name, sessionId)
							?.filter((thought) => thought.thought_number === 2)
							.map((thought) => [thought.id, thought.retracted === true]);
					expect(restarted.getHistory(sessionId)).toHaveLength(5);
					expect(marks(branchId)).toEqual([['first-two', true]]);
					expect(marks(reuse)).toEqual([['second-two', false]]);
					await restarted.shutdown();
				} finally {
					await fixture.cleanup();
				}
			}
		);

		it.each([
			{ others: 1, before: 'would have been retracted in its place' },
			{ others: 2, before: 'would have stopped the start' },
		])(
			'retracts nothing when the target left storage and $others other thoughts have its number',
			async ({ others }) => {
				// Given: storage keeps thoughts that the smaller live history has dropped
				const fixture = await create(others + 4);
				try {
					const live = manage(fixture.backend, { maxHistorySize: 1, maxBranches: 1 });
					const add = (id: string, number: number, fields: Partial<ThoughtData> = {}) =>
						live.addThought(
							createTestThought({ id, session_id: sessionId, thought_number: number, ...fields })
						);
					add('one', 1);
					add('target', 3, { branch_id: branchId, branch_from_thought: 1 });
					for (let index = 0; index < others; index++) add(`namesake-${index}`, 3);
					add('four', 4);
					add('back-out', 5, { thought_type: 'backtrack', backtrack_target: 3 });
					expect(live.getBranch(branchId, sessionId)).toMatchObject([
						{ id: 'target', retracted: true },
					]);
					add('six', 6, { branch_id: asBranchId('next-branch'), branch_from_thought: 5 });
					add('seven', 7);
					await live.shutdown();

					// When
					const restarted = manage(await fixture.reopen());
					await restarted.loadFromPersistence();

					// Then
					const history = restarted.getHistory(sessionId);
					expect(history).toHaveLength(others + 4);
					expect(history.filter(({ retracted }) => retracted)).toEqual([]);
					expect(history.find(({ id }) => id === 'back-out')).toMatchObject({
						backtrack_target_id: 'target',
					});
				} finally {
					await fixture.cleanup();
				}
			}
		);

		it('retracts no later thought when the target is gone and only a branch keeps the backtrack', async () => {
			// Given
			const fixture = await create(5);
			try {
				const live = manage(fixture.backend);
				const add = (id: string, number: number, fields: Partial<ThoughtData> = {}) =>
					live.addThought(
						createTestThought({ id, session_id: sessionId, thought_number: number, ...fields })
					);
				const reuse = ['reuse-one', 'reuse-two'].map(asBranchId);
				add('one', 1);
				add('first-two', 2);
				add('back-out', 3, {
					branch_id: branchId,
					branch_from_thought: 1,
					thought_type: 'backtrack',
					backtrack_target: 2,
				});
				for (const name of reuse) {
					for (let number = 4; number <= 8; number++) add(`${name}-${number}`, number);
					add(`${name}-two`, 2, { branch_id: name, branch_from_thought: 8 });
				}
				for (let number = 4; number <= 8; number++) add(`last-${number}`, number);
				await live.shutdown();

				// When
				const restarted = manage(await fixture.reopen());
				await restarted.loadFromPersistence();

				// Then
				expect(restarted.getBranch(branchId, sessionId)?.map(({ id }) => id)).toEqual(['back-out']);
				for (const name of reuse) {
					const [second] = restarted.getBranch(name, sessionId) ?? [];
					expect(second).toMatchObject({ id: `${name}-two`, thought_number: 2 });
					expect(second?.retracted).toBeUndefined();
				}
				await restarted.shutdown();
			} finally {
				await fixture.cleanup();
			}
		});
	}
);

describe.each(fixtures)('$name branch saves around a backtrack', ({ create }) => {
	const TARGET = asThoughtId('second');
	const other = asBranchId('other-branch');
	const managers: HistoryManager[] = [];
	const cleanups: (() => Promise<void>)[] = [];

	afterEach(async () => {
		for (const manager of managers.splice(0)) await manager.shutdown();
		for (const cleanup of cleanups.splice(0)) await cleanup();
	});

	async function open() {
		const fixture = await create();
		cleanups.push(fixture.cleanup);
		return fixture;
	}

	function manage(
		persistence: PersistenceBackend,
		limits: { readonly maxBranchSize?: number } = {}
	): HistoryManager {
		const manager = new HistoryManager({
			persistence,
			persistenceFlushInterval: 60_000,
			persistenceMaxRetries: 0,
			...limits,
		});
		managers.push(manager);
		return manager;
	}

	function numbered(id: string, number: number, fields: Partial<ThoughtData> = {}): ThoughtData {
		return createTestThought({ id, session_id: sessionId, thought_number: number, ...fields });
	}

	const backOut = (): ThoughtData =>
		numbered('back-out', 3, { thought_type: 'backtrack', backtrack_target: 2 });
	const marks = (thoughts: readonly ThoughtData[] | undefined) =>
		thoughts?.map((thought) => [thought.id, thought.retracted === true]);

	it.each([
		{ snapshot: 'failed before', failedFlushes: 1 },
		{ snapshot: 'was still queued at', failedFlushes: 0 },
	])(
		'keeps the flag when the branch save $snapshot the backtrack and is retried after it',
		async ({ failedFlushes }) => {
			// Given: the save of the branch that holds the target fails until after the backtrack.
			const { backend, reopen } = await open();
			const manager = manage(backend);
			const saveBranch = vi.spyOn(backend, 'saveBranchForSession');
			manager.addThought(numbered('first', 1));
			manager.addThought(numbered('second', 2, { branch_id: branchId, branch_from_thought: 1 }));
			for (let flush = 0; flush < failedFlushes; flush++) {
				saveBranch.mockRejectedValueOnce(new Error('branch save failed'));
				await expect(manager._flushBuffer()).rejects.toMatchObject({ code: 'PERSISTENCE_DRAIN' });
			}

			// When: the backtrack is saved, the branch save fails once more and is then retried.
			manager.addThought(backOut());
			saveBranch.mockRejectedValueOnce(new Error('branch save failed'));
			await expect(manager._flushBuffer()).rejects.toMatchObject({ code: 'PERSISTENCE_DRAIN' });
			expect(marks(await backend.loadHistoryForSession(sessionId))).toEqual([
				['first', false],
				['second', true],
				['back-out', false],
			]);
			await manager._flushBuffer();

			// Then
			const reopened = await reopen();
			expect(marks(await reopened.loadBranchForSession(sessionId, branchId))).toEqual([
				['second', true],
			]);
		}
	);

	it('marks every copy in every saved branch without writing a branch', async () => {
		// Given
		const { backend, reopen } = await open();
		const second = numbered('second', 2);
		await backend.saveThoughtForSession(sessionId, numbered('first', 1));
		await backend.saveThoughtForSession(sessionId, second);
		await backend.saveBranchForSession(sessionId, branchId, [second]);
		await backend.saveBranchForSession(sessionId, other, [second, numbered('unrelated', 4)]);
		const manager = manage(backend);
		await manager.loadFromPersistence();
		const saveBranch = vi.spyOn(backend, 'saveBranchForSession');

		// When
		manager.addThought(backOut());
		await manager._flushBuffer();

		// Then
		expect(saveBranch).not.toHaveBeenCalled();
		const reopened = await reopen();
		expect(marks(await reopened.loadHistoryForSession(sessionId))).toContainEqual([TARGET, true]);
		expect(marks(await reopened.loadBranchForSession(sessionId, branchId))).toEqual([
			['second', true],
		]);
		expect(marks(await reopened.loadBranchForSession(sessionId, other))).toEqual([
			['second', true],
			['unrelated', false],
		]);
	});

	it.each([
		{ copy: 'nowhere else', inHistory: false, inOther: false, written: [branchId] },
		{ copy: 'in the history too', inHistory: true, inOther: false, written: [branchId] },
		{ copy: 'in another branch too', inHistory: false, inOther: true, written: [branchId, other] },
	])(
		'settles a branch repaired and trimmed at restore whose unmarked target is stored $copy',
		async ({ inHistory, inOther, written }) => {
			// Given: an older version stored the backtrack without marking the copies.
			const { backend, reopen } = await open();
			const second = numbered('second', 2);
			const unrelated = numbered('unrelated', 4);
			await backend.saveThoughtForSession(sessionId, numbered('first', 1));
			if (inHistory) await backend.saveThoughtForSession(sessionId, second);
			await backend.saveBranchForSession(sessionId, branchId, [numbered('old', 5), second]);
			await backend.saveBranchForSession(sessionId, other, inOther ? [second] : [unrelated]);
			await backend.saveThoughtForSession(sessionId, backOut());

			/** Restores, adds a thought to a branch of its own and saves everything. */
			async function restart(persistence: PersistenceBackend, next: string) {
				const saveBranch = vi.spyOn(persistence, 'saveBranchForSession');
				const manager = manage(persistence, { maxBranchSize: 1 });
				await manager.loadFromPersistence();
				const restored = marks(manager.getBranch(branchId, sessionId));
				await manager._flushBuffer();
				const saved = saveBranch.mock.calls.map(([, savedBranchId]) => savedBranchId);
				const fields = { branch_id: asBranchId(next), branch_from_thought: 1 };
				manager.addThought(numbered(next, 6, fields));
				await manager._flushBuffer();
				saveBranch.mockRestore();
				return { restored, saved };
			}

			// When
			const first = await restart(backend, 'next');
			const reopened = await reopen();
			const stored = marks(await reopened.loadBranchForSession(sessionId, branchId));
			const again = await restart(reopened, 'next-but-one');

			// Then: the save marks the other stored copies, so the next restore has nothing to repair.
			const repaired = [['second', true]];
			expect(first).toEqual({ restored: repaired, saved: written });
			expect(stored).toEqual(repaired);
			expect(again).toEqual({ restored: repaired, saved: [] });
		}
	);

	describe('a branch save that holds a thought as retracted', () => {
		const second = numbered('second', 2);
		const retracted = { ...second, retracted: true };

		async function storeUnmarkedCopies(backend: PersistenceBackend) {
			await backend.saveThoughtForSession(sessionId, numbered('first', 1));
			await backend.saveThoughtForSession(sessionId, second);
			await backend.saveBranchForSession(sessionId, branchId, [second]);
			await backend.saveBranchForSession(sessionId, other, [second, numbered('unrelated', 4)]);
		}

		it('marks the other stored copies of that thought in the same write', async () => {
			// Given: another session holds a thought with the same id.
			const { backend, reopen } = await open();
			await storeUnmarkedCopies(backend);
			const elsewhere = asSessionId('same-ids');
			const namesake = { ...second, session_id: elsewhere };
			await backend.saveThoughtForSession(elsewhere, namesake);

			// When
			await backend.saveBranchForSession(sessionId, branchId, [retracted, numbered('new', 5)]);

			// Then
			for (const open of [async () => backend, reopen]) {
				const store = await open();
				expect(marks(await store.loadHistoryForSession(sessionId))).toEqual([
					['first', false],
					['second', true],
				]);
				expect(marks(await store.loadBranchForSession(sessionId, branchId))).toEqual([
					['second', true],
					['new', false],
				]);
				expect(marks(await store.loadBranchForSession(sessionId, other))).toEqual([
					['second', true],
					['unrelated', false],
				]);
				expect(await store.loadHistoryForSession(elsewhere)).toEqual([namesake]);
			}
		});

		it.each([
			{ name: 'another text', saved: { ...retracted, thought: 'another text' } },
			{ name: 'no mark while storage has one', saved: second, storedMark: true },
		])('refuses a copy with $name and changes nothing', async ({ saved, storedMark }) => {
			// Given
			const { backend, reopen } = await open();
			await storeUnmarkedCopies(backend);
			if (storedMark) await backend.saveBranchForSession(sessionId, branchId, [retracted]);
			const stored = structuredClone(await backend.loadAllSessionsForRestore());

			// When
			const save = backend.saveBranchForSession(sessionId, branchId, [saved]);

			// Then
			await expect(save).rejects.toThrow("conflicting thought id 'second'");
			expect(await (await reopen()).loadAllSessionsForRestore()).toEqual(stored);
		});
	});

	it.each([
		{ copy: 'the history', inHistory: true, inOther: false },
		{ copy: 'another branch', inHistory: false, inOther: true },
		{ copy: 'the history and another branch', inHistory: true, inOther: true },
	])(
		'saves a thought that joins a branch whose target an older version left unmarked in $copy as well',
		async ({ inHistory, inOther }) => {
			// Given
			const { backend, reopen } = await open();
			const second = numbered('second', 2);
			await backend.saveThoughtForSession(sessionId, numbered('first', 1));
			if (inHistory) await backend.saveThoughtForSession(sessionId, second);
			await backend.saveBranchForSession(sessionId, branchId, [second]);
			if (inOther) await backend.saveBranchForSession(sessionId, other, [second]);
			await backend.saveThoughtForSession(sessionId, backOut());
			const manager = manage(backend);
			await manager.loadFromPersistence();

			// When
			manager.addThought(numbered('joined', 4, { branch_id: branchId, branch_from_thought: 1 }));
			await manager._flushBuffer();

			// Then
			const reopened = await reopen();
			expect(marks(await reopened.loadBranchForSession(sessionId, branchId))).toEqual([
				['second', true],
				['joined', false],
			]);
			const history = marks(await reopened.loadHistoryForSession(sessionId));
			expect(history?.filter(([id]) => id === 'second')).toEqual(
				inHistory ? [['second', true]] : []
			);
			const otherBranch = marks(await reopened.loadBranchForSession(sessionId, other));
			expect(otherBranch).toEqual(inOther ? [['second', true]] : undefined);
		}
	);
});

describe('HistoryManager atomic backtrack pipeline', () => {
	it('corrects an already-flushed branch-only target without DAG storage', async () => {
		const persistence = new MemoryPersistence({ maxHistorySize: 1 });
		const manager = new HistoryManager({
			persistence,
			maxHistorySize: 1,
			persistenceHistorySize: 1,
			persistenceBufferSize: 100,
			persistenceFlushInterval: 60_000,
		});
		try {
			manager.addThought(
				createTestThought({ id: 'pipeline-root', session_id: sessionId, thought_number: 1 })
			);
			const retainedTarget = createTestThought({
				id: 'pipeline-target',
				session_id: sessionId,
				thought_number: 2,
				branch_id: branchId,
				branch_from_thought: 1,
			});
			manager.addThought(retainedTarget);
			manager.addThought(
				createTestThought({ id: 'pipeline-newer', session_id: sessionId, thought_number: 3 })
			);
			await manager._flushBuffer();

			const correction = createTestThought({
				id: 'pipeline-backtrack',
				session_id: sessionId,
				thought_number: 4,
				thought_type: 'backtrack',
				backtrack_target: 2,
			});
			manager.addThought(correction);
			await manager._flushBuffer();

			expect(await persistence.loadHistoryForSession(sessionId)).toEqual([correction]);
			expect(await persistence.loadBranchForSession(sessionId, branchId)).toEqual([
				{ ...retainedTarget, retracted: true },
			]);
		} finally {
			await manager.shutdown();
		}
	});
});

describe('atomic publication failures', () => {
	it('leaves prior file bytes intact when publication fails before replacement', async () => {
		const dataDir = await mkdtemp(join(tmpdir(), 'tracelattice-retraction-failure-'));
		let failReplacement = false;
		const backend = await FilePersistence.create({
			dataDir,
			writerOperations: {
				...nodeFileWriterOperations,
				rename: async (source, destination) => {
					if (failReplacement) throw new Error('injected replacement failure');
					await nodeFileWriterOperations.rename(source, destination);
				},
			},
		});
		try {
			await backend.saveThoughtForSession(sessionId, target({ branch_id: undefined }));
			const snapshotPath = join(dataDir, 'snapshot.json');
			const before = await readFile(snapshotPath, 'utf8');
			failReplacement = true;

			await expect(
				backend.saveBacktrackForSession(
					sessionId,
					backtrack('failed-backtrack'),
					asThoughtId('target-id')
				)
			).rejects.toMatchObject({ code: 'PERSISTENCE_PUBLICATION' });

			expect(await readFile(snapshotPath, 'utf8')).toBe(before);
		} finally {
			await backend.close();
			await rm(dataDir, { recursive: true, force: true });
		}
	});

	it('rolls back every SQLite correction when commit fails', async () => {
		const database = new StatefulSqliteDatabase();
		const backend = SqlitePersistence.createWithDatabase(database);
		await backend.saveThoughtForSession(sessionId, target());
		await backend.saveBranchForSession(sessionId, branchId, [target()]);
		const before = database.snapshot();
		database.failNextCommit();

		await expect(
			backend.saveBacktrackForSession(
				sessionId,
				backtrack('failed-sqlite-backtrack'),
				asThoughtId('target-id')
			)
		).rejects.toThrow('COMMIT');

		expect(database.snapshot()).toEqual(before);
	});
});

describe('read-only legacy retraction restore', () => {
	const managers = new Set<HistoryManager>();
	let dataDir: string | undefined;

	afterEach(async () => {
		for (const manager of managers) await manager.shutdown();
		managers.clear();
		if (dataDir !== undefined) await rm(dataDir, { recursive: true, force: true });
		dataDir = undefined;
	});

	it('repairs an unambiguous retained target before live trimming without rewriting file bytes', async () => {
		dataDir = await mkdtemp(join(tmpdir(), 'tracelattice-legacy-retraction-'));
		const seed = await FilePersistence.create({ dataDir });
		const retainedTarget = target();
		await seed.saveThoughtForSession(sessionId, retainedTarget);
		await seed.saveBranchForSession(sessionId, branchId, [retainedTarget]);
		await seed.saveThoughtForSession(sessionId, backtrack('legacy-backtrack'));
		await seed.close();
		const snapshotPath = join(dataDir, 'snapshot.json');
		const before = await readFile(snapshotPath, 'utf8');
		const persistence = await FilePersistence.create({ dataDir });
		const manager = new HistoryManager({
			persistence,
			maxHistorySize: 1,
			persistenceFlushInterval: 60_000,
		});
		managers.add(manager);

		await manager.loadFromPersistence();

		expect(manager.getBranches(sessionId)[branchId]).toEqual([
			{ ...retainedTarget, retracted: true },
		]);
		expect(await readFile(snapshotPath, 'utf8')).toBe(before);
	});

	it('ignores an absent target and preserves an explicit retained retraction', async () => {
		const persistence = new MemoryPersistence();
		const explicit = target({ retracted: true });
		await persistence.saveBranchForSession(sessionId, branchId, [explicit]);
		await persistence.saveThoughtForSession(sessionId, backtrack('absent-backtrack'));
		const manager = new HistoryManager({ persistence, persistenceFlushInterval: 60_000 });
		managers.add(manager);

		await manager.loadFromPersistence();

		expect(manager.getBranches(sessionId)[branchId]).toEqual([explicit]);
	});

	it('fails closed on an ambiguous retained target without replacing live state', async () => {
		const persistence = new MemoryPersistence();
		await persistence.saveThoughtForSession(
			sessionId,
			createTestThought({ id: 'ambiguous-a', session_id: sessionId, thought_number: 1 })
		);
		await persistence.saveThoughtForSession(
			sessionId,
			createTestThought({ id: 'ambiguous-b', session_id: sessionId, thought_number: 1 })
		);
		await persistence.saveThoughtForSession(sessionId, backtrack('ambiguous-backtrack'));
		const manager = new HistoryManager({ persistence, persistenceFlushInterval: 60_000 });
		managers.add(manager);
		const liveSession = asSessionId('live-before-failed-restore');
		manager.addThought(createTestThought({ id: 'live-id', session_id: liveSession }));

		await expect(manager.loadFromPersistence()).rejects.toMatchObject({
			code: 'PERSISTENCE_COMPATIBILITY',
		});

		expect(manager.getHistory(liveSession).map((thought) => thought.id)).toEqual(['live-id']);
	});
});
