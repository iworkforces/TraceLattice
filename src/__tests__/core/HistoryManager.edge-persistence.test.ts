/**
 * Tests for edge persistence integration in HistoryManager.
 *
 * Covers:
 * - Flag OFF: edges never persisted
 * - Flag ON: edges flushed alongside thoughts on _flushBuffer()
 * - Flag ON: edges restored via loadFromPersistence()
 * - Flag ON: clear() purges EdgeStore as well
 * - Roundtrip: flush then load into a fresh HistoryManager
 * - Writes per thought: only the branches the thought changed
 * - Records cloned per thought: only the new and changed ones, whatever the session size
 */

import { afterEach, describe, it, expect, vi } from 'vitest';
import { HistoryManager } from '../../core/HistoryManager.js';
import { EdgeStore } from '../../core/graph/EdgeStore.js';
import { MemoryPersistence } from '../../persistence/MemoryPersistence.js';
import { generateUlid } from '../../core/ids.js';
import { countClonedRecords, countRetained, isDeepFrozen } from '../helpers/clonedRecords.js';
import { createTestThought } from '../helpers/factories.js';
import type { ThoughtData } from '../../core/thought.js';
import type { Edge } from '../../core/graph/Edge.js';
import {
	asBranchId,
	asSessionId,
	asThoughtId,
	type BranchId,
	type EdgeId,
	type SessionId,
	type ThoughtId,
} from '../../contracts/ids.js';

const SESSION_ID: SessionId = asSessionId('edge-persistence-session');

function makeThought(
	num: number,
	overrides?: Partial<Omit<ThoughtData, 'session_id'>> & { session_id?: string }
): ThoughtData {
	const { session_id, ...rest } = overrides ?? {};
	return createTestThought({
		id: generateUlid() as ThoughtId,
		session_id: SESSION_ID,
		thought_number: num,
		total_thoughts: 10,
		thought: `t${num}`,
		...(session_id !== undefined ? { session_id: asSessionId(session_id) } : {}),
		...rest,
	});
}

function setup(opts?: {
	dagEdges?: boolean;
	persistence?: MemoryPersistence;
	edgeStore?: EdgeStore;
}): {
	manager: HistoryManager;
	edgeStore: EdgeStore;
	persistence: MemoryPersistence;
} {
	const persistence = opts?.persistence ?? new MemoryPersistence();
	const edgeStore = opts?.edgeStore ?? new EdgeStore();
	const manager = new HistoryManager({
		edgeStore,
		dagEdges: opts?.dagEdges ?? true,
		persistence,
		persistenceFlushInterval: 60_000, // disable timer-driven flushes
		persistenceBufferSize: 1000,
	});
	return { manager, edgeStore, persistence };
}

