# Reliability Contract

TraceLattice persistence is a current-v2, session-scoped contract. The file, SQLite, and memory backends implement the same `PersistenceBackend` interface. Persisted data is accepted only when it matches the current schema and ownership rules.

## Scope

Each thought call carries a required, authoritative, explicitly named `session_id`. Omission and the retired `__global__` value are rejected, and every successful response echoes the accepted session. Library thought reads such as `getBranches(sessionId)` also require the session argument. Reads never create a session: for a name that has no session they return an empty result, evict nothing and record nothing, while an expired or foreign session is refused, and so is a name without live state that is resetting, evicting or quarantined. Only an accepted thought, `registerBranch` and a reset create a session. Thought, branch, edge, and summary payloads must agree with that session. A scope mismatch rejects the whole operation before publication.

The persistence surface is:

- `saveThoughtForSession` and `loadHistoryForSession`
- `saveBacktrackForSession(sessionId, thought, targetThoughtId)`
- `saveBranchForSession`, `deleteBranchForSession`, `loadBranchForSession`, and `listBranchesForSession`
- `saveEdges` and `loadEdges`
- `saveSummaries` and `loadSummaries`
- `listSessions`, `clearSession`, and `clearAll`
- `loadAllSessionsForRestore`
- `healthy` and `close`

`clearSession` removes thoughts, branches, edges, and summaries for exactly one session. `clearAll` removes all four collections. Edges and summaries are replacement snapshots per session.

`saveBacktrackForSession` is required for every `PersistenceBackend`, including custom backends. It must atomically mark every retained stable-ID copy of `targetThoughtId` as retracted, append the supplied backtrack thought, and apply configured retention. The correction, append, and retention either all publish or none do. The core relies on that correction: after a backtrack it saves a branch holding the target again only when an earlier save of that branch is still queued or failed. The core does not probe for this capability or fall back to ordinary thought writes; the ordinary persistence methods otherwise keep their existing meanings.

`loadAllSessionsForRestore` is required for every `PersistenceBackend`, including custom backends. Startup restore calls `healthy()` and then only this method, so it cannot see state torn across several reads or a concurrent writer. The result lists each session once in ascending id order. It holds the session's history, its branches in ascending branch-id order, its edges, and its summaries. The session set equals `listSessions()`, including sessions that exist only through edges or summaries, and branches are empty when branch persistence is disabled. SQLite serves the call inside one read transaction, File from one snapshot, parsed at most once, under its writer ownership, and Memory from one pass over its maps. A read that is corrupt or incompatible fails closed with the existing persistence errors, and duplicate session or branch records are rejected as incompatible storage. The core does not probe for this method or fall back to the per-item loads, which stay available to other callers.

`listSessions`, `clearAll`, `resetAll()`, and complete shutdown are explicit all-session administration. They do not define a default thought session and are never selected by omitting `session_id`.

## File v2

File persistence owns one `<dataDir>/snapshot.json` document with this strict top-level shape:

```json
{
	"version": 2,
	"thoughts": [],
	"branches": [],
	"edges": [],
	"summaries": []
}
```

Unknown fields, missing fields, an unexpected version, invalid identifiers, malformed payloads, duplicate coordinates, and cross-session references are rejected. Reads never convert parse or validation failures into empty data.

One process owns a canonical data directory through the exclusive `.tracelattice-writer.lock` directory. A second writer fails before mutation. Mutations are serialized through one promise tail, validate the complete prospective snapshot, and publish it in this order:

1. Write a uniquely named temporary file with exclusive creation.
2. Sync that file, so its content is on disk before its name counts.
3. Atomically rename it over `snapshot.json`.
4. Sync the data directory, so the rename is on disk too.

A mutation resolves after the last step, so a save that was reported as successful survives a crash of the machine. All four steps count toward `persistenceWriteTimeout`. A failure in the first three steps rejects the mutation with `PERSISTENCE_PUBLICATION`, preserves the prior snapshot and removes the temporary file; a failed cleanup is reported alongside the primary error. The same write can then be tried again. A failed or unsupported directory sync does not reject, because the new snapshot is already in place and a retry would find its own thought id there. The server logs one warning per backend for it; until the directory reaches the disk by itself, a power loss can bring back the previous snapshot, but never a partial one.

