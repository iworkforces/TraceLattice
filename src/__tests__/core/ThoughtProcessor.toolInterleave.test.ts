import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ThoughtProcessor } from '../../core/ThoughtProcessor.js';
import { ThoughtFormatter } from '../../core/ThoughtFormatter.js';
import { InMemorySuspensionStore } from '../../core/tools/InMemorySuspensionStore.js';
import { SequentialStrategy } from '../../core/reasoning/strategies/SequentialStrategy.js';
import { MockHistoryManager, createMockToolRegistry } from '../helpers/factories.js';
import type { FeatureFlags } from '../../contracts/features.js';
import { NullLogger } from '../../logger/NullLogger.js';
import type { Logger } from '../../logger/StructuredLogger.js';
import {
	asBranchId,
	asSessionId,
	asSuspensionToken,
	asThoughtId,
	type SuspensionToken,
} from '../../contracts/ids.js';
import {
	MAX_PENDING_TOOL_CALLS_PER_SESSION,
	type ISuspensionStore,
	type SuspensionRecord,
} from '../../contracts/suspension.js';
import { EdgeStore } from '../../core/graph/EdgeStore.js';
import { HistoryManager } from '../../core/HistoryManager.js';
import { SessionLifecycleCoordinator } from '../../core/SessionLifecycleCoordinator.js';
import { SessionLock } from '../../core/SessionLock.js';
import type { ThoughtData } from '../../core/thought.js';
import { MemoryPersistence } from '../../persistence/MemoryPersistence.js';
import { createDisabledThoughtEvaluator } from '../helpers/evaluator.js';

function makeFeatures(overrides: Partial<FeatureFlags> = {}): FeatureFlags {
	return {
		dagEdges: false,
		reasoningStrategy: 'sequential',
		calibration: false,
		compression: false,
		toolInterleave: true,
		newThoughtTypes: false,
		outcomeRecording: false,
		...overrides,
	};
}

function makeProcessor(
	store: InMemorySuspensionStore,
	features: FeatureFlags = makeFeatures(),
	logger?: Logger
): { processor: ThoughtProcessor; history: MockHistoryManager } {
	const history = new MockHistoryManager();
	const processor = new ThoughtProcessor(
		history,
		new ThoughtFormatter(),
		createDisabledThoughtEvaluator(),
		logger,
		new SequentialStrategy(),
		undefined,
		store,
		createMockToolRegistry(['echo', 'test-tool', 'sleep', 'sum', 'add', 'search', 'fetch']),
		features
	);
	return { processor, history };
}

