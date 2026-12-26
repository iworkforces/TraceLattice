import { existsSync } from 'node:fs';
import { mkdir } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import type {
	PersistedSessionRecord,
	PersistenceConfig,
	PersistenceBackend,
	PersistenceRestoreRead,
} from '../contracts/PersistenceBackend.js';
import { asSessionId, type BranchId, type SessionId, type ThoughtId } from '../contracts/ids.js';
import type { Summary } from '../core/compression/Summary.js';
import type { Edge } from '../core/graph/Edge.js';
import type { ThoughtData } from '../core/thought.js';
import { PersistenceCorruptionError } from '../errors.js';
import type { SqliteDatabase } from './SqliteDriver.js';
import { loadSqliteDatabaseConstructor, type SqliteDriverRuntime } from './SqliteDriverLoader.js';
import { enableSqliteWal, runSqliteReadTransaction, runSqliteTransaction } from './SqliteDriver.js';
import {
	decodeEdgeRow,
	decodeSummaryRow,
	decodeThoughtRow,
	numberField,
	stringField,
} from './SqlitePayload.js';
import { PersistenceTimer, type PersistenceBackendServices } from './PersistenceTimer.js';
import {
	assertBranchScope,
	assertEdgeScopes,
	assertPersistableThoughtCollections,
	assertPersistableThoughts,
	assertSummaryScopes,
	assertThoughtScope,
	compareCodePoint,
	parsePersistenceBranchId,
} from '../core/PersistenceScope.js';
import { initializeOrValidateSqliteV2 } from './SqliteSchemaV2.js';
import { SqliteThoughtState } from './SqliteThoughtState.js';
import {
	retractedIds,
	stageBacktrackPersistence,
	stageBranchPersistence,
	withRetractions,
	type PersistedBranchSnapshot,
	type StagedThoughtState,
} from '../core/BacktrackPersistence.js';

type SqliteOptions = PersistenceConfig['options'] & PersistenceBackendServices;

type ThoughtRows = {
	readonly history: ThoughtData[];
	readonly branches: Map<BranchId, ThoughtData[]>;
};

/** SQLite creates a missing file but not its directory. A `file:` URI is left to the driver. */
async function createDatabaseDirectory(dbPath: string): Promise<void> {
	const filename = dbPath.trim();
	if (filename === '' || filename === ':memory:' || filename.startsWith('file:')) return;
	await mkdir(dirname(filename), { recursive: true });
}

function closeFailedStart(database: SqliteDatabase): unknown[] {
	try {
		database.close();
		return [];
	} catch (error) {
		return [error];
	}
}

/** Sessions whose thoughts stay in memory between saves: as many as a server keeps live. */
const MAX_KEPT_STATES = 100;

export class SqlitePersistence implements PersistenceBackend {
	// In the order of their last save. Valid while `data_version` still has this value, so while no
	// other connection has committed.
	private readonly _keptStates = new Map<SessionId, SqliteThoughtState>();
	private _keptVersion: number | undefined;

	private constructor(
		private readonly _db: SqliteDatabase,
		private readonly _sourcePath: string,
		private readonly _maxHistorySize: number,
		private readonly _persistBranches: boolean,
		private readonly _timer: PersistenceTimer
	) {}

	/**
	 * Opens the backend on a connection of the caller. Only the backend may write through it: SQLite
	 * reports commits of other connections, but not those of the same one.
	 */
	public static createWithDatabase(
		database: SqliteDatabase,
		options: SqliteOptions = {},
		sourcePath = '<structural-sqlite>'
	): SqlitePersistence {
		initializeOrValidateSqliteV2(database, sourcePath);
		return new SqlitePersistence(
			database,
			sourcePath,
			options?.maxHistorySize ?? 10000,
			options?.persistBranches ?? true,
			new PersistenceTimer(options)
		);
	}

	public static async create(
		options?: SqliteOptions,
		runtime?: SqliteDriverRuntime
	): Promise<SqlitePersistence> {
		const defaultDataDir = existsSync('.claude/data')
			? '.claude/data'
			: join(homedir(), '.claude/data');
		const dbPath = options?.dbPath ?? join(defaultDataDir, 'history.db');
		const Database = await loadSqliteDatabaseConstructor(dbPath, runtime);
		await createDatabaseDirectory(dbPath);
		const database = new Database(dbPath);
		try {
			database.pragma('busy_timeout = 5000');
			// Validation comes before the journal mode, so a rejected file keeps its own.
			const persistence = SqlitePersistence.createWithDatabase(database, options, dbPath);
			if (options?.enableWAL !== false) enableSqliteWal(database);
			database.pragma('synchronous = NORMAL');
			database.pragma('foreign_keys = ON');
			database.pragma('cache_size = -64000');
			database.pragma('temp_store = MEMORY');
			return persistence;
		} catch (error) {
			const closeErrors = closeFailedStart(database);
			if (closeErrors.length === 0) throw error;
			throw new AggregateError(
				[error, ...closeErrors],
				'SQLite startup failed and closing the database also failed',
				{ cause: error }
			);
		}
	}