How much a sync covers depends on the platform. On Linux `fsync` also flushes the cache of the drive. On macOS that takes `F_FULLFSYNC`: Node uses it, but Bun, which runs the packed CLI, calls plain `fsync`, which hands the data to the drive without flushing the drive's own cache. There a save survives a crash of the system but not every power loss: the drive may still hold the last writes in its cache, and it may write them in another order.

Serialization is deterministic: session records use code-point order; branches additionally order by branch ID; edges and summaries order by creation time and ID.

The File backend keeps the last snapshot it read or published in memory, so an unchanged file is parsed once and not for every load, save, and health check. Holding the lock is not enough to trust that copy. Before each use the backend checks the directory layout again and compares the device, inode, size, modification time, and change time of `snapshot.json`. If any of them differs, the file is read and validated again, so an outside edit is either picked up or refused with the usual typed error. This check is as fine as the timestamps of the file system: an edit in place that keeps the size and lands in the same clock tick as the previous write goes unnoticed. A failed publication drops the copy, and a failed directory sync does not. What the backend keeps is what parsing the new file would give, not the objects it was handed, and loads return copies. The price is memory for one parsed snapshot of the whole store.

## SQLite v2

SQLite persistence accepts only the exact v2 tables, indexes, constraints, and one `schema_version` row containing `(singleton, version) = (1, 2)`. A non-empty database with missing, extra, or structurally different schema objects is rejected, and so is a file that is not a SQLite database or that SQLite reports as damaged. The check runs before anything is written, so a rejected file keeps its content and its journal mode.

Startup creates the directory of `dbPath` when it is missing. In-memory names create nothing, and the directory of a `file:` URI must already exist. The busy timeout is set first. An empty database is then checked again and initialized inside one immediate transaction, so several processes can start together on the same missing path: one creates the schema and the others validate it. WAL is switched on last. SQLite can report a busy database at once at this step, so startup waits for the lock and tries again, up to 20 times. A lock that another process never releases ends startup with the driver's busy error, after at most two busy timeouts.

Thought append and retention, atomic backtrack correction and append, branch replacement, per-session clearing, global clearing, edge replacement, and summary replacement run in transactions. Reads that combine or validate multiple rows use read transactions. Stored JSON is decoded and validated before it is returned.

The SQLite backend keeps the validated thoughts of a session in memory after a save and checks the next thought, branch, or backtrack against them, so a save does not decode the session again. The kept thoughts are used only while no other connection has committed. SQLite's `data_version`, read inside each save's transaction, shows that; after such a commit the session is read and validated again. The first save after opening always reads the session, so a corrupt or incompatible row fails that save and every later one. A save that fails or rolls back does not change what is kept. Clearing a session, clearing all sessions, and closing drop it. It never holds more than the thoughts that storage retains, and only those of the 100 sessions saved last; the next save of any other session reads it again. Loads and startup restore always read storage.

WAL is enabled unless `enableWAL` is `false`. Foreign keys, a five-second busy timeout, and normal synchronization are configured at startup. Bun, including the packed `tracelattice` CLI, uses built-in `bun:sqlite`; Node uses the optional `better-sqlite3` package, which the caller must install. There is no fallback between drivers. A missing or failing driver rejects startup with a `PersistenceCompatibilityError` naming the required driver. Both drivers use the same v2 schema and validation contract.

`close()` finalizes every open statement and closes the connection on both drivers. When it was the last connection, `history.db` alone then holds every committed record, so it can be copied without its `-wal` and `-shm` files, which Bun can leave behind on macOS. Later calls on the backend reject and `healthy()` returns `false`. A second `close()` does nothing. A close that fails rejects, and `stop()` reports it for a backend the server owns.

## Ordering and Buffering

The core owns buffering; persistence backends are sinks and do not create timers or retry loops.

Accepted writes receive stable work tokens. One joinable drain generation runs at a time. Explicit drains can join an active generation, and all of its callers share one promise. A write that the generation already tried and that failed before the join gets one more attempt cycle, in accepted order, so a `stop()` that joins a running background drain after the backend recovered still saves it. There is one such cycle per generation: the first explicit join that finds a failed write grants it, and every caller that has joined shares its outcome. Later joins, writes that fail after it was granted, and a write that is in flight or between two attempts at the join get none, so callers that keep joining, such as thoughts rejected at the backlog limit, cannot keep a generation alive. Timer and size triggers that join grant nothing. Thought writes preserve accepted order. Branch, edge, and summary entries represent the latest accepted replacement for their session coordinate. Failed work is not acknowledged as successful.

