# PROJECT KNOWLEDGE BASE

**Generated:** 2026-09-28
**Commit:** 6658467
**Branch:** develop

## OVERVIEW

MCP sequential-thinking server (`@iworkforces/tracelattice`). TypeScript ESM + Valibot + custom DI. Public API is `src/lib.ts` → `dist/lib.js`; CLI is Bun-shebang `src/cli.ts` → `dist/cli.js`. Pipeline: normalize → validate → persist → format → evaluate → hints → strategy. A `tool_call` returns after suspend. MCP runtime is `tmcp` + `@tmcp/adapter-valibot`, not the official SDK.

## STRUCTURE

```
./
├── src/lib.ts            # Public API: createServer / initializeServer / HttpTransport
├── src/cli.ts            # Bin entry (tracelattice). Do not mix with lib.ts
├── src/CliLifecycle.ts   # One shutdown for SIGHUP/SIGINT/SIGTERM (also during startup), stdin end, closed stdout
├── src/schema.ts         # Valibot SSOT + TOOL_DESCRIPTION
├── src/ServerConfig.ts   # Validated config + 7 feature flags
├── src/errors.ts         # SequentialThinkingError + ERROR_CODES (43)
├── src/core/             # Pipeline + session/persistence coordinators
├── src/persistence/      # File v2 / SQLite v2 / Memory sinks
├── src/contracts/        # Cross-module interfaces (no barrels)
├── src/di/               # Container + ServiceRegistry (20 keys)
├── src/transport/        # Streamable HTTP + HTTP JSON-RPC
├── src/__tests__/        # Central Vitest suite (not colocated)
├── scripts/              # Packed-CLI shebang + verify:packed
└── .sentrux/             # 9 layers, 6 forbidden import edges
```

## WHERE TO LOOK

| Task                   | Location                            | Notes                                                            |
| ---------------------- | ----------------------------------- | ---------------------------------------------------------------- |
| Public API / DI wiring | `src/lib.ts`                        | 20 ServiceRegistry keys; `refreshDiscovery()`                    |
| CLI + shutdown         | `src/cli.ts`, `src/CliLifecycle.ts` | stdio default; Streamable HTTP via `TRACELATTICE_TRANSPORT_TYPE` |
| Thought ingest         | `src/core/ThoughtProcessor.ts`      | Only admission seam                                              |
| History / ownership    | `src/core/HistoryManager.ts`        | Coordinates; does not score                                      |
| DAG emit / walk        | `src/core/graph/`                   | `EdgeEmitter`; `GraphView.depthFromRoots`                        |
| Persistence backends   | `src/persistence/`                  | Sinks only; buffer is in `core/`                                 |
| Contracts              | `src/contracts/`                    | `IHistoryManager` + `ThoughtData` stay in `core/`                |
| Strategy policy        | `src/core/reasoning/strategies/`    | `decide()`, not `decideNext`; ToT `depthCap` 8                   |
| Packed release         | `scripts/`                          | `verify:packed`, Bun shebang, `validate-release-receipt.mjs`     |
| Reliability contract   | `docs/reliability-contract.md`      | Explicit sessions; failed reads must not become `[]`             |

## CODE MAP

Refs = production `.ts` files that contain the identifier as a word, its own file included: `grep -rlw --include='*.ts' --exclude-dir=__tests__ <symbol> src | wc -l`. LSP is not configured; there is no codegraph. Sentrux DSM: 1845 edges, 351 nodes, 0 inversions.

