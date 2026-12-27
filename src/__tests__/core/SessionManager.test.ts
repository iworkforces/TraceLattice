import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createOneOffOwner } from '../../context/RequestContext.js';
import { asSessionId, type SessionId } from '../../contracts/ids.js';
import { SessionManager, type SessionLike } from '../../core/SessionManager.js';
import { StructuredLogger, type Logger } from '../../logger/StructuredLogger.js';
import { hideHostSettings } from '../helpers/factories.js';
import { captureLogLines } from '../helpers/stderrLines.js';

interface TestSession extends SessionLike {
	readonly id: string;
}

function makeLogger(): Logger {
	return {
		debug: vi.fn(),
		info: vi.fn(),
		warn: vi.fn(),
		error: vi.fn(),
		setLevel: vi.fn(),
		getLevel: () => 'info',
	};
}

function makeManager(options?: {
	readonly maxSessions?: number;
	readonly maxSessionsPerOwner?: number;
	readonly logger?: Logger;
}): SessionManager<TestSession> {
	return new SessionManager<TestSession>({
		sessionTtlMs: 60_000,
		cleanupIntervalMs: 100,
		getMaxSessions: () => options?.maxSessions ?? 1_000,
		maxSessionsPerOwner: options?.maxSessionsPerOwner ?? 50,
		logger: options?.logger,
	});
}

function session(id: string, lastAccessedAt: number, owner?: string): TestSession {
	return { id, lastAccessedAt, owner };
}

function eligible(): boolean {
	return true;
}

beforeEach(() => hideHostSettings());

beforeEach(() => {
	vi.useFakeTimers();
});

afterEach(() => {
	vi.clearAllTimers();
	vi.useRealTimers();
	vi.unstubAllEnvs();
});

