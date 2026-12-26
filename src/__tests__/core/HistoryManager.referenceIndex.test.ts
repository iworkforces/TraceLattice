import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
	asBranchId,
	asEdgeId,
	asSessionId,
	asThoughtId,
	type SessionId,
	type ThoughtId,
} from '../../contracts/ids.js';
import type { Edge } from '../../core/graph/Edge.js';
import { EdgeStore } from '../../core/graph/EdgeStore.js';
import { HistoryManager } from '../../core/HistoryManager.js';
import type { ThoughtData } from '../../core/thought.js';
import type {
	ThoughtReferenceIndex,
	ThoughtReferenceResolution,
} from '../../core/ThoughtReferenceIndex.js';
import { MemoryPersistence } from '../../persistence/MemoryPersistence.js';
import { createTestThought } from '../helpers/factories.js';

const managers = new Set<HistoryManager>();
const SESSION_ID = asSessionId('reference-index-session');

function manager(config: ConstructorParameters<typeof HistoryManager>[0] = {}): HistoryManager {
	const value = new HistoryManager(config);
	managers.add(value);
	return value;
}

afterEach(async () => {
	for (const value of managers) await value.shutdown();
	managers.clear();
});

describe('HistoryManager reference-index lifecycle', () => {
	it('rejects a missing direct backtrack without creating session state', () => {
		const history = manager();

		expect(() =>
			history.addThought(
				createTestThought({
					id: 'rejected-backtrack',
					session_id: 'fresh',
					thought_number: 2,
					thought_type: 'backtrack',
					backtrack_target: 1,
				})
			)
		).toThrowError('backtrack_target 1 is missing in session history');
		expect(history.getSessionIds()).toEqual([]);
	});

	it('rebuilds from retained main and branch records after persistence restore', async () => {
		const persistence = new MemoryPersistence();
		const sessionId = asSessionId('restored');
		const branchId = asBranchId('branch');
		await persistence.saveThoughtForSession(
			sessionId,
			createTestThought({ id: 'trimmed-main', session_id: 'restored', thought_number: 1 })
		);
		await persistence.saveThoughtForSession(
			sessionId,
			createTestThought({ id: 'kept-main', session_id: 'restored', thought_number: 9 })
		);
		await persistence.saveBranchForSession(sessionId, branchId, [
			createTestThought({
				id: 'branch-only',
				session_id: 'restored',
				thought_number: 4,
				branch_id: branchId,
			}),
		]);
		const history = manager({ persistence, maxHistorySize: 1, maxBranchSize: 1 });

		await history.loadFromPersistence();

		expect(history.resolveThoughtReference(sessionId, 1)).toEqual({ kind: 'missing' });
		expect(history.resolveThoughtReference(sessionId, 9)).toEqual({
			kind: 'unique',
			thoughtId: asThoughtId('kept-main'),
		});
		expect(history.resolveThoughtReference(sessionId, 4)).toEqual({
			kind: 'unique',
			thoughtId: asThoughtId('branch-only'),
		});
	});

	it('leaves the live index unchanged when restore staging fails', async () => {
		class FailingRestorePersistence extends MemoryPersistence {
			override async loadAllSessionsForRestore(): Promise<never> {
				throw new Error('controlled restore failure');
			}
		}
		const persistence = new FailingRestorePersistence();
		const broken = asSessionId('broken');
		await persistence.saveThoughtForSession(
			broken,
			createTestThought({ id: 'persisted', session_id: 'broken', thought_number: 8 })
		);
		const history = manager({ persistence, persistenceFlushInterval: 60_000 });
		history.addThought(createTestThought({ id: 'live', session_id: 'live', thought_number: 3 }));

		await expect(history.loadFromPersistence()).rejects.toThrow('controlled restore failure');

		expect(history.resolveThoughtReference(asSessionId('live'), 3)).toEqual({
			kind: 'unique',
			thoughtId: asThoughtId('live'),
		});
	});

	it('cleans the index when current TTL eviction removes a live session', async () => {
		const history = manager();
		const sessionId = asSessionId('expired');
		history.addThought(
			createTestThought({ id: 'expired-id', session_id: 'expired', thought_number: 2 })
		);
		const internals = history as unknown as {
			_sessions: Map<SessionId, { lastAccessedAt: number }>;
			_evictSessions(sessionIds: readonly SessionId[]): Promise<void>;
		};
		const state = internals._sessions.get(sessionId);
		if (state === undefined) throw new Error('expected live session state');
		state.lastAccessedAt = Date.now() - 31 * 60 * 1000;

		await internals._evictSessions([sessionId]);

		expect(() => history.resolveThoughtReference(sessionId, 2)).toThrowError(
			expect.objectContaining({ code: 'SESSION_EXPIRED' })
		);
		await history.resetSession(sessionId);
		expect(history.resolveThoughtReference(sessionId, 2)).toEqual({ kind: 'missing' });
	});

	it('retracts every retained copy selected by one unique stable id', () => {
		const history = manager();
		const branchId = asBranchId('copy');
		history.addThought(
			createTestThought({
				id: 'target',
				session_id: SESSION_ID,
				thought_number: 1,
				branch_from_thought: 1,
				branch_id: branchId,
			})
		);

		history.addThought(
			createTestThought({
				id: 'backtrack',
				session_id: SESSION_ID,
				thought_number: 2,
				thought_type: 'backtrack',
				backtrack_target: 1,
			})
		);

		expect(history.getHistory(SESSION_ID)[0]?.retracted).toBe(true);
		expect(history.getBranches(SESSION_ID)[branchId]?.[0]?.retracted).toBe(true);
		expect(history.resolveThoughtReference(SESSION_ID, 1).kind).toBe('unique');
	});

	it('accepts an internal branch mirror but rejects a second caller submission', () => {
		const history = manager();
		const branchId = asBranchId('mirrored');
		const thought = createTestThought({
			id: 'mirrored-id',
			session_id: SESSION_ID,
			thought_number: 1,
			branch_from_thought: 1,
			branch_id: branchId,
		});

		history.addThought(thought);

		expect(() => history.addThought({ ...thought, thought: 'external duplicate' })).toThrowError(
			"Validation failed for 'id': Thought id already exists in session: mirrored-id"
		);
		expect(history.getHistory(SESSION_ID)).toEqual([thought]);
		expect(history.getBranches(SESSION_ID)[branchId]).toEqual([thought]);
	});

	it('protects restored retained ids before direct admission', async () => {
		const persistence = new MemoryPersistence();
		const sessionId = asSessionId('restored-duplicate');
		const restored = createTestThought({
			id: 'restored-id',
			session_id: sessionId,
			thought_number: 1,
		});
		await persistence.saveThoughtForSession(sessionId, restored);
		const history = manager({ persistence, persistenceFlushInterval: 60_000 });
		await history.loadFromPersistence();

		expect(() =>
			history.addThought({ ...restored, thought: 'duplicate after restore' })
		).toThrowError("Validation failed for 'id': Thought id already exists in session: restored-id");
		expect(history.getHistory(sessionId)).toEqual([restored]);
	});

	it('protects a restored branch-only identity before direct admission', async () => {
		const persistence = new MemoryPersistence();
		const sessionId = asSessionId('restored-branch-duplicate');
		const branchId = asBranchId('restored-branch');
		const restored = createTestThought({
			id: 'restored-branch-id',
			session_id: sessionId,
			thought_number: 1,
			branch_id: branchId,
		});
		await persistence.saveBranchForSession(sessionId, branchId, [restored]);
		const history = manager({ persistence, persistenceFlushInterval: 60_000 });
		await history.loadFromPersistence();

		expect(() => history.addThought({ ...restored, thought: 'duplicate branch id' })).toThrowError(
			"Validation failed for 'id': Thought id already exists in session: restored-branch-id"
		);
		expect(history.getBranches(sessionId)[branchId]).toEqual([restored]);
	});

	it('protects a queued id after live retention and keeps it while durably retained', async () => {
		const persistence = new MemoryPersistence();
		const sessionId = asSessionId('queued-duplicate');
		const history = manager({
			persistence,
			maxHistorySize: 1,
			persistenceFlushInterval: 60_000,
		});
		const queued = createTestThought({
			id: 'queued-id',
			session_id: sessionId,
			thought_number: 1,
		});
		history.addThought(queued);
		history.addThought(
			createTestThought({ id: 'retained-id', session_id: sessionId, thought_number: 2 })
		);

		expect(() => history.assertThoughtIdentityAvailable(queued)).toThrowError(
			"Validation failed for 'id': Thought id already exists in session: queued-id"
		);

		await history._flushBuffer();

		expect(() => history.assertThoughtIdentityAvailable(queued)).toThrowError(
			"Validation failed for 'id': Thought id already exists in session: queued-id"
		);
		expect(
			(await persistence.loadHistoryForSession(sessionId)).map((thought) => thought.id)
		).toEqual(['queued-id', 'retained-id']);
	});

	it('protects a durably retained id after persistence-backed eviction', async () => {
		const persistence = new MemoryPersistence();
		const sessionId = asSessionId('durable-eviction');
		const history = manager({ persistence, persistenceFlushInterval: 60_000 });
		const persisted = createTestThought({
			id: 'durable-id',
			session_id: sessionId,
			thought_number: 1,
		});
		history.addThought(persisted);
		await history._flushBuffer();
		const internals = history as unknown as {
			_evictSessions(sessionIds: readonly SessionId[]): Promise<void>;
		};

		await internals._evictSessions([sessionId]);

		expect(() =>
			history.assertThoughtIdentityAvailable({ ...persisted, thought: 'duplicate after eviction' })
		).toThrowError(expect.objectContaining({ code: 'SESSION_EXPIRED' }));
		expect(await persistence.loadHistoryForSession(sessionId)).toEqual([persisted]);
		await history.resetSession(sessionId);
		expect(() => history.assertThoughtIdentityAvailable(persisted)).not.toThrow();
	});

	it('releases durable identity only after reset deletes persisted state', async () => {
		const persistence = new MemoryPersistence();
		const sessionId = asSessionId('durable-reset');
		const history = manager({ persistence, persistenceFlushInterval: 60_000 });
		const original = createTestThought({
			id: 'reset-id',
			session_id: sessionId,
			thought: 'before reset',
			thought_number: 1,
		});
		history.addThought(original);
		await history._flushBuffer();

		await history.resetSession(sessionId);
		const replacement = { ...original, thought: 'after reset' };
		history.addThought(replacement);
		await history._flushBuffer();

		expect(await persistence.loadHistoryForSession(sessionId)).toEqual([replacement]);
	});

	it('releases identity when durable history retention removes its final copy', async () => {
		const persistence = new MemoryPersistence({ maxHistorySize: 1 });
		const sessionId = asSessionId('durable-retention');
		const history = manager({
			persistence,
			maxHistorySize: 1,
			persistenceHistorySize: 1,
			persistenceFlushInterval: 60_000,
		});
		const released = createTestThought({
			id: 'released-id',
			session_id: sessionId,
			thought_number: 1,
		});
		history.addThought(released);
		history.addThought(
			createTestThought({ id: 'durable-owner', session_id: sessionId, thought_number: 2 })
		);
		await history._flushBuffer();

		expect(() => history.assertThoughtIdentityAvailable(released)).not.toThrow();
	});

	it('permits reuse only after explicit reset of a TTL-evicted session', async () => {
		const history = manager();
		const sessionId = asSessionId('evicted-reuse');
		const thought = createTestThought({
			id: 'evicted-id',
			session_id: sessionId,
			thought_number: 1,
		});
		history.addThought(thought);
		const internals = history as unknown as {
			_sessions: Map<SessionId, { lastAccessedAt: number }>;
			_evictSessions(sessionIds: readonly SessionId[]): Promise<void>;
		};
		const state = internals._sessions.get(sessionId);
		if (state === undefined) throw new Error('expected live session state');
		state.lastAccessedAt = Date.now() - 31 * 60 * 1000;
		await internals._evictSessions([sessionId]);

		expect(() => history.addThought({ ...thought, thought: 'after eviction' })).toThrowError(
			expect.objectContaining({ code: 'SESSION_EXPIRED' })
		);
		await history.resetSession(sessionId);
		expect(() => history.addThought({ ...thought, thought: 'after eviction' })).not.toThrow();
		expect(history.getHistory(sessionId).map((item) => item.thought)).toEqual(['after eviction']);
	});
});

