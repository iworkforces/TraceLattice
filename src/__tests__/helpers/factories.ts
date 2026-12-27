import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { onTestFinished } from 'vitest';
import type { ThoughtData } from '../../core/thought.js';
import type { ServerOptions } from '../../lib.js';
import { ServerConfig, type ServerConfigOptions } from '../../ServerConfig.js';
import type { IToolRegistry } from '../../contracts/interfaces.js';
import {
	asSessionId,
	asThoughtId,
	asEdgeId,
	asSuspensionToken,
	type SessionId,
	type ThoughtId,
	type EdgeId,
	type SuspensionToken,
} from '../../contracts/ids.js';
import { asBranchId, type BranchId } from '../../contracts/ids.js';
import type { ToolRecommendation } from '../../types/tool.js';
import type { SkillRecommendation } from '../../types/skill.js';
import type { StepRecommendation } from '../../core/step.js';
import type {
	HistorySessionSnapshot,
	IHistoryManager,
	ThoughtAdmissionContext,
} from '../../core/IHistoryManager.js';
import { ThoughtReferenceIndex } from '../../core/ThoughtReferenceIndex.js';
import { resolvedVerificationTarget } from '../../core/evaluator/VerificationLinks.js';
import type { ThoughtFormatter } from '../../core/ThoughtFormatter.js';
import { ValidationError } from '../../errors.js';
import { NullLogger } from '../../logger/NullLogger.js';

/**
 * Null logger whose {@link SignalingLogger.next} resolves on the next info, warn or error line
 * with the given message. Subscribe before triggering the logged work.
 */
export class SignalingLogger extends NullLogger {
	private readonly _waiters = new Map<string, Array<() => void>>();

	public next(message: string): Promise<void> {
		const signal = Promise.withResolvers<void>();
		this._waiters.set(message, [...(this._waiters.get(message) ?? []), signal.resolve]);
		return signal.promise;
	}

	public override info(message: string, _meta?: Record<string, unknown>): void {
		this._signal(message);
	}

	public override warn(message: string, _meta?: Record<string, unknown>): void {
		this._signal(message);
	}

	public override error(message: string, _meta?: Record<string, unknown>): void {
		this._signal(message);
	}

	private _signal(message: string): void {
		const waiters = this._waiters.get(message) ?? [];
		this._waiters.delete(message);
		for (const resolve of waiters) resolve();
	}
}

// === Host Isolation ===

/** A home directory that does not exist, so nothing is found in it. */
const NO_HOME = '/nonexistent/tracelattice-home';

/** A working directory with no `.claude` or `.agents` folder: the file system root. */
export const HOST_FREE_DIRECTORY = '/';

const isServerSetting = (name: string): boolean => name.startsWith('TRACELATTICE_');

/** A new directory under the OS temp directory, removed when the current test finishes. */
export function createTestDirectory(prefix: string): string {
	const directory = mkdtempSync(join(tmpdir(), prefix));
	onTestFinished(() => rmSync(directory, { recursive: true, force: true }));
	return directory;
}

/**
 * `createServer` options that take nothing from the host: with a ready `config` the server reads no
 * setting variable and no config file, and it scans no skill or tool folder.
 */
export function cleanServerOptions(options: ServerConfigOptions = {}): ServerOptions {
	return { config: new ServerConfig({ ...options, skillDirs: [], toolDirs: [] }) };
}

/**
 * The environment for a child server: the host's, without its settings and home directory. Start the
 * child in `HOST_FREE_DIRECTORY`, so it reads no config file from the working directory either.
 */
export function hostFreeEnvironment(): NodeJS.ProcessEnv {
	const kept = Object.entries(process.env).filter(([name]) => !isServerSetting(name));
	return { ...Object.fromEntries(kept), HOME: NO_HOME };
}