describe('SessionManager prospective admission planning', () => {
	it('uses owner victims for both owner and global capacity before global alternatives', () => {
		// Given
		const manager = makeManager({ maxSessions: 3, maxSessionsPerOwner: 2 });
		const sessions = new Map<SessionId, TestSession>([
			[asSessionId('ordinary-oldest'), session('ordinary-oldest', 0)],
			[asSessionId('owner-old'), session('owner-old', 1, 'A')],
			[asSessionId('owner-new'), session('owner-new', 4, 'A')],
			[asSessionId('other-old'), session('other-old', 2, 'B')],
		]);

		// When
		const plan = manager.planProspectiveAdmission(sessions, 'A', eligible);

		// Then
		expect(plan).toEqual([asSessionId('owner-old'), asSessionId('ordinary-oldest')]);
		expect(sessions).toHaveLength(4);
	});

	it('skips a pinned oldest session for the oldest eligible alternative', () => {
		// Given
		const manager = makeManager({ maxSessions: 2 });
		const pinned = asSessionId('pinned-oldest');
		const alternative = asSessionId('eligible-next');
		const sessions = new Map<SessionId, TestSession>([
			[pinned, session('pinned-oldest', 1)],
			[alternative, session('eligible-next', 2)],
		]);

		// When
		const plan = manager.planProspectiveAdmission(
			sessions,
			undefined,
			(sessionId) => sessionId !== pinned
		);

		// Then
		expect(plan).toEqual([alternative]);
	});

	it('returns no plan and no partial victims when the complete set is infeasible', () => {
		// Given
		const manager = makeManager({ maxSessions: 1 });
		const sessions = new Map<SessionId, TestSession>([
			[asSessionId('pinned-a'), session('pinned-a', 1)],
			[asSessionId('eligible-b'), session('eligible-b', 2)],
		]);

		// When
		const plan = manager.planProspectiveAdmission(
			sessions,
			undefined,
			(sessionId) => sessionId === asSessionId('eligible-b')
		);

		// Then
		expect(plan).toBeUndefined();
		expect([...sessions.keys()]).toEqual([asSessionId('pinned-a'), asSessionId('eligible-b')]);
	});

	it('preserves stable insertion order when eligible timestamps tie', () => {
		// Given
		const manager = makeManager({ maxSessions: 1 });
		const sessions = new Map<SessionId, TestSession>([
			[asSessionId('first'), session('first', 10)],
			[asSessionId('second'), session('second', 10)],
		]);

		// When
		const plan = manager.planProspectiveAdmission(sessions, undefined, eligible);

		// Then
		expect(plan).toEqual([asSessionId('first'), asSessionId('second')]);
	});

	it('selects the sole named session when prospective admission requires capacity', () => {
		// Given
		const manager = makeManager({ maxSessions: 1 });
		const sessionId = asSessionId('ordinary-session');
		const sessions = new Map<SessionId, TestSession>([[sessionId, session('ordinary-session', 0)]]);

		// When
		const plan = manager.planProspectiveAdmission(sessions, undefined, eligible);

		// Then
		expect(plan).toEqual([sessionId]);
	});

	it('excludes restored sessions from counts and candidate selection', () => {
		// Given
		const manager = makeManager({ maxSessions: 1, maxSessionsPerOwner: 1 });
		const sessions = new Map<SessionId, TestSession>([
			[asSessionId('restored'), { ...session('restored', 0, 'A'), provenance: 'restored' }],
		]);

		// When
		const plan = manager.planProspectiveAdmission(sessions, 'A', eligible);

		// Then
		expect(plan).toEqual([]);
	});

	it('applies only global capacity to ownerless admission', () => {
		// Given
		const manager = makeManager({ maxSessions: 10, maxSessionsPerOwner: 1 });
		const sessions = new Map<SessionId, TestSession>([
			[asSessionId('stdio-a'), session('stdio-a', 1)],
			[asSessionId('stdio-b'), session('stdio-b', 2)],
		]);

		// When
		const plan = manager.planProspectiveAdmission(sessions, undefined, eligible);

		// Then
		expect(plan).toEqual([]);
	});

	it('uses the configured default owner quota of fifty for prospective admission', () => {
		// Given
		const manager = new SessionManager<TestSession>({
			sessionTtlMs: 60_000,
			cleanupIntervalMs: 100,
			getMaxSessions: () => 1_000,
		});
		const sessions = new Map<SessionId, TestSession>();
		for (let index = 0; index < 50; index += 1) {
			const sessionId = asSessionId(`owner-${index}`);
			sessions.set(sessionId, session(sessionId, index, 'A'));
		}

		// When
		const plan = manager.planProspectiveAdmission(sessions, 'A', eligible);

		// Then
		expect(plan).toEqual([asSessionId('owner-0')]);
	});

	it('does not substitute another owner when required owner victims are pinned', () => {
		// Given
		const manager = makeManager({ maxSessions: 10, maxSessionsPerOwner: 1 });
		const ownerSession = asSessionId('owner-pinned');
		const sessions = new Map<SessionId, TestSession>([
			[ownerSession, session('owner-pinned', 1, 'A')],
			[asSessionId('other-eligible'), session('other-eligible', 2, 'B')],
		]);

		// When
		const plan = manager.planProspectiveAdmission(
			sessions,
			'A',
			(sessionId) => sessionId !== ownerSession
		);

		// Then
		expect(plan).toBeUndefined();
	});
});

