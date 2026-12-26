# INTEGRATION TESTS

**Parent:** ../AGENTS.md

## OVERVIEW

Cross-module + child-process harnesses. New multi-module work goes HERE, not suite root. Unit facets stay in `core/`, `compression/`, `strategies/`. Battle scoring stays in `eval/`.

## CLUSTERS

| Cluster | Files |
|---------|-------|
| Persistence matrix | PersistenceConformance, NativeSqliteConformance, PartitionedRestore, dag-edges, FileWriterOwnership, RetractionPersistence |
| Verification / precision | VerificationOutcome, VerificationTargetPersistence, NativeVerificationTargetRestore, PrecisionRegression |
| Compression e2e | CompressionAutoTrigger, CompressionPersistence, CompressionCoordinatorPersistence — not `__tests__/compression/` |
| Strategy e2e | StrategyIntegration, ToTStrategyIntegration |
| Session / config | SessionLifecycle, SessionReset*, ContinuationOwnership, EffectiveConfiguration, ServerLifecycleConfiguration, DiscoveryRefresh |
| Transport / protocol | TransportContract, TransportLifecycle, ShutdownContract, CliStderr + `*Harness.ts` |
| Reliability | ReliabilityScenarios* + ReliabilityScenarioHarness + `reliability-scenarios.fixture.mjs` |

## HARNESSES

- `*Harness.ts` owns spawn / probe / teardown. Specs stay thin.
- Child fixtures: `*.fixture.mjs`, `stdio-server.fixture.ts`. Spawn with `process.execPath`. `afterEach` kill + drain.
- `SqliteProcessHarness.ts` runs `sqlite-process.fixture.mjs` from TypeScript source in real Bun or Node processes, so it needs no build. Node loads the source through `typescript-source.hooks.mjs`. Bun cases skip when `bun` is not on `PATH`. Only the fixture may load `bun:sqlite`, never a test.
- `file-writer-worker.fixture.mjs` opens the File backend from source in a worker thread and holds its lock until it gets a message. Bun runs it without the hooks.
- `SqliteStartupScenarios.ts` and `SqliteSaveScenario.ts` hold the cases both drivers must pass; `NativeSqliteConformance` runs them in Node and `BunSqlitePersistence` under Bun.
- `spawnCli` / `spawnFixture` give the child `hostFreeEnvironment()`: no host `TRACELATTICE_*` variable or home directory. `spawnCli` also starts it in `HOST_FREE_DIRECTORY`, away from the repository's config. Pass every setting a case needs. `sendThought(running, id, thought)` calls the tool of a stdio CLI and waits for the answer, `writeThought` does not wait; `running.child.stderr.pause()` leaves its stderr unread. `startHeldRestore()` in `CliTransportStartup.test.ts` holds a start at a known point with a FIFO in place of `snapshot.json`.
- IPC / JSON-RPC over stdio. Do not write logs to stdout (MCP).

## CONVENTIONS

- Conformance matrices: Memory / File / SQLite. `it.skipIf(!SQLITE_AVAILABLE)` with a local comment (`import('better-sqlite3')` probe).
- Disable persistence timers: `persistenceFlushInterval: 60_000` so flushes are explicit (`_flushBuffer()` / barrier).
- Flags via constructor (see parent).
- Temp dirs via `mkdtemp`; remove in `afterEach`. Close backends before `rm`.
- Session retention never waits on real time. In process, fake only `Date`/`setInterval`/`clearInterval`, before constructing the transport. Against the built CLI, wait for expiry on `/health` `sessions`: it sits ahead of the 100/min rate limit.

## NOTES

- `NativeSqliteConformance` is the `verify:native` target — keep it backend-faithful.
- File writer ownership and partitioned restore assert exclusive publish + session scope, not sink internals.
- Compression e2e covers persist/reload of `Summary` across backends; unit rollup stays in `__tests__/compression/`.
- Strategy e2e drives the live pipeline; pure `decide()` contracts stay in `__tests__/strategies/`.