/** An edge store that reports the edges it accepted since the last look. */
class RecordingEdgeStore extends EdgeStore {
	private _accepted: Edge[] = [];

	override addEdge(edge: Edge): void {
		const before = this.size(edge.sessionId);
		super.addEdge(edge);
		if (this.size(edge.sessionId) > before) this._accepted.push(edge);
	}

	takeAccepted(): Edge[] {
		return this._accepted.splice(0);
	}
}

interface ReadCounter {
	reads: number;
}

/** Counts every property read of a record, however deep the code that reads it. */
function counted<T extends object>(record: T, counter: ReadCounter): T {
	return new Proxy(record, {
		get: (target, key, receiver) => {
			counter.reads++;
			return Reflect.get(target, key, receiver) as unknown;
		},
	});
}

class CountingEdgeStore extends EdgeStore {
	constructor(private readonly _counter: ReadCounter) {
		super();
	}

	override addEdge(edge: Edge): void {
		super.addEdge(counted(edge, this._counter));
	}
}

/** A session whose thoughts and edges count how often they are read. */
class MeasuredSession {
	private readonly _counter: ReadCounter = { reads: 0 };
	private _next = 1;
	readonly history: HistoryManager;

	constructor(limits: ConstructorParameters<typeof HistoryManager>[0] = {}) {
		this.history = manager({ edgeStore: new CountingEdgeStore(this._counter), ...limits });
	}