describe('SessionManager with owners that exist for one request', () => {
	function oneOff(id: string, lastAccessedAt: number): [SessionId, TestSession] {
		return [asSessionId(id), session(id, lastAccessedAt, createOneOffOwner())];
	}

	it('counts all of them as one client', () => {
		// Given
		const manager = makeManager({ maxSessionsPerOwner: 2 });
		const sessions = new Map([
			[asSessionId('owned'), session('owned', 0, 'A')] as const,
			oneOff('first', 1),
			oneOff('second', 2),
		]);

		// When
		const plan = manager.planProspectiveAdmission(sessions, createOneOffOwner(), eligible);
		const pinned = manager.planProspectiveAdmission(sessions, createOneOffOwner(), () => false);
		const ofNamedOwner = manager.planProspectiveAdmission(sessions, 'A', eligible);

		// Then
		expect(plan).toEqual([asSessionId('first')]);
		expect(pinned).toBeUndefined();
		expect(ofNamedOwner).toEqual([]);
	});

	it('evicts their sessions before older sessions that a client can still reach', () => {
		// Given
		const manager = makeManager({ maxSessions: 4 });
		const sessions = new Map([
			[asSessionId('stdio'), session('stdio', 0)] as const,
			[asSessionId('owned'), session('owned', 1, 'A')] as const,
			oneOff('first', 2),
			oneOff('second', 3),
		]);

		// When
		const plan = manager.planProspectiveAdmission(sessions, 'B', eligible);
		const withoutSecond = new Map(sessions);
		withoutSecond.set(asSessionId('next'), session('next', 4, 'B'));
		withoutSecond.set(asSessionId('last'), session('last', 5, 'B'));
		const planForThree = manager.planProspectiveAdmission(withoutSecond, 'B', eligible);

		// Then
		expect(plan).toEqual([asSessionId('first')]);
		expect(planForThree).toEqual([
			asSessionId('first'),
			asSessionId('second'),
			asSessionId('stdio'),
		]);
	});

	it('holds a slot for one of them only where their shared quota has room', () => {
		// Given
		const manager = makeManager({ maxSessionsPerOwner: 2 });
		const sessions = new Map([oneOff('first', 1), oneOff('second', 2)]);

		// When
		const pinned = manager.holdSlot(sessions, createOneOffOwner(), () => false);
		const held = manager.holdSlot(sessions, createOneOffOwner(), eligible);

		// Then
		expect(pinned).toBeUndefined();
		expect(held).toBeDefined();
		expect(manager.heldSlotsFit(sessions, () => false)).toBe(false);
	});
});

