import type { ThoughtId } from '../../contracts/ids.js';
import type { ResolvedThoughtReferences } from '../IHistoryManager.js';
import type { ThoughtData } from '../thought.js';
import {
	collectActiveEvidence,
	type ActiveEvidence,
	type ActiveThoughtBranches,
} from './ActiveEvidence.js';

export interface VerificationLinks {
	readonly thoughts: readonly ThoughtData[];
	readonly hypotheses: readonly ThoughtData[];
	readonly hypothesisIds: ReadonlySet<ThoughtId>;
	readonly verifiedHypothesisIds: ReadonlySet<ThoughtId>;
	readonly verifiedHypothesisCount: number;
	targetFor(verifierId: ThoughtId): ThoughtId | undefined;
	isVerified(hypothesis: ThoughtData): boolean;
	verifies(verifier: ThoughtData, hypothesis: ThoughtData): boolean;
}

export function resolvedVerificationTarget(
	thought: ThoughtData,
	references: ResolvedThoughtReferences
): ThoughtId | undefined {
	return thought.thought_type === 'verification'
		? references.verificationTargetThoughtId
		: undefined;
}

/**
 * Link verifiers to the hypotheses they target, comparing the live thoughts by identity.
 *
 * @param active - Evidence already collected from `history` and `branches`; never frozen copies
 */
export function resolveVerificationLinks(
	history: readonly ThoughtData[],
	branches: ActiveThoughtBranches,
	admissionTargets: ReadonlyMap<ThoughtId, ThoughtId> = new Map(),
	active: ActiveEvidence = collectActiveEvidence(history, branches)
): VerificationLinks {
	const { thoughts } = active;
	const hypotheses = thoughts.filter(
		(thought) => thought.thought_type === 'hypothesis' && Boolean(thought.id)
	);
	const hypothesesById = new Map<ThoughtId, ThoughtData>();
	for (const hypothesis of hypotheses) {
		const id = hypothesis.id;
		if (id && !hypothesesById.has(id)) hypothesesById.set(id, hypothesis);
	}
	const hypothesisIds = new Set(hypothesesById.keys());
	const targetsByVerifier = new Map<ThoughtData, ThoughtData>();
	const targetsByVerifierId = new Map<ThoughtId, ThoughtId>();
	const legacyTargets = uniqueLegacyTargets(hypotheses);

	for (const verifier of thoughts) {
		if (verifier.thought_type !== 'verification') continue;
		const targetId = verifier.id ? admissionTargets.get(verifier.id) : undefined;
		const target =
			verifier.verification_target !== undefined
				? targetId === undefined
					? undefined
					: hypothesesById.get(targetId)
				: !verifier.id || verifier.hypothesis_id === undefined
					? undefined
					: legacyTargets.get(verifier.hypothesis_id);
		if (target === undefined) continue;
		targetsByVerifier.set(verifier, target);
		if (verifier.id && target.id) {
			targetsByVerifierId.set(verifier.id, target.id);
		}
	}

	const verifiedHypotheses = new Set(targetsByVerifier.values());
	const verifiedHypothesisIds = new Set(
		[...verifiedHypotheses].flatMap((thought) => (thought.id ? [thought.id] : []))
	);
	return Object.freeze({
		thoughts,
		hypotheses: Object.freeze(hypotheses),
		hypothesisIds: new Set(hypothesisIds),
		verifiedHypothesisIds: new Set(verifiedHypothesisIds),
		verifiedHypothesisCount: verifiedHypotheses.size,
		targetFor: (verifierId: ThoughtId) => targetsByVerifierId.get(verifierId),
		isVerified: (hypothesis: ThoughtData) => verifiedHypotheses.has(hypothesis),
		verifies: (verifier: ThoughtData, hypothesis: ThoughtData) =>
			targetsByVerifier.get(verifier) === hypothesis,
	});
}

function uniqueLegacyTargets(hypotheses: readonly ThoughtData[]): ReadonlyMap<string, ThoughtData> {
	const candidates = new Map<string, ThoughtData | undefined>();
	for (const hypothesis of hypotheses) {
		const label = hypothesis.hypothesis_id;
		if (label === undefined) continue;
		const existing = candidates.get(label);
		candidates.set(
			label,
			existing === undefined && !candidates.has(label) ? hypothesis : undefined
		);
	}
	return new Map(
		[...candidates].flatMap(([label, target]) =>
			target === undefined ? [] : ([[label, target]] as const)
		)
	);
}
