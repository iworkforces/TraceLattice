# PERSISTENCE MODULE

**Updated:** 2026-09-22
**Parent:** ../AGENTS.md

## OVERVIEW

Dumb session-scoped sinks. Buffering, flush and the rules shared with the restore (`BacktrackPersistence.ts`, `PersistenceScope.ts`, `PersistenceErrors.ts`) live in `src/core/`. Contract is `src/contracts/PersistenceBackend.ts`.

## STRUCTURE

```
persistence/
├── PersistenceFactory.ts     # file | sqlite | memory, or null when disabled
├── MemoryPersistence.ts
├── FilePersistence.ts + FileWriter + FileSnapshotV2 + types/validation
├── SqlitePersistence.ts + SqliteDriver + SqliteSchemaV2 + SqliteSnapshotWriter
├── SqliteThoughtState.ts     # validated thoughts of one session, kept between SQLite saves
├── BunSqliteDriver.ts        # Bun adapter for the shared SQLite driver contract
├── SqliteDriverLoader.ts     # runtime selection; no driver fallback
├── bun-sqlite.d.ts           # local ambient declaration, no Bun globals required
├── PersistenceTimer.ts       # call time histogram shared by the three backends
└── PersistenceCodec.ts       # JSON of rows and records, parsed against the schemas
```

## BACKENDS

| Backend   | Storage                           | Notes                                                                                                                     |
| --------- | --------------------------------- | ------------------------------------------------------------------------------------------------------------------------- |
| Memory    | 4 `Map`s by `SessionId`           | In-memory sink. `enabled: false` → factory `null`. Omitted `backend` throws (no memory fallback)                          |
| File v2   | **one** `<dataDir>/snapshot.json` | Exclusive lock; full rewrite; not `edges/{session}.json`                                                                  |
| SQLite v2 | tables + `schema_version=(1,2)`   | WAL unless `enableWAL === false`; Bun uses built-in `bun:sqlite`, Node uses optional `better-sqlite3`; no driver fallback |

All three implement the indivisible, session-scoped `PersistenceBackend`. Every thought, branch, edge, summary, and single-session clear operation carries an explicit named `SessionId`; no backend recognizes a default or `__global__` session.

## CONVENTIONS