describe('HistoryManager edge persistence', () => {
	it('does not call saveEdges when dagEdges flag is OFF', async () => {
		const persistence = new MemoryPersistence();
		const saveEdgesSpy = vi.spyOn(persistence, 'saveEdges');
		const { manager } = setup({ dagEdges: false, persistence });

		manager.addThought(makeThought(1));
		manager.addThought(makeThought(2));
		manager.addThought(makeThought(3));

		await manager._flushBuffer();

		expect(saveEdgesSpy).not.toHaveBeenCalled();
		await manager.shutdown();
	});

	it('flushes edges to persistence when flag is ON', async () => {
		const persistence = new MemoryPersistence();
		const saveEdgesSpy = vi.spyOn(persistence, 'saveEdges');
		const { manager } = setup({ persistence });

		manager.addThought(makeThought(1));
		manager.addThought(makeThought(2));
		manager.addThought(makeThought(3));

		await manager._flushBuffer();

		expect(saveEdgesSpy).toHaveBeenCalledTimes(1);
		const [sessionId, edges] = saveEdgesSpy.mock.calls[0]!;
		expect(sessionId).toBe(SESSION_ID);
		expect(edges.length).toBe(2);
		expect(edges.every((e: Edge) => e.kind === 'sequence')).toBe(true);

		const persisted = await persistence.loadEdges(SESSION_ID);
		expect(persisted).toHaveLength(2);
		await manager.shutdown();
	});

	it('does not register an empty edge snapshot for the first thought', async () => {
		const persistence = new MemoryPersistence();
		const saveEdgesSpy = vi.spyOn(persistence, 'saveEdges');
		const { manager } = setup({ persistence });

		manager.addThought(makeThought(1));
		await manager._flushBuffer();

		expect(saveEdgesSpy).not.toHaveBeenCalled();
		await manager.shutdown();
	});

	it('loads edges into EdgeStore on loadFromPersistence', async () => {
		const persistence = new MemoryPersistence();
		await persistence.saveThoughtForSession(
			SESSION_ID,
			makeThought(1, { id: asThoughtId('thought-a') })
		);
		await persistence.saveThoughtForSession(
			SESSION_ID,
			makeThought(2, { id: asThoughtId('thought-b') })
		);
		await persistence.saveThoughtForSession(
			SESSION_ID,
			makeThought(3, { id: asThoughtId('thought-c') })
		);
		const seedEdges: Edge[] = [
			{
				id: generateUlid() as EdgeId,
				from: asThoughtId('thought-a'),
				to: asThoughtId('thought-b'),
				kind: 'sequence',
				sessionId: SESSION_ID,
				createdAt: 100,
			},
			{
				id: generateUlid() as EdgeId,
				from: asThoughtId('thought-b'),
				to: asThoughtId('thought-c'),
				kind: 'derives_from',
				sessionId: SESSION_ID,
				createdAt: 200,
			},
		];
		await persistence.saveEdges(SESSION_ID, seedEdges);

		const edgeStore = new EdgeStore();
		const manager = new HistoryManager({
			edgeStore,
			dagEdges: true,
			persistence,
			persistenceFlushInterval: 60_000,
		});

		await manager.loadFromPersistence();

		expect(edgeStore.size(SESSION_ID)).toBe(2);
		const loaded = edgeStore.edgesForSession(SESSION_ID);
		expect(loaded.map((e) => e.kind).sort()).toEqual(['derives_from', 'sequence']);
		await manager.shutdown();
	});

	it('resetAll() purges edges from the EdgeStore', async () => {
		const { manager, edgeStore } = setup();

		manager.addThought(makeThought(1));
		manager.addThought(makeThought(2));
		manager.addThought(makeThought(3));

		expect(edgeStore.size(SESSION_ID)).toBeGreaterThan(0);

		await manager.resetAll();

		expect(edgeStore.size(SESSION_ID)).toBe(0);
		await manager.shutdown();
	});

	it('roundtrips: flush in one manager then load into a fresh manager', async () => {
		const persistence = new MemoryPersistence();
		const { manager } = setup({ persistence });

		manager.addThought(makeThought(1));
		manager.addThought(makeThought(2));
		manager.addThought(makeThought(3));
		manager.addThought(makeThought(4));

		await manager._flushBuffer();
		await manager.shutdown();

		// Spin up a fresh manager with the same persistence backend
		const freshEdgeStore = new EdgeStore();
		const fresh = new HistoryManager({
			edgeStore: freshEdgeStore,
			dagEdges: true,
			persistence,
			persistenceFlushInterval: 60_000,
		});

		await fresh.loadFromPersistence();

		expect(freshEdgeStore.size(SESSION_ID)).toBe(3);
		const loaded = freshEdgeStore.edgesForSession(SESSION_ID);
		expect(loaded.every((e) => e.kind === 'sequence')).toBe(true);
		await fresh.shutdown();
	});

	it('listSessions returns all sessions with persisted edges', async () => {
		const persistence = new MemoryPersistence();
		await persistence.saveEdges(asSessionId('test-A'), [
			{
				id: generateUlid() as EdgeId,
				from: asThoughtId('a1'),
				to: asThoughtId('a2'),
				kind: 'sequence',
				sessionId: asSessionId('test-A'),
				createdAt: 1,
			},
		]);
		await persistence.saveEdges(asSessionId('test-B'), [
			{
				id: generateUlid() as EdgeId,
				from: asThoughtId('b1'),
				to: asThoughtId('b2'),
				kind: 'sequence',
				sessionId: asSessionId('test-B'),
				createdAt: 2,
			},
		]);

		const sessions = await persistence.listSessions();
		expect(sessions.sort()).toEqual(['test-A', 'test-B']);
	});

	it('restores edges for ALL sessions, not just global', async () => {
		const persistence = new MemoryPersistence();
		const sessionA = asSessionId('test-A');
		const sessionB = asSessionId('test-B');
		await persistence.saveThoughtForSession(
			sessionA,
			makeThought(1, { id: asThoughtId('a1'), session_id: sessionA })
		);
		await persistence.saveThoughtForSession(
			sessionA,
			makeThought(2, { id: asThoughtId('a2'), session_id: sessionA })
		);
		await persistence.saveThoughtForSession(
			sessionA,
			makeThought(3, { id: asThoughtId('a3'), session_id: sessionA })
		);
		await persistence.saveThoughtForSession(
			sessionB,
			makeThought(1, { id: asThoughtId('b1'), session_id: sessionB })
		);
		await persistence.saveThoughtForSession(
			sessionB,
			makeThought(2, { id: asThoughtId('b2'), session_id: sessionB })
		);
		const seedA: Edge[] = [
			{
				id: generateUlid() as EdgeId,
				from: asThoughtId('a1'),
				to: asThoughtId('a2'),
				kind: 'sequence',
				sessionId: sessionA,
				createdAt: 100,
			},
			{
				id: generateUlid() as EdgeId,
				from: asThoughtId('a2'),
				to: asThoughtId('a3'),
				kind: 'sequence',
				sessionId: sessionA,
				createdAt: 101,
			},
		];
		const seedB: Edge[] = [
			{
				id: generateUlid() as EdgeId,
				from: asThoughtId('b1'),
				to: asThoughtId('b2'),
				kind: 'derives_from',
				sessionId: sessionB,
				createdAt: 200,
			},
		];
		await persistence.saveEdges(sessionA, seedA);
		await persistence.saveEdges(sessionB, seedB);

		const edgeStore = new EdgeStore();
		const manager = new HistoryManager({
			edgeStore,
			dagEdges: true,
			persistence,
			persistenceFlushInterval: 60_000,
		});

		await manager.loadFromPersistence();

		expect(edgeStore.size(sessionA)).toBe(2);
		expect(edgeStore.size(sessionB)).toBe(1);
		expect(edgeStore.edgesForSession(sessionA).map((e) => e.kind)).toEqual([
			'sequence',
			'sequence',
		]);
		expect(edgeStore.edgesForSession(sessionB).map((e) => e.kind)).toEqual(['derives_from']);
		await manager.shutdown();
	});

	it('roundtrips multi-session edges via _flushBuffer + loadFromPersistence', async () => {
		const persistence = new MemoryPersistence();
		const { manager } = setup({ persistence });

		manager.addThought(makeThought(1, { session_id: 'test-A' }));
		manager.addThought(makeThought(2, { session_id: 'test-A' }));
		manager.addThought(makeThought(1, { session_id: 'test-B' }));
		manager.addThought(makeThought(2, { session_id: 'test-B' }));

		await manager._flushBuffer();
		await manager.shutdown();

		const sessions = await persistence.listSessions();
		expect(sessions.sort()).toEqual(['test-A', 'test-B']);

		const freshEdgeStore = new EdgeStore();
		const fresh = new HistoryManager({
			edgeStore: freshEdgeStore,
			dagEdges: true,
			persistence,
			persistenceFlushInterval: 60_000,
		});

		await fresh.loadFromPersistence();

		expect(freshEdgeStore.size(asSessionId('test-A'))).toBe(1);
		expect(freshEdgeStore.size(asSessionId('test-B'))).toBe(1);
		await fresh.shutdown();
	});
});