	add(fields: Partial<ThoughtData> = {}): void {
		const number = this._next++;
		const thought = createTestThought({
			id: `t${number}`,
			session_id: SESSION_ID,
			thought_number: number,
			...fields,
		});
		this.history.addThought(counted(thought, this._counter));
	}

	/** Adds `count` thoughts: chains, verifiers and branches that all start at thought 1. */
	fill(count: number): this {
		for (let index = 0; index < count; index++) {
			if (this._next % 4 === 1 && this._next > 1) this.add(verifies(1));
			else if (this._next % 4 === 2) this.add(joins(`b${this._next % 40}`));
			else this.add();
		}
		return this;
	}

	/** How many reads of thoughts and edges the action causes. */
	readsOf(action: (session: this) => void): number {
		const before = this._counter.reads;
		action(this);
		return this._counter.reads - before;
	}
}

const joins = (name: string, from = 1): Partial<ThoughtData> => ({
	branch_id: asBranchId(name),
	branch_from_thought: from,
});
const verifies = (target: number): Partial<ThoughtData> => ({
	thought_type: 'verification',
	verification_target: target,
});

describe('retention bookkeeping per thought', () => {
	const SMALL = 100;
	const LARGE = 3_000;
	const register = (session: MeasuredSession): void =>
		session.history.registerBranch(SESSION_ID, asBranchId('registered'));

	it.each<{ name: string; fields: Partial<ThoughtData> }>([
		{ name: 'main', fields: {} },
		{ name: 'branch', fields: joins('b2') },
		{ name: 'new-branch', fields: joins('new') },
		{ name: 'verification', fields: verifies(1) },
		{ name: 'critique', fields: { thought_type: 'critique', verification_target: 1 } },
		{ name: 'synthesis', fields: { thought_type: 'synthesis', synthesis_sources: [1, 2, 3] } },
		{ name: 'merge', fields: { merge_from_thoughts: [1, 2, 3] } },
		{ name: 'revision', fields: { revises_thought: 1 } },
		{ name: 'backtrack', fields: { thought_type: 'backtrack', backtrack_target: 2 } },
	])('reads as much for a $name thought in a small session as in a large one', ({ fields }) => {
		const [small, large] = [SMALL, LARGE].map((size) =>
			new MeasuredSession().fill(size).readsOf((session) => session.add(fields))
		);

		expect(small).toBeGreaterThan(0);
		expect(large).toBe(small);
	});

	it('reads no thought or edge to register a branch below the limit', () => {
		expect(new MeasuredSession().fill(SMALL).readsOf(register)).toBe(0);
		expect(new MeasuredSession().fill(LARGE).readsOf(register)).toBe(0);
	});

	it.each<{
		name: string;
		create: (size: number) => MeasuredSession;
		action: (session: MeasuredSession) => void;
	}>([
		{
			name: 'a thought at the history limit',
			create: (size) => new MeasuredSession({ maxHistorySize: size }).fill(size + 5),
			action: (session) => session.add(),
		},
		{
			name: 'a branch thought at the size limit of its branch',
			create: (size) => {
				const session = new MeasuredSession({ maxBranchSize: size });
				session.add();
				for (let index = 0; index < size; index++) session.add(joins('full', index + 1));
				return session;
			},
			action: (session) => session.add(joins('full', 50)),
		},
		{
			name: 'a new branch at the branch limit',
			create: (size) => sessionAtBranchLimit(size, 5),
			action: (session) => session.add(joins('newest')),
		},
		{
			name: 'a registration at the branch limit',
			create: (size) => sessionAtBranchLimit(size, 5),
			action: register,
		},
	])('does not read more for $name when the session is larger', ({ create, action }) => {
		const [small, large] = [SMALL, LARGE].map((size) => create(size).readsOf(action));

		expect(small).toBeGreaterThan(0);
		expect(large).toBe(small);
	});

	it('reads in proportion to the thoughts an evicted branch held', () => {
		const [few, many] = [5, 50].map((held) =>
			sessionAtBranchLimit(LARGE, held).readsOf(register)
		) as [number, number];

		expect(many).toBeGreaterThan(few);
		expect(many).toBeLessThanOrEqual(10 * few);
	});

	/** One branch of `held` thoughts at a limit of one, followed by main thoughts. */
	function sessionAtBranchLimit(size: number, held: number): MeasuredSession {
		const session = new MeasuredSession({ maxBranches: 1 });
		session.add();
		for (let index = 0; index < held; index++) session.add(joins('oldest', index + 1));
		for (let index = 0; index < size; index++) session.add();
		return session;
	}
});

