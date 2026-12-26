/**
 * Quality signal computation for sequential thinking.
 *
 * Thin facade that composes the extracted evaluator submodules
 * ({@link SignalComputer}, {@link Aggregator}, {@link PatternDetector})
 * to preserve the original {@link ThoughtEvaluator} public API.
 *
 * @module core/ThoughtEvaluator
 */

import type { ICalibrator } from '../contracts/calibrator.js';
import type { SessionId, ThoughtId } from '../contracts/ids.js';
import type { ConfidenceSignals, PatternSignal, ReasoningStats } from './reasoning.js';
import type { ThoughtData } from './thought.js';
import { Aggregator } from './evaluator/Aggregator.js';
import { PatternDetector } from './evaluator/PatternDetector.js';
import { SignalComputer } from './evaluator/SignalComputer.js';
import type { ActiveEvidence } from './evaluator/ActiveEvidence.js';
import { resolveVerificationLinks } from './evaluator/VerificationLinks.js';
import type { VerificationLinks } from './evaluator/VerificationLinks.js';
import { GraphSignalComputer } from './evaluator/GraphSignalComputer.js';
import type { ActiveGraphContext } from './evaluator/GraphSignalComputer.js';

export interface VerificationLinkContext {
	readonly verificationTargets?: ReadonlyMap<ThoughtId, ThoughtId>;
}

/** Explicit thought and canonical session used for response calibration. */
export interface GraphAwareContext {
	readonly activeGraph?: ActiveGraphContext;
}

export interface PatternSignalContext extends VerificationLinkContext, GraphAwareContext {}

export interface ConfidenceSignalContext extends VerificationLinkContext, GraphAwareContext {
	readonly currentThought: ThoughtData;
	readonly sessionId: SessionId;
}

export interface AdmissionSignalContext extends ConfidenceSignalContext {
	/** The live evidence of `history` and `branches`, collected once for the whole admission. */
	readonly activeEvidence: ActiveEvidence;
}

/**
 * Stateless service that computes quality signals and reasoning analytics
 * from thought history and branch data.
 *
 * @remarks
 * All methods are pure computations — no side effects, no I/O, no internal state.
 * Designed to be registered as transient in the DI container.
 *
 * @example
 * ```typescript
 * const evaluator = new ThoughtEvaluator(calibrator);
 * const signals = evaluator.computeConfidenceSignals(history, branches, context);
 * const stats = evaluator.computeReasoningStats(history, branches);
 * const patterns = evaluator.computePatternSignals(history, branches);
 * ```
 */
export class ThoughtEvaluator {
	private readonly _signalComputer: SignalComputer;
	private readonly _aggregator: Aggregator;
	private readonly _patternDetector: PatternDetector;
	private readonly _calibrator: ICalibrator;
	private readonly _graphSignalComputer = new GraphSignalComputer();

	constructor(calibrator: ICalibrator) {
		this._signalComputer = new SignalComputer();
		this._aggregator = new Aggregator();
		this._patternDetector = new PatternDetector();
		this._calibrator = calibrator;
	}

	/** Compute confidence signals from history context. Pure computation. */
	public computeConfidenceSignals(
		history: ThoughtData[],
		branches: Record<string, ThoughtData[]>,
		context: ConfidenceSignalContext
	): ConfidenceSignals {
		const links = resolveVerificationLinks(history, branches, context.verificationTargets);
		const { branches: b } = filterRetracted(history, branches);
		return this._computeConfidenceSignals(links, b, context);
	}

	private _computeConfidenceSignals(
		links: VerificationLinks,
		branches: Record<string, ThoughtData[]>,
		context: ConfidenceSignalContext
	): ConfidenceSignals {
		const baseSignals = this._signalComputer.computeConfidenceSignals(
			[...links.thoughts],
			branches,
			links
		);
		const graphSignals =
			context.activeGraph === undefined
				? undefined
				: this._graphSignalComputer.compute(context.activeGraph);
		const signals =
			graphSignals === undefined ? baseSignals : { ...baseSignals, graph_signals: graphSignals };
		if (!this._calibrator.enabled) return signals;

		const thought = context.currentThought;
		if (thought.confidence === undefined) return signals;
		const sessionId = context.sessionId;

		const result = this._calibrator.calibrate(
			thought.confidence,
			thought.thought_type ?? 'regular',
			sessionId
		);
		return {
			...signals,
			calibrated_confidence: result.calibrated,
			calibration_metrics: this._calibrator.metrics(sessionId),
		};
	}

	/** Compute aggregated reasoning analytics. Pure computation. */
	public computeReasoningStats(
		history: ThoughtData[],
		branches: Record<string, ThoughtData[]>,
		context: VerificationLinkContext = {}
	): ReasoningStats {
		const links = resolveVerificationLinks(history, branches, context.verificationTargets);
		const { branches: b } = filterRetracted(history, branches);
		return this._aggregator.computeReasoningStats([...links.thoughts], b, links);
	}

	/** Detect reasoning patterns (anti-patterns and positive signals). Pure computation. */
	public computePatternSignals(
		history: ThoughtData[],
		branches: Record<string, ThoughtData[]>,
		context: PatternSignalContext = {}
	): PatternSignal[] {
		const { history: h, branches: b } = filterRetracted(history, branches);
		const links = resolveVerificationLinks(history, branches, context.verificationTargets);
		return this._patternDetector.computePatternSignals(h, b, links, context.activeGraph);
	}

	public computeAdmissionSignals(
		history: ThoughtData[],
		branches: Record<string, ThoughtData[]>,
		context: AdmissionSignalContext
	): {
		readonly confidenceSignals: ConfidenceSignals;
		readonly reasoningStats: ReasoningStats;
		readonly patternSignals: PatternSignal[];
	} {
		const links = resolveVerificationLinks(
			history,
			branches,
			context.verificationTargets,
			context.activeEvidence
		);
		const active = filterRetracted(history, branches);
		return {
			confidenceSignals: this._computeConfidenceSignals(links, active.branches, context),
			reasoningStats: this._aggregator.computeReasoningStats(
				[...links.thoughts],
				active.branches,
				links
			),
			patternSignals: this._patternDetector.computePatternSignals(
				active.history,
				active.branches,
				links,
				context.activeGraph
			),
		};
	}
}

/**
 * Filters out logically retracted thoughts from history and branches.
 * Retracted thoughts remain in storage (event-sourcing) but are excluded
 * from quality signal calculations.
 */
function filterRetracted(
	history: ThoughtData[],
	branches: Record<string, ThoughtData[]>
): { history: ThoughtData[]; branches: Record<string, ThoughtData[]> } {
	const h = history.filter((t) => !t.retracted);
	const b: Record<string, ThoughtData[]> = {};
	for (const [id, list] of Object.entries(branches)) {
		b[id] = list.filter((t) => !t.retracted);
	}
	return { history: h, branches: b };
}