- Sinks only: no timers, no batching, no debounce. `PersistenceBuffer` decides what is saved together.
- The contract is all-or-nothing. Never add partial backend capability probes. The one exception is the optional `saveThoughtsForSession`: File has it, because every save writes the whole file; SQLite and Memory stay without it, and the core then sends single thoughts. It may reject only when nothing was stored, because the core sends refused thoughts again, the first one alone.
- `saveBacktrackForSession` is required and FIFO work reaches it as one atomic correction: retract every retained stable-ID copy, append the backtrack thought, then apply retention. Custom backends must implement it; no fallback is allowed.
- Startup restore is one `loadAllSessionsForRestore()` per backend: SQLite inside one read transaction (each session's thoughts and branches decoded once), File from its kept snapshot under the writer chain, parsed at most once, Memory from one pass. Required for custom backends; restore never falls back to the per-item loads. Its session set equals `listSessions()` (edge-only and summary-only sessions included), **not** `listEdgeSessions()`; branches ascend by code point and are empty when `persistBranches` is false.
- `listSessions()` and `clearAll()` are explicit all-session administration. They do not imply that a scoped operation may omit its session.
- A failed SQLite transaction rethrows the driver error itself. `SqliteDriver.ts` sends `ROLLBACK` only while `inTransaction` is true, because SQLite rolls back by itself on errors such as a full disk.
- `SqlitePersistence.create()` order is fixed: directory, busy timeout, schema, WAL, other pragmas. `initializeOrValidateSqliteV2` repeats the empty check inside `BEGIN IMMEDIATE`, because another process may win the race. Nothing may write before validation passes. `enableSqliteWal` takes `BEGIN EXCLUSIVE` before each retry, because the WAL switch itself can fail at once whatever the busy timeout is.
- `FileWriter.ts` judges a marker with its own pid by the token, whose first segment names the run of the process, and then by the marker time against the start of the whole process. `performance.timeOrigin` is that start in every Node thread but only the thread's start in a Bun worker, where `processClock()` returns `undefined` and the lock is refused. Refusing is the safe error; taking over a live lock is not. File system and clock reads of the writer go through `FileWriterOperations`.
- `FileWriter.publish` order is fixed: write, sync file, rename, sync directory. Up to the rename a failure rejects; a failed directory sync only warns, once per backend, because rejecting would make the retry collide with the published thought id.
- `FilePersistence` reuses its kept snapshot only after the layout check and `isSameFileVersion`. Read the identity before the content, never after it. A `_mutate` callback must pass on the value objects of the snapshot it gets and never change them: `reparseFileSnapshotV2` takes exactly those as already parsed and puts every other value through JSON and the parser, as the next read of the file would. Reads go through `_read`, which copies.
- Server services reach a backend only through the second argument of `createPersistenceBackend` (`PersistenceBackendServices`: `logger`, `metrics`), spread after `config.options` so that a configuration file cannot set them.
- Every public call of a built-in backend except `close()` runs inside `PersistenceTimer.time(operation, action)`, after its arguments are checked. The names are the `PersistenceOperation` union, shared by all backends except for `save_thoughts` (File), and are the only label: never add a session id, branch id or path. Recording never throws. Custom backends are not timed.
- Every SQLite write that touches thought or branch rows goes through `_saveThoughts`, or drops the kept `SqliteThoughtState` after its commit (`clearSession`, `clearAll`, `deleteBranchForSession`). `data_version` reports commits of other connections only, so a new write path that skips both leaves a stale state. Change the kept state only after the commit, and never let loads use it.
- `BunSqliteDriver.ts` keeps one statement per SQL text and finalizes each in `close()`; pragma statements are finalized as soon as they are read. Bun keeps the connection and its files open while any statement lives, so never prepare on the raw `bun:sqlite` database elsewhere, and keep SQL texts fixed with bound parameters.
- Edges/summaries are replace-sets per session. Scope mismatch → `PersistenceScopeMismatchError`.
- File and SQLite startup validate the exact v2 shape and fail closed on incompatible storage.
- File and SQLite remain v2 with no migration or version bump. `repairRetainedBacktracks` rewrites retained copies in memory only (no storage write). A backtrack with `backtrack_target_id` (set by `HistoryManager` at admission since 2.5.0) retracts exactly that thought if it is among the earlier rows, otherwise nothing; earlier only, because a client can reuse an id once its last stored copy is gone. An older version drops the field from the copies it saves, so any copy that has it counts, and `isSameThought` accepts a copy that lacks it. Never add the field to stored backtracks that lack it: the target is not known. The rules in the rest of this bullet are for those. A target whose number no earlier thought has is ignored, and an ambiguous numeric target is rejected. A single unmarked candidate counts as the target even if the real one has left storage. A stored mark counts for all copies of its thought, and among several candidates it settles the target without a repair, because `saveBacktrackForSession` stores both in one write; only unmarked candidates (data from before 2.2.0) are ambiguous. Only thoughts admitted before a backtrack can make its target ambiguous: branch-only rows precede all history rows, and rows after the backtrack in its own collection never count. Order between branch-only rows of different branches is not stored, so a branch-only backtrack is resolved within its own branch; `saveBacktrackForSession` already marked a target in another branch, and any other row with its number there came later. The result names the branches it changed (`repairedBranchIds`); `HistoryManager` saves those with the first save or flush after the restart. `saveBranchForSession` then marks the other stored copies too (`stageBranchPersistence`), otherwise it would refuse the branch as conflicting. Already-pruned or evicted evidence cannot be recovered.

## ANTI-PATTERNS

- Do not add unscoped persistence methods.
- Do not translate an omitted or retired thought session into a persistence key.
- Do not swallow parse errors into `[]`.
- Do not persist thoughts without `id`.
- Forbidden: `persistence → transport`.