describe('retention of thought copies', () => {
	const TARGET = asThoughtId('target');
	const [first, second] = [asBranchId('first'), asBranchId('second')];

	function add(history: HistoryManager, id: string, number: number, fields = {}): void {
		history.addThought(
			createTestThought({ id, session_id: SESSION_ID, thought_number: number, ...fields })
		);
	}
	const isFree = (history: HistoryManager, id: string): boolean => {
		try {
			history.assertThoughtIdentityAvailable(createTestThought({ id, session_id: SESSION_ID }));
			return true;
		} catch {
			return false;
		}
	};

	it('keeps an id with its edges until its last copy is dropped and then frees it', () => {
		// Given: `target` is in history and in a branch, with a verifier in another branch.
		const edgeStore = new EdgeStore();
		const history = manager({ edgeStore, maxHistorySize: 3, maxBranches: 2 });
		add(history, 'root', 1);
		add(history, TARGET, 2, joins(first));
		add(history, 'verifier', 3, { ...verifies(2), ...joins(second, 1) });
		const kinds = (): string[] => edgeStore.edgesForSession(SESSION_ID).map(({ kind }) => kind);
		expect(kinds()).toEqual(['branch', 'branch', 'verifies']);

		// When: both leave the main history.
		for (const number of [4, 5, 6]) add(history, `main-${number}`, number);

		// Then
		expect(history.getHistory(SESSION_ID).map(({ id }) => id)).not.toContain(TARGET);
		expect(isFree(history, TARGET)).toBe(false);
		expect(kinds()).toEqual(['verifies', 'sequence', 'sequence', 'sequence']);
		expect(history.resolveThoughtReference(SESSION_ID, 2)).toEqual({
			kind: 'unique',
			thoughtId: TARGET,
		});
		expect(history.getVerificationTargets(SESSION_ID)).toEqual(new Map([['verifier', TARGET]]));

		// When: the branch with the last copy is evicted.
		history.registerBranch(SESSION_ID, asBranchId('third'));

		// Then
		expect(isFree(history, TARGET)).toBe(true);
		expect(isFree(history, 'verifier')).toBe(false);
		expect(kinds()).toEqual(['sequence', 'sequence', 'sequence']);
		expect(history.resolveThoughtReference(SESSION_ID, 2)).toEqual({ kind: 'missing' });
		expect(history.getVerificationTargets(SESSION_ID)).toEqual(new Map());

		// When: the id is used again.
		add(history, TARGET, 9);

		// Then
		expect(edgeStore.incoming(SESSION_ID, TARGET).map(({ from }) => from)).toEqual(['main-6']);
		expect(edgeStore.outgoing(SESSION_ID, TARGET)).toEqual([]);
		expect(history.resolveThoughtReference(SESSION_ID, 9).kind).toBe('unique');
	});

	it('drops only the branch edge of a thought that leaves its branch but not the history', () => {
		const edgeStore = new EdgeStore();
		const history = manager({ edgeStore, maxBranches: 1 });
		add(history, 'root', 1);
		add(history, TARGET, 2, { ...joins(first), revises_thought: 1 });
		expect(edgeStore.edgesForSession(SESSION_ID).map(({ kind }) => kind)).toEqual([
			'branch',
			'revises',
		]);

		history.registerBranch(SESSION_ID, second);

		expect(edgeStore.edgesForSession(SESSION_ID).map(({ kind }) => kind)).toEqual(['revises']);
		expect(edgeStore.incoming(SESSION_ID, TARGET)).toEqual([]);
		expect(isFree(history, TARGET)).toBe(false);
	});

	it('links nothing to a thought whose last copy the same call evicts', () => {
		// Given: the only copy of `target` is in the branch that the registration evicts.
		const edgeStore = new EdgeStore();
		const history = manager({ edgeStore, maxHistorySize: 1, maxBranches: 1 });
		add(history, 'root', 1);
		add(history, TARGET, 2, joins(first));
		add(history, 'latest', 3);

		// When
		history.addThought(
			createTestThought({
				id: 'verifier',
				session_id: SESSION_ID,
				thought_number: 4,
				...verifies(2),
			}),
			{ registerBranchId: second }
		);

		// Then
		expect(history.getVerificationTargets(SESSION_ID)).toEqual(new Map());
		expect(edgeStore.edgesForSession(SESSION_ID)).toEqual([]);
		expect(isFree(history, TARGET)).toBe(true);
	});

	it('links nothing to a thought that the caller resolved but nothing retains', () => {
		const edgeStore = new EdgeStore();
		const history = manager({ edgeStore, maxHistorySize: 1 });
		add(history, TARGET, 1);
		add(history, 'latest', 2);
		expect(isFree(history, TARGET)).toBe(true);

		history.addThought(
			createTestThought({
				id: 'verifier',
				session_id: SESSION_ID,
				thought_number: 3,
				...verifies(1),
			}),
			{ resolvedReferences: { verificationTargetThoughtId: TARGET } }
		);

		expect(history.getVerificationTargets(SESSION_ID)).toEqual(new Map());
		expect(edgeStore.edgesForSession(SESSION_ID)).toEqual([]);
	});

	it('has no entry left once the session is evicted', async () => {
		const edgeStore = new EdgeStore();
		const history = manager({ edgeStore });
		add(history, 'root', 1);
		add(history, TARGET, 2, joins(first));
		const internals = history as unknown as {
			_referenceIndex: ThoughtReferenceIndex;
			_evictSessions(sessionIds: readonly SessionId[]): Promise<void>;
		};
		expect(internals._referenceIndex.copies(SESSION_ID, TARGET)).toHaveLength(2);

		await internals._evictSessions([SESSION_ID]);

		expect(internals._referenceIndex.copies(SESSION_ID, TARGET)).toEqual([]);
		expect(internals._referenceIndex.resolve(SESSION_ID, 2)).toEqual({ kind: 'missing' });
		expect(edgeStore.size(SESSION_ID)).toBe(0);
	});

	it.each(['one session', 'all sessions'])(
		'has no entry left when a reset of %s installs the empty state',
		async (scope) => {
			const history = manager({ edgeStore: new EdgeStore() });
			add(history, TARGET, 1);
			const seen: unknown[] = [];
			const look = (): void => {
				seen.push(history.resolveThoughtReference(SESSION_ID, 1), isFree(history, TARGET));
			};

			await (scope === 'one session'
				? history.resetSession(SESSION_ID, look)
				: history.resetAll(look));

			expect(seen).toEqual([{ kind: 'missing' }, true]);
		}
	);
});