/**
 * Hides the host's settings from one test: the `TRACELATTICE_*` variables, and the config files,
 * skill folders and tool folders of the home and working directories, by pointing `HOME` at a
 * directory that does not exist and moving to `HOST_FREE_DIRECTORY`. It calls nothing in `node:fs`
 * or `node:os`, so it works where those are mocked. Use as `beforeEach(() => hideHostSettings())`:
 * the returned cleanup drops the variables the test set and puts the host's values and working
 * directory back.
 */
export function hideHostSettings(): () => void {
	const take = (): Array<[string, string]> => {
		const taken: Array<[string, string]> = [];
		for (const [name, value] of Object.entries(process.env)) {
			if (value === undefined) continue;
			if (!isServerSetting(name)) continue;
			taken.push([name, value]);
			delete process.env[name];
		}
		return taken;
	};
	const host = take();
	const hostHome = process.env.HOME;
	const hostDirectory = process.cwd();
	process.env.HOME = NO_HOME;
	process.chdir(HOST_FREE_DIRECTORY);
	return () => {
		process.chdir(hostDirectory);
		take();
		for (const [name, value] of host) process.env[name] = value;
		if (hostHome === undefined) delete process.env.HOME;
		else process.env.HOME = hostHome;
	};
}

// === Branded ID Helpers ===

export function createTestSessionId(value = 'test-session'): SessionId {
	return asSessionId(value);
}

export function createTestThoughtId(value = 'test-thought'): ThoughtId {
	return asThoughtId(value);
}

export function createTestEdgeId(value = 'test-edge'): EdgeId {
	return asEdgeId(value);
}

export function createTestSuspensionToken(value = 'test-token'): SuspensionToken {
	return asSuspensionToken(value);
}

// === Seeded Randomness ===

export type SeededPick = <Item>(items: readonly Item[]) => Item;

/** Picks items at random, in the same order for the same seed. */
export function seededPick(seed: number): SeededPick {
	let state = seed;
	return (items) => {
		state = (Math.imul(state, 1_664_525) + 1_013_904_223) >>> 0;
		const item = items[Math.floor((state / 2 ** 32) * items.length)];
		if (item === undefined) throw new TypeError('nothing to pick from');
		return item;
	};
}

// === Data Factories ===

// Loose overrides type allows tests to pass plain strings for branded ID fields.
// They are branded internally before being merged.
type ThoughtOverrides = Partial<Omit<ThoughtData, 'id' | 'session_id' | 'continuation_token'>> & {
	id?: string;
	session_id?: string;
	continuation_token?: string;
};

export function createTestThought(overrides?: ThoughtOverrides): ThoughtData {
	const { id, session_id = 'test-session', continuation_token, ...rest } = overrides ?? {};
	return {
		available_mcp_tools: ['test-tool'],
		available_skills: ['test-skill'],
		thought: 'Test thought',
		thought_number: 1,
		total_thoughts: 1,
		next_thought_needed: false,
		session_id: asSessionId(session_id),
		...(id !== undefined ? { id: asThoughtId(id) } : {}),
		...(continuation_token !== undefined
			? { continuation_token: asSuspensionToken(continuation_token) }
			: {}),
		...rest,
	};
}

export function createToolRecommendation(
	overrides?: Partial<ToolRecommendation>
): ToolRecommendation {
	return {
		tool_name: 'test-tool',
		confidence: 0.8,
		rationale: 'Test rationale',
		priority: 1,
		...overrides,
	};
}

export function createSkillRecommendation(
	overrides?: Partial<SkillRecommendation>
): SkillRecommendation {
	return {
		skill_name: 'test-skill',
		confidence: 0.7,
		rationale: 'Test skill rationale',
		priority: 1,
		...overrides,
	};
}

export function createStepRecommendation(
	overrides?: Partial<StepRecommendation>
): StepRecommendation {
	return {
		step_description: 'Test step description',
		recommended_tools: [createToolRecommendation()],
		expected_outcome: 'Test expected outcome',
		...overrides,
	};
}