| Symbol                              | Type   | Location                                   | Refs | Role                                                                       |
| ----------------------------------- | ------ | ------------------------------------------ | ---- | -------------------------------------------------------------------------- |
| `asSessionId`                       | fn     | `src/contracts/ids.ts`                     | 18   | Only validated SessionId constructor; rejects retired `__global__`         |
| `SequentialThinkingError`           | class  | `src/errors.ts`                            | 9    | ERROR_CODES hub (43). Module `errors.ts` is imported much more widely      |
| `ThoughtData` / `ValidatedThought`  | type   | `src/core/thought.ts`                      | 46/2 | Branded schema output. `ValidatedThought` is 7 arms over 11 `ThoughtType`s |
| `PersistenceBackend`                | iface  | `src/contracts/PersistenceBackend.ts`      | 16   | Session-scoped sink contract                                               |
| `SequentialThinkingSchema`          | schema | `src/schema.ts`                            | 7    | Thought input SSOT (11 `thought_type` values)                              |
| `HistoryManager`                    | class  | `src/core/HistoryManager.ts`               | 7    | Session maps + mutation coordinator (~1265L)                               |
| `IHistoryManager`                   | iface  | `src/core/IHistoryManager.ts`              | 8    | Stays in core                                                              |
| `ThoughtProcessor`                  | class  | `src/core/ThoughtProcessor.ts`             | 10   | Ingest seam (~935L)                                                        |
| `ToolAwareSequentialThinkingServer` | class  | `src/lib.ts`                               | 3    | Public server; wires 20 DI keys (~1118L)                                   |
| `createServer` / `initializeServer` | fn     | `src/lib.ts`                               | 3/2  | Library factory / CLI convenience                                          |
| `ServiceRegistry`                   | iface  | `src/di/ServiceRegistry.ts`                | 3    | 20 typed keys incl. `sessionLifecycle`                                     |
| `IReasoningStrategy`                | iface  | `src/contracts/strategy.ts`                | 6    | `decide` / `shouldBranch` / `shouldTerminate`                              |
| `EdgeEmitter`                       | class  | `src/core/graph/EdgeEmitter.ts`            | 2    | DAG writes; `dagEdges` gates this path                                     |
| `PersistenceBuffer`                 | class  | `src/core/PersistenceBuffer.ts`            | 2    | Barriers (~1399L). Queue is `PersistenceWorkQueue` (~1084L)                |
| `SessionLifecycleCoordinator`       | class  | `src/core/SessionLifecycleCoordinator.ts`  | 6    | Admission + exclusive reset/evict                                          |
| `createPersistenceBackend`          | fn     | `src/persistence/PersistenceFactory.ts`    | 2    | file / sqlite / memory, or `null` when disabled                            |
| `StreamableHttpTransport`           | class  | `src/transport/StreamableHttpTransport.ts` | 3    | Production HTTP MCP path (~923L); not a lib export                         |

## CONVENTIONS

- **ESM + `.js` specifiers**, no barrels, tabs + single quotes + printWidth 100.
- **Valibot** in `src/schema.ts` — not Zod. `ThoughtData` brands schema output.
- **DI**: 20 `ServiceRegistry` keys registered in `lib.ts`. Typed `resolve(key)` only; `resolveDynamic` is untyped escape hatch.
- **Contracts hub**: cross-module types via `src/contracts/`. Exceptions: `IHistoryManager` + `ThoughtData` stay in `core/`.
- **Branded IDs**: `asSessionId()` validates and rejects the retired `__global__` value. Other `asX()` are unchecked casts. Never `as SessionId`. Every thought path carries an explicit named `SessionId`; there is no default session.
- **Feature flags** (7): `dagEdges`, `reasoningStrategy` (`sequential`\|`tot`), `calibration`, `compression`, `toolInterleave`, `newThoughtTypes`, `outcomeRecording`. `DEFAULT_FLAGS` / `validateFeatures()` booleans **on**. Flags gate **writes**; stores stay in DI except `suspensionStore` (registered only if `toolInterleave`).
- **Session ownership**: `getOwner()` from ALS. Stdio and stateless HTTP requests (no owner) unrestricted. Cross-owner → `SessionAccessDeniedError`. Restored sessions deny owner-aware access.
- **Strategy purity**: `decide(ctx)` over `buildActiveEvidenceProjection`. No I/O, no graph mutation.
- **`override` + `_` private prefix**. `noImplicitOverride`, unused args `^_`.

## ANTI-PATTERNS (THIS PROJECT)