	public async saveThoughtForSession(sessionId: SessionId, thought: ThoughtData): Promise<void> {
		const validatedSessionId = asSessionId(sessionId);
		assertThoughtScope('saveThoughtForSession', validatedSessionId, thought);
		await this._timer.time('save_thought', () => this._saveThought(validatedSessionId, thought));
	}

	public async saveBacktrackForSession(
		sessionId: SessionId,
		thought: ThoughtData,
		targetThoughtId: ThoughtId
	): Promise<void> {
		const validatedSessionId = asSessionId(sessionId);
		await this._timer.time('save_backtrack', () =>
			this._saveThoughts(runSqliteTransaction, validatedSessionId, (state) => {
				const staged = stageBacktrackPersistence(
					validatedSessionId,
					state.history,
					state.branchSnapshots,
					thought,
					targetThoughtId,
					this._maxHistorySize
				);
				this._rewriteThoughts(validatedSessionId, staged);
				const next = state.rewritten(staged);
				return () => next;
			})
		);
	}

	private _rewriteThoughts(sessionId: SessionId, { history, branches }: StagedThoughtState): void {
		this._db.prepare('DELETE FROM thoughts WHERE session_id = ?').run(sessionId);
		const insertThought = this._db.prepare('INSERT INTO thoughts (session_id, data) VALUES (?, ?)');
		for (const thought of history) insertThought.run(sessionId, JSON.stringify(thought));
		this._replaceBranches(sessionId, branches);
	}

	private _replaceBranches(
		sessionId: SessionId,
		branches: readonly PersistedBranchSnapshot[]
	): void {
		const replace = this._db.prepare(
			'INSERT OR REPLACE INTO branches (session_id, branch_id, data) VALUES (?, ?, ?)'
		);
		for (const { branchId, thoughts } of branches) {
			replace.run(sessionId, branchId, JSON.stringify(thoughts));
		}
	}

	private _saveThought(sessionId: SessionId, thought: ThoughtData): void {
		this._saveThoughts(runSqliteTransaction, sessionId, (state) => {
			assertPersistableThoughtCollections(
				[
					{ sessionId, thoughts: [...state.historySharingId(thought), thought] },
					{ sessionId, thoughts: state.sharingIds([thought]) },
				],
				this._sourcePath
			);
			this._db
				.prepare('INSERT INTO thoughts (session_id, data) VALUES (?, ?)')
				.run(sessionId, JSON.stringify(thought));
			const dropped = this._trimHistory(sessionId);
			const stored = state.readBack([thought]);
			return () => stored && state.appendHistory(stored, dropped);
		});
	}

	/** Deletes the oldest thoughts beyond the history limit and returns how many there were. */
	private _trimHistory(sessionId: SessionId): number {
		if (this._maxHistorySize <= 0) return 0;
		const countRow = this._db
			.prepare('SELECT COUNT(*) AS count FROM thoughts WHERE session_id = ?')
			.get(sessionId);
		const excess =
			numberField(countRow, 'count', `${this._sourcePath}:thought-count`) - this._maxHistorySize;
		if (excess <= 0) return 0;
		this._db
			.prepare(
				'DELETE FROM thoughts WHERE id IN (SELECT id FROM thoughts WHERE session_id = ? ORDER BY id ASC LIMIT ?)'
			)
			.run(sessionId, excess);
		return excess;
	}

	public async loadHistoryForSession(sessionId: SessionId): Promise<ThoughtData[]> {
		const validatedSessionId = asSessionId(sessionId);
		return await this._timer.time('load_history', () =>
			runSqliteReadTransaction(this._db, () => this._loadThoughtRows(validatedSessionId).history)
		);
	}

	public async saveBranchForSession(
		sessionId: SessionId,
		branchId: BranchId,
		thoughts: readonly ThoughtData[]
	): Promise<void> {
		const validatedSessionId = asSessionId(sessionId);
		const validatedBranchId = parsePersistenceBranchId(branchId, `${this._sourcePath}:branches`);
		assertBranchScope('saveBranchForSession', validatedSessionId, validatedBranchId, thoughts);
		await this._timer.time('save_branch', () =>
			this._saveBranch(validatedSessionId, validatedBranchId, thoughts)
		);
	}

