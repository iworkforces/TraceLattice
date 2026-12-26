# TEST SUITE

**Parent:** ../AGENTS.md

## OVERVIEW

Vitest under `src/__tests__/` (path-alias parity). Thresholds: branches 90 / functions 60 / lines 65 / statements 65. Single config: `vitest.config.ts`.

## WHERE NEW FILES GO

| Testing… | Put it in |
|----------|-----------|
| Shared doubles | `helpers/factories.ts` (extend; don't clone) |
| Fake clock; real event loop turns for a drain (`advanceTimeAsync`, `eventLoopTurns`) | `helpers/timers.ts` |
| Records an action clones; objects that survive a garbage collection (`countClonedRecords`, `countRetained`) | `helpers/clonedRecords.ts` |
| Lines a real logger writes to stderr | `helpers/stderrLines.ts` |
| One core class / facet | `core/…` (`HistoryManager.ownership.test.ts`) |
| Compression unit | `compression/` |
| Pure `decide()` / scoring | `strategies/` + register in `StrategyContract` |
| Processor + backends + HTTP | `integration/` |
| Scored category vs baseline | `eval/battleTest/` |
| CI/CD / pack / transport ban | `release/` (own AGENTS.md) |
| Extra branch coverage | `*-cov.test.ts` stay at **suite root** |

Mirror `src/foo/Bar.ts` → `src/__tests__/foo/Bar.test.ts` for **new** files. Older kebab-case files at suite root stay.

## CONVENTIONS

- Feature flags via **constructor**, never env.
- Temporary directories: `createTestDirectory(prefix)`. Never name one by the clock. Two `npm test` runs may share one `TMPDIR`, so do not assert on what else is in `tmpdir()`.
- A server that needs no host configuration: `createServer(cleanServerOptions({ … }))`; no `TRACELATTICE_*` variable, config file or skill/tool folder reaches it.
- A test that reads host settings (`TRACELATTICE_*`, a config file, a skill or tool folder; any `createServer` without `config`): `beforeEach(() => hideHostSettings())`. It also points `HOME` at a directory that does not exist and moves to `/`, so build paths from `import.meta.url` there. Undo every other env or cwd change too (`vi.unstubAllEnvs()`, `process.chdir` back).
- Spread only asserted fields on `createTestThought`.
- Branded IDs: `createTestSessionId()` etc. — not `generateUlid`.
- One concern per `it`. `it.skip` / `skipIf` needs a local comment.
- `await` shutdowns / `store.stop()` in `afterEach`.
- All three local `*.eval.ts` suites run by default in `npm test`, `npm run test:coverage`, and `npm run verify:release`. `*.test-d.ts` are type-only (tsc, not vitest include).
- Only colocated suite: `src/metrics/__tests__/metrics.test.ts`.
