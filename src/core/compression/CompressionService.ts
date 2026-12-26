/**
 * CompressionService — deterministic branch summarization.
 *
 * Compresses a terminated branch (or any subtree rooted at a thought) into a
 * single {@link Summary} record. Pure offline computation: no LLM, no I/O.
 *
 * Topic extraction is unigram frequency with stopword filtering; aggregate
 * confidence is the arithmetic mean of per-thought calibrated (or raw)
 * confidence values. The covered set is identified via
 * {@link GraphView.descendants} plus the thoughts the branch keeps after the
 * root. Compression is **additive**: original thoughts are never mutated or
 * deleted.
 *
 * @module core/compression/CompressionService
 */

import type { ISummaryStore } from '../../contracts/summary.js';
import type { Summary } from './Summary.js';
import type { IEdgeStore } from '../../contracts/interfaces.js';
import type { Logger } from '../../logger/StructuredLogger.js';
import type { HistorySessionSnapshot, IHistoryManager } from '../IHistoryManager.js';
import type { ThoughtData } from '../thought.js';
import type { ConfidenceSignals } from '../reasoning.js';
import { GraphView } from '../graph/GraphView.js';
import { generateUlid } from '../ids.js';
import type { BranchId, SessionId, ThoughtId } from '../../contracts/ids.js';

/** Stopwords excluded from topic extraction (lowercase). */
const STOPWORDS: ReadonlySet<string> = new Set([
	'the', 'this', 'that', 'then', 'than', 'with', 'from', 'have', 'will', 'been',
	'they', 'them', 'their', 'there', 'about', 'would', 'could', 'should', 'which',
	'where', 'when', 'what', 'some', 'into', 'also', 'just', 'like', 'over', 'such',
	'after', 'only', 'most', 'very', 'much', 'well', 'even', 'still', 'since',
	'being', 'doing', 'going', 'using',
]);

const MIN_TOKEN_LENGTH = 4;
const TOP_TOPICS = 3;

/** Local view of {@link ThoughtData} that exposes optional confidence signals. */
type ThoughtWithSignals = ThoughtData & { readonly confidence_signals?: ConfidenceSignals };

/** Dependencies required by {@link CompressionService}. */
export interface CompressionDeps {
	readonly historyManager: IHistoryManager;
	readonly edgeStore: IEdgeStore;
	readonly summaryStore: ISummaryStore;
	readonly onSummaryCreated?: (summary: Summary) => void;
	readonly logger?: Logger;
}

/**
 * Deterministic, offline compression of branch subtrees into {@link Summary}.
 *
 * @example
 * ```typescript
 * const svc = new CompressionService({ historyManager, edgeStore, summaryStore });
 * const summary = svc.compressBranch('s1', 'alt-1', 'thought-root');
 * ```
 */
export class CompressionService {
	private readonly _deps: CompressionDeps;
	private readonly _graph: GraphView;

	constructor(deps: CompressionDeps) {
		this._deps = deps;
		this._graph = new GraphView(deps.edgeStore);
	}

	/**
	 * Compress the subtree rooted at `rootThoughtId` into a {@link Summary}.
	 *
	 * Idempotency: if a summary for the same `(branchId, rootThoughtId)` already
	 * exists in the store, the existing summary is returned unchanged — same
	 * inputs always yield the same Summary identity.
	 *
	 * A branch longer than its limit gets a new first thought, and so a new root,
	 * with every step. While a summary of this branch covers that root, it is
	 * returned instead of adding one that overlaps it.
	 */
	compressBranch(sessionId: SessionId, branchId: BranchId, rootThoughtId: ThoughtId): Summary {
		const existing = this._findExistingForRoot(sessionId, branchId, rootThoughtId);
		if (existing) return existing;

		const snapshot = this._deps.historyManager.inspectSession(sessionId);
		const candidateIds = [
			...this._collectCovered(sessionId, rootThoughtId),
			...this._laterInBranch(snapshot, branchId, rootThoughtId),
		];
		const thoughts = this._resolveThoughts(snapshot, candidateIds);
		const coveredIds = thoughts.flatMap((thought) =>
			thought.id === undefined ? [] : [thought.id]
		);
		const summary: Summary = {
			id: generateUlid(),
			sessionId,
			branchId,
			rootThoughtId,
			coveredIds,
			coveredRange: this._coveredRange(thoughts),
			topics: this._extractTopics(thoughts),
			aggregateConfidence: this._meanConfidence(thoughts),
			createdAt: Date.now(),
		};

		this._deps.summaryStore.add(summary);
		this._deps.onSummaryCreated?.(summary);
		this._deps.logger?.debug('compression.branch.compressed', {
			sessionId,
			branchId,
			rootThoughtId,
			covered: coveredIds.length,
			topics: summary.topics,
		});
		return summary;
	}