describe('ThoughtProcessor — tool interleave', () => {
	let store: InMemorySuspensionStore;

	beforeEach(() => {
		store = new InMemorySuspensionStore();
	});

	afterEach(() => {
		vi.useRealTimers();
		vi.restoreAllMocks();
	});

	it('tool_call returns a suspended envelope with continuation_token and tool metadata', async () => {
		const { processor } = makeProcessor(store);
		const result = await processor.process({
			thought: 'invoke search',
			thought_number: 1,
			total_thoughts: 3,
			next_thought_needed: true,
			session_id: asSessionId('tool-interleave'),
			thought_type: 'tool_call',
			tool_name: 'search',
			tool_arguments: { q: 'hello' },
		});
		expect(result.isError).toBeFalsy();
		const payload = JSON.parse(result.content[0]!.text);
		expect(payload.status).toBe('suspended');
		expect(typeof payload.continuation_token).toBe('string');
		expect(payload.tool_name).toBe('search');
		expect(payload.tool_arguments).toEqual({ q: 'hello' });
		expect(typeof payload.expires_at).toBe('number');
		expect(payload.thought_number).toBe(1);
		expect(payload.total_thoughts).toBe(3);
	});

	it('tool_call suspend envelope omits confidence_signals and reasoning_stats', async () => {
		const { processor } = makeProcessor(store);
		const result = await processor.process({
			thought: 'invoke',
			thought_number: 1,
			total_thoughts: 2,
			next_thought_needed: true,
			session_id: asSessionId('tool-interleave'),
			thought_type: 'tool_call',
			tool_name: 'search',
			tool_arguments: {},
		});
		const payload = JSON.parse(result.content[0]!.text);
		expect(payload.confidence_signals).toBeUndefined();
		expect(payload.reasoning_stats).toBeUndefined();
	});

	it('tool_call persists the originating thought to history before suspending', async () => {
		const { processor, history } = makeProcessor(store);
		await processor.process({
			thought: 'invoke',
			thought_number: 1,
			total_thoughts: 1,
			next_thought_needed: true,
			session_id: asSessionId('tool-interleave'),
			thought_type: 'tool_call',
			tool_name: 'search',
			tool_arguments: {},
		});
		const items = history.getHistory(asSessionId('tool-interleave'));
		expect(items).toHaveLength(1);
		expect(items[0]!.thought_type).toBe('tool_call');
		expect(items[0]!.tool_name).toBe('search');
	});

	it('tool_observation resumes via continuation_token and runs the normal pipeline', async () => {
		const { processor, history } = makeProcessor(store);
		const callResult = await processor.process({
			thought: 'invoke',
			thought_number: 1,
			total_thoughts: 2,
			next_thought_needed: true,
			session_id: asSessionId('tool-interleave'),
			thought_type: 'tool_call',
			tool_name: 'search',
			tool_arguments: {},
		});
		const token = JSON.parse(callResult.content[0]!.text).continuation_token as SuspensionToken;

		const obsResult = await processor.process({
			thought: 'tool returned X',
			thought_number: 2,
			total_thoughts: 2,
			next_thought_needed: false,
			session_id: asSessionId('tool-interleave'),
			thought_type: 'tool_observation',
			continuation_token: token,
		});
		expect(obsResult.isError).toBeFalsy();
		const payload = JSON.parse(obsResult.content[0]!.text);
		// Normal pipeline shape — has confidence_signals + reasoning_stats.
		expect(payload.thought_number).toBe(2);
		expect(payload.confidence_signals).toBeDefined();
		expect(payload.reasoning_stats).toBeDefined();
		// Observation persisted to history.
		const items = history.getHistory(asSessionId('tool-interleave'));
		expect(items).toHaveLength(2);
		expect(items[1]!.thought_type).toBe('tool_observation');
	});

	it('tool_observation does not expose transient numeric resume metadata', async () => {
		const { processor, history } = makeProcessor(store);
		const callResult = await processor.process({
			thought: 'invoke',
			thought_number: 7,
			total_thoughts: 8,
			next_thought_needed: true,
			session_id: asSessionId('tool-interleave'),
			thought_type: 'tool_call',
			tool_name: 'search',
			tool_arguments: {},
		});
		const token = JSON.parse(callResult.content[0]!.text).continuation_token as SuspensionToken;

		await processor.process({
			thought: 'observed',
			thought_number: 8,
			total_thoughts: 8,
			next_thought_needed: false,
			session_id: asSessionId('tool-interleave'),
			thought_type: 'tool_observation',
			continuation_token: token,
		});

		const obs = history.getHistory(asSessionId('tool-interleave'))[1];
		expect('_resumedFrom' in (obs ?? {})).toBe(false);
	});

	it('tool_observation with an unknown token returns SuspensionNotFoundError', async () => {
		const { processor } = makeProcessor(store);
		const result = await processor.process({
			thought: 'observed',
			thought_number: 1,
			total_thoughts: 1,
			next_thought_needed: false,
			session_id: asSessionId('tool-interleave'),
			thought_type: 'tool_observation',
			continuation_token: 'definitely-not-a-real-token' as SuspensionToken,
		});
		expect(result.isError).toBe(true);
		const payload = JSON.parse(result.content[0]!.text);
		expect(payload.status).toBe('failed');
		expect(payload.error).toMatch(/Suspension token not found/);
	});

	it('tool_observation expires at equality, removes the token, and then reports it missing', async () => {
		vi.useFakeTimers({ now: new Date('2026-09-15T00:00:00.000Z') });
		const expired = store.suspend({
			sessionId: asSessionId('tool-interleave'),
			toolCallThoughtNumber: 1,
			toolCallThoughtId: asThoughtId('expired-call'),
			toolName: 'search',
			toolArguments: {},
			ttlMs: 100,
			expiresAt: 0,
		});
		vi.setSystemTime(expired.expiresAt);
		const { processor, history } = makeProcessor(store);
		const result = await processor.process({
			thought: 'observed',
			thought_number: 2,
			total_thoughts: 2,
			next_thought_needed: false,
			session_id: asSessionId('tool-interleave'),
			thought_type: 'tool_observation',
			continuation_token: expired.token,
		});
		expect(result.isError).toBe(true);
		const payload = JSON.parse(result.content[0]!.text);
		expect(payload.error).toMatch(/Suspension token expired/);
		expect(history.getHistory(asSessionId('tool-interleave'))).toHaveLength(0);
		expect(store.size()).toBe(0);

		const next = await processor.process({
			thought: 'observed again',
			thought_number: 2,
			total_thoughts: 2,
			next_thought_needed: false,
			session_id: asSessionId('tool-interleave'),
			thought_type: 'tool_observation',
			continuation_token: expired.token,
		});
		expect(JSON.parse(next.content[0]!.text).error).toMatch(/Suspension token not found/);
	});

	it('retains a valid token when history admission fails and admits exactly once on retry', async () => {
		const { processor, history } = makeProcessor(store);
		const callResult = await processor.process({
			thought: 'invoke',
			thought_number: 1,
			total_thoughts: 2,
			next_thought_needed: true,
			session_id: asSessionId('tool-interleave'),
			thought_type: 'tool_call',
			tool_name: 'search',
			tool_arguments: {},
		});
		const token = JSON.parse(callResult.content[0]!.text).continuation_token as SuspensionToken;
		const originalAddThought = history.addThought.bind(history);
		const sentinel = new TypeError('controlled history admission failure');
		vi.spyOn(history, 'addThought').mockImplementationOnce(() => {
			throw sentinel;
		});

		const failed = await processor.process({
			thought: 'first observation',
			thought_number: 2,
			total_thoughts: 2,
			next_thought_needed: false,
			session_id: asSessionId('tool-interleave'),
			thought_type: 'tool_observation',
			continuation_token: token,
		});

		expect(failed.isError).toBe(true);
		expect(JSON.parse(failed.content[0]!.text).error).toBe(sentinel.message);
		expect(store.peek(token)).not.toBeNull();
		expect(history.getHistory(asSessionId('tool-interleave'))).toHaveLength(1);

		vi.mocked(history.addThought).mockImplementation(originalAddThought);
		const retried = await processor.process({
			thought: 'retry observation',
			thought_number: 2,
			total_thoughts: 2,
			next_thought_needed: false,
			session_id: asSessionId('tool-interleave'),
			thought_type: 'tool_observation',
			continuation_token: token,
		});
		expect(retried.isError).toBeUndefined();
		expect(
			history
				.getHistory(asSessionId('tool-interleave'))
				.filter((thought) => thought.thought_type === 'tool_observation')
		).toHaveLength(1);
		expect(store.size()).toBe(0);
	});

	it('admits one observation when two rightful attempts present the same token concurrently', async () => {
		const { processor, history } = makeProcessor(store);
		const callResult = await processor.process({
			thought: 'invoke',
			thought_number: 1,
			total_thoughts: 2,
			next_thought_needed: true,
			session_id: asSessionId('tool-interleave'),
			thought_type: 'tool_call',
			tool_name: 'search',
			tool_arguments: {},
		});
		const token = JSON.parse(callResult.content[0]!.text).continuation_token as SuspensionToken;
		const observation = (thought: string) =>
			processor.process({
				thought,
				thought_number: 2,
				total_thoughts: 2,
				next_thought_needed: false,
				session_id: asSessionId('tool-interleave'),
				thought_type: 'tool_observation',
				continuation_token: token,
			});

		const results = await Promise.all([observation('first'), observation('second')]);
		const payloads = results.map((result) => JSON.parse(result.content[0]!.text));

		expect(results.filter((result) => result.isError !== true)).toHaveLength(1);
		expect(payloads.filter((payload) => payload.code === 'SUSPENSION_NOT_FOUND')).toHaveLength(1);
		expect(
			history
				.getHistory(asSessionId('tool-interleave'))
				.filter((thought) => thought.thought_type === 'tool_observation')
		).toHaveLength(1);
		expect(store.size()).toBe(0);
	});

	it('does not restore a consumed token when formatting fails after successful admission', async () => {
		// Thoughts are formatted only while debug is active.
		const { processor, history } = makeProcessor(
			store,
			makeFeatures(),
			new NullLogger({ level: 'debug' })
		);
		const callResult = await processor.process({
			thought: 'invoke',
			thought_number: 1,
			total_thoughts: 2,
			next_thought_needed: true,
			session_id: asSessionId('tool-interleave'),
			thought_type: 'tool_call',
			tool_name: 'search',
			tool_arguments: {},
		});
		const token = JSON.parse(callResult.content[0]!.text).continuation_token as SuspensionToken;
		const sentinel = new TypeError('controlled formatting failure');
		vi.spyOn(ThoughtFormatter.prototype, 'formatThought').mockImplementationOnce(() => {
			throw sentinel;
		});

		const failed = await processor.process({
			thought: 'admitted before formatting',
			thought_number: 2,
			total_thoughts: 2,
			next_thought_needed: false,
			session_id: asSessionId('tool-interleave'),
			thought_type: 'tool_observation',
			continuation_token: token,
		});

		expect(failed.isError).toBe(true);
		expect(JSON.parse(failed.content[0]!.text).error).toBe(sentinel.message);
		expect(history.getHistory(asSessionId('tool-interleave'))).toHaveLength(2);
		expect(store.size()).toBe(0);

		const replay = await processor.process({
			thought: 'must not replay',
			thought_number: 2,
			total_thoughts: 2,
			next_thought_needed: false,
			session_id: asSessionId('tool-interleave'),
			thought_type: 'tool_observation',
			continuation_token: token,
		});
		expect(JSON.parse(replay.content[0]!.text).code).toBe('SUSPENSION_NOT_FOUND');
		expect(history.getHistory(asSessionId('tool-interleave'))).toHaveLength(2);
	});

	it('tool_call suspend single-uses the token (resume after consume returns NotFound)', async () => {
		const { processor } = makeProcessor(store);
		const callResult = await processor.process({
			thought: 'invoke',
			thought_number: 1,
			total_thoughts: 3,
			next_thought_needed: true,
			session_id: asSessionId('tool-interleave'),
			thought_type: 'tool_call',
			tool_name: 'search',
			tool_arguments: {},
		});
		const token = JSON.parse(callResult.content[0]!.text).continuation_token as SuspensionToken;

		// First observation succeeds.
		const ok = await processor.process({
			thought: 'first observation',
			thought_number: 2,
			total_thoughts: 3,
			next_thought_needed: true,
			session_id: asSessionId('tool-interleave'),
			thought_type: 'tool_observation',
			continuation_token: token,
		});
		expect(ok.isError).toBeFalsy();

		// Second observation with same token should fail.
		const dup = await processor.process({
			thought: 'duplicate observation',
			thought_number: 3,
			total_thoughts: 3,
			next_thought_needed: false,
			session_id: asSessionId('tool-interleave'),
			thought_type: 'tool_observation',
			continuation_token: token,
		});
		expect(dup.isError).toBe(true);
		const payload = JSON.parse(dup.content[0]!.text);
		expect(payload.error).toMatch(/Suspension token not found/);
	});

	describe('full multi-cycle and session isolation', () => {
		it('handles a full 4-thought call→obs→call→obs cycle in one session', async () => {
			const { processor, history } = makeProcessor(store);

			// First tool_call
			const call1 = await processor.process({
				thought: 'invoke first',
				thought_number: 1,
				total_thoughts: 4,
				next_thought_needed: true,
				session_id: asSessionId('tool-interleave-cycle'),
				thought_type: 'tool_call',
				tool_name: 'search',
				tool_arguments: { q: 'first' },
			});
			const token1 = JSON.parse(call1.content[0]!.text).continuation_token as SuspensionToken;

			// First observation
			const obs1 = await processor.process({
				thought: 'first observation',
				thought_number: 2,
				total_thoughts: 4,
				next_thought_needed: true,
				session_id: asSessionId('tool-interleave-cycle'),
				thought_type: 'tool_observation',
				continuation_token: token1,
			});
			expect(obs1.isError).toBeFalsy();

			// Second tool_call
			const call2 = await processor.process({
				thought: 'invoke second',
				thought_number: 3,
				total_thoughts: 4,
				next_thought_needed: true,
				session_id: asSessionId('tool-interleave-cycle'),
				thought_type: 'tool_call',
				tool_name: 'fetch',
				tool_arguments: { url: 'http://x' },
			});
			const token2 = JSON.parse(call2.content[0]!.text).continuation_token as SuspensionToken;
			expect(token2).not.toBe(token1);

			// Second observation
			const obs2 = await processor.process({
				thought: 'second observation',
				thought_number: 4,
				total_thoughts: 4,
				next_thought_needed: false,
				session_id: asSessionId('tool-interleave-cycle'),
				thought_type: 'tool_observation',
				continuation_token: token2,
			});
			expect(obs2.isError).toBeFalsy();

			// Verify all 4 thoughts persisted in correct order with correct types
			const items = history.getHistory(asSessionId('tool-interleave-cycle'));
			expect(items).toHaveLength(4);
			expect(items.map((t) => t.thought_type)).toEqual([
				'tool_call',
				'tool_observation',
				'tool_call',
				'tool_observation',
			]);
			expect('_resumedFrom' in (items[1] ?? {})).toBe(false);
			expect('_resumedFrom' in (items[3] ?? {})).toBe(false);
			// Both suspensions were consumed (single-use)
			expect(store.size()).toBe(0);
		});

		it('issues distinct tokens per session and tags suspend envelope with session_id', async () => {
			const { processor } = makeProcessor(store);

			const callA = await processor.process({
				thought: 'A invokes',
				thought_number: 1,
				total_thoughts: 2,
				next_thought_needed: true,
				thought_type: 'tool_call',
				tool_name: 'search',
				tool_arguments: { q: 'A' },
				session_id: asSessionId('session-A'),
			});
			const callB = await processor.process({
				thought: 'B invokes',
				thought_number: 1,
				total_thoughts: 2,
				next_thought_needed: true,
				thought_type: 'tool_call',
				tool_name: 'search',
				tool_arguments: { q: 'B' },
				session_id: asSessionId('session-B'),
			});

			const payloadA = JSON.parse(callA.content[0]!.text);
			const payloadB = JSON.parse(callB.content[0]!.text);
			expect(payloadA.session_id).toBe('session-A');
			expect(payloadB.session_id).toBe('session-B');
			expect(payloadA.continuation_token).not.toBe(payloadB.continuation_token);
			// Two suspensions live independently
			expect(store.size()).toBe(2);

			// Each token still resolvable individually via peek; sessionId metadata preserved
			const peekA = store.peek(payloadA.continuation_token);
			const peekB = store.peek(payloadB.continuation_token);
			expect(peekA?.sessionId).toBe('session-A');
			expect(peekB?.sessionId).toBe('session-B');
		});
	});
});