interface Rebuilt {
	readonly retained: ReadonlySet<ThoughtId>;
	readonly inBranches: ReadonlySet<ThoughtId>;
	resolve(thoughtNumber: number): ThoughtReferenceResolution;
}

/** The indexes as one pass over everything that is retained gives them. */
function rebuild(history: HistoryManager): Rebuilt {
	const { history: main, branches } = history.inspectSession(SESSION_ID);
	const branchThoughts = Object.values(branches).flat();
	const idsByNumber = new Map<number, Set<ThoughtId>>();
	for (const { id, thought_number } of [...main, ...branchThoughts]) {
		if (id === undefined) continue;
		idsByNumber.set(thought_number, (idsByNumber.get(thought_number) ?? new Set()).add(id));
	}
	const idsOf = (thoughts: readonly ThoughtData[]) => thoughts.flatMap(({ id }) => id ?? []);
	return {
		retained: new Set(idsOf([...main, ...branchThoughts])),
		inBranches: new Set(idsOf(branchThoughts)),
		resolve: (thoughtNumber) => {
			const [thoughtId, ...others] = [...(idsByNumber.get(thoughtNumber) ?? [])].sort();
			if (thoughtId === undefined) return { kind: 'missing' };
			if (others.length === 0) return { kind: 'unique', thoughtId };
			return { kind: 'ambiguous', thoughtIds: [thoughtId, ...others] };
		},
	};
}

