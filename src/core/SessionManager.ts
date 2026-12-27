/**
 * Deterministic session cleanup candidate policy and periodic timer.
 *
 * @module SessionManager
 */

import { isOneOffOwner } from '../context/RequestContext.js';
import type { SessionId } from '../contracts/ids.js';
import { NullLogger } from '../logger/NullLogger.js';
import type { Logger } from '../logger/StructuredLogger.js';

/** Minimal session facts needed by capacity and TTL policy. */
export interface SessionLike {
	readonly lastAccessedAt: number;
	readonly owner?: string;
	readonly provenance?: 'restored';
}

/** Determines whether a candidate can be removed at this instant. */
export type SessionEligibility<S extends SessionLike> = (
	sessionId: SessionId,
	session: S
) => boolean;

/** Configuration options for {@link SessionManager}. */
export interface SessionManagerConfig {
	readonly sessionTtlMs: number;
	readonly cleanupIntervalMs: number;
	readonly getMaxSessions: () => number;
	readonly maxSessionsPerOwner?: number;
	readonly logger?: Logger;
}

/** Room for one session that a running reset has yet to install. */
export interface HeldSlot {
	readonly owner: string | undefined;
}

/** Stands for all owners that exist for one request. */
const ONE_OFF_CLIENT = Symbol('one-off owners');

/** Whom a session counts for in the quota per owner. */
type Client = string | typeof ONE_OFF_CLIENT | undefined;

function clientOf(owner: string | undefined): Client {
	return isOneOffOwner(owner) ? ONE_OFF_CLIENT : owner;
}

/** One counted live session as capacity sees it. */
type Occupant = { readonly client: Client; readonly eligible: boolean };

type Candidate<S extends SessionLike> = {
	readonly sessionId: SessionId;
	readonly session: S;
	readonly insertionOrder: number;
};

/**
 * Produces complete candidate sets but never mutates the caller-owned session map.
 *
 * @example
 * ```ts
 * const victims = manager.planProspectiveAdmission(sessions, owner, lifecycle.isIdle);
 * ```
 */
export class SessionManager<S extends SessionLike> {
	private readonly _sessionTtlMs: number;
	private readonly _cleanupIntervalMs: number;
	private readonly _getMaxSessions: () => number;
	private readonly _maxSessionsPerOwner: number;
	private readonly _logger: Logger;
	private readonly _heldSlots = new Set<HeldSlot>();
	private _cleanupTimer: ReturnType<typeof setInterval> | null = null;

	public constructor(config: SessionManagerConfig) {
		this._sessionTtlMs = config.sessionTtlMs;
		this._cleanupIntervalMs = config.cleanupIntervalMs;
		this._getMaxSessions = config.getMaxSessions;
		this._maxSessionsPerOwner = config.maxSessionsPerOwner ?? 50;
		this._logger = config.logger ?? new NullLogger();
	}

	/** @returns The periodic cleanup timer, when active. */
	public get timer(): ReturnType<typeof setInterval> | null {
		return this._cleanupTimer;
	}

	/**
	 * Starts periodic TTL candidate cleanup and observes every asynchronous rejection. Each tick
	 * also hands `cleanup` the `retryCandidates`, which need not be stale.
	 */
	public startCleanupTimer(
		sessions: Map<SessionId, S>,
		isEligible: SessionEligibility<S>,
		cleanup: (sessionIds: readonly SessionId[]) => Promise<void>,
		retryCandidates: () => readonly SessionId[] = () => []
	): void {
		if (this._cleanupTimer !== null) return;
		this._cleanupTimer = setInterval(() => {
			const candidates = [
				...this.staleSessionCandidates(sessions, isEligible),
				...retryCandidates(),
			];
			if (candidates.length === 0) return;
			void Promise.resolve()
				.then(() => cleanup(candidates))
				.catch((error: unknown) => {
					this._logger.error('Session cleanup failed', { error });
				});
		}, this._cleanupIntervalMs);
		if (typeof this._cleanupTimer === 'object' && 'unref' in this._cleanupTimer) {
			this._cleanupTimer.unref();
		}
	}

	/** Stops the periodic cleanup timer. */
	public stopCleanupTimer(): void {
		if (this._cleanupTimer === null) return;
		clearInterval(this._cleanupTimer);
		this._cleanupTimer = null;
	}