const SESSION = asSessionId('busy-agent');
const histories = new Set<HistoryManager>();

/** Processor over a real history with edges and, unless `persisted` is false, a write queue. */
function persistentHarness(
	store: ISuspensionStore = new InMemorySuspensionStore(),
	persisted = true
) {
	const persistence = new MemoryPersistence();
	const edgeStore = new EdgeStore();
	const lifecycle = new SessionLifecycleCoordinator();
	const lock = new SessionLock();
	const history = new HistoryManager({
		persistence: persisted ? persistence : null,
		persistenceBufferSize: 1_000,
		maxBranches: 1,
		edgeStore,
		dagEdges: true,
		sessionLock: lock,
		lifecycleCoordinator: lifecycle,
		clearSessionAuxiliaryState: (sessionId) => processor.clearSessionAuxiliaryState(sessionId),
	});
	const processor = new ThoughtProcessor(
		history,
		new ThoughtFormatter(),
		createDisabledThoughtEvaluator(),
		undefined,
		new SequentialStrategy(),
		undefined,
		store,
		createMockToolRegistry(['search']),
		makeFeatures({ dagEdges: true }),
		lock,
		undefined,
		lifecycle
	);
	histories.add(history);
	const surface = (): unknown =>
		structuredClone({
			session: history.inspectSession(SESSION),
			edges: edgeStore.edgesForSession(SESSION),
			queued: history.getWriteBufferLength(),
			suspensions: store.size(SESSION),
		});
	return { history, persistence, processor, store, surface };
}