/** Mulberry32: one seed always scripts the same sequence. */
function seededPick(seed: number): (limit: number) => number {
	let state = seed;
	return (limit) => {
		state = (state + 0x6d2b79f5) | 0;
		let mixed = Math.imul(state ^ (state >>> 15), 1 | state);
		mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed;
		return (((mixed ^ (mixed >>> 14)) >>> 0) % 1_000_003) % limit;
	};
}

const NUMBERS = 14;
const LIMITS = { maxHistorySize: 12, maxBranchSize: 3, maxBranches: 3 };

/** Plays random steps and holds what a full rebuild after each of them would have kept. */
class RetentionScript {
	private _store = new RecordingEdgeStore();
	private _history: HistoryManager;
	private _edges: Edge[] = [];
	private _targets = new Map<ThoughtId, ThoughtId>();
	private readonly _retracted = new Set<ThoughtId>();
	private readonly _usedIds = new Set<ThoughtId>();
	private readonly _pick: (limit: number) => number;
	private _registered = 0;
	readonly played: Record<string, number> = {};

	constructor(
		seed: number,
		private readonly _persistence: MemoryPersistence | null
	) {
		this._pick = seededPick(seed);
		this._history = this._open();
	}

	private _open(): HistoryManager {
		return manager({
			...LIMITS,
			edgeStore: this._store,
			persistence: this._persistence,
			persistenceHistorySize: LIMITS.maxHistorySize,
			persistenceFlushInterval: 60_000,
		});
	}

	/** Restarts on what is stored; the backend may order edges of one millisecond differently. */
	async restart(): Promise<void> {
		await this._history.shutdown();
		this._store = new RecordingEdgeStore();
		this._history = this._open();
		await this._history.loadFromPersistence();
		this._store.takeAccepted();
		const restored = this._store.edgesForSession(SESSION_ID);
		const byId = (left: Edge, right: Edge): number => (left.id < right.id ? -1 : 1);
		if (this._usedIds.size > 0) {
			expect(restored.toSorted(byId)).toEqual(this._edges.toSorted(byId));
		}
		this._edges = [...restored];
		const { verificationTargets, history, branches } = this._history.inspectSession(SESSION_ID);
		this._targets = new Map(verificationTargets);
		this._retracted.clear();
		for (const { id, retracted } of [...history, ...Object.values(branches).flat()]) {
			if (id === undefined) continue;
			this._usedIds.add(id);
			if (retracted === true) this._retracted.add(id);
		}
	}