A thought or backtrack write that exhausts its retries is retained as failed and holds every write its session accepted after it, of every kind, until it succeeds or the session is reset. This applies within a single generation as well as across generations, so a session's durable history is always a prefix of what it accepted. Writes that session accepted earlier and every other session keep draining in accepted order. A failed branch, edge, or summary snapshot does not hold its session. Explicit drains, session barriers, and backlog-limit rejections retry retained failures at once. Timer and size-triggered drains retry them after a backoff of `min(persistenceFlushInterval * 2^(n-1), 60000)` ms following the n-th terminal failure, so a recovered backend clears the backlog without an explicit drain. The retry state lives on the queued write and is dropped when it succeeds or the session is reset. A branch, edge, or summary snapshot that replaces a failed one takes that state over: the failure, the number of failures so far and the time of the next retry. New thoughts therefore neither shorten the backoff nor report the failure again, and barriers, `drainSession` and readiness still see the session as failed. An explicit drain sends the newest snapshot at once, and one success starts the backoff from its first step again. A snapshot that replaces one whose write is in flight or waits for its next attempt starts without failure state. A session barrier never treats held work as settled: when its explicit retry of the failed write fails again, it rejects with that write's `PERSISTENCE_DRAIN` error. Background recovery does not lift reset or eviction quarantine; see [Lifecycle and Failure Semantics](#lifecycle-and-failure-semantics) for the two recovery paths. `persistenceError` is emitted when a background write is first retained and whenever an explicit drain rejects, not on each background retry. A listener may reset the affected session or stop the server once the call that caused the write has settled; inside a running call both are refused. The reset sends the retained write once more before it clears the session, and a second failure is reported too, so a listener that resets should ignore events while its own reset runs. A write that is first retained also logs one line at level `error` with its session, kind, attempts, error code, cause and the number of accepted writes held behind it. Further attempts of the same write, in any drain, log no other line, and neither does a snapshot that took the failure over. The logged cause keeps only the name, message and code of the backend's error and of the errors inside it, because other fields can hold the refused payload; the message of a JSON syntax error is replaced, because it quotes stored text. `PersistenceDrainError` carries the held number as `heldWrites` and the first failure's cause as `cause`.

`persistenceWriteTimeout` (default 5000 ms) bounds each backend write and each reset's `clearSession` or `clearAll` call. A write still pending at the deadline is retained as failed with a `PERSISTENCE_WRITE_TIMEOUT` cause and reported once, with one `persistenceError` and one warning log. When a newer branch, edge, or summary snapshot replaced that write while its call was in flight, nothing is retained, and the drain that sent it still rejects with the `PERSISTENCE_WRITE_TIMEOUT` error and reports it once. When a timer or size-triggered retry of a write that is already retained times out again, it logs a warning but emits no further `persistenceError`; explicit drains report every timeout. A reset whose clear misses the deadline rejects with `PERSISTENCE_WRITE_TIMEOUT` through its failed-reset path, leaves live state in place, and logs one warning.

The write-behind path keeps at most one write in flight. No write is dispatched from the moment a reset's clear starts until that reset has finished with it, and resets of different sessions clear one at a time; a clear can still start while a write of another session is in flight. The clear of a reset starts only once no write of its own session is in flight or waits for a retry, also when another drain sent a retained write again meanwhile; a global clear waits for every write. A write's retry attempts obey the same rules as its first attempt. A timed-out write or clear keeps running. Until every such call settles, no work in any session is dispatched, timer and size-triggered drains do nothing, explicit drains and session, eviction and reset barriers reject with the `PERSISTENCE_WRITE_TIMEOUT` of the oldest pending call, and session and global resets fail through their failed-reset path without calling `clearSession` or `clearAll`, so a retried reset never sends a second clear. A barrier or drain already waiting when the call times out rejects at that moment. `drainSession(sessionId)` rejects for a timeout only while that session still has queued or failed writes or owns a pending call: a write belongs to its session, `clearSession` to the session it clears, and `clearAll` to every session. When a timed-out write settles, its real outcome is applied once through the queue's token and version checks: a late success is acknowledged and never sent again, and a late failure stays retained as one failed attempt for backoff. When a timed-out clear settles, the reset stays failed and quarantined whatever the outcome, and a later retry clears again. Background draining resumes on the flush tick once no timed-out call is pending. Buffering never rejects because of the deadline.

A write that failed an attempt is tried again up to `persistenceMaxRetries` times. It waits 100 ms before the second attempt, 500 ms before the third and 2000 ms before each later one. While it waits, the drain sends the writes of other sessions, still one at a time, and everything its own session has queued stays queued, whatever its kind. A snapshot that replaces the waiting one is sent only after the waiting one's attempts are over. A retry that is due goes before writes that were never sent, and retries go in the order in which they came due. A waiting write is unfinished work: session and eviction barriers of its session wait for it, and a drain settles only once no write waits. A due retry stays behind another session's clear in flight and is sent once that clear ends. A reset of its own session, a global reset, a timed-out call, or the end of a bounded flush ends the wait at once: no further attempt is sent, and the write is retained as failed with the attempts already made and the cause of the last one. An attempt that fails while its session is already being reset is not retried either.

A drain gives the event loop a turn between two writes, after the finished write is acknowledged and everyone waiting for it is notified. Due timers, requests and health probes run in that turn, also when the backend writes synchronously, and the drain checks for a clear, a pending timed-out call and the end of a bounded flush again before it selects the next write. Between a retry's admission and its dispatch there is no turn. A single synchronous write still cannot be interrupted: both SQLite drivers block the event loop until the write returns, so no deadline can end it early.

Session barriers close admission for the affected session, wait for attributable work, perform the exclusive operation, and reopen only after success. Global reset and shutdown close global admission and wait for active operations; a bounded `stop(timeoutMs)` waits only until its idle deadline. Reentrant barrier upgrades are rejected rather than deadlocked. This applies while the outer work runs: a timer or promise that outlives its call is treated like a new caller.

## Lifecycle and Failure Semantics

`resetSession(sessionId)` and `resetAll()` are asynchronous because they coordinate admitted operations, queued persistence work, persistent state, and auxiliary in-memory state. Callers must await them.

Thought sessions have a 30-minute idle TTL with cleanup every five minutes, and live-session capacity can also trigger eviction. Successfully evicted names cannot continue the old chain: ordinary access returns `SESSION_EXPIRED` without creating empty history. TTL and capacity eviction remove live state without deleting durable records. Recovery requires an authorized, awaited `resetSession(sessionId)`, a validated `reset_state: true` replacement, or a new `session_id`. Explicit reset deletes the affected session's durable data and starts a fresh chain; it doesn't resume or rehydrate history. A failed or invalid reset must not reopen the session.

A reset that installs a new live session holds a slot from its capacity check, before anything is deleted, until it ends. A reset that cannot get a slot, under the global limit or the owner's quota, is refused with `MAX_SESSIONS_REACHED` and deletes nothing. Once its delete has been sent, a reset does not fail for lack of capacity. Other sessions can still be created during the delete as long as an idle, saved session remains to be evicted for the reset. A request that would leave none is refused with `MAX_SESSIONS_REACHED` and can be repeated once the reset has ended: that is a new session, or new work on the last session the reset can evict. The slot is given back after success, a refused persistence barrier, a failed or timed-out delete, and a shutdown that stops waiting.

Expiration markers contain only the session identity and former owner, never histories. They remain for this server/process instance until a committed scoped or global reset, or terminal cleanup. They have no TTL or LRU forgetting. Marker memory is `O(distinct evicted names not reset)` and isn't bounded by the live-session quotas (100 total, 50 per owner by default).

Restart loses expiration markers. With persistence disabled, state cannot resume across restart. Startup File/SQLite restore restores supported retained durable records from one backend read, subject to provenance restrictions, not all transient auxiliary state; a failure at any step leaves live state untouched; ordinary access to an expired session doesn't trigger runtime restore.

The current tool list and the current skill list of a session are each stored on at least one thought of its main history. A thought carries a list when the client sent it, or when the last thought that carries it is about to leave the live history or the stored history, whichever is shorter. Restore takes each list from the newest stored thought that carries it, so a restart after any completed write restores both. The stored limit is `persistence.options.maxHistorySize` (10000 by default). An injected backend that keeps fewer main-history thoughts than that can lose a list.

Branches and revisions may legally reuse thought numbers, but numeric `verification_target` must uniquely identify a retained thought identity in the same session. Clients should avoid reusing numbers when they intend unique numeric verification references. Targets may have any thought type. Recording a verification outcome requires an explicit result of `0` or `1` and a non-retracted target with confidence.

`dispose()` is the complete library cleanup operation. It stops admission, drains or reports persistence failure, stops watchers and suspension timers, closes server-owned persistence, and disposes container-owned resources.

`stop()` with no argument waits for admitted operations and resets, the watcher teardown and the flush without a bound, and bounds the owned-backend close by `persistenceWriteTimeout`. `stop(timeoutMs)` takes one start time and derives three deadlines from it: the flush and the close each get `min(persistenceWriteTimeout, floor(timeoutMs / 3))` and the wait gets the rest, every phase at least 1 ms. Operations still admitted at the idle deadline are abandoned: they can no longer mutate sessions, and the persistence buffer, sealed before the flush, refuses their writes with `SESSION_LIFECYCLE_CLOSED`. The settlement then rejects with `SERVER_STOP_TIMEOUT` phase `operations` first. A watcher teardown still running at that deadline is reported as phase `discovery`. A flush still running at its deadline stops dispatching before the close starts and is reported as phase `flush` with the number of writes still queued or failed. With a backend that writes synchronously the report can come one write later than the deadline. A close past its deadline is `PERSISTENCE_WRITE_TIMEOUT`. The flush and the close run after an operations or discovery overrun. Live state is not cleared after an overrun, and an injected backend is never closed. The first valid `stop()` call wins: later calls with a valid budget return its promise whatever budget they pass. A `timeoutMs` that is not above 0 and at most 2147483647 rejects with a `RangeError` before anything changes.

Lifecycle failures fail closed:

- failed session reset leaves that session in `reset_failed`;
- failed eviction leaves it in `eviction_failed`;
- failed global reset leaves the server in `reset_failed`;
- failed shutdown, including a bounded stop with an overrun phase, leaves the server in `shutdown_failed`.

New work is rejected while the relevant scope is resetting, evicting, shutting down, stopped, or failed. Concurrent shutdown callers share one settlement.

A session in `eviction_failed`, whether a TTL eviction barrier or capacity eviction left it there, keeps answering thought calls with `SESSION_LIFECYCLE_CLOSED` and has two recovery paths:

- **Sweep retry.** Every later cleanup tick retries the eviction, whether or not the session still looks stale. A tick skips the session while it holds a retained write failure, while a timed-out backend call is pending or a reset clear is in flight, and while a barrier, a global reset or global quarantine is active. The retry waits for the session's work with background selection, so an outage emits no further `persistenceError` and sends no write outside the documented backoff; the backoff retries alone bring the session's writes back once the backend recovers. A successful retry removes live state like any eviction, so later access answers `SESSION_EXPIRED`, and lifts the eviction quarantine.
- **Authorized reset.** `resetSession(sessionId)` and a validated `reset_state: true` replacement are admitted from `eviction_failed` after the same authorization as any reset; a foreign-owner reset is still denied and leaves the phase unchanged. A successful reset deletes the session's durable data, lifts both its reset and eviction quarantines, and reopens it.

A failed or invalid reset, from any phase, leaves the session in `reset_failed`. The sweep never retries a `reset_failed` session and only another reset recovers it. Background drain recovery alone never lifts either quarantine, and `resetAll()` is not needed for either path.

`/ready` reports `quarantined sessions` (sessions quarantined by a failed reset) and `sessions awaiting eviction retry` (sessions whose eviction failed and no reset has failed since) as disjoint counts; a session with both failures counts as reset-quarantined. Neither count makes the instance unready: `/ready` answers 503 only for global quarantine or a failed or timed-out backend probe.

## Ownership

`createServer({ persistenceBackend })` uses the caller's backend instead of the configured persistence factory. The package root exports the types `PersistenceBackend`, `ThoughtData`, `Edge`, `Summary`, `SessionId`, `ThoughtId`, and `BranchId`, plus the restore-read types `PersistenceRestoreRead`, `PersistedSessionRecord`, and `PersistedBranchRecord`, for implementing it. Startup restore reads this backend unless `loadFromPersistence: false` is set. The injected backend is caller-owned: the server never calls its `close()`, even during failed startup. Buffered writes are drained before `stop()` or `dispose()` resolves successfully; the caller closes the backend afterward. Factory-created backends are server-owned and closed exactly once.

Request ownership is independent from thought `session_id` and transport connection slots. Owner-aware access cannot read or mutate a session owned by another request owner. Restored sessions deny owner-aware access until an allowed ownerless context manages them. A denial names the thought session but no owner, because an owner can be the `Mcp-Session-Id` of another client. Stdio operation, which has no request owner, remains unrestricted.

Stateful Streamable HTTP uses the `Mcp-Session-Id` value as the request owner. Stateless requests have no owner: every `HttpTransport` request, and every Streamable HTTP request when `stateful` is `false`, runs with its own request id and nothing else. Consecutive stateless requests therefore continue one thought session, and stateless clients are not isolated from each other: any client that knows a `session_id` can read, extend, or reset it, including a restored one. The per-owner session quota does not apply to them; only the global capacity does. The transports never derive an owner from the client address, a forwarded header, or `clientInfo`.

Only `initialize` opens a stateful transport session. Any other stateful request without the header receives HTTP 400 before a session exists, unless its `_meta` carries per-request protocol metadata. Such a request runs without a transport session under a fresh owner of its own: it cannot read, extend, or reset a thought session of any other request, and no later request can continue the one it creates.

Authorization applies before reset, including for expired names. A same-owner reset or trusted ownerless administrative reset preserves an existing former owner; a foreign-owner reset is denied. Expiration and reset do not bypass the owner-aware denial for restored sessions. Request ownership is carried by the AsyncLocalStorage (ALS) context, separately from thought-session identity.

The MCP-standard `Mcp-Session-Id` header is the Streamable HTTP session mechanism. It carries transport state; request-owner identity is a separate authorization context. Neither supplies a thought `session_id`. Query-string session aliases are not part of the transport contract. Optional `ConnectionPool` slots are a third isolation mechanism and likewise do not substitute for thought sessions.

CLI transport retention requires all three variables: `TRACELATTICE_STREAMABLE_HTTP_MAX_SESSIONS`, `TRACELATTICE_STREAMABLE_HTTP_SESSION_IDLE_TIMEOUT_MS`, and `TRACELATTICE_STREAMABLE_HTTP_SESSION_SWEEP_INTERVAL_MS`. Values must be positive safe integers; both timing values use milliseconds. With none set, transport sessions remain unbounded until shutdown. Retention is rejected when `TRACELATTICE_STREAMABLE_HTTP_STATEFUL=false`. Capacity rejects `initialize` with HTTP 503 and JSON-RPC code `-32000`; a swept session's next request receives HTTP 404 and code `-32001`, requiring client re-initialization. Sweeps skip sessions with accepted POSTs in flight and leave thought-session history, ownership, and TTL handling untouched.

## Configuration Contract

Runtime environment configuration uses only the `TRACELATTICE_*` namespace documented in the README and `.example.env`. Environment values override file configuration. Unknown or unprefixed process variables do not configure the server.

## Release Evidence

Release verification must prove the contract at three surfaces:

1. Source checks reject removed filenames and symbols, optional public thought-session declarations, implicit thought-session fallbacks, method aliases, and unprefixed runtime environment reads. Negative tests are excluded, and camel-case session checks are limited to thought APIs so transport, ownership, pool, and explicit all-session administration remain distinct.
2. Build checks inspect emitted JavaScript and declarations, including `dist/lib.js`, `dist/lib.d.ts`, and `dist/cli.js`, for the same removed surfaces.
3. Packed checks inspect the installed tarball, compile package-root declarations requiring `processThought` input sessions and `getBranches(sessionId)`, and execute the library and CLI. A named CLI call must succeed and echo its session; omitted and retired sessions must fail. Over Streamable HTTP the installed CLI must refuse another client's append and reset, keep the owner's history, apply the per-owner limit to each client, and continue a stateless chain.

The release pipeline fails closed when any check is missing or detects a removed surface.

## Persistence Backlog Limit

`persistenceMaxPendingThoughtsPerSession` (file-only, default and maximum 10000) bounds the thought and backtrack writes a session may hold unacknowledged. Writes that failed terminally stay counted until a drain acknowledges them; coalesced branch, edge and summary work is not counted.

At the limit the pre-mutation thought-identity check rejects with `PERSISTENCE_BACKLOG_FULL`, after authorization and after the duplicate-id check and for thoughts with or without an id. The check runs before branch registration, history, edges, verification targets, outcomes, suspensions and the write queue change, so the same thought id is admitted on a later retry and a rejected `tool_observation` keeps its continuation token. Other sessions keep their own count. A `reset_state: true` replacement is admitted when its durable delete succeeds, because the reset discards the session's queue first.

Every rejection starts or joins an explicit drain without awaiting it, and that drain retries the retained failures at once. Timer and size-triggered drains also retry them on their capped backoff. Once the backend recovers, a repeated call succeeds without a restart. Buffering itself never rejects on backlog.
