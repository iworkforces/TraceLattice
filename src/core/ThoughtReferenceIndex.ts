import type { SessionId, ThoughtId } from '../contracts/ids.js';
import type { ThoughtData } from './thought.js';

export type ThoughtReferenceResolution =
	| { readonly kind: 'missing' }
	| { readonly kind: 'unique'; readonly thoughtId: ThoughtId }
	| { readonly kind: 'ambiguous'; readonly thoughtIds: readonly ThoughtId[] };

const MISSING: ThoughtReferenceResolution = Object.freeze({ kind: 'missing' });
const NO_COPIES: readonly ThoughtData[] = Object.freeze([]);

interface RetainedIdentity {
	/** One entry per place that retains the thought, history and each branch. */
	readonly copies: ThoughtData[];
	branchCopies: number;
}

interface NumberCandidates {
	/** How many copies retain each thought with this number. */
	readonly copiesById: Map<ThoughtId, number>;
	/** The answer for several candidates, sorted once and kept until one joins or leaves. */
	ambiguous: ThoughtReferenceResolution | undefined;
}

interface SessionReferences {
	readonly candidatesByNumber: Map<number, NumberCandidates>;
	readonly identities: Map<ThoughtId, RetainedIdentity>;
}

/**
 * Ref-counted stable-ID lookup for retained thoughts in each session. Every place that retains a
 * thought adds it once and removes the same record when it drops it, so an id is gone only with
 * its last copy.
 */
export class ThoughtReferenceIndex {
	private readonly _sessions = new Map<SessionId, SessionReferences>();

	/** @param inBranch - Whether a branch retains this copy rather than the main history */
	public add(sessionId: SessionId, thought: ThoughtData, inBranch = false): void {
		if (thought.id === undefined) return;
		let session = this._sessions.get(sessionId);
		if (session === undefined) {
			session = { candidatesByNumber: new Map(), identities: new Map() };
			this._sessions.set(sessionId, session);
		}
		this._addToSession(session, thought, inBranch);
	}

	/** Removes one copy that was added with the same `inBranch`; an unknown record changes nothing. */
	public remove(sessionId: SessionId, thought: ThoughtData, inBranch = false): void {
		if (thought.id === undefined) return;
		const session = this._sessions.get(sessionId);
		const identity = session?.identities.get(thought.id);
		const position = identity?.copies.indexOf(thought) ?? -1;
		if (session === undefined || identity === undefined || position === -1) return;
		identity.copies.splice(position, 1);
		if (inBranch) identity.branchCopies -= 1;
		if (identity.copies.length === 0) session.identities.delete(thought.id);
		this._removeNumber(session, thought.thought_number, thought.id);
		if (session.identities.size === 0) this._sessions.delete(sessionId);
	}

	public has(sessionId: SessionId, thoughtId: ThoughtId): boolean {
		return this._sessions.get(sessionId)?.identities.has(thoughtId) === true;
	}

	/** Whether at least one branch retains the thought. */
	public hasInBranch(sessionId: SessionId, thoughtId: ThoughtId): boolean {
		return (this._sessions.get(sessionId)?.identities.get(thoughtId)?.branchCopies ?? 0) > 0;
	}

	/** The live records retained under an id, one per place; the same record can be listed twice. */
	public copies(sessionId: SessionId, thoughtId: ThoughtId): readonly ThoughtData[] {
		return this._sessions.get(sessionId)?.identities.get(thoughtId)?.copies ?? NO_COPIES;
	}

	public resolve(sessionId: SessionId, thoughtNumber: number): ThoughtReferenceResolution {
		const candidates = this._sessions.get(sessionId)?.candidatesByNumber.get(thoughtNumber);
		if (candidates === undefined) return MISSING;
		const { copiesById } = candidates;
		if (copiesById.size === 1) {
			const thoughtId = copiesById.keys().next().value;
			return thoughtId === undefined ? MISSING : { kind: 'unique', thoughtId };
		}
		candidates.ambiguous ??= Object.freeze({
			kind: 'ambiguous',
			thoughtIds: Object.freeze(Array.from(copiesById.keys()).sort()),
		});
		return candidates.ambiguous;
	}

	/** Builds the index of one session in one pass, for a session whose retained state is replaced. */
	public replaceSession(
		sessionId: SessionId,
		history: Iterable<ThoughtData>,
		branchThoughts: Iterable<ThoughtData> = []
	): void {
		const replacement: SessionReferences = { candidatesByNumber: new Map(), identities: new Map() };
		for (const thought of history) this._addToSession(replacement, thought, false);
		for (const thought of branchThoughts) this._addToSession(replacement, thought, true);
		if (replacement.identities.size === 0) this._sessions.delete(sessionId);
		else this._sessions.set(sessionId, replacement);
	}

	public clearSession(sessionId: SessionId): void {
		this._sessions.delete(sessionId);
	}

	public clearAll(): void {
		this._sessions.clear();
	}

	private _addToSession(session: SessionReferences, thought: ThoughtData, inBranch: boolean): void {
		if (thought.id === undefined) return;
		let identity = session.identities.get(thought.id);
		if (identity === undefined) {
			identity = { copies: [], branchCopies: 0 };
			session.identities.set(thought.id, identity);
		}
		identity.copies.push(thought);
		if (inBranch) identity.branchCopies += 1;
		let candidates = session.candidatesByNumber.get(thought.thought_number);
		if (candidates === undefined) {
			candidates = { copiesById: new Map(), ambiguous: undefined };
			session.candidatesByNumber.set(thought.thought_number, candidates);
		}
		const copies = candidates.copiesById.get(thought.id) ?? 0;
		if (copies === 0) candidates.ambiguous = undefined;
		candidates.copiesById.set(thought.id, copies + 1);
	}

	private _removeNumber(
		session: SessionReferences,
		thoughtNumber: number,
		thoughtId: ThoughtId
	): void {
		const candidates = session.candidatesByNumber.get(thoughtNumber);
		const copies = candidates?.copiesById.get(thoughtId);
		if (candidates === undefined || copies === undefined) return;
		if (copies > 1) {
			candidates.copiesById.set(thoughtId, copies - 1);
			return;
		}
		candidates.copiesById.delete(thoughtId);
		candidates.ambiguous = undefined;
		if (candidates.copiesById.size === 0) session.candidatesByNumber.delete(thoughtNumber);
	}
}