	async step(): Promise<void> {
		vi.setSystemTime(Date.now() + this._pick(3));
		const roll = this._pick(100);
		if (roll < 2) await this._clear('reset');
		else if (roll < 4) await this._clear('evict');
		else if (roll < 8 && this._persistence !== null)
			await this._play('restart', () => this.restart());
		else if (roll < 14) this._registerBranch();
		else if (roll < 26) this._backtrack();
		else this._addThought(this._randomFields(), roll < 36);
		const { retained, inBranches } = rebuild(this._history);
		this._edges = [...this._edges, ...this._store.takeAccepted()].filter(
			({ from, to, kind }) =>
				retained.has(from) && retained.has(to) && (kind !== 'branch' || inBranches.has(to))
		);
		for (const [verifier, target] of this._targets) {
			if (!retained.has(verifier) || !retained.has(target)) this._targets.delete(verifier);
		}
	}

	private async _play(name: string, action: () => void | Promise<void>): Promise<void> {
		this.played[name] = (this.played[name] ?? 0) + 1;
		await action();
	}

	private async _clear(name: 'reset' | 'evict'): Promise<void> {
		await this._play(name, async () => {
			if (name === 'evict' && this._history.getSessionIds().length > 0) {
				const internals = this._history as unknown as {
					_evictSessions(sessionIds: readonly SessionId[]): Promise<void>;
				};
				await internals._evictSessions([SESSION_ID]);
			}
			await this._history.resetSession(SESSION_ID);
			this._edges = [];
			this._targets.clear();
			this._retracted.clear();
		});
	}

	private _registerBranch(): void {
		void this._play('registerBranch', () =>
			this._history.registerBranch(SESSION_ID, asBranchId(`registered-${this._registered++}`))
		);
	}

	private _backtrack(): void {
		const { resolve } = rebuild(this._history);
		const wanted = 1 + this._pick(NUMBERS);
		const resolution = resolve(wanted);
		if (resolution.kind !== 'unique') return this._addThought({}, false);
		this._addThought({ thought_type: 'backtrack', backtrack_target: wanted }, false);
		this._retracted.add(resolution.thoughtId);
	}

	private _randomFields(): Partial<ThoughtData> {
		const number = (): number => 1 + this._pick(NUMBERS);
		const branch = this._pick(2) === 0 ? joins(this._branchName(), number()) : {};
		switch (this._pick(6)) {
			case 0:
				return { ...branch, ...verifies(number()) };
			case 1:
				return { ...branch, thought_type: 'critique', verification_target: number() };
			case 2:
				return { ...branch, synthesis_sources: [number(), number(), number()] };
			case 3:
				return { ...branch, merge_from_thoughts: [number(), number()] };
			case 4:
				return { ...branch, revises_thought: number() };
			default:
				return branch;
		}
	}

	/** Mostly a live branch, so that branches grow past their size limit as well. */
	private _branchName(): string {
		const live = this._history.getBranchIds(SESSION_ID);
		return live[this._pick(live.length + 1)] ?? `b${this._pick(6)}`;
	}

	private _addThought(fields: Partial<ThoughtData>, registers: boolean): void {
		const id = this._freeId();
		const { resolve } = rebuild(this._history);
		if (fields.thought_type === 'verification' && fields.verification_target !== undefined) {
			const target = resolve(fields.verification_target);
			if (target.kind === 'unique') this._targets.set(id, target.thoughtId);
		}
		const kind = fields.branch_id === undefined ? 'main' : 'branch';
		const branch = this._history.getBranches(SESSION_ID)[fields.branch_id ?? asBranchId('')];
		if (branch?.length === LIMITS.maxBranchSize && !registers) void this._play('trim', () => {});
		const name = `${fields.thought_type === 'backtrack' ? 'backtrack' : kind}${registers ? '+register' : ''}`;
		void this._play(name, () =>
			this._history.addThought(
				createTestThought({
					id,
					session_id: SESSION_ID,
					thought_number: 1 + this._pick(NUMBERS),
					...fields,
				}),
				registers ? { registerBranchId: asBranchId(`registered-${this._registered++}`) } : undefined
			)
		);
		this._retracted.delete(id);
		this._usedIds.add(id);
	}

	/** Prefers an id that was used before and is free again. */
	private _freeId(): ThoughtId {
		const start = this._pick(40);
		for (let offset = 0; offset < 80; offset++) {
			const id = asThoughtId(`id-${(start + offset) % 80}`);
			if (this._isFree(id)) return id;
		}
		throw new Error('every scripted id is in use');
	}

