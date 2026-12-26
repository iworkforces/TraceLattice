# EVALUATOR

**Parent:** ../AGENTS.md

## OVERVIEW

Specialists only. Facade is parent `ThoughtEvaluator`. Patterns drop `retracted` thoughts. Signals and stats use `VerificationLinks` (active main plus branch-only).

## COMPONENTS

| File                     | Role                                                  |
| ------------------------ | ----------------------------------------------------- |
| `SignalComputer.ts`      | `ConfidenceSignals` + structural quality              |
| `GraphSignalComputer.ts` | Optional active DAG metrics + derived graph signals   |
| `GraphPatterns.ts`       | Pure graph-only dependency and critique warnings      |
| `Aggregator.ts`          | `ReasoningStats`                                      |
| `PatternDetector.ts`     | Firehose of pattern signals                           |
| `Calibrator.ts`          | Shrinkage + optional temperature                      |
| `calibration-math.ts`    | `TEMPERATURE_GRID`, `MIN_OUTCOMES_FOR_TEMPERATURE=10` |
| `internals.ts`           | `ALL_THOUGHT_TYPES` — **must stay 11-wide**           |
| `ActiveEvidence.ts`      | Collects the live active set, once per admission      |
| `VerificationLinks.ts`   | Canonical verification targets, live thoughts only    |

## SIGNALCOMPUTER

`type_diversity` = Shannon entropy / **`log2(6)`** even though there are **11** types. Do not “fix” the divisor without a scoring-compat decision.

Other components: `verification_coverage`, `depth_efficiency`, `confidence_stability` (null when n<2). Geomean, floor 0.01; no-cs weights renormalize.

## PATTERNS / HINTS

Detector is a **firehose**. Hint selection lives on **`ThoughtProcessor`**, not here.

- Warning-only, **max 3**, **3-thought cooldown**.
- Cooldown is **not** on the detector. Production `reset_state` deletes that session’s map via `clearSessionAuxiliaryState`. It survives only when that callback is skipped.

Processor priority (lower first):

1. `refuted_hypothesis_dependency`
2. `confidence_drift`
3. `unverified_hypothesis`
4. `unaddressed_critique`
5. `no_alternatives_explored`
6. `consecutive_without_verification`

`monotonic_type` is **warning** but **unranked (99)** — after the six. `healthy_verification` is **info**, never a hint.

Detector emits all eight (`PatternName` in `contracts/reasoning-types.ts`). The two graph-only
patterns, `refuted_hypothesis_dependency` and `unaddressed_critique`, require an `ActiveGraphContext`.
Hint priority order is owned by `ThoughtProcessor`.

## CALIBRATOR

Actual math: **raw-signal prior blended with the per-type empirical mean** (`priorWeight = 10/(10+n)`; empty type mean 0.5 receives zero empirical weight). There are no Beta α/β counters, and cold start returns raw confidence exactly.

- Temperature applied only if outcomes **≥ 10**. Else identity on the blended value.
- `refit` scores T against per-type leave-one-out blends; inference uses all observed type outcomes before T.
- Mutable **per-session T map** (`refit` writes it). Grid in `calibration-math.ts`: `{0.5, 0.75, 1.0, 1.25, 1.5, 2.0}`. Exact ties prefer T=1, then grid order.
- Brier + 10-bin ECE. `perTypeBrier` keyed by all 11 types.
- Per-type sums and metrics are stored per session and recomputed in full only when `IOutcomeRecorder.outcomesVersion` changes. Do not update the sums in steps: a different order of additions changes the last digits. A recorder without `outcomesVersion` is read on every call; global metrics (no session id) are never stored.

Outcomes come from `OutcomeRecorder` (verification path) — not this dir.
