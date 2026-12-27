/**
 * EdgeStore — in-memory store for the thought DAG with per-session isolation.
 *
 * Stores directed edges between thoughts, keyed by their `id` field. Each
 * session maintains independent adjacency maps (outgoing/incoming) so that
 * edges in one session are invisible to another.
 *
 * The store is intentionally small and synchronous; it does not persist
 * anything and does not perform graph traversal. Strategy code consumes
 * `outgoing()` / `incoming()` to navigate the DAG.
 *
 * @module core/graph/EdgeStore
 */

import type { IEdgeStore, ThoughtIdLookup } from '../../contracts/interfaces.js';
import {
	asEdgeId,
	asThoughtId,
	type EdgeId,
	type SessionId,
	type ThoughtId,
} from '../../contracts/ids.js';
import { InvalidEdgeError } from '../../errors.js';
import type { Edge } from './Edge.js';

/** Finds the stored edge with the same ends and kind, reading the shorter of the two lists. */
export function findEdge(
	store: Pick<IEdgeStore, 'outgoing' | 'incoming'>,
	{ sessionId, from, to, kind }: Pick<Edge, 'sessionId' | 'from' | 'to' | 'kind'>
): Edge | undefined {
	const outgoing = store.outgoing(sessionId, from);
	const incoming = store.incoming(sessionId, to);
	return (outgoing.length < incoming.length ? outgoing : incoming).find(
		(edge) => edge.from === from && edge.to === to && edge.kind === kind
	);
}

/**
 * Per-session adjacency container.
 */
interface SessionEdges {
	readonly byId: Map<EdgeId, Edge>;
	readonly outgoing: Map<ThoughtId, Edge[]>;
	readonly incoming: Map<ThoughtId, Edge[]>;
	/** Edges added since the last prune, whose ends were never compared with what is retained. */
	unchecked: Edge[];
}

/**
 * In-memory implementation of {@link IEdgeStore}.
 *
 * Edges are stored per-session in three indexes:
 * - `byId`: edge id → edge (for `getEdge`)
 * - `outgoing`: from-id → edges sorted by `createdAt` ascending
 * - `incoming`: to-id → edges sorted by `createdAt` ascending
 *
 * @example
 * ```typescript
 * const store = new EdgeStore();
 * store.addEdge({
 *   id: generateUlid(),
 *   from: 'thought-1',
 *   to: 'thought-2',
 *   kind: 'sequence',
 *   sessionId: 's1',
 *   createdAt: Date.now(),
 * });
 * const out = store.outgoing('s1', 'thought-1');
 * ```
 */
export class EdgeStore implements IEdgeStore {
	private readonly _sessions: Map<SessionId, SessionEdges> = new Map();

	/**
	 * Add a directed edge to the store.
	 *
	 * Self-edges (`from === to`) are rejected. Identical edges
	 * (same `from`, `to`, `kind`, `sessionId`) are silently deduped — the
	 * existing edge is preserved and its id is not replaced.
	 *
	 * @param edge - The edge to add
	 * @throws {InvalidEdgeError} When `edge.from === edge.to`
	 */
	addEdge(edge: Edge): void {
		if (edge.from === edge.to) {
			throw new InvalidEdgeError(`Self-edge not allowed: from and to are the same (${edge.from})`);
		}

		const session = this._getOrCreateSession(edge.sessionId);

		// Dedupe: if an edge with the same (from, to, kind) already exists in this
		// session, silently no-op. The shorter of the two lists is enough: a new thought has few
		// edges, even when the other end is a thought that thousands of others hang on.
		if (findEdge(this, edge) !== undefined) return;

		session.byId.set(edge.id, edge);
		session.unchecked.push(edge);
		this._insertSorted(session.outgoing, edge.from, edge);
		this._insertSorted(session.incoming, edge.to, edge);
	}

	/**
	 * Retrieve a specific edge by its id, searching across all sessions.
	 *
	 * @param id - The edge's unique identifier
	 * @returns The edge, or `undefined` if not found
	 */
	getEdge(id: string): Edge | undefined {
		for (const session of this._sessions.values()) {
			const edge = session.byId.get(asEdgeId(id));
			if (edge) {
				return edge;
			}
		}
		return undefined;
	}

	/**
	 * Get all outgoing edges from a thought, sorted by `createdAt` ascending.
	 *
	 * @param sessionId - Session to query within
	 * @param from - Source thought id
	 * @returns Array of outgoing edges (empty if none / unknown session)
	 */
	outgoing(sessionId: SessionId, from: string): readonly Edge[] {
		const session = this._sessions.get(sessionId);
		if (!session) {
			return [];
		}
		return session.outgoing.get(asThoughtId(from)) ?? [];
	}

	/**
	 * Get all incoming edges to a thought, sorted by `createdAt` ascending.
	 *
	 * @param sessionId - Session to query within
	 * @param to - Target thought id
	 * @returns Array of incoming edges (empty if none / unknown session)
	 */
	incoming(sessionId: SessionId, to: string): readonly Edge[] {
		const session = this._sessions.get(sessionId);
		if (!session) {
			return [];
		}
		return session.incoming.get(asThoughtId(to)) ?? [];
	}