type Harness = ReturnType<typeof persistentHarness>;
/** Sends a `tool_call` unless `fields` says otherwise, and returns the parsed answer. */
async function send(
	{ processor }: Harness,
	fields: Partial<ThoughtData> & { register_branch_id?: string } = {}
): Promise<Record<string, unknown>> {
	const result = await processor.process({
		thought: 'invoke search',
		thought_number: 1,
		total_thoughts: 200,
		next_thought_needed: true,
		session_id: SESSION,
		thought_type: 'tool_call',
		tool_name: 'search',
		tool_arguments: {},
		...fields,
	});
	return JSON.parse(result.content[0]!.text) as Record<string, unknown>;
}

afterEach(async () => {
	vi.useRealTimers();
	for (const history of histories) await history.shutdown();
	histories.clear();
});

describe('ThoughtProcessor — pending tool call limit', () => {
	const LIMIT = MAX_PENDING_TOOL_CALLS_PER_SESSION;

	async function fill(harness: Harness, count: number): Promise<SuspensionToken[]> {
		const tokens: SuspensionToken[] = [];
		for (let index = 0; index < count; index++) {
			const suspended = await send(harness, { thought_number: index + 1 });
			expect(suspended.status).toBe('suspended');
			tokens.push(suspended.continuation_token as SuspensionToken);
		}
		return tokens;
	}

	it('refuses a call at the limit before the session changes', async () => {
		// Given
		const harness = persistentHarness();
		await send(harness, { thought_type: 'regular', register_branch_id: 'kept' });
		const tokens = await fill(harness, LIMIT);
		const before = harness.surface();

		// When
		const refused = await send(harness, {
			id: asThoughtId('retried'),
			thought_number: 90,
			register_branch_id: 'dropped-by-refusal',
		});
		const refusedOnBranch = await send(harness, {
			thought_number: 90,
			branch_id: asBranchId('side'),
			branch_from_thought: 2,
		});

		// Then
		expect(refused).toMatchObject({ status: 'failed', code: 'SUSPENSION_LIMIT_REACHED' });
		expect(refused.message).toContain('tool_observation');
		expect(refusedOnBranch.code).toBe('SUSPENSION_LIMIT_REACHED');
		expect(harness.surface()).toEqual(before);
		expect(tokens.every((token) => harness.store.peek(token) !== null)).toBe(true);
		const other = await send(harness, { session_id: asSessionId('another-agent') });
		expect(other.status).toBe('suspended');
		const plain = await send(harness, { thought_type: 'regular', thought_number: 91 });
		expect(plain.status).not.toBe('failed');
	});

	it('accepts the same call again once a pending one is observed', async () => {
		// Given
		const harness = persistentHarness();
		const [oldest] = await fill(harness, LIMIT);
		const call = { id: asThoughtId('retried'), thought_number: 90 };
		expect((await send(harness, call)).code).toBe('SUSPENSION_LIMIT_REACHED');

		// When
		const observed = await send(harness, {
			thought_type: 'tool_observation',
			thought_number: 80,
			continuation_token: oldest,
		});
		const accepted = await send(harness, call);
		const next = await send(harness, { thought_number: 91 });

		// Then
		expect(observed.status).not.toBe('failed');
		expect(accepted.status).toBe('suspended');
		expect(next.code).toBe('SUSPENSION_LIMIT_REACHED');
	});

	it('accepts exactly one of two concurrent calls at limit minus one', async () => {
		// Given
		const harness = persistentHarness();
		await fill(harness, LIMIT - 1);

		// When
		const answers = await Promise.all([
			send(harness, { thought_number: 90 }),
			send(harness, { thought_number: 91 }),
		]);

		// Then
		expect(answers.map((answer) => answer.code ?? answer.status)).toEqual([
			'suspended',
			'SUSPENSION_LIMIT_REACHED',
		]);
		expect(harness.store.size(SESSION)).toBe(LIMIT);
		expect(harness.history.getHistoryLength(SESSION)).toBe(LIMIT);
	});

	it('suspends again as soon as every pending call has expired, without a sweep', async () => {
		// Given
		vi.useFakeTimers({ now: 0 });
		const harness = persistentHarness(new InMemorySuspensionStore({ ttlMs: 1_000 }));
		await fill(harness, LIMIT);
		vi.setSystemTime(999);
		expect((await send(harness, { thought_number: 90 })).code).toBe('SUSPENSION_LIMIT_REACHED');

		// When
		vi.setSystemTime(1_000);
		const accepted = await send(harness, { thought_number: 90 });

		// Then
		expect(accepted.status).toBe('suspended');
		expect(harness.store.size(SESSION)).toBe(1);
	});

	it('gives every place back when the session is reset or evicted', async () => {
		// Given
		const harness = persistentHarness();
		await fill(harness, LIMIT);

		// When: the call that resets the session is itself a tool call.
		const afterReset = await send(harness, { reset_state: true });
		await fill(harness, LIMIT - 1);
		await harness.history.drainSession(SESSION);
		for (let index = 0; index < 100; index++) {
			harness.history.registerBranch(`other-${index}`, asBranchId('idle'));
		}

		// Then
		expect(afterReset.status).toBe('suspended');
		expect(harness.history.getSessionIds()).not.toContain(SESSION);
		expect(harness.store.size(SESSION)).toBe(0);
	});

	it('keeps suspending in a custom store that has no limit', async () => {
		// Given
		const inner = new InMemorySuspensionStore();
		const records = new Map<string, SuspensionRecord>();
		const unlimited: ISuspensionStore = {
			suspend: (record) => {
				const stored = inner.suspend(record);
				inner.resume(stored.token);
				records.set(stored.token, stored);
				return stored;
			},
			resume: () => null,
			compareAndAdmit: (token, sessionId, admit) => inner.compareAndAdmit(token, sessionId, admit),
			peek: (token) => records.get(token) ?? null,
			expireOlderThan: () => 0,
			clearSession: () => undefined,
			clearAll: () => undefined,
			size: () => records.size,
			start: () => undefined,
			stop: () => undefined,
		};

		// When
		const tokens = await fill(persistentHarness(unlimited), LIMIT + 6);

		// Then
		expect(tokens).toHaveLength(LIMIT + 6);
	});
});

