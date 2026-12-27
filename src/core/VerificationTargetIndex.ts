import type { ThoughtId } from '../contracts/ids.js';

/**
 * The targets that a session's verifiers resolved to at admission. It also knows the verifiers of
 * a target, so a dropped thought takes its links along without a walk over all of them.
 */
export class VerificationTargetIndex {
	private readonly _targets = new Map<ThoughtId, ThoughtId>();
	private readonly _verifiers = new Map<ThoughtId, Set<ThoughtId>>();

	/** Live map from verifier to target. */
	public get targets(): ReadonlyMap<ThoughtId, ThoughtId> {
		return this._targets;
	}

	/** Links a verifier that has no target yet. */
	public link(verifierId: ThoughtId, targetId: ThoughtId): void {
		this._targets.set(verifierId, targetId);
		const verifiers = this._verifiers.get(targetId);
		if (verifiers === undefined) this._verifiers.set(targetId, new Set([verifierId]));
		else verifiers.add(verifierId);
	}

	/** Removes every link from and to a thought that is no longer retained. */
	public dropThought(thoughtId: ThoughtId): void {
		this._unlink(thoughtId);
		for (const verifierId of this._verifiers.get(thoughtId) ?? []) this._unlink(verifierId);
	}

	private _unlink(verifierId: ThoughtId): void {
		const targetId = this._targets.get(verifierId);
		if (targetId === undefined) return;
		this._targets.delete(verifierId);
		const verifiers = this._verifiers.get(targetId);
		verifiers?.delete(verifierId);
		if (verifiers?.size === 0) this._verifiers.delete(targetId);
	}
}