	private _saveBranch(
		sessionId: SessionId,
		branchId: BranchId,
		thoughts: readonly ThoughtData[]
	): void {
		assertPersistableThoughts(thoughts, `${this._sourcePath}:branch:${branchId}`);
		const retracted = retractedIds(thoughts);
		/** Whether other stored copies have to take over a retraction of the saved branch. */
		const validate = (state: SqliteThoughtState): boolean => {
			const stored = state.sharingIds(thoughts, branchId);
			const corrected = withRetractions(stored, retracted);
			assertPersistableThoughtCollections(
				[
					{ sessionId, thoughts: corrected },
					{ sessionId, thoughts },
				],
				this._sourcePath
			);
			return corrected !== stored;
		};
		if (!this._persistBranches) {
			this._saveThoughts(runSqliteReadTransaction, sessionId, (state) => {
				validate(state);
				return () => state;
			});
			return;
		}
		const save = (state: SqliteThoughtState) => {
			const saved = { branchId, thoughts };
			if (validate(state)) {
				const staged = stageBranchPersistence(state.history, state.branchSnapshots, saved);
				this._rewriteThoughts(sessionId, staged);
				const next = state.rewritten(staged);
				return () => next;
			}
			this._replaceBranches(sessionId, [saved]);
			const stored = state.readBack(thoughts);
			return () => stored && state.replaceBranch(branchId, stored);
		};
		this._saveThoughts(runSqliteTransaction, sessionId, save, branchId);
	}

	public async deleteBranchForSession(sessionId: SessionId, branchId: BranchId): Promise<void> {
		if (!this._persistBranches) return;
		const validatedSessionId = asSessionId(sessionId);
		const validatedBranchId = parsePersistenceBranchId(branchId, `${this._sourcePath}:branches`);
		await this._timer.time('delete_branch', () => {
			runSqliteTransaction(this._db, () => {
				this._db
					.prepare('DELETE FROM branches WHERE session_id = ? AND branch_id = ?')
					.run(validatedSessionId, validatedBranchId);
			});
			const kept = this._keptStates.get(validatedSessionId);
			this._keepState(validatedSessionId, kept?.removeBranch(validatedBranchId));
		});
	}

	public async loadBranchForSession(
		sessionId: SessionId,
		branchId: BranchId
	): Promise<ThoughtData[] | undefined> {
		if (!this._persistBranches) return undefined;
		const validatedSessionId = asSessionId(sessionId);
		const validatedBranchId = parsePersistenceBranchId(branchId, `${this._sourcePath}:branches`);
		return await this._timer.time('load_branch', () =>
			runSqliteReadTransaction(this._db, () =>
				this._loadThoughtRows(validatedSessionId).branches.get(validatedBranchId)
			)
		);
	}

	public async listBranchesForSession(sessionId: SessionId): Promise<BranchId[]> {
		if (!this._persistBranches) return [];
		const validatedSessionId = asSessionId(sessionId);
		return await this._timer.time('list_branches', () =>
			this._db
				.prepare('SELECT branch_id FROM branches WHERE session_id = ? ORDER BY branch_id ASC')
				.all(validatedSessionId)
				.map((row) =>
					parsePersistenceBranchId(
						stringField(row, 'branch_id', this._sourcePath),
						this._sourcePath
					)
				)
		);
	}

	public async listSessions(): Promise<SessionId[]> {
		return await this._timer.time('list_sessions', () => this._selectSessionIds());
	}

	public async loadAllSessionsForRestore(): Promise<PersistenceRestoreRead> {
		return await this._timer.time('load_restore', () =>
			runSqliteReadTransaction(this._db, () => ({
				sessions: this._selectSessionIds().map((sessionId) => this._restoreRecord(sessionId)),
			}))
		);
	}

	private _selectSessionIds(): SessionId[] {
		return this._db
			.prepare(
				'SELECT session_id FROM thoughts UNION SELECT session_id FROM branches UNION SELECT session_id FROM edges UNION SELECT session_id FROM summaries'
			)
			.all()
			.map((row) => asSessionId(stringField(row, 'session_id', this._sourcePath)))
			.sort(compareCodePoint);
	}

	private _restoreRecord(sessionId: SessionId): PersistedSessionRecord {
		const rows = this._loadThoughtRows(sessionId);
		return {
			sessionId,
			history: rows.history,
			branches: this._persistBranches
				? [...rows.branches]
						.map(([branchId, thoughts]) => ({ branchId, thoughts }))
						.sort((left, right) => compareCodePoint(left.branchId, right.branchId))
				: [],
			edges: this._selectEdges(sessionId),
			summaries: this._selectSummaries(sessionId),
		};
	}