describe('ThoughtProcessor — tool result nesting', () => {
	/** A leaf inside `levels` alternating objects and arrays. */
	function nested(levels: number): unknown {
		let value: unknown = 'leaf';
		for (let level = 0; level < levels; level++) value = level % 2 === 0 ? { value } : [value];
		return value;
	}

	async function suspendedHarness() {
		const harness = persistentHarness();
		const { continuation_token } = await send(harness);
		const token = continuation_token as SuspensionToken;
		const observe = (tool_result: unknown): Promise<Record<string, unknown>> =>
			send(harness, {
				id: asThoughtId('observation'),
				thought: 'observed',
				thought_type: 'tool_observation',
				thought_number: 2,
				continuation_token: token,
				tool_result,
			});
		return { ...harness, observe, token };
	}

	it.each([1, 255, 256])('accepts and stores a result nested %i levels', async (levels) => {
		// Given
		const { history, observe, persistence } = await suspendedHarness();

		// When
		const observed = await observe(nested(levels));
		await history.drainSession(SESSION);

		// Then
		expect(observed.status).not.toBe('failed');
		const [, stored] = await persistence.loadHistoryForSession(SESSION);
		expect(stored).toMatchObject({ id: 'observation', tool_result: nested(levels) });
	});

	it.each([257, 3_000, 10_000, 100_000])(
		'refuses a result nested %i levels and leaves session and token as they were',
		async (levels) => {
			// Given
			const { history, observe, store, surface, token } = await suspendedHarness();
			const before = surface();

			// When
			const refused = await observe(nested(levels));

			// Then
			expect(refused).toMatchObject({ status: 'failed', code: 'VALIDATION_ERROR' });
			expect(refused.message).toContain("'tool_result'");
			expect(surface()).toEqual(before);
			expect(store.peek(token)).not.toBeNull();
			const retried = await observe(nested(3));
			expect(retried.status).not.toBe('failed');
			expect(history.getHistory(SESSION).map((thought) => thought.thought_type)).toEqual([
				'tool_call',
				'tool_observation',
			]);
		}
	);

	it('checks the result of every thought type that carries one', async () => {
		const harness = persistentHarness();
		const refused = await send(harness, { thought_type: 'regular', tool_result: nested(257) });
		expect(refused.message).toContain("'tool_result'");
		expect(harness.history.getSessionIds()).toEqual([]);
	});

	it('accepts a large shallow result without a size limit', async () => {
		// Given
		const { history, observe, persistence } = await suspendedHarness();
		const rows = Array.from({ length: 5_000 }, (_, index) => ({ index, text: 'x'.repeat(100) }));

		// When
		const observed = await observe({ rows });
		await history.drainSession(SESSION);

		// Then
		expect(observed.status).not.toBe('failed');
		const [, stored] = await persistence.loadHistoryForSession(SESSION);
		expect(stored?.tool_result).toEqual({ rows });
	});

	it('changes nothing when the copy for the write queue cannot be made', async () => {
		// Given: a function survives validation but cannot be cloned.
		const { history, observe, store, surface, token } = await suspendedHarness();
		const before = surface();

		// When
		const failed = await observe({ callback: () => undefined });

		// Then
		expect(failed.status).toBe('failed');
		expect(history.getHistoryLength(SESSION)).toBe(1);
		expect(surface()).toEqual(before);
		expect(store.peek(token)).not.toBeNull();
		expect((await observe({ rows: 1 })).status).not.toBe('failed');
	});

	it('creates no session when the copy of its first thought cannot be made', async () => {
		// Given
		const harness = persistentHarness();
		const first = { id: asThoughtId('first'), thought_type: 'regular' } as const;

		// When
		const failed = await send(harness, { ...first, tool_result: () => undefined });

		// Then
		expect(failed.status).toBe('failed');
		expect(harness.history.getSessionIds()).toEqual([]);
		expect(harness.history.getWriteBufferLength()).toBe(0);
		expect((await send(harness, { ...first, tool_result: 1 })).status).not.toBe('failed');
	});
});