	/** Look up the summary made for this root, or else the first on this branch that covers it. */
	private _findExistingForRoot(
		sessionId: SessionId,
		branchId: BranchId,
		rootThoughtId: ThoughtId
	): Summary | undefined {
		let covering: Summary | undefined;
		for (const s of this._deps.summaryStore.forBranch(sessionId, branchId)) {
			if (s.rootThoughtId === rootThoughtId) return s;
			if (covering === undefined && s.coveredIds.includes(rootThoughtId)) covering = s;
		}
		return covering;
	}

	/** Collect the root and all of its descendants (chronological BFS). */
	private _collectCovered(sessionId: SessionId, rootThoughtId: ThoughtId): readonly ThoughtId[] {
		const descendants = this._graph.descendants(sessionId, rootThoughtId);
		return [rootThoughtId, ...descendants];
	}

	/**
	 * The thoughts this branch keeps after its root. Most are descendants already, but a branch
	 * whose thoughts all name the fork as their origin has no edges between them.
	 */
	private _laterInBranch(
		snapshot: HistorySessionSnapshot,
		branchId: BranchId,
		rootThoughtId: ThoughtId
	): ThoughtId[] {
		const branch = snapshot.branches[branchId] ?? [];
		const root = branch.findIndex((thought) => thought.id === rootThoughtId);
		if (root === -1) return [];
		return branch
			.slice(root + 1)
			.flatMap((thought) => (thought.id === undefined ? [] : [thought.id]));
	}

	/**
	 * Resolve candidate ids against one stable session snapshot. Main-history
	 * records take precedence over branch copies; branch-only records are added
	 * in declared branch order. Graph ids absent from the snapshot are omitted.
	 */
	private _resolveThoughts(
		snapshot: HistorySessionSnapshot,
		candidateIds: readonly ThoughtId[]
	): ThoughtData[] {
		const byId = new Map<ThoughtId, ThoughtData>();
		for (const thought of snapshot.history) {
			if (thought.id !== undefined && !byId.has(thought.id)) byId.set(thought.id, thought);
		}
		for (const branchId of snapshot.branchIds) {
			for (const thought of snapshot.branches[branchId] ?? []) {
				if (thought.id !== undefined && !byId.has(thought.id)) byId.set(thought.id, thought);
			}
		}

		const resolved: ThoughtData[] = [];
		const seen = new Set<ThoughtId>();
		for (const id of candidateIds) {
			if (seen.has(id)) continue;
			const thought = byId.get(id);
			if (thought === undefined) continue;
			seen.add(id);
			resolved.push(thought);
		}
		return resolved;
	}

	/**
	 * Mean of (`calibrated_confidence` ?? `confidence` ?? 0) across covered.
	 * Returns 0 when no thoughts are covered.
	 */
	private _meanConfidence(thoughts: readonly ThoughtData[]): number {
		if (thoughts.length === 0) return 0;
		let sum = 0;
		for (const t of thoughts) {
			const withSignals = t as ThoughtWithSignals;
			const calibrated = withSignals.confidence_signals?.calibrated_confidence;
			sum += calibrated ?? t.confidence ?? 0;
		}
		return sum / thoughts.length;
	}

	/**
	 * Inclusive `[min, max]` of `thought_number` across covered thoughts.
	 * Returns `[0, 0]` when no thoughts are covered.
	 */
	private _coveredRange(thoughts: readonly ThoughtData[]): readonly [number, number] {
		if (thoughts.length === 0) return [0, 0];
		let min = Number.POSITIVE_INFINITY;
		let max = Number.NEGATIVE_INFINITY;
		for (const t of thoughts) {
			const n = t.thought_number;
			if (n < min) min = n;
			if (n > max) max = n;
		}
		return [min, max];
	}

	/**
	 * Extract top-3 unigrams by frequency from concatenated thought text.
	 * Ties broken by first-occurrence order (stable).
	 */
	private _extractTopics(thoughts: readonly ThoughtData[]): readonly string[] {
		if (thoughts.length === 0) return [];
		const counts = new Map<string, number>();
		const order = new Map<string, number>();
		let position = 0;
		for (const t of thoughts) {
			for (const raw of (t.thought ?? '').split(/\s+/)) {
				const token = this._normalizeToken(raw);
				if (token === null) continue;
				if (!counts.has(token)) order.set(token, position++);
				counts.set(token, (counts.get(token) ?? 0) + 1);
			}
		}
		if (counts.size === 0) return [];
		const entries = Array.from(counts.entries());
		entries.sort((a, b) => {
			if (b[1] !== a[1]) return b[1] - a[1];
			return (order.get(a[0]) ?? 0) - (order.get(b[0]) ?? 0);
		});
		return entries.slice(0, TOP_TOPICS).map(([word]) => word);
	}

	/** Lowercase + strip non-alphanumerics; reject if too short or a stopword. */
	private _normalizeToken(raw: string): string | null {
		const cleaned = raw.toLowerCase().replace(/[^a-z0-9]+/g, '');
		if (cleaned.length < MIN_TOKEN_LENGTH) return null;
		if (STOPWORDS.has(cleaned)) return null;
		return cleaned;
	}
}