	public async clearAll(): Promise<void> {
		await this._timer.time('clear_all', () => {
			runSqliteTransaction(this._db, () => {
				for (const table of ['thoughts', 'branches', 'edges', 'summaries'])
					this._db.exec(`DELETE FROM ${table}`);
			});
			this._keptStates.clear();
		});
	}

	public async clearSession(sessionId: SessionId): Promise<void> {
		const validatedSessionId = asSessionId(sessionId);
		await this._timer.time('clear_session', () => {
			runSqliteTransaction(this._db, () => {
				for (const table of ['thoughts', 'branches', 'edges', 'summaries']) {
					this._db.prepare(`DELETE FROM ${table} WHERE session_id = ?`).run(validatedSessionId);
				}
			});
			this._keptStates.delete(validatedSessionId);
		});
	}

	public async saveEdges(sessionId: SessionId, edges: readonly Edge[]): Promise<void> {
		const validatedSessionId = asSessionId(sessionId);
		assertEdgeScopes(validatedSessionId, edges);
		await this._timer.time('save_edges', () =>
			runSqliteTransaction(this._db, () => {
				this._db.prepare('DELETE FROM edges WHERE session_id = ?').run(validatedSessionId);
				const insert = this._db.prepare(
					'INSERT INTO edges (id, session_id, from_id, to_id, kind, created_at, metadata) VALUES (?, ?, ?, ?, ?, ?, ?)'
				);
				for (const edge of edges)
					insert.run(
						edge.id,
						edge.sessionId,
						edge.from,
						edge.to,
						edge.kind,
						edge.createdAt,
						edge.metadata === undefined ? null : JSON.stringify(edge.metadata)
					);
			})
		);
	}

	public async loadEdges(sessionId: SessionId): Promise<Edge[]> {
		const validatedSessionId = asSessionId(sessionId);
		return await this._timer.time('load_edges', () => this._selectEdges(validatedSessionId));
	}

	private _selectEdges(sessionId: SessionId): Edge[] {
		return this._db
			.prepare(
				'SELECT id, session_id, from_id, to_id, kind, created_at, metadata FROM edges WHERE session_id = ? ORDER BY created_at ASC, id ASC'
			)
			.all(sessionId)
			.map((row, index) => decodeEdgeRow(row, `${this._sourcePath}:edges:${index}`));
	}

	public async saveSummaries(sessionId: SessionId, summaries: readonly Summary[]): Promise<void> {
		const validatedSessionId = asSessionId(sessionId);
		assertSummaryScopes(validatedSessionId, summaries);
		await this._timer.time('save_summaries', () =>
			runSqliteTransaction(this._db, () => {
				this._db.prepare('DELETE FROM summaries WHERE session_id = ?').run(validatedSessionId);
				const insert = this._db.prepare(
					'INSERT INTO summaries (id, session_id, branch_id, root_thought_id, covered_ids, covered_range_start, covered_range_end, topics, aggregate_confidence, created_at, meta) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
				);
				for (const summary of summaries)
					insert.run(
						summary.id,
						summary.sessionId,
						summary.branchId ?? null,
						summary.rootThoughtId,
						JSON.stringify(summary.coveredIds),
						summary.coveredRange[0],
						summary.coveredRange[1],
						JSON.stringify(summary.topics),
						summary.aggregateConfidence,
						summary.createdAt,
						summary.meta === undefined ? null : JSON.stringify(summary.meta)
					);
			})
		);
	}

	public async loadSummaries(sessionId: SessionId): Promise<Summary[]> {
		const validatedSessionId = asSessionId(sessionId);
		return await this._timer.time('load_summaries', () =>
			this._selectSummaries(validatedSessionId)
		);
	}

	private _selectSummaries(sessionId: SessionId): Summary[] {
		return this._db
			.prepare(
				'SELECT id, session_id, branch_id, root_thought_id, covered_ids, covered_range_start, covered_range_end, topics, aggregate_confidence, created_at, meta FROM summaries WHERE session_id = ? ORDER BY created_at ASC, id ASC'
			)
			.all(sessionId)
			.map((row, index) => decodeSummaryRow(row, `${this._sourcePath}:summaries:${index}`));
	}

	public async healthy(): Promise<boolean> {
		try {
			await this._timer.time('health_check', () => this._db.prepare('SELECT 1').get());
			return true;
		} catch (error) {
			if (error instanceof Error) return false;
			throw error;
		}
	}