describe.each([
	{ storage: 'with persistence', persisted: true },
	{ storage: 'without persistence', persisted: false },
])('ThoughtProcessor — branch named in a resumed call, $storage', ({ persisted }) => {
	const FIRST = asBranchId('first');

	/** A session at its limit of one branch, with a pending call and everything saved. */
	async function resumable(store = new InMemorySuspensionStore({ ttlMs: 1_000 })) {
		const harness = persistentHarness(store, persisted);
		await send(harness, { thought_type: 'regular' });
		await send(harness, {
			thought_type: 'regular',
			thought_number: 2,
			branch_id: FIRST,
			branch_from_thought: 1,
		});
		const suspended = await send(harness, { thought_number: 3 });
		await harness.history.drainSession(SESSION);
		const token = suspended.continuation_token as SuspensionToken;
		const observe = (continuation_token: SuspensionToken, register_branch_id = 'second') =>
			send(harness, {
				id: asThoughtId('observation'),
				thought_type: 'tool_observation',
				thought_number: 4,
				continuation_token,
				register_branch_id,
			});
		return { ...harness, observe, token };
	}

	it('changes nothing for an unknown token and accepts the corrected call', async () => {
		// Given
		const { history, observe, persistence, surface, token } = await resumable();
		const before = surface();
		const stored = structuredClone(await persistence.loadAllSessionsForRestore());

		// When
		const stale = await observe(asSuspensionToken('stale'));
		await history.drainSession(SESSION);

		// Then
		expect(stale.code).toBe('SUSPENSION_NOT_FOUND');
		expect(surface()).toEqual(before);
		expect(await persistence.loadAllSessionsForRestore()).toEqual(stored);

		// When
		const corrected = await observe(token);
		await history.drainSession(SESSION);

		// Then
		expect(corrected).toMatchObject({ branches: ['second'], thought_history_length: 4 });
		expect(await persistence.listBranchesForSession(SESSION)).toEqual([]);
	});

	it('changes nothing for an expired token and accepts the call with a fresh one', async () => {
		// Given
		vi.useFakeTimers({ now: 0 });
		const harness = await resumable();
		const { history, observe, token } = harness;
		vi.setSystemTime(1_000);

		// When
		const expired = await observe(token);

		// Then
		expect(expired.code).toBe('SUSPENSION_EXPIRED');
		expect(history.getBranchIds(SESSION)).toEqual([FIRST]);
		expect(history.getBranch(FIRST, SESSION)).toHaveLength(1);
		expect(history.getHistoryLength(SESSION)).toBe(3);

		// When
		const fresh = await send(harness, { thought_number: 3 });
		const corrected = await observe(fresh.continuation_token as SuspensionToken);

		// Then
		expect(corrected.branches).toEqual(['second']);
	});

	it('refuses a taken branch name without using up the token', async () => {
		// Given
		const { observe, store, surface, token } = await resumable();
		const before = surface();

		// When
		const duplicate = await observe(token, FIRST);

		// Then
		expect(duplicate).toMatchObject({ code: 'VALIDATION_ERROR' });
		expect(duplicate.message).toContain("'branch_id'");
		expect(surface()).toEqual(before);
		expect(store.peek(token)).not.toBeNull();
		expect((await observe(token)).branches).toEqual(['second']);
	});

	it('registers the branch of a tool call together with its thought', async () => {
		// Given
		const harness = await resumable();

		// When
		const suspended = await send(harness, { thought_number: 4, register_branch_id: 'second' });

		// Then
		expect(suspended.status).toBe('suspended');
		expect(harness.history.getBranchIds(SESSION)).toEqual(['second']);
		expect(harness.history.getHistoryLength(SESSION)).toBe(4);
	});
});