describe('SessionManager planning while a slot is held', () => {
	const pinned = (): boolean => false;
	const live = (...entries: readonly TestSession[]): Map<SessionId, TestSession> =>
		new Map(entries.map((entry) => [asSessionId(entry.id), entry]));

	it('counts a held slot as a session that is still to come', () => {
		// Given
		const manager = makeManager({ maxSessions: 2 });
		const sessions = live(session('busy', 0));

		// When
		const before = manager.planProspectiveAdmission(sessions, undefined, pinned);
		const slot = manager.holdSlot(sessions, undefined, pinned);
		const during = manager.planProspectiveAdmission(sessions, undefined, pinned);

		// Then
		expect(before).toEqual([]);
		expect(slot).toBeDefined();
		expect(during).toBeUndefined();
	});

	it('admits a session that can be evicted for the held slot itself', () => {
		// Given
		const manager = makeManager({ maxSessions: 1 });
		const sessions = live();
		manager.holdSlot(sessions, undefined, pinned);

		// When
		const staysEligible = manager.planProspectiveAdmission(sessions, undefined, pinned, true);
		const becomesBusy = manager.planProspectiveAdmission(sessions, undefined, pinned, false);

		// Then
		expect(staysEligible).toEqual([]);
		expect(becomesBusy).toBeUndefined();
	});

	it('evicts for a new session only while another victim remains for the held slot', () => {
		// Given
		const manager = makeManager({ maxSessions: 2 });
		const sessions = live(session('old', 0), session('new', 1));
		manager.holdSlot(sessions, undefined, eligible);

		// When
		const withSpareVictim = manager.planProspectiveAdmission(sessions, undefined, eligible);
		const withOneVictim = manager.planProspectiveAdmission(
			sessions,
			undefined,
			(sessionId) => sessionId === asSessionId('old')
		);

		// Then
		expect(withSpareVictim).toEqual(['old']);
		expect(withOneVictim).toBeUndefined();
	});

	it('serves a held owner slot only from sessions of that owner', () => {
		// Given
		const manager = makeManager({ maxSessions: 10, maxSessionsPerOwner: 1 });
		const sessions = live(session('a-live', 0, 'A'), session('b-live', 1, 'B'));
		const notA = (sessionId: SessionId): boolean => sessionId !== asSessionId('a-live');

		// When
		const refused = manager.holdSlot(sessions, 'A', notA);
		const held = manager.holdSlot(sessions, 'A', eligible);

		// Then
		expect(refused).toBeUndefined();
		expect(held).toEqual({ owner: 'A' });
		expect(manager.heldSlotCount).toBe(1);
		expect(manager.heldSlotsFit(sessions, eligible)).toBe(true);
		expect(manager.heldSlotsFit(sessions, notA)).toBe(false);
		expect(manager.planProspectiveAdmission(sessions, 'B', eligible)).toEqual(['b-live']);
	});

	it('grants no more slots than eligible sessions can make room for', () => {
		// Given
		const manager = makeManager({ maxSessions: 2, maxSessionsPerOwner: 2 });
		const sessions = live(session('one', 0, 'A'), session('two', 1));

		// When
		const slots = ['A', 'A', undefined].map((owner) => manager.holdSlot(sessions, owner, eligible));

		// Then
		expect(slots).toEqual([{ owner: 'A' }, { owner: 'A' }, undefined]);
		expect(manager.heldSlotCount).toBe(2);
	});

	it('returns to full capacity once every slot is released', () => {
		// Given
		const manager = makeManager({ maxSessions: 2 });
		const sessions = live();
		const first = manager.holdSlot(sessions, undefined, pinned);
		const second = manager.holdSlot(sessions, undefined, pinned);
		if (first === undefined || second === undefined) throw new Error('Expected two slots');

		// When
		manager.releaseSlot(first);
		manager.releaseSlot(first);
		const withOneHeld = manager.planProspectiveAdmission(
			live(session('busy', 0)),
			undefined,
			pinned
		);
		manager.releaseAllSlots();

		// Then
		expect(withOneHeld).toBeUndefined();
		expect(manager.heldSlotCount).toBe(0);
		expect(manager.planProspectiveAdmission(live(session('busy', 0)), undefined, pinned)).toEqual(
			[]
		);
	});

	it('leaves restored sessions out of the room for a held slot', () => {
		// Given
		const manager = makeManager({ maxSessions: 1 });
		const restored: TestSession = { ...session('restored', 0), provenance: 'restored' };

		// When
		const slot = manager.holdSlot(live(restored), undefined, pinned);
		const refused = manager.holdSlot(live(restored), undefined, eligible);

		// Then
		expect(slot).toBeDefined();
		expect(refused).toBeUndefined();
	});
});