export function createHypothesisThought(overrides?: Partial<ThoughtData>): ThoughtData {
	return createTestThought({
		thought: 'Hypothesis: This might be the solution',
		thought_type: 'hypothesis',
		quality_score: 0.7,
		confidence: 0.6,
		hypothesis_id: 'hyp-1',
		reasoning_depth: 'moderate',
		...overrides,
	});
}

export function createVerificationThought(overrides?: Partial<ThoughtData>): ThoughtData {
	return createTestThought({
		thought: 'Verification: Testing the hypothesis',
		thought_type: 'verification',
		quality_score: 0.8,
		confidence: 0.9,
		hypothesis_id: 'hyp-1',
		verification_target: 1,
		...overrides,
	});
}

export function createCritiqueThought(overrides?: Partial<ThoughtData>): ThoughtData {
	return createTestThought({
		thought: 'Critique: This reasoning has issues',
		thought_type: 'critique',
		quality_score: 0.5,
		confidence: 0.7,
		verification_target: 2,
		meta_observation: 'Previous reasoning overlooked edge cases',
		...overrides,
	});
}

export function createSynthesisThought(overrides?: Partial<ThoughtData>): ThoughtData {
	return createTestThought({
		thought: 'Synthesis: Combining insights from multiple branches',
		thought_type: 'synthesis',
		quality_score: 0.85,
		confidence: 0.8,
		synthesis_sources: [1, 2, 3],
		merge_from_thoughts: [1, 3],
		merge_branch_ids: [asBranchId('branch-a')],
		...overrides,
	});
}

export function createMetaThought(overrides?: Partial<ThoughtData>): ThoughtData {
	return createTestThought({
		thought: 'Meta: Observing the reasoning process itself',
		thought_type: 'meta',
		meta_observation: 'Current reasoning path is converging well',
		reasoning_depth: 'shallow',
		...overrides,
	});
}

// === Mock Classes ===

/**
 * Mock implementation of IHistoryManager for testing.
 * Tracks calls and stores data in-memory.
 */
export class MockHistoryManager implements IHistoryManager {
	private _sessions = new Map<
		string,
		{
			history: ThoughtData[];
			branches: Record<string, ThoughtData[]>;
			mcpTools: string[] | undefined;
			skills: string[] | undefined;
			verificationTargets: Map<ThoughtId, ThoughtId>;
		}
	>();
	private _resetCallCount = 0;
	private readonly _referenceIndex = new ThoughtReferenceIndex();

	private _getSession(sessionId: string) {
		if (!this._sessions.has(sessionId)) {
			this._sessions.set(sessionId, {
				history: [],
				branches: {},
				mcpTools: undefined,
				skills: undefined,
				verificationTargets: new Map(),
			});
		}
		return this._sessions.get(sessionId)!;
	}

	addThought(thought: ThoughtData, context?: ThoughtAdmissionContext): void {
		const s = this._getSession(thought.session_id);
		if (context?.registerBranchId !== undefined) {
			this.registerBranch(thought.session_id, context.registerBranchId);
		}
		s.history.push(thought);
		this._referenceIndex.add(thought.session_id, thought);
		const targetId =
			context?.resolvedReferences === undefined
				? undefined
				: resolvedVerificationTarget(thought, context.resolvedReferences);
		if (thought.id !== undefined && targetId !== undefined)
			s.verificationTargets.set(thought.id, targetId);
		if (thought.available_mcp_tools) s.mcpTools = thought.available_mcp_tools;
		if (thought.available_skills) s.skills = thought.available_skills;
	}

	assertThoughtIdentityAvailable(thought: ThoughtData): void {
		if (thought.id !== undefined && this._referenceIndex.has(thought.session_id, thought.id)) {
			throw new ValidationError('id', `Thought id already exists in session: ${thought.id}`);
		}
	}

	resolveThoughtReference(sessionId: SessionId, thoughtNumber: number) {
		return this._referenceIndex.resolve(sessionId, thoughtNumber);
	}

	getHistory(sessionId: string): ThoughtData[] {
		return this._getSession(sessionId).history;
	}