describe('HistoryManager branch writes per thought', () => {
	const NEW = asBranchId('new');
	const branchName = (index: number) => asBranchId(`branch-${String(index).padStart(2, '0')}`);
	const inBranch = (branchId: BranchId) => ({ branch_id: branchId, branch_from_thought: 1 });
	const managers = new Set<HistoryManager>();

	afterEach(async () => {
		for (const manager of managers) await manager.shutdown();
		managers.clear();
	});

	/** A saved session; branch `index` holds one thought, number `index + 2`. The limit is 50. */
	async function savedSession(branchCount: number) {
		const { manager, persistence } = setup();
		managers.add(manager);
		manager.addThought(makeThought(1));
		for (let index = 0; index < branchCount; index++) {
			manager.addThought(makeThought(index + 2, inBranch(branchName(index))));
		}
		await manager._flushBuffer();
		const thoughts = vi.spyOn(persistence, 'saveThoughtForSession');
		const backtracks = vi.spyOn(persistence, 'saveBacktrackForSession');
		const saved = vi.spyOn(persistence, 'saveBranchForSession');
		const deleted = vi.spyOn(persistence, 'deleteBranchForSession');
		const edges = vi.spyOn(persistence, 'saveEdges');
		/** Drains the queue and reports what the backend was sent since the session was saved. */
		const written = async () => {
			await manager._flushBuffer();
			return {
				thoughts: thoughts.mock.calls.length,
				backtracks: backtracks.mock.calls.length,
				saved: saved.mock.calls.map(([, branchId]) => branchId),
				deleted: deleted.mock.calls.map(([, branchId]) => branchId),
				edges: edges.mock.calls.length,
			};
		};
		return { manager, persistence, written };
	}

	const plain = { thoughts: 1, backtracks: 0, saved: [], deleted: [], edges: 1 };
	const backtrack = { thought_type: 'backtrack', backtrack_target: 9 } as const;
	it.each([
		{ name: 'a thought on the main line', branches: 50, fields: {}, expected: plain },
		{
			name: 'a thought in one existing branch',
			branches: 50,
			fields: inBranch(branchName(7)),
			expected: { ...plain, saved: [branchName(7)] },
		},
		{
			name: 'a thought that names a branch without joining it',
			branches: 50,
			fields: { branch_id: branchName(7) },
			expected: plain,
		},
		{
			name: 'the first thought of a new branch',
			branches: 49,
			fields: inBranch(NEW),
			expected: { ...plain, saved: [NEW] },
		},
		{
			name: 'a new branch that evicts the oldest',
			branches: 50,
			fields: inBranch(NEW),
			expected: { ...plain, saved: [NEW], deleted: [branchName(0)] },
		},
		{
			name: 'a backtrack to a thought in a saved branch',
			branches: 50,
			fields: backtrack,
			expected: { ...plain, thoughts: 0, backtracks: 1 },
		},
		{
			name: 'a backtrack in one branch to a thought in another',
			branches: 50,
			fields: { ...backtrack, ...inBranch(branchName(3)) },
			expected: { ...plain, thoughts: 0, backtracks: 1, saved: [branchName(3)] },
		},
	])('writes only what $name changed', async ({ branches, fields, expected }) => {
		// Given
		const { manager, persistence, written } = await savedSession(branches);

		// When
		manager.addThought(makeThought(60, fields));

		// Then
		expect(await written()).toEqual(expected);
		const live = manager.getBranches(SESSION_ID);
		expect(await persistence.listBranchesForSession(SESSION_ID)).toEqual(Object.keys(live).sort());
		for (const [branchId, thoughts] of Object.entries(live)) {
			expect(await persistence.loadBranchForSession(SESSION_ID, asBranchId(branchId))).toEqual(
				thoughts
			);
		}
	});

	it('writes only the delete when a registration evicts the oldest branch', async () => {
		// Given
		const { manager, written } = await savedSession(50);

		// When
		manager.registerBranch(SESSION_ID, NEW);

		// Then
		expect(await written()).toMatchObject({ thoughts: 0, saved: [], deleted: [branchName(0)] });
	});

	it('writes each branch once for a burst that touches three of fifty', async () => {
		// Given
		const { manager, written } = await savedSession(50);
		const touched = [branchName(4), branchName(9), branchName(4), branchName(30)];

		// When
		for (const [index, branchId] of touched.entries()) {
			manager.addThought(makeThought(60 + index, inBranch(branchId)));
		}

		// Then
		const { saved, thoughts } = await written();
		expect(thoughts).toBe(4);
		expect(saved.toSorted()).toEqual([branchName(4), branchName(9), branchName(30)]);
	});
});