	private _isFree(id: ThoughtId): boolean {
		try {
			this._history.assertThoughtIdentityAvailable(
				createTestThought({ id, session_id: SESSION_ID })
			);
			return true;
		} catch {
			return false;
		}
	}

	/** Everything the indexes answer, asked from the manager and from the full rebuild. */
	compare(): { readonly actual: unknown; readonly expected: unknown } {
		const { retained, resolve } = rebuild(this._history);
		const numbers = Array.from({ length: NUMBERS }, (_, index) => index + 1);
		const ids = [...this._usedIds];
		const edges = this._edges.toSorted((left, right) => left.createdAt - right.createdAt);
		const { history, branches, verificationTargets } = this._history.inspectSession(SESSION_ID);
		const copies = [...history, ...Object.values(branches).flat()];
		// Storage may keep an id longer than live state does.
		const reserved = ids.filter((id) => !this._isFree(id));
		return {
			actual: {
				references: numbers.map((n) => this._history.resolveThoughtReference(SESSION_ID, n)),
				reserved: this._persistence === null ? reserved : reserved.filter((id) => retained.has(id)),
				edges: this._store.edgesForSession(SESSION_ID),
				outgoing: ids.map((id) => this._store.outgoing(SESSION_ID, id)),
				incoming: ids.map((id) => this._store.incoming(SESSION_ID, id)),
				targets: verificationTargets,
				retracted: copies.filter(({ retracted }) => retracted === true).map(({ id }) => id),
			},
			expected: {
				references: numbers.map(resolve),
				reserved: ids.filter((id) => retained.has(id)),
				edges,
				outgoing: ids.map((id) => edges.filter(({ from }) => from === id)),
				incoming: ids.map((id) => edges.filter(({ to }) => to === id)),
				targets: this._targets,
				retracted: copies
					.filter(({ id }) => id !== undefined && this._retracted.has(id))
					.map(({ id }) => id),
			},
		};
	}
}

describe('indexes kept step by step', () => {
	/** Stored state in which history and several branches share thoughts. */
	async function sharedCopies(): Promise<MemoryPersistence> {
		const persistence = new MemoryPersistence({ maxHistorySize: LIMITS.maxHistorySize });
		const stored = (id: string, number: number, fields: Partial<ThoughtData> = {}): ThoughtData =>
			createTestThought({ id, session_id: SESSION_ID, thought_number: number, ...fields });
		const [one, two, three, four] = [1, 2, 3, 4].map((n) => stored(`id-${n}`, n)) as [
			ThoughtData,
			ThoughtData,
			ThoughtData,
			ThoughtData,
		];
		for (const thought of [one, two, three, four, stored('id-5', 5, verifies(3))]) {
			await persistence.saveThoughtForSession(SESSION_ID, thought);
		}
		await persistence.saveBranchForSession(SESSION_ID, asBranchId('b0'), [two, three]);
		await persistence.saveBranchForSession(SESSION_ID, asBranchId('b1'), [three, four]);
		await persistence.saveBranchForSession(SESSION_ID, asBranchId('b2'), [stored('id-6', 6)]);
		const edge = (from: number, to: number, kind: Edge['kind']): Edge => ({
			id: asEdgeId(`${from}-${kind}-${to}`),
			from: asThoughtId(`id-${from}`),
			to: asThoughtId(`id-${to}`),
			kind,
			sessionId: SESSION_ID,
			createdAt: from,
		});
		await persistence.saveEdges(SESSION_ID, [
			edge(1, 2, 'branch'),
			edge(1, 4, 'branch'),
			edge(2, 3, 'sequence'),
			edge(5, 3, 'verifies'),
			edge(4, 6, 'branch'),
		]);
		return persistence;
	}

	beforeEach(() => {
		vi.useFakeTimers({ toFake: ['Date'], now: 1_000 });
	});
	afterEach(() => {
		vi.useRealTimers();
	});

	it.each([
		{ seed: 1, stored: false },
		{ seed: 2, stored: false },
		{ seed: 3, stored: false },
		{ seed: 4, stored: true },
		{ seed: 5, stored: true },
		{ seed: 6, stored: true },
	])('equal a full rebuild after every step (seed $seed, stored: $stored)', async (options) => {
		const script = new RetentionScript(options.seed, options.stored ? await sharedCopies() : null);
		if (options.stored) await script.restart();
		const initial = script.compare();
		expect(initial.actual).toEqual(initial.expected);

		for (let step = 1; step <= 400; step++) {
			await script.step();
			const { actual, expected } = script.compare();
			expect(actual, `step ${step}`).toEqual(expected);
		}

		expect(Object.keys(script.played).sort()).toEqual(
			[
				'backtrack',
				'branch',
				'branch+register',
				'evict',
				'main',
				'main+register',
				'registerBranch',
				'reset',
				'trim',
				...(options.stored ? ['restart'] : []),
			].sort()
		);
	});
});