	/**
	 * Get all edges in a session, sorted by `createdAt` ascending.
	 *
	 * @param sessionId - Session to query
	 * @returns All edges in the session (empty if unknown session)
	 */
	edgesForSession(sessionId: SessionId): readonly Edge[] {
		const session = this._sessions.get(sessionId);
		if (!session) {
			return [];
		}
		return Array.from(session.byId.values()).sort((a, b) => a.createdAt - b.createdAt);
	}

	/**
	 * Remove edges that hang on a thought which is no longer retained, and branch edges whose
	 * target no branch holds any more. The other edges stay where they are.
	 *
	 * @param sessionId - Session whose edges should be pruned
	 * @param retainedThoughtIds - Tells whether history or a branch retains a thought
	 * @param retainedBranchThoughtIds - Tells whether a branch retains a thought
	 * @param droppedThoughtIds - Every thought that lost a copy since the last prune. Then only their
	 * edges and those added since that prune are checked; every edge if omitted
	 * @returns The exact number of removed edges
	 */
	pruneSession(
		sessionId: SessionId,
		retainedThoughtIds: ThoughtIdLookup,
		retainedBranchThoughtIds?: ThoughtIdLookup,
		droppedThoughtIds?: Iterable<ThoughtId>
	): number {
		const session = this._sessions.get(sessionId);
		if (!session) {
			return 0;
		}

		const before = session.byId.size;
		const check = (edges: readonly Edge[]): void => {
			for (const edge of edges) {
				const { from, to, kind } = edge;
				const retained =
					retainedThoughtIds.has(from) &&
					retainedThoughtIds.has(to) &&
					(kind !== 'branch' || (retainedBranchThoughtIds?.has(to) ?? true));
				if (!retained) this._removeEdge(session, edge);
			}
		};
		if (droppedThoughtIds === undefined) check([...session.byId.values()]);
		else check(session.unchecked);
		session.unchecked = [];
		for (const thoughtId of droppedThoughtIds ?? []) {
			const outgoing = session.outgoing.get(thoughtId) ?? [];
			const incoming = session.incoming.get(thoughtId) ?? [];
			if (!retainedThoughtIds.has(thoughtId)) {
				// All of its edges go, so its two lists need no removal one by one.
				session.outgoing.delete(thoughtId);
				session.incoming.delete(thoughtId);
			}
			check([...outgoing, ...incoming]);
		}
		if (session.byId.size === 0) {
			this._sessions.delete(sessionId);
		}
		return before - session.byId.size;
	}

	/**
	 * Clear all edges for a specific session. Other sessions are unaffected.
	 *
	 * @param sessionId - Session to clear
	 */
	clearSession(sessionId: SessionId): void {
		this._sessions.delete(sessionId);
	}

	clearAll(): void {
		this._sessions.clear();
	}

	/**
	 * Count edges, optionally scoped to one session.
	 *
	 * @param sessionId - If provided, count only that session's edges
	 * @returns Total edge count
	 */
	size(sessionId?: SessionId): number {
		if (sessionId !== undefined) {
			const session = this._sessions.get(sessionId);
			return session ? session.byId.size : 0;
		}
		let total = 0;
		for (const session of this._sessions.values()) {
			total += session.byId.size;
		}
		return total;
	}

	/**
	 * Get an existing session container or create a new empty one.
	 */
	private _getOrCreateSession(sessionId: SessionId): SessionEdges {
		let session = this._sessions.get(sessionId);
		if (!session) {
			session = {
				byId: new Map<EdgeId, Edge>(),
				outgoing: new Map<ThoughtId, Edge[]>(),
				incoming: new Map<ThoughtId, Edge[]>(),
				unchecked: [],
			};
			this._sessions.set(sessionId, session);
		}
		return session;
	}

	/** Takes one edge out of every index and drops lists that become empty. */
	private _removeEdge(session: SessionEdges, edge: Edge): void {
		session.byId.delete(edge.id);
		for (const [index, thoughtId] of [
			[session.outgoing, edge.from],
			[session.incoming, edge.to],
		] as const) {
			const bucket = index.get(thoughtId);
			if (bucket === undefined) continue;
			if (bucket.length > 1) bucket.splice(bucket.indexOf(edge), 1);
			else index.delete(thoughtId);
		}
	}

	/**
	 * Insert an edge into an adjacency bucket, maintaining ascending
	 * `createdAt` order. Uses binary search to keep insertion at O(log n).
	 */
	private _insertSorted<K>(index: Map<K, Edge[]>, key: K, edge: Edge): void {
		let bucket = index.get(key);
		if (!bucket) {
			bucket = [];
			index.set(key, bucket);
		}

		// A new edge is normally the newest. Otherwise, binary search for the insertion index.
		let hi = bucket.length;
		let lo = hi > 0 && bucket[hi - 1]!.createdAt <= edge.createdAt ? hi : 0;
		while (lo < hi) {
			const mid = (lo + hi) >>> 1;
			if (bucket[mid]!.createdAt <= edge.createdAt) {
				lo = mid + 1;
			} else {
				hi = mid;
			}
		}
		bucket.splice(lo, 0, edge);
	}
}