	getHistoryLength(sessionId: string): number {
		return this._getSession(sessionId).history.length;
	}

	getBranches(sessionId: string): Record<BranchId, ThoughtData[]> {
		return this._getSession(sessionId).branches as Record<BranchId, ThoughtData[]>;
	}

	getBranchIds(sessionId: string): BranchId[] {
		return Object.keys(this._getSession(sessionId).branches) as BranchId[];
	}

	registerBranch(_sessionId: string, _branchId: BranchId): void {
		const session = this._getSession(_sessionId);
		if (!session.branches[_branchId]) session.branches[_branchId] = [];
	}

	branchExists(sessionId: string, branchId: BranchId): boolean {
		return branchId in this._getSession(sessionId).branches;
	}

	async resetSession(sessionId: string, clearAuxiliaryState?: () => void): Promise<void> {
		await this.resetSessionWithinExclusive(asSessionId(sessionId), clearAuxiliaryState);
	}

	async resetSessionWithinExclusive(
		sessionId: SessionId,
		clearAuxiliaryState?: () => void
	): Promise<void> {
		this._sessions.delete(sessionId);
		this._referenceIndex.clearSession(sessionId);
		clearAuxiliaryState?.();
		this._resetCallCount++;
	}

	async resetAll(clearAuxiliaryState?: () => void): Promise<void> {
		await this.resetAllWithinExclusive(clearAuxiliaryState);
	}

	async resetAllWithinExclusive(clearAuxiliaryState?: () => void): Promise<void> {
		this._sessions.clear();
		this._referenceIndex.clearAll();
		clearAuxiliaryState?.();
		this._resetCallCount++;
	}

	inspectSession(sessionId: string): HistorySessionSnapshot {
		const session = this._sessions.get(sessionId);
		return {
			history: [...(session?.history ?? [])],
			branches: (session === undefined ? {} : { ...session.branches }) as Record<
				BranchId,
				ThoughtData[]
			>,
			verificationTargets: new Map(session?.verificationTargets),
			branchIds: Object.keys(session?.branches ?? {}) as BranchId[],
			availableMcpTools: session?.mcpTools,
			availableSkills: session?.skills,
		};
	}

	assertSessionResetAuthorized(_sessionId: string): void {}

	assertSessionAccessible(_sessionId: string): void {}

	getVerificationTargets(sessionId: string): ReadonlyMap<ThoughtId, ThoughtId> {
		return this._getSession(sessionId).verificationTargets;
	}

	getSessionIds(): string[] {
		return Array.from(this._sessions.keys());
	}

	getResetCallCount(): number {
		return this._resetCallCount;
	}

	getAvailableMcpTools(sessionId: string): string[] | undefined {
		return this._getSession(sessionId).mcpTools;
	}

	getAvailableSkills(sessionId: string): string[] | undefined {
		return this._getSession(sessionId).skills;
	}

	getEdgeStore(): undefined {
		return undefined;
	}
}

// === Formatter Mock ===

export function createMockFormatter(): Pick<ThoughtFormatter, 'formatThought'> {
	return {
		formatThought(thoughtData: ThoughtData): string {
			const result = {
				thought_number: thoughtData.thought_number,
				total_thoughts: thoughtData.total_thoughts,
				next_thought_needed: thoughtData.next_thought_needed,
				thought: thoughtData.thought,
			};
			return JSON.stringify(result);
		},
	};
}

// === ToolRegistry Mock ===

/**
 * Create a mock IToolRegistry that allowlists the given tool names.
 * When no names provided, defaults to a permissive 'test-tool' allowlist
 * matching `createTestThought()`'s `available_mcp_tools`.
 */
export function createMockToolRegistry(allowedTools: string[] = ['test-tool']): IToolRegistry {
	const set = new Set(allowedTools);
	return {
		has: (name: string): boolean => set.has(name),
		getNames: (): string[] => Array.from(set),
	};
}
