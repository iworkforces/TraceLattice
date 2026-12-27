# GRAPH

**Parent:** ../AGENTS.md

## OVERVIEW

Thought DAG: typed edges, per-session store, live traversal, write-gated emitter.

## STRUCTURE

```
graph/
├── Edge.ts         # Edge + EdgeKind (8)
├── EdgeStore.ts    # IEdgeStore impl
├── GraphView.ts    # read-only id walks
└── EdgeEmitter.ts  # lives HERE (not src/core/EdgeEmitter.ts)
```

## WHERE TO LOOK

| Task            | File                                        |
| --------------- | ------------------------------------------- |
| New kind        | `Edge.ts` + emit arm in `EdgeEmitter`       |
| Mutate graph    | `EdgeEmitter` → `EdgeStore.addEdge`         |
| Walk / frontier | `GraphView`                                 |
| Root distance   | `GraphView.depthFromRoots` — ToT `depthCap` |
| Retention prune | `EdgeStore.pruneSession`                    |

## EDGE KINDS (8)

`sequence` · `branch` · `merge` · `verifies` · `critiques` · `derives_from` · `tool_invocation` · `revises`

Endpoints are `thought.id`, never `thought_number`.

Direction: `branch`, `merge`, `derives_from`, `tool_invocation`, and `sequence` run source → current. `verifies`, `critiques`, and `revises` run current → target. `verifies` uses `resolvedVerificationTarget`; `critiques` uses `references.verificationTargetThoughtId`.

## IEDGESTORE

`addEdge` · `getEdge` · `outgoing` · `incoming` · `edgesForSession` · `pruneSession` · `clearSession` · `clearAll` · `size`

- Append-only: **no public `removeEdge`**. `pruneSession` drops edges whose endpoints left the retained set. When `retainedBranchThoughtIds` is passed, a `branch` edge is also dropped if `to` is outside that set. With `droppedThoughtIds` it checks only the edges of those thoughts and the ones added since the last prune (`unchecked`); without it, every edge (restore).
- `findEdge` looks up a duplicate in the shorter of the two adjacency lists. Never scan the list of a thought that others hang on.
- Self-edge (`from === to`) → `InvalidEdgeError`.
- Same `(from, to, kind)` in a session is silently deduped.
- Session-scoped Maps. No cross-session edges. Query via `edgesForSession`.
- Every edge is scoped to an explicit named thought `SessionId`. There is no default graph session, and retired `__global__` is invalid.

## GRAPHVIEW

Read-only. Returns **ids, kinds, and numbers only**. Live / uncached (no snapshot).

- Isolated thoughts are **invisible** (`depthFromRoots` → `undefined`). Strategy `nodesForSession` lists active edge endpoints only, so a thought that was never an endpoint stays invisible.
- `chronological` is BFS from roots. Neighbors follow `outgoing` order (`createdAt`), not a pure timestamp sort.
- `branchThoughts` follows `kind === 'branch'` only (includes root).
- `descendants`: outgoing BFS; optional non-empty `kinds` restricts edges, otherwise all kinds.
- `ancestors`: incoming BFS; optional non-empty `kinds` restricts edges, otherwise all kinds.
- `metrics`: visible endpoints + explicit `nodesForSession`; degrees, kind counts, weak components; Kahn/DP `longest_path` is **null on any cycle**.
- `inbound`: source ids + kinds for incoming edges, in store order.
- `outbound`: target ids + kinds for outgoing edges, in store order.
- `hasPath`: non-empty directed reachability; self requires a cycle; optional kind filter.
- `depthFromRoots`: 0 at a root; `undefined` if unreachable or isolated. Used by ToT `depthCap` (default 8).
- `leaves` = nodes with no outgoing. Empty store → `[]`.
- `topological` = Kahn; leftover nodes → `CycleDetectedError`.

## EDGEEMITTER

`dagEdges` gates **writes here only**. `EdgeStore` is always in DI.

Emit order: branch → merge → verifies → critiques → derives_from → revises → tool_invocation; else sequence from previous history thought.

`_addEdgeIfValid`: missing endpoint → false. `addEdge` failures (incl. `InvalidEdgeError`) are **caught**, logged at **info**, return **false**. Do not document “don’t swallow” — current code swallows.

Relational intent without a successful add still suppresses the sequence fallback.