describe('HistoryManager records cloned per thought', () => {
	const BRANCH = asBranchId('busy');
	const IN_BRANCH = { branch_id: BRANCH, branch_from_thought: 1 };
	const managers = new Set<HistoryManager>();

	afterEach(async () => {
		for (const manager of managers) await manager.shutdown();
		managers.clear();
	});

	/** What the backend was sent, as weak references: this one stores nothing. */
	class ForgetfulPersistence extends MemoryPersistence {
		public readonly received: WeakRef<object>[] = [];

		private _see(records: readonly object[]): void {
			this.received.push(...records.map((record) => new WeakRef(record)));
		}
		public override async saveThoughtForSession(_: SessionId, thought: ThoughtData) {
			this._see([thought]);
		}
		public override async saveBacktrackForSession(_: SessionId, thought: ThoughtData) {
			this._see([thought]);
		}
		public override async saveBranchForSession(
			_: SessionId,
			_branchId: BranchId,
			thoughts: readonly ThoughtData[]
		) {
			this._see(thoughts);
		}
		public override async saveEdges(_: SessionId, edges: readonly Edge[]) {
			this._see(edges);
		}
	}

	/** A session of `size` thoughts whose second one opened a branch that also holds the last. */
	async function grownSession(size: number, maxHistorySize = 10_000) {
		const persistence = new ForgetfulPersistence();
		const edgeStore = new EdgeStore();
		const manager = new HistoryManager({
			edgeStore,
			dagEdges: true,
			persistence,
			maxHistorySize,
			persistenceFlushInterval: 60_000,
			persistenceBufferSize: 100_000,
		});
		managers.add(manager);
		for (let number = 1; number < size; number += 1) {
			manager.addThought(makeThought(number, number === 2 ? IN_BRANCH : {}));
		}
		await manager._flushBuffer();
		manager.addThought(makeThought(size, IN_BRANCH));
		return { manager, edgeStore, persistence };
	}

	it.each([
		{ name: 'a thought on the main line', fields: {}, changed: 0 },
		{ name: 'a thought in a branch', fields: IN_BRANCH, changed: 0 },
		{
			name: 'a backtrack to a thought in an unsaved branch',
			fields: { thought_type: 'backtrack', backtrack_target: 2 } as const,
			changed: 1,
		},
	])('clones only what $name adds or changes', async ({ fields, changed }) => {
		for (const size of [100, 3_000]) {
			// Given
			const { manager, edgeStore } = await grownSession(size);
			const edges = edgeStore.size(SESSION_ID);
			expect(edges).toBeGreaterThanOrEqual(size - 1);

			// When
			const cloned = countClonedRecords(() => manager.addThought(makeThought(size + 1, fields)));

			// Then
			const added = edgeStore.size(SESSION_ID) - edges;
			expect({ size, cloned }).toEqual({ size, cloned: 1 + added + changed });
		}
	});

	it('clones no kept record when the limit drops the oldest thought and its edge', async () => {
		// Given
		const { manager, edgeStore } = await grownSession(200, 200);
		const edges = edgeStore.size(SESSION_ID);

		// When
		const cloned = countClonedRecords(() => {
			for (const number of [201, 202, 203]) manager.addThought(makeThought(number));
		});

		// Then: one thought and one sequence edge each
		expect(edgeStore.size(SESSION_ID)).toBeLessThanOrEqual(edges);
		expect(cloned).toBe(6);
	});

	it('clones the records of a restored session once', async () => {
		// Given
		const { manager, persistence } = setup();
		managers.add(manager);
		for (let number = 1; number <= 40; number += 1) manager.addThought(makeThought(number));
		await manager._flushBuffer();
		const { manager: restarted } = setup({ persistence });
		managers.add(restarted);
		await restarted.loadFromPersistence();

		// When
		const cloned = [41, 42].map((number) =>
			countClonedRecords(() => restarted.addThought(makeThought(number)))
		);

		// Then: 39 stored edges, then only the new thought and its edge
		expect(cloned).toEqual([39 + 2, 2]);
	});

	it('leaves the branch save in flight as it was when its thought is retracted', async () => {
		// Given
		const { manager, persistence } = setup();
		managers.add(manager);
		const started = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const saved: (readonly ThoughtData[])[] = [];
		vi.spyOn(persistence, 'saveBranchForSession').mockImplementation(async (_, __, thoughts) => {
			saved.push(thoughts);
			started.resolve();
			await release.promise;
		});
		manager.addThought(makeThought(1));
		manager.addThought(makeThought(2, IN_BRANCH));
		manager.addThought(makeThought(3, IN_BRANCH));
		const accepted = structuredClone(manager.getBranches(SESSION_ID)[BRANCH]);
		const flushing = manager._flushBuffer();
		await started.promise;

		// When
		manager.addThought(makeThought(4, { thought_type: 'backtrack', backtrack_target: 2 }));
		release.resolve();
		await flushing;
		await manager._flushBuffer();

		// Then
		const [first, second] = saved;
		expect(saved).toHaveLength(2);
		expect(first).toEqual(accepted);
		expect(second).toEqual(manager.getBranches(SESSION_ID)[BRANCH]);
		expect(second?.map(({ retracted }) => retracted)).toEqual([true, undefined]);
		expect(second?.[1]).toBe(first?.[1]);
		expect([first, second].every(isDeepFrozen)).toBe(true);
	});

	it.each([
		{
			name: 'a reset',
			remove: (manager: HistoryManager): Promise<void> => manager.resetSession(SESSION_ID),
		},
		{
			name: 'an eviction',
			remove: async (manager: HistoryManager): Promise<void> => {
				// The limit is 100 sessions, and only the saved one can go.
				for (let index = 0; index < 100; index += 1) {
					manager.addThought(makeThought(1, { session_id: `other-${index}` }));
				}
				expect(manager.getSessionIds()).not.toContain(SESSION_ID);
			},
		},
	])('keeps no copy of a session after $name', async ({ remove }) => {
		// Given
		const { manager, persistence } = await grownSession(20);
		await manager._flushBuffer();
		const copies = persistence.received.splice(0);
		expect(await countRetained(copies)).toBeGreaterThan(0);

		// When
		await remove(manager);

		// Then
		expect(await countRetained(copies)).toBe(0);
	});
});