describe('SessionManager TTL candidates and timer', () => {
	it('uses the same restored, eligibility, and oldest-first candidate rules for TTL', () => {
		// Given
		const manager = makeManager();
		const pinned = asSessionId('pinned');
		const sessions = new Map<SessionId, TestSession>([
			[asSessionId('ordinary-oldest'), session('ordinary-oldest', 0)],
			[asSessionId('restored'), { ...session('restored', 1), provenance: 'restored' }],
			[pinned, session('pinned', 2)],
			[asSessionId('eligible-old'), session('eligible-old', 3)],
			[asSessionId('eligible-new'), session('eligible-new', 4)],
		]);

		// When
		const candidates = manager.staleSessionCandidates(
			sessions,
			(sessionId) => sessionId !== pinned,
			60_005
		);

		// Then
		expect(candidates).toEqual([
			asSessionId('ordinary-oldest'),
			asSessionId('eligible-old'),
			asSessionId('eligible-new'),
		]);
	});

	it('observes and reports asynchronous cleanup rejection without an unhandled promise', async () => {
		// Given
		const logger = makeLogger();
		const manager = makeManager({ logger });
		const sessionId = asSessionId('stale');
		const sessions = new Map<SessionId, TestSession>([[sessionId, session('stale', 0)]]);
		const failure = new Error('cleanup rejected');
		const cleanup = vi.fn(async () => Promise.reject(failure));
		manager.startCleanupTimer(sessions, eligible, cleanup);

		// When
		await vi.advanceTimersByTimeAsync(100);

		// Then
		expect(cleanup).toHaveBeenCalledWith([sessionId]);
		expect(logger.error).toHaveBeenCalledWith('Session cleanup failed', {
			error: failure,
		});
		manager.stopCleanupTimer();
	});

	it('reports synchronous cleanup failure from the timer callback', async () => {
		// Given
		const logger = makeLogger();
		const manager = makeManager({ logger });
		const sessionId = asSessionId('stale-sync-failure');
		const sessions = new Map<SessionId, TestSession>([[sessionId, session('stale', 0)]]);
		const failure = new Error('cleanup threw');
		const cleanup = vi.fn((): Promise<void> => {
			throw failure;
		});
		manager.startCleanupTimer(sessions, eligible, cleanup);

		// When
		await vi.advanceTimersByTimeAsync(100);

		// Then
		expect(logger.error).toHaveBeenCalledWith('Session cleanup failed', { error: failure });
		manager.stopCleanupTimer();
	});

	it('writes why the cleanup failed through the real logger', async () => {
		// Given
		const output = captureLogLines();
		const manager = makeManager({ logger: new StructuredLogger({ level: 'info', pretty: false }) });
		const sessions = new Map<SessionId, TestSession>([[asSessionId('stale'), session('stale', 0)]]);
		const failure = Object.assign(new Error('snapshot rename failed'), { code: 'ENOSPC' });
		manager.startCleanupTimer(sessions, eligible, async () => Promise.reject(failure));

		// When
		await vi.advanceTimersByTimeAsync(100);
		manager.stopCleanupTimer();

		// Then
		expect(output).toHaveBeenCalledOnce();
		expect(JSON.parse(String(output.mock.calls[0]?.[0]))).toMatchObject({
			level: 'error',
			message: 'Session cleanup failed',
			meta: {
				error: { name: 'Error', message: 'snapshot rename failed', code: 'ENOSPC' },
			},
		});
		vi.restoreAllMocks();
	});
});

describe('SessionManager config integration', () => {
	it('TRACELATTICE_SESSION_MAX_PER_OWNER env var flows through ConfigLoader to ServerConfig', async () => {
		// Given
		const { ConfigLoader } = await import('../../config/ConfigLoader.js');
		const { ServerConfig } = await import('../../ServerConfig.js');
		vi.stubEnv('TRACELATTICE_SESSION_MAX_PER_OWNER', '7');

		// When
		const loader = new ConfigLoader();
		const fileConfig = loader.load() ?? {};
		const config = new ServerConfig({ maxSessionsPerOwner: fileConfig.maxSessionsPerOwner });

		// Then
		expect(config.maxSessionsPerOwner).toBe(7);
	});

	it('ServerConfig validates and serializes maxSessionsPerOwner', async () => {
		// Given
		const { ServerConfig } = await import('../../ServerConfig.js');
		const { ConfigurationError } = await import('../../errors.js');

		// When
		const config = new ServerConfig({ maxSessionsPerOwner: 25 });

		// Then
		expect(config.toJSON().maxSessionsPerOwner).toBe(25);
		expect(() => new ServerConfig({ maxSessionsPerOwner: 0 })).toThrow(ConfigurationError);
		expect(() => new ServerConfig({ maxSessionsPerOwner: 10_001 })).toThrow(ConfigurationError);
		expect(() => new ServerConfig({ maxSessionsPerOwner: Number.NaN })).toThrow(ConfigurationError);
	});
});