- No `as SessionId`, no inline `import()` types, no barrels, no `export { } from` / `export * from`, no `as any` / `@ts-ignore`.
- No mixing `lib.ts` (public API) and `cli.ts` (bin).
- No stdout logs (MCP). No empty catch. No sync I/O except startup `existsSync` / `readFileSync` in `ConfigLoader`.
- Forbidden sentrux edges: `transport→core`, `transport→registry`, `watchers→persistence`, `cluster→registry`, `persistence→transport`, `registry→core/HistoryManager.ts`.
- `SESSION_ID_PATTERN`, `MAX_SESSION_ID_LENGTH` and `asSessionId` stay in `contracts/ids.ts`, so that transports need nothing from `core`.
- Max CC 25, max function 100 lines (sentrux). `generateUlid` is not a real ULID — do not rename.
- Do not “fix” evaluator `type_diversity` divisor `log2(6)` without a scoring-compat decision.

## UNIQUE STYLES

- Dual build: rslib unbundled lib then rsbuild overwrites `dist/cli.js`. `cleanDistPath` must stay **false**. `lib`, `StructuredLogger` and `StreamableHttpTransport` stay external in `rsbuild.config.ts`, so the CLI has one ALS request context; anything the CLI imports that shares state with `dist/lib.js` belongs in that list. Classes bundled into `dist/cli.js` (for example `errors.ts`) are second copies: compare `code` there, not `instanceof`.
- Packed runtime is **Bun 1.4.2**; scripts/tests are Node. Shebang writer is only `scripts/postbuild-cli.mjs`.
- Three “session” words: required thought `session_id`, MCP `Mcp-Session-Id` transport session, and `ConnectionPool` slot. They share `asSessionId` and do not share defaults or reapers. ALS owner is a separate authorization context; on stateful Streamable HTTP that owner string is the `Mcp-Session-Id`. `resetAll()` / `clearAll()` / shutdown are explicit all-session administration, not a fourth session identity.
- Mixed DI key casing: `HistoryManager` vs `sessionLifecycle`.
- Runtime environment keys use the `TRACELATTICE_*` namespace exclusively.

## NOTES

- CI: Node **24.x + 26.x** (library); native/packed **26.x**. Hard gates: `verify:library`, `verify:native`, `verify:packed`. Soft: `npm audit` only.
- CD `publish` (Node 24) ships the `gates` tarball (`npm publish --ignore-scripts --provenance`). It does not build a second time. Packed CLI shebang is **Bun 1.4.2**.
- Coverage: branches 90 / functions 60 / lines 65 / statements 65.
- Sentrux caps are CC 25 and 100 lines; `sentrux check .` and `check_rules` pass with no violations. In `rules.toml` a lower `order` is a higher layer (`cli` 0, `types` 8); turned round, the check reports every ordinary import. Split long or branchy functions (scripts and tests included) instead of raising the caps.
- Layers: types → crosscutting → config → core → domain → infrastructure → di → app → cli. `contracts/` and `utils.ts` are unlayered.
- `ConnectionPool` is off CLI/DI. `HttpTransport` is a **library export**; CLI never selects it. `cluster/` does not exist (still a sentrux boundary).
- `maxHistorySize` default and cap are **10000**. Persistence buffer size, flush interval, retries, and write timeout are file-only (no `TRACELATTICE_*` override).
- Large files: `HistoryManager` 1265, `ThoughtProcessor` 935, `StreamableHttpTransport` 923, `lib` 1118, `schema` 809, `errors` 923, `PersistenceBuffer` 1399, `ConnectionPool` 640, `PersistenceWorkQueue` 1084.
- Tests: `src/__tests__/` mirrors source; flags via constructor; all three local `*.eval.ts` suites run by default in `npm test`, `npm run test:coverage`, and `npm run verify:release`.

## COMMANDS

```bash
npm run build            # rslib && rsbuild && postbuild shebang
npm run start            # bun dist/cli.js
npm run dev              # bunx MCP inspector
npm test                 # vitest run --config vitest.config.ts
npm run test:coverage
npm run test:native
npm run type-check
npm run lint
npm run verify:library   # type-check + lint + build + coverage
npm run verify:native
npm run verify:packed
npm run verify:release   # all three (also prepublishOnly)
```