	public async close(): Promise<void> {
		this._keptStates.clear();
		this._db.close();
	}

	public getStats(): {
		readonly thoughtCount: number;
		readonly branchCount: number;
		readonly dbSize: number;
	} {
		const thoughtCount = numberField(
			this._db.prepare('SELECT COUNT(*) AS count FROM thoughts').get(),
			'count',
			this._sourcePath
		);
		const branchCount = numberField(
			this._db.prepare('SELECT COUNT(*) AS count FROM branches').get(),
			'count',
			this._sourcePath
		);
		return { thoughtCount, branchCount: this._persistBranches ? branchCount : 0, dbSize: 0 };
	}

	/**
	 * Runs `save` in a transaction on the validated thoughts of its session. `save` returns a
	 * function that gives the stored thoughts after the commit, or undefined when the next save has
	 * to read them. It runs only once the transaction is committed, so a failure changes nothing.
	 */
	private _saveThoughts(
		transaction: typeof runSqliteTransaction,
		sessionId: SessionId,
		save: (state: SqliteThoughtState) => () => SqliteThoughtState | undefined,
		replacedBranch?: BranchId
	): void {
		const committedState = transaction(this._db, () =>
			save(this._keptState(sessionId) ?? this._loadState(sessionId, replacedBranch))
		);
		this._keepState(sessionId, committedState());
	}

	/**
	 * The state kept from an earlier save, unless another connection has committed since. The
	 * version is read inside the transaction, because a commit could slip in before it otherwise.
	 */
	private _keptState(sessionId: SessionId): SqliteThoughtState | undefined {
		const rows = this._db.pragma('data_version');
		const version = numberField(
			Array.isArray(rows) ? rows[0] : undefined,
			'data_version',
			this._sourcePath
		);
		if (version !== this._keptVersion) {
			this._keptStates.clear();
			this._keptVersion = version;
		}
		return this._keptStates.get(sessionId);
	}

	private _keepState(sessionId: SessionId, state: SqliteThoughtState | undefined): void {
		this._keptStates.delete(sessionId);
		if (state === undefined || state.isEmpty) return;
		this._keptStates.set(sessionId, state);
		const [leastRecent] = this._keptStates.keys();
		if (leastRecent === undefined || this._keptStates.size <= MAX_KEPT_STATES) return;
		this._keptStates.delete(leastRecent);
	}

	private _loadState(sessionId: SessionId, replacedBranch?: BranchId): SqliteThoughtState {
		const { history, branches } = this._loadThoughtRows(sessionId, replacedBranch);
		return new SqliteThoughtState(history, branches);
	}

	/** Reads and validates a session. The row of `replacedBranch` has to decode, but is left out. */
	private _loadThoughtRows(sessionId: SessionId, replacedBranch?: BranchId): ThoughtRows {
		const history = this.loadHistoryRows(sessionId);
		for (const thought of history) {
			assertThoughtScope('saveThoughtForSession', sessionId, thought);
		}
		const branches = new Map<BranchId, ThoughtData[]>();
		for (const row of this._db
			.prepare('SELECT branch_id, data FROM branches WHERE session_id = ?')
			.all(sessionId)) {
			const branchId = parsePersistenceBranchId(
				stringField(row, 'branch_id', this._sourcePath),
				this._sourcePath
			);
			const data = stringField(row, 'data', this._sourcePath);
			let values: unknown;
			try {
				values = JSON.parse(data);
			} catch (error) {
				throw new PersistenceCorruptionError(this._sourcePath, error);
			}
			if (!Array.isArray(values))
				throw new PersistenceCorruptionError(
					this._sourcePath,
					new TypeError('branch data is not an array')
				);
			const thoughts = values.map((value, index) =>
				decodeThoughtRow(
					{ data: JSON.stringify(value) },
					`${this._sourcePath}:branch:${sessionId}:${branchId}:${index}`
				)
			);
			assertBranchScope('saveBranchForSession', sessionId, branchId, thoughts);
			if (branchId !== replacedBranch) branches.set(branchId, thoughts);
		}
		assertPersistableThoughtCollections(
			[history, ...branches.values()].map((thoughts) => ({ sessionId, thoughts })),
			this._sourcePath
		);
		return { history, branches };
	}

	private loadHistoryRows(sessionId: SessionId): ThoughtData[] {
		return this._db
			.prepare('SELECT data FROM thoughts WHERE session_id = ? ORDER BY id ASC')
			.all(sessionId)
			.map((row) => decodeThoughtRow(row, this._sourcePath));
	}
}