	/**
	 * Plans the complete victim union required before admitting one prospective session.
	 *
	 * Owner quota need is selected first. Those victims also satisfy global need, then
	 * globally eligible alternatives fill any remainder: sessions of one-off owners, which nobody can
	 * reach any more, before all others, each oldest first. `undefined` means no
	 * complete eligible set exists, or that the admission would leave no room for a held slot; the
	 * input map is never modified.
	 *
	 * @param staysEligible - Whether the new session can itself be evicted for a held slot. False
	 * for a session that starts with work in progress.
	 */
	public planProspectiveAdmission(
		sessions: ReadonlyMap<SessionId, S>,
		owner: string | undefined,
		isEligible: SessionEligibility<S>,
		staysEligible = false
	): readonly SessionId[] | undefined {
		const live = this._orderedLiveCandidates(sessions);
		const selected: Candidate<S>[] = [];
		const client = clientOf(owner);
		if (client !== undefined) {
			const owned = live.filter((candidate) => clientOf(candidate.session.owner) === client);
			const ownerNeed = Math.max(0, owned.length + 1 - this._maxSessionsPerOwner);
			selected.push(
				...owned
					.filter((candidate) => isEligible(candidate.sessionId, candidate.session))
					.slice(0, ownerNeed)
			);
			if (selected.length < ownerNeed) return undefined;
		}

		const globalNeed = Math.max(0, live.length + 1 - this._getMaxSessions());
		const remainingNeed = Math.max(0, globalNeed - selected.length);
		const selectedIds = new Set(selected.map((candidate) => candidate.sessionId));
		const alternatives = live
			.filter(
				(candidate) =>
					!selectedIds.has(candidate.sessionId) &&
					isEligible(candidate.sessionId, candidate.session)
			)
			.sort(
				(left, right) =>
					Number(isOneOffOwner(right.session.owner)) - Number(isOneOffOwner(left.session.owner))
			);
		if (alternatives.length < remainingNeed) return undefined;
		selected.push(...alternatives.slice(0, remainingNeed));
		if (this._heldSlots.size > 0) {
			const victims = new Set(selected);
			const occupants: Occupant[] = live
				.filter((candidate) => !victims.has(candidate))
				.map((candidate) => this._occupant(candidate, isEligible));
			occupants.push({ client, eligible: staysEligible });
			if (!this._slotsFit(occupants, this._heldSlots)) return undefined;
		}
		return selected.map((candidate) => candidate.sessionId);
	}

	/** Number of slots held by running resets. */
	public get heldSlotCount(): number {
		return this._heldSlots.size;
	}

	/**
	 * Holds room for one session of `owner` until it is released. Nothing is evicted yet: planning
	 * only admits what leaves enough eligible sessions to evict for every held slot.
	 *
	 * @returns The slot, or `undefined` when the eligible sessions cannot make room for it.
	 */
	public holdSlot(
		sessions: ReadonlyMap<SessionId, S>,
		owner: string | undefined,
		isEligible: SessionEligibility<S>
	): HeldSlot | undefined {
		const slot: HeldSlot = { owner };
		const occupants = this._occupants(sessions, isEligible);
		if (!this._slotsFit(occupants, new Set([...this._heldSlots, slot]))) return undefined;
		this._heldSlots.add(slot);
		return slot;
	}

	/** Gives a held slot back; a slot that was already released is ignored. */
	public releaseSlot(slot: HeldSlot): void {
		this._heldSlots.delete(slot);
	}

	/** Gives every held slot back. */
	public releaseAllSlots(): void {
		this._heldSlots.clear();
	}

	/** @returns Whether evicting eligible sessions can still make room for every held slot. */
	public heldSlotsFit(
		sessions: ReadonlyMap<SessionId, S>,
		isEligible: SessionEligibility<S>
	): boolean {
		return this._slotsFit(this._occupants(sessions, isEligible), this._heldSlots);
	}

	/** Returns stable oldest-first TTL candidates under the same eligibility rules. */
	public staleSessionCandidates(
		sessions: ReadonlyMap<SessionId, S>,
		isEligible: SessionEligibility<S>,
		now: number = Date.now()
	): readonly SessionId[] {
		return this._orderedLiveCandidates(sessions)
			.filter(
				(candidate) =>
					now - candidate.session.lastAccessedAt > this._sessionTtlMs &&
					isEligible(candidate.sessionId, candidate.session)
			)
			.map((candidate) => candidate.sessionId);
	}

	private _occupants(
		sessions: ReadonlyMap<SessionId, S>,
		isEligible: SessionEligibility<S>
	): readonly Occupant[] {
		return this._orderedLiveCandidates(sessions).map((candidate) =>
			this._occupant(candidate, isEligible)
		);
	}

	private _occupant(candidate: Candidate<S>, isEligible: SessionEligibility<S>): Occupant {
		return {
			client: clientOf(candidate.session.owner),
			eligible: isEligible(candidate.sessionId, candidate.session),
		};
	}

	/**
	 * Checks every owner quota and the global limit with all `slots` installed. Evicting any
	 * eligible session lowers need and supply alike, so the order of evictions does not matter.
	 */
	private _slotsFit(occupants: readonly Occupant[], slots: ReadonlySet<HeldSlot>): boolean {
		const heldByClient = new Map<Client, number>();
		for (const { owner } of slots) {
			const client = clientOf(owner);
			if (client !== undefined) heldByClient.set(client, (heldByClient.get(client) ?? 0) + 1);
		}
		for (const [client, held] of heldByClient) {
			const owned = occupants.filter((occupant) => occupant.client === client);
			const need = owned.length + held - this._maxSessionsPerOwner;
			if (owned.filter((occupant) => occupant.eligible).length < need) return false;
		}
		const globalNeed = occupants.length + slots.size - this._getMaxSessions();
		return occupants.filter((occupant) => occupant.eligible).length >= globalNeed;
	}

	private _orderedLiveCandidates(sessions: ReadonlyMap<SessionId, S>): Candidate<S>[] {
		const candidates: Candidate<S>[] = [];
		let insertionOrder = 0;
		for (const [sessionId, session] of sessions) {
			if (session.provenance !== 'restored') {
				candidates.push({ sessionId, session, insertionOrder });
			}
			insertionOrder += 1;
		}
		return candidates.sort(
			(left, right) =>
				left.session.lastAccessedAt - right.session.lastAccessedAt ||
				left.insertionOrder - right.insertionOrder
		);
	}
}
