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

interface SessionReferences {
	readonly idsByNumber: Map<number, Map<ThoughtId, number>>;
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
			session = { idsByNumber: new Map(), identities: new Map() };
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
		const bucket = this._sessions.get(sessionId)?.idsByNumber.get(thoughtNumber);
		if (bucket === undefined || bucket.size === 0) return MISSING;
		if (bucket.size === 1) {
			const thoughtId = bucket.keys().next().value;
			return thoughtId === undefined ? MISSING : { kind: 'unique', thoughtId };
		}
		const thoughtIds = Object.freeze(Array.from(bucket.keys()).sort());
		return Object.freeze({ kind: 'ambiguous', thoughtIds });
	}

	/** Builds the index of one session in one pass, for a session whose retained state is replaced. */
	public replaceSession(
		sessionId: SessionId,
		history: Iterable<ThoughtData>,
		branchThoughts: Iterable<ThoughtData> = []
	): void {
		const replacement: SessionReferences = { idsByNumber: new Map(), identities: new Map() };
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
		let bucket = session.idsByNumber.get(thought.thought_number);
		if (bucket === undefined) {
			bucket = new Map();
			session.idsByNumber.set(thought.thought_number, bucket);
		}
		bucket.set(thought.id, (bucket.get(thought.id) ?? 0) + 1);
	}

	private _removeNumber(
		session: SessionReferences,
		thoughtNumber: number,
		thoughtId: ThoughtId
	): void {
		const bucket = session.idsByNumber.get(thoughtNumber);
		const count = bucket?.get(thoughtId);
		if (bucket === undefined || count === undefined) return;
		if (count > 1) bucket.set(thoughtId, count - 1);
		else bucket.delete(thoughtId);
		if (bucket.size === 0) session.idsByNumber.delete(thoughtNumber);
	}
}
